import { toHex } from "./crypto/sha256";
import {
  canonicalizeInputTrace,
  isCanonicalInputTrace,
  MAX_INPUT_TRACE_PER_CHECKPOINT,
  type SnapInputEvent,
} from "./input";
import type { StateOverlay } from "./session";
import {
  assertBundleShape,
  isContinuousBundle,
  snapValueToJSON,
  linkCapability,
  type EmittedMessage,
  type SnapCapability,
  type SnapExecutionBundle,
  type SnapSessionRecord,
  type SnapStateWrite,
} from "./types";

/**
 * Checkpoint construction and verification (FIP §6.5).
 *
 * A checkpoint is a deterministic execution segment a node can independently
 * replay. The client does not submit individual ticks: the unit of verification
 * is a simulation segment, and everything here exists to make that segment
 * self-contained and bounded.
 */

// §12 limits.
export const MAX_CHECKPOINT_INTERVAL = 600;
/**
 * Fewest ticks between checkpoints.
 *
 * Verification is the expensive side of this protocol, and both paths to a
 * checkpoint are under the snap's control: it declares `checkpoint_interval`
 * and it calls `session.commit`. Without a floor, a snap can close a checkpoint
 * every tick and hand the network sixty verifications a second. The floor costs
 * legitimate snaps nothing — no level completion or match end arrives twice in
 * half a second.
 */
export const MIN_CHECKPOINT_INTERVAL = 30;
export const MAX_STATE_WRITES_PER_CHECKPOINT = 32;
export const MAX_EMBEDDED_MESSAGES_PER_CHECKPOINT = 8;
export const MAX_BASE_BLOCK_STALENESS = 256n;

export class CheckpointError extends Error {}

/**
 * Accumulates one checkpoint's worth of ticks.
 *
 * State writes come from the VM's overlay rather than from the per-tick write
 * log, and that is what makes the 32-write limit workable. A simulation that
 * writes `score` on all 300 ticks of a checkpoint produces 300 log entries but
 * one overlay key, and only the final value can ever reach the trie — the
 * intermediate ones are superseded before the checkpoint closes. Counting log
 * entries would make the limit unreachable for any snap that updates a value
 * per tick, which is precisely the shape §6.5 describes as normal.
 *
 * Emitted messages are not idempotent, so those do accumulate, bounded at 8.
 */
export class CheckpointAccumulator {
  private events: SnapInputEvent[] = [];
  private messages: EmittedMessage[] = [];
  private ticks = 0;

  constructor(
    /** First tick in this segment. */
    public readonly tickStart: number,
    /** Session state root before the segment ran. */
    public readonly initialSessionRoot: Uint8Array,
    private readonly interval: number = MAX_CHECKPOINT_INTERVAL,
  ) {
    if (interval < 1 || interval > MAX_CHECKPOINT_INTERVAL) {
      throw new CheckpointError(
        `Checkpoint interval ${interval} outside 1..${MAX_CHECKPOINT_INTERVAL}`,
      );
    }
  }

  /** Record one advanced tick's inputs and emitted messages. */
  recordTick(inputs: readonly SnapInputEvent[], emitted: readonly EmittedMessage[]): void {
    if (this.ticks >= this.interval) {
      throw new CheckpointError(
        `Checkpoint already spans its ${this.interval}-tick interval`,
      );
    }
    this.events.push(...inputs);
    if (this.events.length > MAX_INPUT_TRACE_PER_CHECKPOINT) {
      throw new CheckpointError(
        `Input trace exceeds ${MAX_INPUT_TRACE_PER_CHECKPOINT} events`,
      );
    }
    this.messages.push(...emitted);
    if (this.messages.length > MAX_EMBEDDED_MESSAGES_PER_CHECKPOINT) {
      throw new CheckpointError(
        `Checkpoint exceeds ${MAX_EMBEDDED_MESSAGES_PER_CHECKPOINT} embedded messages`,
      );
    }
    this.ticks += 1;
  }

  get tickCount(): number {
    return this.ticks;
  }

  get tickEnd(): number {
    return this.tickStart + this.ticks - 1;
  }

  /** True once the configured interval has elapsed. */
  get full(): boolean {
    return this.ticks >= this.interval;
  }

  inputTrace(): SnapInputEvent[] {
    return canonicalizeInputTrace(this.events);
  }

  emittedMessages(): EmittedMessage[] {
    return [...this.messages];
  }
}

/** Everything needed to seal a checkpoint into a bundle. */
export interface CheckpointInputs {
  accumulator: CheckpointAccumulator;
  overlay: StateOverlay;
  finalSessionRoot: Uint8Array;

  snapCastHash: Uint8Array;
  fid: bigint;
  sessionId: Uint8Array;
  bytecodeHash: Uint8Array;
  tickRate: number;
  baseBlock: bigint;
  baseStateRoot: Uint8Array;
  timestamp: number;
  nonce: Uint8Array;
  approval: SnapExecutionBundle["approval"];
  /** Encoded, individually signed protocol messages (§4.4). */
  embeddedMessages: Uint8Array[];
}

/**
 * A VM, as far as sealing a checkpoint is concerned.
 *
 * Structural rather than importing `SnapVM`, so a node replaying with its own
 * VM can seal through the same path.
 */
export interface CheckpointableVM {
  stateOverlay(): StateOverlay;
  clearOverlay(): void;
  sessionRoot(): Uint8Array;
}

export type SealOptions = Omit<
  CheckpointInputs,
  "overlay" | "finalSessionRoot"
>;

/**
 * Seal a segment, draining the VM's overlay in the order chaining requires.
 *
 * The ordering is the whole point of this function existing, and it is subtle
 * enough that leaving it to callers produced a bug:
 *
 *   1. read the overlay into the bundle's state writes;
 *   2. clear it;
 *   3. *then* compute the final session root.
 *
 * §6.5 requires each checkpoint's `initial_session_root` to equal its
 * predecessor's `final_session_root`. The next segment's initial root is
 * recomputed from live VM state, and by then the overlay is empty — so a final
 * root computed while the overlay was still populated can never be matched, and
 * the chain breaks on the very next checkpoint. The writes themselves are not
 * lost: they travel in the bundle and §6.5 step 11 compares them against replay
 * separately from the root.
 */
export function sealCheckpoint(
  vm: CheckpointableVM,
  options: SealOptions,
): SnapExecutionBundle {
  const overlay: StateOverlay = {
    user: new Map(vm.stateOverlay().user),
    shared: new Map(vm.stateOverlay().shared),
  };
  vm.clearOverlay();

  return buildCheckpoint({
    ...options,
    overlay,
    finalSessionRoot: vm.sessionRoot(),
  });
}

/**
 * Assemble an unsigned continuous bundle from an already-drained overlay and an
 * already-computed final root.
 *
 * Prefer `sealCheckpoint`, which enforces the ordering those two arguments have
 * to be produced in. This lower-level form exists for a node reconstructing a
 * bundle from recorded pieces, where no VM is being drained.
 *
 * Signing is left to the caller: this package has no key material and no
 * signer, and the outer signature covers every field produced here.
 */
export function buildCheckpoint(inputs: CheckpointInputs): SnapExecutionBundle {
  const { accumulator, overlay } = inputs;

  if (accumulator.tickCount === 0) {
    throw new CheckpointError("Cannot seal a checkpoint spanning zero ticks");
  }

  const userStateWrites = overlayToWrites(overlay.user);
  const sharedStateWrites = overlayToWrites(overlay.shared);
  const totalWrites = userStateWrites.length + sharedStateWrites.length;
  if (totalWrites > MAX_STATE_WRITES_PER_CHECKPOINT) {
    throw new CheckpointError(
      `Checkpoint carries ${totalWrites} state writes, over the ${MAX_STATE_WRITES_PER_CHECKPOINT} maximum`,
    );
  }

  if (inputs.embeddedMessages.length > MAX_EMBEDDED_MESSAGES_PER_CHECKPOINT) {
    throw new CheckpointError(
      `Checkpoint carries ${inputs.embeddedMessages.length} embedded messages, over the ${MAX_EMBEDDED_MESSAGES_PER_CHECKPOINT} maximum`,
    );
  }

  const bundle: SnapExecutionBundle = {
    snapCastHash: inputs.snapCastHash,
    fid: inputs.fid,
    timestamp: inputs.timestamp,
    nonce: inputs.nonce,
    approval: inputs.approval,

    userStateWrites,
    sharedStateWrites,
    embeddedMessages: inputs.embeddedMessages,

    signer: new Uint8Array(0),
    signature: new Uint8Array(0),

    sessionId: inputs.sessionId,
    tickStart: accumulator.tickStart,
    tickEnd: accumulator.tickEnd,
    tickRate: inputs.tickRate,
    baseBlock: inputs.baseBlock,
    baseStateRoot: inputs.baseStateRoot,
    initialSessionRoot: accumulator.initialSessionRoot,
    finalSessionRoot: inputs.finalSessionRoot,
    inputEvents: accumulator.inputTrace(),
    bytecodeHash: inputs.bytecodeHash,
  };

  assertBundleShape(bundle);
  return bundle;
}

/** Overlay entries as state writes, in canonical key-sorted order. */
function overlayToWrites(overlay: ReadonlyMap<string, unknown>): SnapStateWrite[] {
  const encoder = new TextEncoder();
  return Array.from(overlay.entries())
    .sort((a, b) => compareUtf8(encoder.encode(a[0]), encoder.encode(b[0])))
    .map(([key, value]) => ({
      key,
      value: encoder.encode(
        JSON.stringify(snapValueToJSON(value as Parameters<typeof snapValueToJSON>[0])),
      ),
    }));
}

function compareUtf8(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}

// ─── Chaining ──────────────────────────────────────────

/**
 * Verify that a checkpoint links to its predecessor (§6.5).
 *
 * "Each checkpoint's `tick_start` must equal the accepted predecessor's
 * `tick_end + 1`, and its `initial_session_root` must equal the predecessor's
 * `final_session_root`. A checkpoint that does not chain is rejected. A session
 * may not change `bytecode_hash` or `tick_rate` mid-chain."
 *
 * Chaining is what stops a client reordering segments or dropping one from the
 * middle: each root commits to everything before it, so a missing segment
 * breaks the link rather than going unnoticed.
 */
export function verifyCheckpointChain(
  bundle: SnapExecutionBundle,
  predecessor: SnapSessionRecord | null,
): void {
  assertBundleShape(bundle);
  if (!isContinuousBundle(bundle)) {
    throw new CheckpointError("Not a continuous bundle");
  }

  const tickStart = bundle.tickStart!;
  const tickEnd = bundle.tickEnd!;

  if (tickEnd < tickStart) {
    throw new CheckpointError(`tick_end ${tickEnd} precedes tick_start ${tickStart}`);
  }

  const span = tickEnd - tickStart + 1;
  if (span > MAX_CHECKPOINT_INTERVAL) {
    throw new CheckpointError(
      `Checkpoint spans ${span} ticks, over the ${MAX_CHECKPOINT_INTERVAL} maximum`,
    );
  }

  if (!predecessor) {
    // The first checkpoint of a session starts at tick 0 from the genesis
    // session root, so `init()` falls inside the replayed segment (§6.5).
    if (tickStart !== 0) {
      throw new CheckpointError(
        `First checkpoint of a session must start at tick 0, got ${tickStart}`,
      );
    }
    return;
  }

  if (tickStart !== predecessor.tickEnd + 1) {
    throw new CheckpointError(
      `Checkpoint starts at tick ${tickStart}, expected ${predecessor.tickEnd + 1}`,
    );
  }

  if (toHex(bundle.initialSessionRoot!) !== toHex(predecessor.finalSessionRoot)) {
    throw new CheckpointError(
      "initial_session_root does not match the predecessor's final_session_root",
    );
  }

  if (toHex(bundle.bytecodeHash!) !== toHex(predecessor.bytecodeHash)) {
    throw new CheckpointError("Session may not change bytecode_hash mid-chain");
  }

  if (bundle.tickRate !== predecessor.tickRate) {
    throw new CheckpointError("Session may not change tick_rate mid-chain");
  }
}

/**
 * Reject a checkpoint whose base snapshot is too old to resolve (§6.5).
 *
 * The window exists so a node can still resolve the hyper trie at `base_block`.
 * Past it the client restarts from the latest accepted checkpoint against a
 * fresh base block rather than the node guessing at historical state.
 */
export function assertBaseBlockFresh(
  bundle: SnapExecutionBundle,
  currentBlock: bigint,
  window: bigint = MAX_BASE_BLOCK_STALENESS,
): void {
  const baseBlock = bundle.baseBlock;
  if (baseBlock === undefined) {
    throw new CheckpointError("Continuous bundle is missing base_block");
  }
  if (baseBlock > currentBlock) {
    throw new CheckpointError(
      `base_block ${baseBlock} is ahead of the current block ${currentBlock}`,
    );
  }
  if (currentBlock - baseBlock > window) {
    throw new CheckpointError(
      `base_block ${baseBlock} is stale: more than ${window} blocks behind ${currentBlock}`,
    );
  }
}

// ─── Capability coverage ───────────────────────────────

/** Which capability an output requires (§2, §6.6 step 5). */
function requiredCapability(message: EmittedMessage): SnapCapability {
  switch (message.type) {
    case "cast":
      return "cast";
    case "react":
    case "unreact":
      return "react";
    case "user_data":
      return "user_data";
    case "link":
    case "unlink": {
      const linkType = message.args[1];
      if (!linkType || linkType.type !== "string") {
        throw new CheckpointError(
          `Bundle emits a ${message.type} message without a string link_type`,
        );
      }
      try {
        return linkCapability(linkType.value);
      } catch {
        throw new CheckpointError(
          `Bundle emits a ${message.type} message with an invalid link_type`,
        );
      }
    }
  }
}

/**
 * Verify every declared output falls within the user's approved capabilities
 * (§6.6 step 5).
 *
 * This is checked against the approval carried in the bundle, not against what
 * the snap declared in its envelope: the envelope is the author's request, the
 * approval is the user's grant, and only the grant authorizes a write.
 */
export function verifyCapabilityCoverage(
  bundle: SnapExecutionBundle,
  emitted: readonly EmittedMessage[],
): void {
  const approved = new Set(bundle.approval.capabilities);

  if (bundle.userStateWrites.length > 0 && !approved.has("user_state")) {
    throw new CheckpointError("Bundle writes user state without the user_state capability");
  }
  if (bundle.sharedStateWrites.length > 0 && !approved.has("shared_state")) {
    throw new CheckpointError(
      "Bundle writes shared state without the shared_state capability",
    );
  }
  for (const message of emitted) {
    const needed = requiredCapability(message);
    if (!approved.has(needed)) {
      throw new CheckpointError(
        `Bundle emits a ${message.type} message without the ${needed} capability`,
      );
    }
  }
}

// ─── Replay verification ───────────────────────────────

/** Outputs a replay produced, for comparison against a bundle's claims. */
export interface ReplayOutputs {
  finalSessionRoot: Uint8Array;
  userStateWrites: SnapStateWrite[];
  sharedStateWrites: SnapStateWrite[];
  embeddedMessages: Uint8Array[];
}

/**
 * Compare a bundle's declared outputs against what replay actually produced
 * (§6.5 steps 10–11).
 *
 * "If they do not match exactly, reject the bundle." Exactly means byte
 * equality on every write and message, and on the session state root — not
 * equivalence, not agreement on the values that happen to matter.
 */
export function compareReplayOutputs(
  bundle: SnapExecutionBundle,
  replay: ReplayOutputs,
): void {
  if (toHex(bundle.finalSessionRoot!) !== toHex(replay.finalSessionRoot)) {
    throw new CheckpointError(
      "Recomputed final_session_root does not match the declared one",
    );
  }

  compareWrites("user", bundle.userStateWrites, replay.userStateWrites);
  compareWrites("shared", bundle.sharedStateWrites, replay.sharedStateWrites);

  if (bundle.embeddedMessages.length !== replay.embeddedMessages.length) {
    throw new CheckpointError(
      `Bundle declares ${bundle.embeddedMessages.length} embedded messages, replay produced ${replay.embeddedMessages.length}`,
    );
  }
  for (let i = 0; i < bundle.embeddedMessages.length; i++) {
    if (toHex(bundle.embeddedMessages[i]!) !== toHex(replay.embeddedMessages[i]!)) {
      throw new CheckpointError(`Embedded message ${i} does not match replay`);
    }
  }
}

function compareWrites(
  label: string,
  declared: readonly SnapStateWrite[],
  replayed: readonly SnapStateWrite[],
): void {
  if (declared.length !== replayed.length) {
    throw new CheckpointError(
      `Bundle declares ${declared.length} ${label} state writes, replay produced ${replayed.length}`,
    );
  }
  for (let i = 0; i < declared.length; i++) {
    const a = declared[i]!;
    const b = replayed[i]!;
    if (a.key !== b.key) {
      throw new CheckpointError(
        `${label} state write ${i}: key "${a.key}" does not match replay's "${b.key}"`,
      );
    }
    if (toHex(a.value) !== toHex(b.value)) {
      throw new CheckpointError(
        `${label} state write "${a.key}" value does not match replay`,
      );
    }
  }
}

/**
 * The structural checks a node can make before spending anything on replay
 * (§6.5 steps 3, 4, 6, 7).
 *
 * Replay is the expensive step — up to 600 ticks of VM execution — so
 * everything cheap and disqualifying happens first. Signature verification
 * (step 1) and commitment (step 13) belong to the node and are not implemented
 * here: this package holds no key material and no trie.
 */
export interface PreflightOptions {
  predecessor: SnapSessionRecord | null;
  currentBlock: bigint;
  /** Nonces already accepted, for replay protection (§6.6 step 1). */
  seenNonces?: { has(nonce: string): boolean };
  baseBlockWindow?: bigint;
}

export function preflightCheckpoint(
  bundle: SnapExecutionBundle,
  options: PreflightOptions,
): void {
  assertBundleShape(bundle);

  if (options.seenNonces?.has(toHex(bundle.nonce))) {
    throw new CheckpointError("Nonce has already been used");
  }

  verifyCheckpointChain(bundle, options.predecessor);
  assertBaseBlockFresh(bundle, options.currentBlock, options.baseBlockWindow);

  const events = bundle.inputEvents ?? [];
  if (events.length > MAX_INPUT_TRACE_PER_CHECKPOINT) {
    throw new CheckpointError(
      `Input trace of ${events.length} exceeds the ${MAX_INPUT_TRACE_PER_CHECKPOINT} maximum`,
    );
  }
  if (!isCanonicalInputTrace(events)) {
    throw new CheckpointError("Input trace is not in canonical order");
  }
  // Re-running canonicalization also enforces the per-tick event cap.
  canonicalizeInputTrace(events);

  for (const event of events) {
    if (event.tick < bundle.tickStart! || event.tick > bundle.tickEnd!) {
      throw new CheckpointError(
        `Input event at tick ${event.tick} falls outside the segment ${bundle.tickStart}..${bundle.tickEnd}`,
      );
    }
  }

  const totalWrites = bundle.userStateWrites.length + bundle.sharedStateWrites.length;
  if (totalWrites > MAX_STATE_WRITES_PER_CHECKPOINT) {
    throw new CheckpointError(
      `Checkpoint carries ${totalWrites} state writes, over the ${MAX_STATE_WRITES_PER_CHECKPOINT} maximum`,
    );
  }
  if (bundle.embeddedMessages.length > MAX_EMBEDDED_MESSAGES_PER_CHECKPOINT) {
    throw new CheckpointError(
      `Checkpoint carries ${bundle.embeddedMessages.length} embedded messages, over the ${MAX_EMBEDDED_MESSAGES_PER_CHECKPOINT} maximum`,
    );
  }
}

/** Session record to store once a checkpoint is accepted (§6.5). */
export function sessionRecordFor(bundle: SnapExecutionBundle): SnapSessionRecord {
  return {
    tickEnd: bundle.tickEnd!,
    finalSessionRoot: bundle.finalSessionRoot!,
    timestamp: bundle.timestamp,
    bytecodeHash: bundle.bytecodeHash!,
    tickRate: bundle.tickRate!,
  };
}
