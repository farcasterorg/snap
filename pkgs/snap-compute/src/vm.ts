import { Op } from "./opcodes";
import { MAX_SESSION_GLOBALS, type SnapBytecodeModule } from "./bytecode";
import { serializeGlobals } from "./canonical";
import { HEAP_TYPE_WIDTH, TypedHeap } from "./heap";
import type { SceneOp } from "./scene";
import { sha256 } from "./crypto/sha256";
import {
  emptyOverlay,
  sessionRoot,
  serializeStateOverlay,
  type SessionSnapshot,
  type StateOverlay,
} from "./session";
import {
  type SnapValue,
  type SnapStateWrite,
  type EmittedMessage,
  snapNull,
  snapBool,
  snapI64,
  snapF64,
  snapString,
  snapArray,
  snapMap,
  snapHeapRef,
  snapBytes,
  isTruthy,
  snapValuesEqual,
  snapValueToJSON,
  MAX_LINK_TYPE_BYTES,
  isValidLinkType,
} from "./types";
import {
  SYSCALL,
  SYSCALL_GAS,
  SYSCALL_ARITY,
  SYSCALL_NAME,
  SYSCALL_SCOPE,
} from "./syscalls";
import {
  I64_MAX,
  I64_MIN,
  absI64,
  addI64,
  andI64,
  divI64,
  modI64,
  mulI64,
  negI64,
  orI64,
  shlI64,
  shrI64,
  subI64,
  xorI64,
} from "./int64";
import { canonicalizeF64, loadFloatOps, type FloatOps } from "./softfloat";
import {
  assertStringSize,
  compareCodePoints,
  codePointLength,
  findCodePoint,
  formatF64,
  sliceCodePoints,
  toLower,
  toUpper,
  trim,
} from "./strings";

const MAX_GAS_LIMIT = 2_000_000;
const MAX_COLLECTION_ELEMENTS = 10_000;

export type SyscallHandler = (
  index: number,
  args: SnapValue[],
) => SnapValue | Promise<SnapValue>;

export interface VMConfig {
  gasLimit: number;
  maxStackDepth?: number;
  maxCallDepth?: number;
  syscallHandler?: SyscallHandler;
  /** Continuous sessions only; see `SessionConfig`. */
  session?: SessionConfig;
}

export interface SessionConfig {
  /** 32-byte client-generated session identifier. */
  sessionId: Uint8Array;
  snapCastHash: Uint8Array;
  fid: bigint;
  /** Per-checkpoint nonce, mixed into `session.seed` (§6.7). */
  checkpointNonce: Uint8Array;
  /** Gas budget per tick; reset at the start of every tick (§6.8). */
  tickGasLimit: number;
  /** Cumulative budget for the whole session. */
  sessionGasLimit: number;
}

/** Which execution context the VM is currently in, for syscall gating. */
export type ExecutionContext = "finite" | "init" | "tick";

export interface TickResult extends VMResult {
  /** True if the tick ran to a `yield` rather than returning. */
  suspended: boolean;
  /** The snap asked the host to close a checkpoint at the end of this tick. */
  commitRequested: boolean;
  /** The snap asked to terminate the session. */
  endRequested: boolean;
  /** Reason passed to `session.commit` or `session.end`, if any. */
  reason?: string;
  /** Cumulative gas consumed by the session so far. */
  sessionGasUsed: number;
}

export interface VMResult {
  success: boolean;
  gasUsed: number;
  error?: string;
  renderedUi?: unknown;
  /**
   * Whether `ui.render` was called.
   *
   * §4.3 says render "must be called exactly once per execution" in finite
   * mode, but that applies to an entrypoint execution, not to every function
   * the VM runs — an exported function invoked through `snap.call` returns a
   * value and renders nothing. Enforcement therefore belongs to the host, which
   * knows which executions are entrypoints; the VM reports the fact and rejects
   * only a second call.
   */
  renderCalled: boolean;
  /**
   * Retained-scene deltas, in emission order (§4.3).
   *
   * Not part of the session state root and not replayed by nodes: rendering
   * lies outside the verified simulation.
   */
  sceneOps: SceneOp[];
  userStateWrites: SnapStateWrite[];
  sharedStateWrites: SnapStateWrite[];
  emittedMessages: EmittedMessage[];
}

interface CallFrame {
  funcIndex: number;
  ip: number;
  locals: SnapValue[];
  returnStackDepth: number;
}

/**
 * Canonical string → i64 conversion for `to_i64`.
 *
 * Accepts an optional sign and decimal digits only, and yields 0 for anything
 * else. `BigInt(s)` would accept `0x10`, `0b1`, and `1e3`, and would accept
 * arbitrarily many digits — none of which an implementation reading the spec
 * literally would do. Out-of-range values saturate rather than wrap, so a huge
 * literal cannot become a small negative number.
 */
function parseI64(s: string): bigint {
  const t = s.trim();
  if (!/^[+-]?\d+$/.test(t)) return 0n;
  const v = BigInt(t);
  if (v > I64_MAX) return I64_MAX;
  if (v < I64_MIN) return I64_MIN;
  return v;
}

/**
 * Canonical string → f64 conversion for `to_f64`.
 *
 * Restricted to plain decimal and exponent notation. `Number(s)` additionally
 * accepts hex, binary, octal, `Infinity`, and the empty string (as 0), which
 * would not survive a port to another language.
 */
function parseF64(s: string): number {
  const t = s.trim();
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) return 0;
  const v = Number(t);
  return Number.isFinite(v) ? v : 0;
}

/**
 * Encode a value for a state write.
 *
 * A heap reference is rejected rather than serialized: a handle is meaningless
 * outside its session, so persisting one would produce state that resolves to a
 * different allocation — or traps — when read back (§5.3). SnapScript makes this
 * a compile error; this is the runtime backstop for hand-written bytecode.
 */
function encodeStateValue(v: SnapValue): Uint8Array {
  assertNoHeapRef(v);
  return new TextEncoder().encode(JSON.stringify(snapValueToJSON(v)));
}

function assertNoHeapRef(v: SnapValue): void {
  if (v.type === "heap_ref") {
    throw new Error("Cannot write a heap reference to protocol state");
  }
  if (v.type === "array") {
    for (const item of v.value) assertNoHeapRef(item);
  }
  if (v.type === "map") {
    for (const item of v.value.values()) assertNoHeapRef(item);
  }
}

function requireString(v: SnapValue | undefined, what: string): string {
  if (!v || v.type !== "string") {
    throw new Error(`${what} must be a string, got ${v?.type ?? "nothing"}`);
  }
  return v.value;
}

const EMIT_SYSCALLS: Record<number, EmittedMessage["type"]> = {
  [SYSCALL.EMIT_CAST]: "cast",
  [SYSCALL.EMIT_REACT]: "react",
  [SYSCALL.EMIT_UNREACT]: "unreact",
  // Deprecated follow aliases normalize to the link primitives.
  [SYSCALL.EMIT_FOLLOW]: "link",
  [SYSCALL.EMIT_UNFOLLOW]: "unlink",
  [SYSCALL.EMIT_USER_DATA]: "user_data",
  [SYSCALL.EMIT_LINK]: "link",
  [SYSCALL.EMIT_UNLINK]: "unlink",
};

export class SnapVM {
  private module: SnapBytecodeModule;
  private config: { gasLimit: number; maxStackDepth: number; maxCallDepth: number; syscallHandler: SyscallHandler };
  private stack: SnapValue[] = [];
  private callStack: CallFrame[] = [];
  private gas: number;
  /** The pinned reference implementation; §9.2 fast paths are not permitted. */
  private readonly f: FloatOps;

  /**
   * Session globals (§3.3).
   *
   * In continuous mode these persist across ticks for the lifetime of the VM
   * session and are committed into the session state root (§6.5), so they are
   * owned by the instance rather than by a single execution. In finite mode
   * they live only for the duration of one execution and are cleared on entry.
   */
  private globals: SnapValue[] = new Array(MAX_SESSION_GLOBALS).fill(snapNull());
  /** Highest slot index ever written, plus one — bounds canonical encoding. */
  private globalsUsed = 0;

  /**
   * The typed heap, created once with the VM when the module declares one.
   *
   * Like session globals, it belongs to the instance rather than to a single
   * execution: a continuous session mutates one heap across every tick, and
   * §3.6 makes it "allocated when the VM is created".
   */
  private readonly typedHeap: TypedHeap | null;

  // ─── Continuous session state (§6.2) ─────────────────

  private readonly sessionConfig: SessionConfig | null;
  /** Current simulation tick; advanced by the host, never by the VM. */
  private tickNumber = 0;
  private sessionGasUsed = 0;
  /**
   * Set by `yield`. When true, `run()` returns without unwinding the call
   * stack, leaving the continuation intact for the next resume (§6.2).
   */
  private suspended = false;
  private commitRequested = false;
  private endRequested = false;
  private sessionReason: string | undefined;
  private context: ExecutionContext = "finite";

  /**
   * Pending state writes visible to later reads in the same checkpoint (§4.2).
   *
   * A write does not reach the trie until the checkpoint is accepted, but the
   * program must observe its own writes, so reads consult this overlay first.
   */
  private overlay: StateOverlay = emptyOverlay();

  // Output log
  private renderCalled = false;
  private renderedUi: unknown = null;
  private httpCallCount = 0;
  private userStateWrites: SnapStateWrite[] = [];
  private sharedStateWrites: SnapStateWrite[] = [];
  private emittedMessages: EmittedMessage[] = [];
  private sceneOps: SceneOp[] = [];

  constructor(module: SnapBytecodeModule, config: VMConfig) {
    const gasLimit = Math.min(config.gasLimit, MAX_GAS_LIMIT);
    this.module = module;
    this.config = {
      gasLimit,
      maxStackDepth: config.maxStackDepth ?? 1024,
      maxCallDepth: config.maxCallDepth ?? 64,
      syscallHandler: config.syscallHandler ?? (() => snapNull()),
    };
    this.gas = gasLimit;
    this.f = loadFloatOps();
    this.typedHeap = module.heapSize > 0 ? new TypedHeap(module.heapSize) : null;
    this.sessionConfig = config.session ?? null;
    this.context = module.executionMode === "continuous" ? "init" : "finite";
  }

  async execute(functionName: string, args: SnapValue[]): Promise<VMResult> {
    const totalGas = this.config.gasLimit;
    this.gas = totalGas;
    this.stack = [];
    this.callStack = [];
    this.renderCalled = false;
    this.renderedUi = null;
    this.httpCallCount = 0;
    this.userStateWrites = [];
    this.sharedStateWrites = [];
    this.emittedMessages = [];
    this.sceneOps = [];

    // Finite executions get a fresh set of globals; continuous sessions carry
    // theirs across ticks (§3.3).
    if (this.module.executionMode === "finite") {
      this.resetGlobals();
    }

    try {
      const funcIndex = this.module.functions.findIndex((f) => f.name === functionName);
      if (funcIndex < 0) {
        return { success: false, gasUsed: 0, error: `Function "${functionName}" not found`, renderCalled: false, sceneOps: [], userStateWrites: [], sharedStateWrites: [], emittedMessages: [] };
      }
      await this.callFunction(funcIndex, args);
      return {
        success: true,
        gasUsed: totalGas - this.gas,
        renderedUi: this.renderedUi,
        renderCalled: this.renderCalled,
        sceneOps: this.sceneOps,
        userStateWrites: this.userStateWrites,
        sharedStateWrites: this.sharedStateWrites,
        emittedMessages: this.emittedMessages,
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { success: false, gasUsed: totalGas - this.gas, error: msg, renderCalled: this.renderCalled, sceneOps: this.sceneOps, userStateWrites: [], sharedStateWrites: [], emittedMessages: [] };
    }
  }

  // ─── Continuous execution (§6.2, §6.3) ───────────────

  private requireSession(): SessionConfig {
    if (this.module.executionMode !== "continuous") {
      throw new Error("Session operations require execution_mode \"continuous\"");
    }
    if (!this.sessionConfig) {
      throw new Error("Continuous execution requires a session configuration");
    }
    return this.sessionConfig;
  }

  /**
   * The canonical fixed timestep, derived from `tick_rate` (§6.3).
   *
   * Computed through the reference implementation rather than as a host
   * division, and never from wall-clock measurement — `dt` is a property of the
   * declared tick rate, not of how long the last frame actually took.
   */
  fixedTimestep(): number {
    return this.f.div(1, this.module.tickRate);
  }

  /**
   * Run `init()`, establishing session globals, the heap, and the initial
   * scene. Gets its own gas budget rather than a tick budget (§6.8).
   */
  async initSession(entrypoint = "init", gasLimit?: number): Promise<TickResult> {
    this.requireSession();
    this.context = "init";
    return this.runSegment(entrypoint, [], gasLimit ?? this.config.gasLimit);
  }

  /**
   * Advance the simulation by exactly one fixed timestep.
   *
   * If a previous tick suspended at a `yield` mid-function, this resumes that
   * continuation; otherwise it calls the entrypoint afresh with
   * `(tick, dt, inputs)`. Both shapes described in §5.5 — a `tick` function
   * with a trailing `yield`, and a persistent loop with manual yields — work
   * through the same path.
   */
  async tick(
    tickNumber: number,
    inputs: SnapValue[] = [],
    entrypoint = "tick",
  ): Promise<TickResult> {
    const session = this.requireSession();
    this.context = "tick";
    this.tickNumber = tickNumber;

    if (this.sessionGasUsed >= session.sessionGasLimit) {
      return this.failedTick("Session gas limit exhausted");
    }

    const args: SnapValue[] = [
      snapI64(BigInt(tickNumber)),
      snapF64(this.fixedTimestep()),
      snapArray(inputs),
    ];
    return this.runSegment(entrypoint, args, session.tickGasLimit, true);
  }

  /**
   * Run the optional `shutdown` entrypoint as the session ends (§5.5).
   *
   * This is where a snap persists what should survive the session — a high
   * score, a level reached — so it must run before the final checkpoint is
   * sealed, or its writes would be stranded in an overlay nothing drains.
   * Returns null if the program declares no shutdown function.
   */
  async shutdownSession(
    reason: string,
    entrypoint = "shutdown",
  ): Promise<TickResult | null> {
    const session = this.requireSession();
    if (!this.module.functions.some((f) => f.name === entrypoint)) return null;
    this.context = "tick";
    return this.runSegment(entrypoint, [snapString(reason)], session.tickGasLimit);
  }

  /**
   * Run or resume one segment under a fresh gas budget.
   *
   * Gas does not accumulate between ticks (§6.8): every tick starts at the full
   * tick budget, so a snap cannot bank unused computation from quiet ticks and
   * spend it during a heavy one. That is what makes per-tick cost predictable
   * for the replaying node as well as the client.
   */
  private async runSegment(
    entrypoint: string | null,
    args: SnapValue[],
    gasLimit: number,
    resumeFirst = false,
  ): Promise<TickResult> {
    this.gas = gasLimit;
    this.commitRequested = false;
    this.endRequested = false;
    this.sessionReason = undefined;
    this.renderCalled = false;
    this.renderedUi = null;
    this.httpCallCount = 0;
    this.userStateWrites = [];
    this.sharedStateWrites = [];
    this.emittedMessages = [];
    this.sceneOps = [];

    try {
      // Advancing a tick has two phases, both inside this tick's gas budget.
      //
      // The compiler puts a `yield` at the end of `tick` (§5.5), so a suspended
      // continuation is usually parked on that trailing yield with nothing left
      // but the function epilogue. Resuming it finishes the previous call; a
      // fresh entrypoint call for *this* tick then does the actual work.
      //
      // A hand-written persistent loop yields mid-body instead. There, resuming
      // runs the next loop iteration and yields again, and the fresh call is
      // skipped. One code path covers both shapes described in §5.5.
      if (resumeFirst && this.suspended) {
        this.suspended = false;
        await this.run();
      } else {
        this.suspended = false;
      }

      if (!this.suspended && entrypoint !== null) {
        this.stack = [];
        this.callStack = [];
        const funcIndex = this.module.functions.findIndex((f) => f.name === entrypoint);
        if (funcIndex < 0) {
          return this.failedTick(`Function "${entrypoint}" not found`);
        }
        await this.callFunction(funcIndex, args);
      }

      const used = gasLimit - this.gas;
      this.sessionGasUsed += used;

      return {
        success: true,
        gasUsed: used,
        renderedUi: this.renderedUi,
        renderCalled: this.renderCalled,
        sceneOps: this.sceneOps,
        userStateWrites: this.userStateWrites,
        sharedStateWrites: this.sharedStateWrites,
        emittedMessages: this.emittedMessages,
        suspended: this.suspended,
        commitRequested: this.commitRequested,
        endRequested: this.endRequested,
        reason: this.sessionReason,
        sessionGasUsed: this.sessionGasUsed,
      };
    } catch (e) {
      const used = gasLimit - this.gas;
      this.sessionGasUsed += used;
      // A trapping tick leaves the continuation dead. §6.8 makes the host
      // responsible for discarding the segment and resuming from the last
      // accepted checkpoint; the VM does not roll itself back.
      this.suspended = false;
      this.stack = [];
      this.callStack = [];
      return {
        ...this.failedTick(e instanceof Error ? e.message : String(e)),
        gasUsed: used,
        sessionGasUsed: this.sessionGasUsed,
      };
    }
  }

  private failedTick(error: string): TickResult {
    return {
      success: false,
      gasUsed: 0,
      error,
      renderCalled: false,
      sceneOps: [],
      userStateWrites: [],
      sharedStateWrites: [],
      emittedMessages: [],
      suspended: false,
      commitRequested: false,
      endRequested: false,
      sessionGasUsed: this.sessionGasUsed,
    };
  }

  /** Current simulation tick. */
  currentTick(): number {
    return this.tickNumber;
  }

  /**
   * Rotate the per-checkpoint nonce (§6.7).
   *
   * `session.seed` mixes this in, so each checkpoint draws a different random
   * stream. A replaying node takes the nonce from the bundle, which is why it
   * has to change on a checkpoint boundary and never within one.
   */
  setCheckpointNonce(nonce: Uint8Array): void {
    this.requireSession().checkpointNonce = nonce;
  }

  /** True if a tick is suspended at a `yield`. */
  isSuspended(): boolean {
    return this.suspended;
  }

  // ─── Session state root (§6.5) ───────────────────────

  /** The pending state overlay, for checkpoint construction. */
  stateOverlay(): StateOverlay {
    return this.overlay;
  }

  /**
   * Clear the overlay once a checkpoint has been accepted and its writes have
   * reached the trie.
   */
  clearOverlay(): void {
    this.overlay = emptyOverlay();
  }

  /**
   * The session state root: a commitment over heap, globals, and overlay.
   *
   * Rendering and interpolation state live in the host and are excluded — they
   * are not part of the verified surface (§4.3).
   */
  sessionRoot(): Uint8Array {
    return sessionRoot({
      heapImage: this.heapImage(),
      globalsImage: this.globalsImage(),
      overlayImage: serializeStateOverlay(this.overlay),
    });
  }

  /**
   * Full local state, stored under `sessionRoot()` so a later run can resume
   * from that root by association rather than by inverting the hash.
   */
  snapshot(bytecodeHash: Uint8Array): SessionSnapshot {
    return {
      bytecodeHash,
      sessionId: this.sessionConfig?.sessionId ?? new Uint8Array(32),
      tick: this.tickNumber,
      heap: this.typedHeap ? this.typedHeap.snapshot() : null,
      globals: this.globals.slice(0, this.globalsUsed),
      overlay: {
        user: new Map(this.overlay.user),
        shared: new Map(this.overlay.shared),
      },
      sessionGasUsed: this.sessionGasUsed,
      continuation: this.suspended
        ? {
            stack: [...this.stack],
            frames: this.callStack.map((f) => ({
              funcIndex: f.funcIndex,
              ip: f.ip,
              locals: [...f.locals],
              returnStackDepth: f.returnStackDepth,
            })),
          }
        : null,
    };
  }

  /** Reconstitute a session from a stored snapshot. */
  restore(snapshot: SessionSnapshot): void {
    this.tickNumber = snapshot.tick;
    this.sessionGasUsed = snapshot.sessionGasUsed;
    this.setGlobals(snapshot.globals);
    this.overlay = {
      user: new Map(snapshot.overlay.user),
      shared: new Map(snapshot.overlay.shared),
    };

    if (snapshot.heap) {
      if (!this.typedHeap) {
        throw new Error("Snapshot has a heap but the module declares none");
      }
      this.typedHeap.restoreFrom(snapshot.heap);
    }

    if (snapshot.continuation) {
      this.stack = [...snapshot.continuation.stack];
      this.callStack = snapshot.continuation.frames.map((f) => ({ ...f, locals: [...f.locals] }));
      this.suspended = true;
    } else {
      this.stack = [];
      this.callStack = [];
      this.suspended = false;
    }
  }

  /**
   * The typed heap, or a trap if the module declared none.
   *
   * Validation already rejects heap opcodes when `heap_size` is 0 (§3.5 rule
   * 9), so reaching this error means a module was constructed programmatically
   * rather than decoded.
   */
  private heap(): TypedHeap {
    if (!this.typedHeap) {
      throw new Error("Heap opcode used but the module declares heap_size = 0");
    }
    return this.typedHeap;
  }

  /**
   * Pop a heap reference: an allocation handle plus the byte offset a
   * `heap_offset` derivation added to it.
   */
  private popHeapRef(): { handle: number; offset: number } {
    const v = this.pop();
    if (v.type !== "heap_ref") {
      throw new Error(`Expected a heap reference, got ${v.type}`);
    }
    return { handle: v.value, offset: v.offset };
  }

  /** Stores pop the value first, then the base reference. */
  private popStoreInt(): [{ handle: number; offset: number }, bigint] {
    const value = this.pop();
    const ref = this.popHeapRef();
    if (value.type !== "i64") {
      throw new Error(`Heap integer store requires an i64, got ${value.type}`);
    }
    return [ref, value.value];
  }

  private popStoreFloat(): [{ handle: number; offset: number }, number] {
    const value = this.pop();
    const ref = this.popHeapRef();
    return [ref, this.asF64(value)];
  }

  /**
   * Enforce the mode restrictions in §4.3, §4.4, §4.5, and §4.8.
   *
   * These are traps, not warnings: `ui.render` in a tick, `http.get` in a tick,
   * or `session.tick` in a finite execution all halt the program.
   */
  private assertSyscallAllowed(index: number): void {
    const scope = SYSCALL_SCOPE[index];
    if (!scope) return; // unknown syscalls are the handler's problem
    if (scope[this.context]) return;

    const name = SYSCALL_NAME[index] ?? `0x${index.toString(16)}`;
    const where =
      this.context === "finite"
        ? "a finite execution"
        : this.context === "init"
          ? "init"
          : "a tick";
    throw new Error(`${name} is not permitted in ${where}`);
  }

  /**
   * Session control syscalls (§4.8). Returns null for anything else, so the
   * caller falls through to the host handler.
   */
  private handleSessionSyscall(index: number, args: SnapValue[]): SnapValue | null {
    switch (index) {
      case SYSCALL.SESSION_ID:
        return snapBytes(this.requireSession().sessionId);

      case SYSCALL.SESSION_TICK:
        return snapI64(BigInt(this.tickNumber));

      case SYSCALL.SESSION_SEED: {
        const domain = args[0];
        if (!domain || domain.type !== "string") {
          throw new Error("session.seed requires a string domain");
        }
        return snapBytes(this.deriveSeed(domain.value));
      }

      case SYSCALL.SESSION_COMMIT: {
        this.requireSession();
        // A request, not a guarantee: the host may already be mid-checkpoint,
        // but MUST close no later than the end of this tick (§4.8).
        this.commitRequested = true;
        if (args[0]?.type === "string") this.sessionReason = args[0].value;
        return snapNull();
      }

      case SYSCALL.SESSION_END: {
        this.requireSession();
        this.endRequested = true;
        if (args[0]?.type === "string") this.sessionReason = args[0].value;
        return snapNull();
      }

      default:
        return null;
    }
  }

  /**
   * Record a retained-scene delta (§4.3).
   *
   * The VM keeps no scene graph — §4.3 puts the scene in the host — so this
   * only appends to the ordered delta log. Argument types are validated here
   * because a malformed delta would otherwise surface much later, in the
   * renderer, with no connection to the instruction that produced it.
   */
  private recordSceneOp(index: number, args: SnapValue[]): void {
    switch (index) {
      case SYSCALL.UI_SCENE:
        this.sceneOps.push({ op: "scene", spec: snapValueToJSON(args[0] ?? snapNull()) });
        break;

      case SYSCALL.UI_CREATE: {
        const id = requireString(args[0], "ui.create id");
        const parent = requireString(args[1], "ui.create parent");
        this.sceneOps.push({
          op: "create",
          id,
          parent,
          spec: snapValueToJSON(args[2] ?? snapNull()),
        });
        break;
      }

      case SYSCALL.UI_UPDATE: {
        const id = requireString(args[0], "ui.update id");
        const props = args[1];
        if (!props || props.type !== "map") {
          throw new Error("ui.update requires a props map");
        }
        this.sceneOps.push({
          op: "update",
          id,
          props: snapValueToJSON(props) as Record<string, unknown>,
        });
        break;
      }

      case SYSCALL.UI_DESTROY:
        this.sceneOps.push({ op: "destroy", id: requireString(args[0], "ui.destroy id") });
        break;
    }
  }

  /**
   * Tick-scoped deterministic seed (§6.7):
   *
   *     SHA256(snap_cast_hash ++ fid ++ session_id ++ checkpoint_nonce
   *            ++ tick_number ++ domain)
   *
   * The `domain` argument lets a snap draw independent streams within a tick
   * without them aliasing — enemy behavior and loot rolls asking for randomness
   * on the same tick must not receive the same bytes.
   */
  private deriveSeed(domain: string): Uint8Array {
    const s = this.requireSession();
    const domainBytes = new TextEncoder().encode(domain);

    const buf = new Uint8Array(
      s.snapCastHash.length + 8 + s.sessionId.length + s.checkpointNonce.length + 8 + domainBytes.length,
    );
    let off = 0;
    buf.set(s.snapCastHash, off); off += s.snapCastHash.length;

    const view = new DataView(buf.buffer);
    view.setBigUint64(off, BigInt.asUintN(64, s.fid), true); off += 8;

    buf.set(s.sessionId, off); off += s.sessionId.length;
    buf.set(s.checkpointNonce, off); off += s.checkpointNonce.length;

    view.setBigUint64(off, BigInt(this.tickNumber), true); off += 8;
    buf.set(domainBytes, off);

    return sha256(buf);
  }

  /** Canonical heap image for the session state root (§6.5). */
  heapImage(): Uint8Array {
    return this.typedHeap ? this.typedHeap.image() : new Uint8Array(0);
  }

  private resetGlobals(): void {
    this.globals = new Array(MAX_SESSION_GLOBALS).fill(snapNull());
    this.globalsUsed = 0;
  }

  /** Read a session global; for hosts inspecting or restoring session state. */
  getGlobal(index: number): SnapValue {
    if (index < 0 || index >= MAX_SESSION_GLOBALS) {
      throw new Error(`Invalid global slot ${index}`);
    }
    return this.globals[index]!;
  }

  /**
   * Restore session globals, as when re-initializing a VM from an accepted
   * checkpoint's session state root (§6.2).
   */
  setGlobals(values: readonly SnapValue[]): void {
    if (values.length > MAX_SESSION_GLOBALS) {
      throw new Error(
        `Too many session globals: ${values.length} > ${MAX_SESSION_GLOBALS}`,
      );
    }
    this.resetGlobals();
    for (let i = 0; i < values.length; i++) this.globals[i] = values[i]!;
    this.globalsUsed = values.length;
  }

  /**
   * Canonical byte image of the session globals, as hashed into the session
   * state root (§6.5).
   */
  globalsImage(): Uint8Array {
    return serializeGlobals(this.globals, this.globalsUsed);
  }

  private async callFunction(funcIndex: number, args: SnapValue[]): Promise<void> {
    const func = this.module.functions[funcIndex];
    if (!func) throw new Error(`Invalid function index ${funcIndex}`);
    if (this.callStack.length >= this.config.maxCallDepth) throw new Error("Call stack overflow");
    const locals: SnapValue[] = new Array(func.arity + func.locals).fill(snapNull());
    for (let i = 0; i < Math.min(args.length, func.arity); i++) locals[i] = args[i]!;
    this.callStack.push({ funcIndex, ip: 0, locals, returnStackDepth: this.stack.length });
    await this.run();
  }

  private consume(n: number) { this.gas -= n; if (this.gas < 0) throw new Error("Gas exhausted"); }

  private push(v: SnapValue) { if (this.stack.length >= this.config.maxStackDepth) throw new Error("Stack overflow"); this.stack.push(v); }

  private pushF64(v: number) { this.push(snapF64(canonicalizeF64(v))); }

  private pushString(v: string) { this.push(snapString(assertStringSize(v))); }

  /**
   * Widen a numeric operand to f64 for the reference implementation.
   *
   * i64 values above 2^53 lose precision here, which is inherent to mixing the
   * two types and matches what any implementation converting i64 to f64 does.
   * Non-numeric operands are a type error rather than a silent zero — the
   * previous behavior coerced them to 0 and hid real bugs.
   */
  private asF64(v: SnapValue): number {
    if (v.type === "f64") return v.value;
    if (v.type === "i64") return this.f.convertI64(v.value);
    throw new Error(`Expected a number, got ${v.type}`);
  }

  /**
   * Ordered comparison for `lt`/`gt`/`le`/`ge`.
   *
   * Float comparisons go through the reference, which gives them IEEE 754
   * semantics: every ordered comparison involving NaN is false, including
   * `NaN <= NaN`. The previous three-way-compare helper returned 0 for any
   * NaN pair, which made `le` and `ge` report true — a comparison that would
   * disagree with every other implementation and silently steer a simulation
   * down the wrong branch.
   */
  private orderedCompare(op: "lt" | "gt" | "le" | "ge"): boolean {
    const b = this.pop();
    const a = this.pop();

    if (a.type === "i64" && b.type === "i64") {
      switch (op) {
        case "lt": return a.value < b.value;
        case "gt": return a.value > b.value;
        case "le": return a.value <= b.value;
        case "ge": return a.value >= b.value;
      }
    }

    if (
      (a.type === "i64" || a.type === "f64") &&
      (b.type === "i64" || b.type === "f64")
    ) {
      return this.f[op](this.asF64(a), this.asF64(b));
    }

    if (a.type === "string" && b.type === "string") {
      // Code-point order, which is the same as UTF-8 byte order and therefore
      // what an implementation comparing raw bytes would produce.
      const cmp = compareCodePoints(a.value, b.value);
      switch (op) {
        case "lt": return cmp < 0;
        case "gt": return cmp > 0;
        case "le": return cmp <= 0;
        case "ge": return cmp >= 0;
      }
    }

    throw new Error(`Cannot compare ${a.type} and ${b.type}`);
  }

  /**
   * Report a collection type error with the type actually received and the
   * instruction that raised it.
   *
   * "ARRAY_LEN on non-array" says nothing a reader can act on: not what the
   * value was, not where it came from. The type and location are what turn a
   * report into a diagnosis.
   */
  private typeError(op: string, expected: string, got: SnapValue): Error {
    const frame = this.callStack[this.callStack.length - 1];
    const where = frame
      ? ` in ${this.module.functions[frame.funcIndex]?.name ?? "?"} at ip=${frame.ip}`
      : "";
    return new Error(`${op} expects ${expected}, got ${got.type}${where}`);
  }

  private popString(op: string): string {
    const v = this.pop();
    if (v.type !== "string") throw new Error(`${op} requires a string, got ${v.type}`);
    return v.value;
  }

  private popI64Pair(op: string): [bigint, bigint] {
    const b = this.pop();
    const a = this.pop();
    if (a.type !== "i64" || b.type !== "i64") {
      throw new Error(`${op} requires i64 operands, got ${a.type} and ${b.type}`);
    }
    return [a.value, b.value];
  }

  /** String coercion used by `add` when either side is a string. */
  private concatOperand(v: SnapValue): string {
    if (v.type === "string") return v.value;
    if (v.type === "i64") return v.value.toString();
    if (v.type === "f64") return formatF64(v.value);
    if (v.type === "bool") return v.value ? "true" : "false";
    if (v.type === "null") return "null";
    return JSON.stringify(snapValueToJSON(v));
  }

  private pushArray(v: SnapValue[]) { if (v.length > MAX_COLLECTION_ELEMENTS) throw new Error(`Array exceeds max elements`); this.push(snapArray(v)); }

  private pushMap(v: Map<string, SnapValue>) { if (v.size > MAX_COLLECTION_ELEMENTS) throw new Error(`Map exceeds max elements`); this.push({ type: "map", value: v }); }

  private pop(): SnapValue {
    if (this.stack.length === 0) {
      const f = this.callStack[this.callStack.length - 1];
      const funcName = f ? this.module.functions[f.funcIndex]?.name : "?";
      const ip = f?.ip ?? -1;
      throw new Error(`Stack underflow in ${funcName} at ip=${ip}`);
    }
    return this.stack.pop()!;
  }

  private peek(): SnapValue { if (this.stack.length === 0) throw new Error("Stack underflow"); return this.stack[this.stack.length - 1]!; }

  private frame(): CallFrame { return this.callStack[this.callStack.length - 1]!; }

  private readU8(): number {
    const f = this.frame(); const code = this.module.functions[f.funcIndex]!.code;
    if (f.ip >= code.length) throw new Error("Unexpected end of bytecode");
    return code[f.ip++]!;
  }

  private readU16(): number {
    const f = this.frame(); const func = this.module.functions[f.funcIndex]!;
    const view = new DataView(func.code.buffer, func.code.byteOffset, func.code.byteLength);
    const v = view.getUint16(f.ip, true); f.ip += 2; return v;
  }

  private readU32(): number {
    const f = this.frame(); const func = this.module.functions[f.funcIndex]!;
    const view = new DataView(func.code.buffer, func.code.byteOffset, func.code.byteLength);
    const v = view.getUint32(f.ip, true); f.ip += 4; return v;
  }

  private readI32(): number {
    const f = this.frame(); const func = this.module.functions[f.funcIndex]!;
    const view = new DataView(func.code.buffer, func.code.byteOffset, func.code.byteLength);
    const v = view.getInt32(f.ip, true); f.ip += 4; return v;
  }

  private readI64(): bigint {
    const f = this.frame(); const func = this.module.functions[f.funcIndex]!;
    const view = new DataView(func.code.buffer, func.code.byteOffset, func.code.byteLength);
    const v = view.getBigInt64(f.ip, true); f.ip += 8; return v;
  }

  private readF64(): number {
    const f = this.frame(); const func = this.module.functions[f.funcIndex]!;
    const view = new DataView(func.code.buffer, func.code.byteOffset, func.code.byteLength);
    const v = view.getFloat64(f.ip, true); f.ip += 8; return v;
  }

  private getConst(idx: number): SnapValue {
    const c = this.module.constants[idx];
    if (!c) throw new Error(`Invalid constant index ${idx}`);
    return c.type === "string" ? snapString(new TextDecoder().decode(c.data)) : { type: "bytes", value: c.data };
  }

  private async run(): Promise<void> {
    while (this.callStack.length > 0) {
      // A `yield` returns control to the host without unwinding, so the
      // continuation survives for the next resume.
      if (this.suspended) return;
      const f = this.frame();
      const func = this.module.functions[f.funcIndex]!;
      if (f.ip >= func.code.length) { this.callStack.pop(); continue; }
      await this.step(this.readU8());
    }
  }

  private async step(op: number): Promise<void> {
    if (op === undefined || op === null) throw new Error("Unexpected end of bytecode");
    switch (op) {
      // Stack (gas: 1)
      case Op.NOP: this.consume(1); break;
      case Op.PUSH_NULL: this.consume(1); this.push(snapNull()); break;
      case Op.PUSH_TRUE: this.consume(1); this.push(snapBool(true)); break;
      case Op.PUSH_FALSE: this.consume(1); this.push(snapBool(false)); break;
      case Op.PUSH_I64: { this.consume(1); this.push(snapI64(this.readI64())); break; }
      case Op.PUSH_F64: { this.consume(1); this.pushF64(this.readF64()); break; }
      case Op.PUSH_STR: { this.consume(1); this.push(this.getConst(this.readU32())); break; }
      case Op.PUSH_BYTES: { this.consume(1); this.push(this.getConst(this.readU32())); break; }
      case Op.POP: this.consume(1); this.pop(); break;
      case Op.DUP: this.consume(1); this.push(this.peek()); break;
      case Op.SWAP: { this.consume(1); const a = this.pop(); const b = this.pop(); this.push(a); this.push(b); break; }

      // Arithmetic (gas: 1, except sqrt: 2)
      case Op.ADD: {
        this.consume(1); const b = this.pop(); const a = this.pop();
        if (a.type === "string" || b.type === "string") {
          this.pushString(this.concatOperand(a) + this.concatOperand(b));
        } else if (a.type === "i64" && b.type === "i64") {
          this.push(snapI64(addI64(a.value, b.value)));
        } else {
          this.pushF64(this.f.add(this.asF64(a), this.asF64(b)));
        }
        break;
      }
      case Op.SUB: {
        this.consume(1); const b = this.pop(); const a = this.pop();
        if (a.type === "i64" && b.type === "i64") this.push(snapI64(subI64(a.value, b.value)));
        else this.pushF64(this.f.sub(this.asF64(a), this.asF64(b)));
        break;
      }
      case Op.MUL: {
        this.consume(1); const b = this.pop(); const a = this.pop();
        if (a.type === "i64" && b.type === "i64") this.push(snapI64(mulI64(a.value, b.value)));
        else this.pushF64(this.f.mul(this.asF64(a), this.asF64(b)));
        break;
      }
      case Op.DIV: {
        this.consume(1); const b = this.pop(); const a = this.pop();
        if (a.type === "i64" && b.type === "i64") {
          this.push(snapI64(divI64(a.value, b.value)));
        } else {
          // Float division by zero yields ±∞ per IEEE 754; only the integer
          // form traps (§3.3).
          this.pushF64(this.f.div(this.asF64(a), this.asF64(b)));
        }
        break;
      }
      case Op.MOD: {
        this.consume(1); const b = this.pop(); const a = this.pop();
        if (a.type === "i64" && b.type === "i64") {
          this.push(snapI64(modI64(a.value, b.value)));
        } else {
          // IEEE remainder truncated toward zero: a - trunc(a/b) * b, each step
          // through the reference so the rounding is the reference's.
          const af = this.asF64(a);
          const bf = this.asF64(b);
          const q = this.f.div(af, bf);
          const truncated = this.f.convertI64(this.f.truncSatI64(q));
          this.pushF64(this.f.sub(af, this.f.mul(truncated, bf)));
        }
        break;
      }
      case Op.NEG: {
        this.consume(1); const a = this.pop();
        if (a.type === "i64") this.push(snapI64(negI64(a.value)));
        else if (a.type === "f64") this.pushF64(this.f.neg(a.value));
        else throw new Error(`Cannot negate ${a.type}`);
        break;
      }
      case Op.SHL: { this.consume(1); const [a, b] = this.popI64Pair("shl"); this.push(snapI64(shlI64(a, b))); break; }
      case Op.SHR: { this.consume(1); const [a, b] = this.popI64Pair("shr"); this.push(snapI64(shrI64(a, b))); break; }
      case Op.BAND: { this.consume(1); const [a, b] = this.popI64Pair("band"); this.push(snapI64(andI64(a, b))); break; }
      case Op.BOR: { this.consume(1); const [a, b] = this.popI64Pair("bor"); this.push(snapI64(orI64(a, b))); break; }
      case Op.BXOR: { this.consume(1); const [a, b] = this.popI64Pair("bxor"); this.push(snapI64(xorI64(a, b))); break; }

      case Op.ABS: {
        this.consume(1); const a = this.pop();
        if (a.type === "i64") this.push(snapI64(absI64(a.value)));
        else if (a.type === "f64") this.pushF64(this.f.abs(a.value));
        else throw new Error(`Cannot take abs of ${a.type}`);
        break;
      }
      case Op.SQRT: { this.consume(2); this.pushF64(this.f.sqrt(this.asF64(this.pop()))); break; }
      case Op.FLOOR: { this.consume(1); this.pushF64(this.f.floor(this.asF64(this.pop()))); break; }
      case Op.CEIL: { this.consume(1); this.pushF64(this.f.ceil(this.asF64(this.pop()))); break; }
      case Op.ROUND: { this.consume(1); this.pushF64(this.f.nearest(this.asF64(this.pop()))); break; }

      // Comparison (gas: 1)
      case Op.EQ: { this.consume(1); const b = this.pop(); const a = this.pop(); this.push(snapBool(snapValuesEqual(a, b))); break; }
      case Op.NEQ: { this.consume(1); const b = this.pop(); const a = this.pop(); this.push(snapBool(!snapValuesEqual(a, b))); break; }
      case Op.LT: { this.consume(1); this.push(snapBool(this.orderedCompare("lt"))); break; }
      case Op.GT: { this.consume(1); this.push(snapBool(this.orderedCompare("gt"))); break; }
      case Op.LE: { this.consume(1); this.push(snapBool(this.orderedCompare("le"))); break; }
      case Op.GE: { this.consume(1); this.push(snapBool(this.orderedCompare("ge"))); break; }
      case Op.NOT: { this.consume(1); this.push(snapBool(!isTruthy(this.pop()))); break; }
      case Op.AND: { this.consume(1); const b = this.pop(); const a = this.pop(); this.push(snapBool(isTruthy(a) && isTruthy(b))); break; }
      case Op.OR: { this.consume(1); const b = this.pop(); const a = this.pop(); this.push(snapBool(isTruthy(a) || isTruthy(b))); break; }

      // Control flow (gas: 1)
      case Op.JMP: { this.consume(1); const off = this.readI32(); this.frame().ip += off; break; }
      case Op.JMP_IF: { this.consume(1); const offset = this.readI32(); if (isTruthy(this.pop())) this.frame().ip += offset; break; }
      case Op.JMP_UNLESS: { this.consume(1); const offset = this.readI32(); if (!isTruthy(this.pop())) this.frame().ip += offset; break; }
      case Op.CALL: {
        this.consume(1); const funcIdx = this.readU32();
        const targetFunc = this.module.functions[funcIdx]; if (!targetFunc) throw new Error(`Invalid function ${funcIdx}`);
        const callArgs: SnapValue[] = []; for (let i = 0; i < targetFunc.arity; i++) callArgs.unshift(this.pop());
        await this.callFunction(funcIdx, callArgs); break;
      }
      case Op.RET: {
        this.consume(1); const f = this.callStack.pop(); if (!f) throw new Error("Return outside function");
        const retVal = this.stack.length > f.returnStackDepth ? this.pop() : snapNull();
        this.stack.length = f.returnStackDepth; this.push(retVal); break;
      }
      case Op.TRAP: { this.consume(1); throw new Error("Trap"); }
      case Op.YIELD: {
        this.consume(1);
        // Validation rejects `yield` in finite bytecode (§3.5 rule 8), so this
        // only fires for a programmatically constructed module.
        if (this.module.executionMode !== "continuous") {
          throw new Error("yield requires execution_mode \"continuous\"");
        }
        // Suspension preserves the whole continuation — program counter,
        // operand stack, call stack, locals, globals, heap. The frame's `ip`
        // already points past this instruction, so resuming continues at the
        // next one (§6.2).
        this.suspended = true;
        break;
      }

      // Variables (gas: 1)
      case Op.LOAD: { this.consume(1); const idx = this.readU16(); const f = this.frame(); if (idx >= f.locals.length) throw new Error(`Invalid local ${idx}`); this.push(f.locals[idx]!); break; }
      case Op.STORE: { this.consume(1); const idx = this.readU16(); const f = this.frame(); if (idx >= f.locals.length) throw new Error(`Invalid local ${idx}`); f.locals[idx] = this.pop(); break; }
      case Op.GLOAD: {
        this.consume(1); const idx = this.readU16();
        if (idx >= MAX_SESSION_GLOBALS) throw new Error(`Invalid global slot ${idx}`);
        // Reading an untouched slot yields null rather than trapping, so a
        // program can test whether it has initialized a global yet.
        this.push(this.globals[idx]!);
        break;
      }
      case Op.GSTORE: {
        this.consume(1); const idx = this.readU16();
        if (idx >= MAX_SESSION_GLOBALS) throw new Error(`Invalid global slot ${idx}`);
        this.globals[idx] = this.pop();
        if (idx >= this.globalsUsed) this.globalsUsed = idx + 1;
        break;
      }

      // Collections (gas: 2)
      case Op.ARRAY_NEW: { this.consume(2); const count = this.readU16(); const items: SnapValue[] = []; for (let i = 0; i < count; i++) items.unshift(this.pop()); this.pushArray(items); break; }
      case Op.ARRAY_GET: {
        this.consume(2); const idx = this.pop(); const arr = this.pop();
        const i = idx.type === "i64" ? Number(idx.value) : idx.type === "f64" ? idx.value : -1;
        // `bytes` indexes as an array of u8. Without this, every value the VM
        // produces as bytes — `session.seed`, `crypto.sha256`, cast hashes — is
        // write-only from a program's point of view, which would make §6.7's
        // deterministic randomness unusable for the procedural generation it is
        // specified to serve.
        if (arr.type === "bytes") {
          this.push(i >= 0 && i < arr.value.length ? snapI64(BigInt(arr.value[i]!)) : snapNull());
          break;
        }
        if (arr.type !== "array") throw this.typeError("array_get", "an array or bytes", arr);
        this.push(i >= 0 && i < arr.value.length ? arr.value[i]! : snapNull());
        break;
      }
      case Op.ARRAY_LEN: {
        this.consume(2); const arr = this.pop();
        if (arr.type === "bytes") { this.push(snapI64(BigInt(arr.value.length))); break; }
        if (arr.type !== "array") throw this.typeError("array_len", "an array or bytes", arr);
        this.push(snapI64(BigInt(arr.value.length)));
        break;
      }
      case Op.ARRAY_PUSH: { this.consume(2); const val = this.pop(); const arr = this.pop(); if (arr.type !== "array") throw this.typeError("array_push", "an array", arr); this.pushArray([...arr.value, val]); break; }
      case Op.ARRAY_SLICE: {
        this.consume(2); const end = this.pop(); const start = this.pop(); const arr = this.pop();
        const from = start.type === "i64" ? Number(start.value) : 0;
        // Slicing bytes yields bytes, not an array of numbers: the result is
        // still a byte string and should stay usable as one.
        if (arr.type === "bytes") {
          const to = end.type === "i64" ? Number(end.value) : arr.value.length;
          this.push({ type: "bytes", value: arr.value.slice(from, to) });
          break;
        }
        if (arr.type !== "array") throw this.typeError("array_slice", "an array or bytes", arr);
        this.pushArray(arr.value.slice(from, end.type === "i64" ? Number(end.value) : arr.value.length));
        break;
      }
      case Op.MAP_NEW: { this.consume(2); const count = this.readU16(); const entries: Array<[string, SnapValue]> = []; for (let i = 0; i < count; i++) { const val = this.pop(); const key = this.pop(); if (key.type !== "string") throw this.typeError("map key", "a string", key); entries.unshift([key.value, val]); } this.pushMap(new Map(entries)); break; }
      case Op.MAP_GET: { this.consume(2); const key = this.pop(); const m = this.pop(); if (m.type !== "map") throw this.typeError("map_get", "a map", m); if (key.type !== "string") throw this.typeError("map key", "a string", key); this.push(m.value.get(key.value) ?? snapNull()); break; }
      case Op.MAP_SET: { this.consume(2); const val = this.pop(); const key = this.pop(); const m = this.pop(); if (m.type !== "map") throw this.typeError("map_set", "a map", m); if (key.type !== "string") throw this.typeError("map key", "a string", key); const nm = new Map(m.value); nm.set(key.value, val); this.pushMap(nm); break; }
      case Op.MAP_HAS: { this.consume(2); const key = this.pop(); const m = this.pop(); if (m.type !== "map") throw this.typeError("map_has", "a map", m); if (key.type !== "string") throw this.typeError("map key", "a string", key); this.push(snapBool(m.value.has(key.value))); break; }
      case Op.MAP_KEYS: { this.consume(2); const m = this.pop(); if (m.type !== "map") throw this.typeError("map_keys", "a map", m); this.pushArray(Array.from(m.value.keys()).map(snapString)); break; }
      /**
       * `x[i]` for any receiver (§5.2).
       *
       * Dispatching on the receiver rather than on the shape of the index
       * expression is what removes a footgun: the compiler previously had to
       * guess from syntax, giving `ARRAY_GET` to literal indices and `MAP_GET`
       * to everything else, so `arr[i]` for a computed `i` compiled cleanly and
       * then trapped at runtime. Dispatch happens where the type is actually
       * known.
       */
      case Op.INDEX: {
        this.consume(2);
        const key = this.pop();
        const receiver = this.pop();

        if (receiver.type === "map") {
          if (key.type !== "string") {
            throw new Error(`Map index must be a string, got ${key.type}`);
          }
          this.push(receiver.value.get(key.value) ?? snapNull());
          break;
        }

        if (receiver.type === "array" || receiver.type === "bytes") {
          if (key.type !== "i64" && key.type !== "f64") {
            throw new Error(
              `${receiver.type} index must be a number, got ${key.type}`,
            );
          }
          const i = key.type === "i64" ? Number(key.value) : key.value;
          if (i < 0 || i >= receiver.value.length || !Number.isInteger(i)) {
            this.push(snapNull());
            break;
          }
          this.push(
            receiver.type === "bytes"
              ? snapI64(BigInt(receiver.value[i]!))
              : receiver.value[i]!,
          );
          break;
        }

        throw new Error(`Cannot index ${receiver.type}`);
      }
      case Op.MAP_DEL: { this.consume(2); const key = this.pop(); const m = this.pop(); if (m.type !== "map") throw this.typeError("map_del", "a map", m); if (key.type !== "string") throw this.typeError("map key", "a string", key); const nm = new Map(m.value); nm.delete(key.value); this.pushMap(nm); break; }

      // Type conversion (gas: 1)
      case Op.TO_I64: {
        this.consume(1); const v = this.pop();
        if (v.type === "i64") this.push(v);
        // Saturating truncation toward zero; NaN maps to 0. An unsaturated
        // conversion would have to decide what 1e300 becomes, and BigInt would
        // happily produce a 300-digit integer no i64 can hold.
        else if (v.type === "f64") this.push(snapI64(this.f.truncSatI64(v.value)));
        else if (v.type === "string") this.push(snapI64(parseI64(v.value)));
        else if (v.type === "bool") this.push(snapI64(v.value ? 1n : 0n));
        else this.push(snapI64(0n));
        break;
      }
      case Op.TO_F64: {
        this.consume(1); const v = this.pop();
        if (v.type === "f64") this.push(v);
        else if (v.type === "i64") this.pushF64(this.f.convertI64(v.value));
        else if (v.type === "string") this.pushF64(parseF64(v.value));
        else if (v.type === "bool") this.pushF64(v.value ? 1 : 0);
        else this.pushF64(0);
        break;
      }
      case Op.TO_STR: {
        this.consume(1); const v = this.pop();
        if (v.type === "string") this.push(v);
        else this.pushString(this.concatOperand(v));
        break;
      }
      case Op.TO_BOOL: { this.consume(1); this.push(snapBool(isTruthy(this.pop()))); break; }
      case Op.TYPEOF: { this.consume(1); this.push(snapString(this.pop().type)); break; }
      // Round to f32 precision without leaving the f64 stack type (§3.3).
      case Op.TO_F32: { this.consume(1); this.pushF64(this.f.roundF32(this.asF64(this.pop()))); break; }

      // String operations (gas: 2)
      // Lengths and offsets are in Unicode code points, not UTF-16 code units,
      // so an emoji counts as one character and a slice cannot split a
      // surrogate pair into invalid UTF-8 (§3.2).
      case Op.STR_LEN: { this.consume(2); const s = this.popString("str_len"); this.push(snapI64(BigInt(codePointLength(s)))); break; }
      case Op.STR_SLICE: {
        this.consume(2); const end = this.pop(); const start = this.pop(); const s = this.popString("str_slice");
        const from = start.type === "i64" ? Number(start.value) : 0;
        const to = end.type === "i64" ? Number(end.value) : codePointLength(s);
        this.pushString(sliceCodePoints(s, from, to));
        break;
      }
      case Op.STR_FIND: { this.consume(2); const needle = this.popString("str_find"); const h = this.popString("str_find"); this.push(snapI64(BigInt(findCodePoint(h, needle)))); break; }
      case Op.STR_UPPER: { this.consume(2); this.pushString(toUpper(this.popString("str_upper"))); break; }
      case Op.STR_LOWER: { this.consume(2); this.pushString(toLower(this.popString("str_lower"))); break; }
      case Op.STR_SPLIT: { this.consume(2); const d = this.popString("str_split"); const s = this.popString("str_split"); this.pushArray(s.split(d).map(snapString)); break; }
      case Op.STR_JOIN: { this.consume(2); const d = this.popString("str_join"); const arr = this.pop(); if (arr.type !== "array") throw new Error("str_join requires an array"); this.pushString(arr.value.map((v) => this.concatOperand(v)).join(d)); break; }
      case Op.STR_TRIM: { this.consume(2); this.pushString(trim(this.popString("str_trim"))); break; }

      // ─── Typed heap (§3.6) ───────────────────────────
      case Op.HEAP_ALLOC: {
        const typeCode = this.readU8();
        const count = this.readU32();
        const width = HEAP_TYPE_WIDTH[typeCode];
        if (width === undefined) throw new Error(`Unknown heap type ${typeCode}`);
        // 100 base plus 1 gas per 64 bytes, charged before the allocation so a
        // request too large to satisfy still costs its metering.
        this.consume(100 + Math.ceil((count * width) / 64));
        this.push(snapHeapRef(this.heap().alloc(typeCode, count)));
        break;
      }
      case Op.HEAP_FREE: {
        this.consume(50);
        const ref = this.popHeapRef();
        // Only a reference to the start of an allocation owns it. Freeing
        // through a derived reference would release memory the holder does not
        // own, and there is no sensible interpretation of "free the middle".
        if (ref.offset !== 0) {
          throw new Error("Cannot free a derived heap reference");
        }
        this.heap().free(ref.handle);
        break;
      }

      /**
       * Derive a reference at a runtime byte offset.
       *
       * Typed loads and stores carry only an immediate offset, which makes
       * static field access a single instruction (§3.3) but leaves no way to
       * reach `enemies[i]` for a runtime `i`. This closes that gap without
       * taxing the static path: the derived reference is a value, so it costs
       * no allocation and cannot exhaust the live-allocation budget. Bounds are
       * still checked at every access, against the underlying allocation.
       */
      case Op.HEAP_OFFSET: {
        this.consume(1);
        const delta = this.pop();
        const ref = this.popHeapRef();
        if (delta.type !== "i64") {
          throw new Error(`heap_offset requires an i64 offset, got ${delta.type}`);
        }
        const offset = ref.offset + Number(delta.value);
        if (!Number.isSafeInteger(offset) || offset < 0) {
          throw new Error(`Invalid derived heap offset ${offset}`);
        }
        this.push(snapHeapRef(ref.handle, offset));
        break;
      }

      case Op.LOAD_I8: { this.consume(1); const o = this.readU32(); const r = this.popHeapRef(); this.push(snapI64(this.heap().loadI8(r.handle, r.offset + o))); break; }
      case Op.LOAD_I16: { this.consume(1); const o = this.readU32(); const r = this.popHeapRef(); this.push(snapI64(this.heap().loadI16(r.handle, r.offset + o))); break; }
      case Op.LOAD_I32: { this.consume(1); const o = this.readU32(); const r = this.popHeapRef(); this.push(snapI64(this.heap().loadI32(r.handle, r.offset + o))); break; }
      case Op.LOAD_I64: { this.consume(1); const o = this.readU32(); const r = this.popHeapRef(); this.push(snapI64(this.heap().loadI64(r.handle, r.offset + o))); break; }
      case Op.LOAD_U8: { this.consume(1); const o = this.readU32(); const r = this.popHeapRef(); this.push(snapI64(this.heap().loadU8(r.handle, r.offset + o))); break; }
      case Op.LOAD_U16: { this.consume(1); const o = this.readU32(); const r = this.popHeapRef(); this.push(snapI64(this.heap().loadU16(r.handle, r.offset + o))); break; }
      case Op.LOAD_U32: { this.consume(1); const o = this.readU32(); const r = this.popHeapRef(); this.push(snapI64(this.heap().loadU32(r.handle, r.offset + o))); break; }
      case Op.LOAD_U64: { this.consume(1); const o = this.readU32(); const r = this.popHeapRef(); this.push(snapI64(this.heap().loadU64(r.handle, r.offset + o))); break; }
      case Op.LOAD_F32: { this.consume(1); const o = this.readU32(); const r = this.popHeapRef(); this.pushF64(this.heap().loadF32(r.handle, r.offset + o)); break; }
      case Op.LOAD_F64: { this.consume(1); const o = this.readU32(); const r = this.popHeapRef(); this.pushF64(this.heap().loadF64(r.handle, r.offset + o)); break; }

      case Op.STORE_I8: { this.consume(1); const o = this.readU32(); const [r, v] = this.popStoreInt(); this.heap().storeI8(r.handle, r.offset + o, v); break; }
      case Op.STORE_I16: { this.consume(1); const o = this.readU32(); const [r, v] = this.popStoreInt(); this.heap().storeI16(r.handle, r.offset + o, v); break; }
      case Op.STORE_I32: { this.consume(1); const o = this.readU32(); const [r, v] = this.popStoreInt(); this.heap().storeI32(r.handle, r.offset + o, v); break; }
      case Op.STORE_I64: { this.consume(1); const o = this.readU32(); const [r, v] = this.popStoreInt(); this.heap().storeI64(r.handle, r.offset + o, v); break; }
      case Op.STORE_U8: { this.consume(1); const o = this.readU32(); const [r, v] = this.popStoreInt(); this.heap().storeU8(r.handle, r.offset + o, v); break; }
      case Op.STORE_U16: { this.consume(1); const o = this.readU32(); const [r, v] = this.popStoreInt(); this.heap().storeU16(r.handle, r.offset + o, v); break; }
      case Op.STORE_U32: { this.consume(1); const o = this.readU32(); const [r, v] = this.popStoreInt(); this.heap().storeU32(r.handle, r.offset + o, v); break; }
      case Op.STORE_U64: { this.consume(1); const o = this.readU32(); const [r, v] = this.popStoreInt(); this.heap().storeU64(r.handle, r.offset + o, v); break; }
      case Op.STORE_F32: {
        this.consume(1); const o = this.readU32(); const [r, v] = this.popStoreFloat();
        // Round through the reference, then store the f32 bit pattern. The
        // arithmetic that produced `v` was f64; this is the single narrowing
        // step, and implementations may not fuse it with that arithmetic (§3.3).
        this.heap().storeF32(r.handle, r.offset + o, this.f.roundF32(v));
        break;
      }
      case Op.STORE_F64: { this.consume(1); const o = this.readU32(); const [r, v] = this.popStoreFloat(); this.heap().storeF64(r.handle, r.offset + o, v); break; }

      // `heap_len` reports the underlying allocation's element count, not the
      // remainder past a derived offset: the allocation is the object, and a
      // derived reference is a view into it.
      case Op.HEAP_LEN: { this.consume(1); this.push(snapI64(BigInt(this.heap().lengthOf(this.popHeapRef().handle)))); break; }
      case Op.HEAP_USED: { this.consume(1); this.push(snapI64(BigInt(this.heap().used()))); break; }

      // Syscall
      case Op.SYSCALL: {
        const idx = this.readU16();
        const gasCost = SYSCALL_GAS[idx] ?? 1000;
        this.consume(gasCost);

        this.assertSyscallAllowed(idx);

        // ui.render — at most once
        if (idx === SYSCALL.UI_RENDER) {
          if (this.renderCalled) throw new Error("ui.render called more than once");
          this.renderCalled = true;
        }
        // HTTP limit
        if (idx === SYSCALL.HTTP_GET || idx === SYSCALL.HTTP_POST) {
          this.httpCallCount++;
          if (this.httpCallCount > 5) throw new Error("Max HTTP syscalls exceeded (5)");
        }

        const arity = SYSCALL_ARITY[idx] ?? 0;
        const args: SnapValue[] = [];
        for (let i = 0; i < arity; i++) args.unshift(this.pop());
        // Deprecated follow aliases carry only the target; normalize them to
        // the canonical link argument shape before recording or host handling.
        if (idx === SYSCALL.EMIT_FOLLOW || idx === SYSCALL.EMIT_UNFOLLOW) {
          args.push(snapString("follow"));
        }

        // Session control is handled by the VM itself: it depends on session
        // state the host does not own, and `session.seed` must be derived
        // identically everywhere (§6.7).
        const sessionResult = this.handleSessionSyscall(idx, args);
        if (sessionResult !== null) {
          this.push(sessionResult);
          break;
        }

        // Retained-scene deltas are recorded for the host. They are still
        // passed to the syscall handler so a host can react immediately, but
        // the ordered log is what a renderer folds into its scene (§4.3).
        this.recordSceneOp(idx, args);

        // Track state writes in the output log, and make them visible to later
        // reads in the same checkpoint via the overlay (§4.2).
        if (idx === SYSCALL.STATE_SET && args.length >= 2 && args[0]?.type === "string") {
          this.userStateWrites.push({ key: args[0].value, value: encodeStateValue(args[1]!) });
          this.overlay.user.set(args[0].value, args[1]!);
        }
        if (idx === SYSCALL.STATE_DEL && args.length >= 1 && args[0]?.type === "string") {
          this.overlay.user.set(args[0].value, snapNull());
        }
        if (idx === SYSCALL.SHARED_SET && args.length >= 2 && args[0]?.type === "string") {
          this.sharedStateWrites.push({ key: args[0].value, value: encodeStateValue(args[1]!) });
          this.overlay.shared.set(args[0].value, args[1]!);
        }
        if (idx === SYSCALL.SHARED_DEL && args.length >= 1 && args[0]?.type === "string") {
          this.overlay.shared.set(args[0].value, snapNull());
        }

        // Reads consult the overlay first, so a program observes its own
        // uncommitted writes.
        if (idx === SYSCALL.STATE_GET && args[0]?.type === "string") {
          const pending = this.overlay.user.get(args[0].value);
          if (pending !== undefined) { this.push(pending); break; }
        }
        if (idx === SYSCALL.SHARED_GET && args[0]?.type === "string") {
          const pending = this.overlay.shared.get(args[0].value);
          if (pending !== undefined) { this.push(pending); break; }
        }

        // Track message emissions in the output log
        const emitType = EMIT_SYSCALLS[idx];
        if (emitType) {
          if (emitType === "link" || emitType === "unlink") {
            // A link is (target_fid: i64, link_type: string). Validate the
            // protocol shape in the VM so replay cannot accept an abstract
            // message the host encoder or node must later reject.
            const syscallName = SYSCALL_NAME[idx] ?? emitType;
            if (args[0]?.type !== "i64" || args[0].value <= 0n) {
              throw new Error(
                `${syscallName} target_fid must be a positive i64, got ${args[0]?.type ?? "nothing"}`,
              );
            }
            const linkType = requireString(args[1], `${syscallName} link_type`);
            if (!isValidLinkType(linkType)) {
              throw new Error(
                `${syscallName} link_type must be 1-${MAX_LINK_TYPE_BYTES} UTF-8 bytes`,
              );
            }
          }
          this.emittedMessages.push({ type: emitType, args: [...args] });
        }

        // Call external handler (for reads, ui.render, etc.)
        const result = await this.config.syscallHandler(idx, args);

        // Capture rendered UI
        if (idx === SYSCALL.UI_RENDER && args.length > 0) {
          this.renderedUi = snapValueToJSON(args[0]!);
        }

        this.push(result);
        break;
      }

      default:
        throw new Error(`Unknown opcode 0x${(op ?? 0).toString(16)}`);
    }
  }
}
