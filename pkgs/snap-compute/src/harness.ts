import {
  CheckpointAccumulator,
  sealCheckpoint,
  MAX_CHECKPOINT_INTERVAL,
  MIN_CHECKPOINT_INTERVAL,
} from "./checkpoint";
import { canonicalizeInputTrace, type SnapInputEvent } from "./input";
import { RetainedScene, type SceneOp } from "./scene";
import { genesisSessionRoot, SessionStore } from "./session";
import type {
  SnapCapabilityApproval,
  SnapExecutionBundle,
  EmittedMessage,
} from "./types";
import type { SnapVM, TickResult } from "./vm";

/**
 * The Continuous Snap Execution Harness (FIP §6.3).
 *
 * §1.3 draws the line: SnapVM owns deterministic simulation and nothing else,
 * while the host owns "device input, frame pacing, display, audio,
 * lifecycle/backgrounding, VM scheduling, checkpoint construction, session
 * termination". This class is that host side, minus the platform bindings — it
 * takes elapsed wall time and device events from a caller and drives the VM,
 * so the same logic serves a browser, React Native, and a test.
 *
 * Wall-clock time enters here and stops here. It decides *how many* ticks to
 * run, never what a tick sees: `dt` is derived from `tick_rate` alone (§6.3),
 * and inputs are indexed by tick rather than timestamped.
 */

export interface HarnessClock {
  /** Random bytes for checkpoint nonces. */
  randomBytes(length: number): Uint8Array;
  /** Farcaster time for the bundle's `timestamp` field. */
  now(): number;
}

export interface HarnessIdentity {
  snapCastHash: Uint8Array;
  fid: bigint;
  sessionId: Uint8Array;
  bytecodeHash: Uint8Array;
  approval: SnapCapabilityApproval;
}

export interface HarnessBaseState {
  baseBlock: bigint;
  baseStateRoot: Uint8Array;
}

export interface HarnessOptions {
  vm: SnapVM;
  identity: HarnessIdentity;
  clock: HarnessClock;
  /** Protocol snapshot the segment reads against; refreshed between segments. */
  baseState: HarnessBaseState;
  tickRate: number;
  checkpointInterval: number;
  /**
   * Most simulation ticks a single `advance` may run.
   *
   * Without a bound, returning from a long background pause would try to
   * catch up every missed tick at once — thousands of them — and stall the
   * device on the first frame back. Capping it drops simulation time instead,
   * which is the right trade for a snap that has not been visible.
   */
  maxTicksPerAdvance?: number;
  /**
   * Fewest ticks between checkpoints, bounding how often a snap can force one
   * with `session.commit` (§4.8, §12). A request arriving sooner is held and
   * honored at the first tick that permits it, so the boundary is delayed
   * rather than lost.
   */
  minCheckpointInterval?: number;
  /** Called with each sealed checkpoint, for submission to the network. */
  onCheckpoint?: (bundle: SnapExecutionBundle) => void | Promise<void>;
  /** Called with each tick's scene deltas, after they are folded into `scene`. */
  onSceneOps?: (ops: readonly SceneOp[]) => void;
  onError?: (error: Error) => void;
  /** Encodes emitted messages as standalone-valid signed protocol messages. */
  encodeMessages?: (messages: readonly EmittedMessage[]) => Uint8Array[];
}

export type SessionStatus = "idle" | "running" | "suspended" | "ended";

export class HarnessError extends Error {}

export class ContinuousSnapHarness {
  private readonly vm: SnapVM;
  private readonly options: Required<
    Pick<HarnessOptions, "maxTicksPerAdvance">
  > &
    HarnessOptions;

  private status: SessionStatus = "idle";
  private accumulatedTime = 0;
  private nextTick = 0;

  /** Device events collected since the last tick, awaiting assignment. */
  private pendingInputs: Array<{ type: string; value: Uint8Array }> = [];

  private accumulator: CheckpointAccumulator | null = null;
  /** A commit requested but held back by the minimum interval. */
  private pendingCommit = false;
  private segmentMessages: EmittedMessage[] = [];
  private lastAcceptedRoot: Uint8Array;

  /** Retained scene the VM's deltas are folded into (§4.3). */
  readonly scene = new RetainedScene();
  /** Snapshots addressed by session root, for restore after a lost session. */
  readonly store = new SessionStore();

  private endReason: string | null = null;

  constructor(options: HarnessOptions) {
    if (options.checkpointInterval < 1 || options.checkpointInterval > MAX_CHECKPOINT_INTERVAL) {
      throw new HarnessError(
        `checkpoint_interval ${options.checkpointInterval} outside 1..${MAX_CHECKPOINT_INTERVAL}`,
      );
    }
    this.vm = options.vm;
    this.options = {
      ...options,
      maxTicksPerAdvance: options.maxTicksPerAdvance ?? options.tickRate,
      minCheckpointInterval:
        options.minCheckpointInterval ?? MIN_CHECKPOINT_INTERVAL,
    };
    this.lastAcceptedRoot = genesisSessionRoot();
  }

  get state(): SessionStatus {
    return this.status;
  }

  get tick(): number {
    return this.nextTick;
  }

  get reason(): string | null {
    return this.endReason;
  }

  /** Fixed timestep in seconds, derived from `tick_rate` (§6.3). */
  get fixedDt(): number {
    return 1 / this.options.tickRate;
  }

  /** Fewest ticks a segment may span before a commit can close it. */
  private get minInterval(): number {
    // Never longer than the configured interval: a snap that asked for short
    // checkpoints should not have its own commits held past them.
    return Math.min(
      this.options.minCheckpointInterval ?? MIN_CHECKPOINT_INTERVAL,
      this.options.checkpointInterval,
    );
  }

  // ─── Lifecycle ───────────────────────────────────────

  /**
   * Begin the session: allocate the heap, initialize globals, establish the
   * scene. The first checkpoint starts at tick 0 from the genesis root, so
   * `init` falls inside the replayed segment (§6.5).
   */
  async start(): Promise<void> {
    if (this.status !== "idle") {
      throw new HarnessError(`Cannot start a session in state "${this.status}"`);
    }

    this.beginSegment();
    const result = await this.vm.initSession();
    if (!result.success) {
      this.status = "ended";
      // Name the phase: "init" and "tick 47" fail for different reasons and
      // send a reader to different places.
      this.endReason = `init: ${result.error ?? "failed"}`;
      this.options.onError?.(new Error(this.endReason));
      return;
    }

    this.applySceneOps(result.sceneOps);
    this.segmentMessages.push(...result.emittedMessages);
    this.status = "running";
  }

  /**
   * Advance simulation by however many fixed steps the elapsed time affords.
   *
   * This is §6.3's harness loop: accumulate real time, then run whole ticks
   * while the accumulator holds at least one. The leftover stays in the
   * accumulator, so pacing error does not compound and the simulation stays on
   * its fixed grid regardless of frame timing.
   */
  async advance(elapsedSeconds: number): Promise<void> {
    if (this.status !== "running") return;
    if (!Number.isFinite(elapsedSeconds) || elapsedSeconds < 0) return;

    this.accumulatedTime += elapsedSeconds;

    let ran = 0;
    while (this.accumulatedTime >= this.fixedDt) {
      if (ran >= this.options.maxTicksPerAdvance) {
        // Drop the backlog rather than trying to catch up all at once.
        this.accumulatedTime = 0;
        break;
      }
      this.accumulatedTime -= this.fixedDt;
      ran += 1;

      const advanced = await this.runTick();
      if (!advanced) return;
    }
  }

  /** Queue a device event for the next tick (§6.4). */
  queueInput(type: string, value: Uint8Array): void {
    this.pendingInputs.push({ type, value });
  }

  /**
   * Suspend the session, as when the application backgrounds (§6.2).
   *
   * The in-memory continuation is retained, so resuming is free. The accumulated
   * time is dropped: a snap that was not visible should not experience the
   * intervening wall time as simulation.
   */
  suspend(): void {
    if (this.status !== "running") return;
    this.status = "suspended";
    this.accumulatedTime = 0;
    this.pendingInputs = [];
  }

  resume(): void {
    if (this.status !== "suspended") return;
    this.status = "running";
    this.accumulatedTime = 0;
  }

  /**
   * End the session, sealing a final checkpoint over whatever ticks the current
   * segment has accumulated.
   */
  async end(reason = "ended"): Promise<void> {
    if (this.status === "ended") return;
    this.status = "ended";
    this.endReason = reason;

    // `shutdown` runs before the final seal so anything it persists is carried
    // by that checkpoint rather than stranded in an overlay (§5.5).
    try {
      const result = await this.vm.shutdownSession(reason);
      if (result && !result.success) {
        this.options.onError?.(new Error(`shutdown: ${result.error}`));
      } else if (result) {
        this.applySceneOps(result.sceneOps);
      }
    } catch (error) {
      this.options.onError?.(
        error instanceof Error ? error : new Error(String(error)),
      );
    }

    if (this.accumulator && this.accumulator.tickCount > 0) {
      await this.sealCheckpoint();
      return;
    }

    // No ticks left to seal. That can only happen if the session ended
    // immediately after a forced commit, and anything `shutdown` wrote has no
    // segment to travel in. Say so rather than dropping it silently: the host
    // can still submit these as a finite bundle.
    const overlay = this.vm.stateOverlay();
    const stranded = overlay.user.size + overlay.shared.size;
    if (stranded > 0) {
      this.options.onError?.(
        new Error(
          `${stranded} state write(s) from shutdown could not be checkpointed: the session ended with no open segment`,
        ),
      );
    }
  }

  // ─── Internals ───────────────────────────────────────

  private async runTick(): Promise<boolean> {
    // Seal a segment that has reached its interval *before* running the next
    // tick rather than at the end of the tick that filled it. The difference
    // only shows when a session ends on an interval boundary: sealing eagerly
    // leaves an empty segment, and `shutdown`'s writes then have no checkpoint
    // to travel in. Deferring by one tick costs nothing and guarantees that any
    // session which has run a tick has an open segment to close.
    if (this.accumulator?.full) {
      await this.sealCheckpoint();
    }

    const tickNumber = this.nextTick;

    // Assign everything collected since the last tick to this one, in canonical
    // order, so the host's event arrival order cannot affect the simulation.
    const events: SnapInputEvent[] = canonicalizeInputTrace(
      this.pendingInputs.map((input) => ({ tick: tickNumber, ...input })),
    );
    this.pendingInputs = [];

    let result: TickResult;
    try {
      result = await this.vm.tick(tickNumber, inputValues(events));
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
      return false;
    }

    if (!result.success) {
      // §6.8: the trapping segment is discarded and the session halts. The
      // last accepted checkpoint stands; this segment's ticks never happened
      // as far as the network is concerned.
      this.fail(new Error(`tick ${tickNumber}: ${result.error ?? "trapped"}`));
      return false;
    }

    this.nextTick = tickNumber + 1;
    this.applySceneOps(result.sceneOps);
    this.segmentMessages.push(...result.emittedMessages);
    this.accumulator!.recordTick(events, result.emittedMessages);

    // A commit request closes the checkpoint at the end of this tick unless the
    // minimum interval has not elapsed, in which case it is held and honored at
    // the first tick that permits it (§4.8). Holding rather than dropping keeps
    // the snap's boundary; the bound is on how often, not on whether.
    if (result.commitRequested) this.pendingCommit = true;
    if (this.pendingCommit && this.accumulator!.tickCount >= this.minInterval) {
      await this.sealCheckpoint();
    }

    if (result.endRequested) {
      await this.end(result.reason ?? "session.end");
      return false;
    }

    return true;
  }

  private fail(error: Error): void {
    this.status = "ended";
    this.endReason = error.message;
    this.accumulator = null;
    this.segmentMessages = [];
    this.options.onError?.(error);
  }

  private beginSegment(): void {
    this.pendingCommit = false;
    // Each checkpoint draws a fresh nonce, which reseeds `session.seed` (§6.7).
    this.vm.setCheckpointNonce(this.options.clock.randomBytes(32));
    this.accumulator = new CheckpointAccumulator(
      this.nextTick,
      this.lastAcceptedRoot,
      this.options.checkpointInterval,
    );
    this.segmentMessages = [];
  }

  /** Seal the current segment into a bundle. */
  private async sealCheckpoint(): Promise<void> {
    const accumulator = this.accumulator;
    if (!accumulator || accumulator.tickCount === 0) return;

    // `sealCheckpoint` drains and clears the overlay before computing the root,
    // which is what keeps the chain linkable (§6.5).
    const bundle = sealCheckpoint(this.vm, {
      accumulator,
      snapCastHash: this.options.identity.snapCastHash,
      fid: this.options.identity.fid,
      sessionId: this.options.identity.sessionId,
      bytecodeHash: this.options.identity.bytecodeHash,
      tickRate: this.options.tickRate,
      baseBlock: this.options.baseState.baseBlock,
      baseStateRoot: this.options.baseState.baseStateRoot,
      timestamp: this.options.clock.now(),
      nonce: this.options.clock.randomBytes(32),
      approval: this.options.identity.approval,
      embeddedMessages:
        this.options.encodeMessages?.(this.segmentMessages) ?? [],
    });

    this.lastAcceptedRoot = bundle.finalSessionRoot!;
    this.store.put(
      bundle.finalSessionRoot!,
      this.vm.snapshot(this.options.identity.bytecodeHash),
    );

    await this.options.onCheckpoint?.(bundle);

    if (this.status !== "ended") {
      this.beginSegment();
    } else {
      this.accumulator = null;
    }
  }

  private applySceneOps(ops: readonly SceneOp[]): void {
    if (ops.length === 0) return;
    try {
      this.scene.applyAll(ops);
    } catch (error) {
      // A malformed delta is a client-side bug, not a consensus failure (§4.3):
      // report it, but do not tear down a session whose simulation is fine.
      this.options.onError?.(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
    this.options.onSceneOps?.(ops);
  }

  /** Update the protocol snapshot future segments read against (§6.5). */
  setBaseState(baseState: HarnessBaseState): void {
    this.options.baseState = baseState;
  }
}

/**
 * Input events as the values a `tick` entrypoint receives.
 *
 * The VM sees `{type, value}` maps rather than the wire form: `tick` and the
 * ordering are the host's concern and are already resolved by the time the
 * events reach the program.
 */
function inputValues(events: readonly SnapInputEvent[]) {
  return events.map((event) => ({
    type: "map" as const,
    value: new Map<string, { type: "string"; value: string } | { type: "bytes"; value: Uint8Array }>([
      ["type", { type: "string" as const, value: event.type }],
      ["value", { type: "bytes" as const, value: event.value }],
    ]),
  }));
}
