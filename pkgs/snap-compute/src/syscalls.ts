export const SYSCALL = {
  // Protocol state reads
  SELF_FID: 0x0000,
  GET_USER_DATA: 0x0001,
  GET_CAST: 0x0002,
  GET_CASTS_BY_FID: 0x0003,
  GET_FOLLOWERS: 0x0004,
  GET_FOLLOWING: 0x0005,
  GET_REACTIONS: 0x0006,
  IS_FOLLOWING: 0x0007,
  FARCASTER_TIMESTAMP: 0x0008,
  GET_CHANNEL: 0x0009,
  GET_VERIFICATIONS: 0x000a,

  // Local state
  STATE_GET: 0x0100,
  STATE_SET: 0x0101,
  STATE_DEL: 0x0102,
  STATE_KEYS: 0x0103,

  // UI output
  UI_RENDER: 0x0200,
  UI_EFFECT: 0x0201,
  UI_SCENE: 0x0202,
  UI_CREATE: 0x0203,
  UI_UPDATE: 0x0204,
  UI_DESTROY: 0x0205,

  // Composability
  SNAP_CALL: 0x0300,
  SNAP_EXISTS: 0x0301,

  // Crypto
  CRYPTO_SHA256: 0x0400,
  CRYPTO_KECCAK256: 0x0401,
  CRYPTO_VERIFY_ED25519: 0x0402,

  // HTTP
  HTTP_GET: 0x0500,
  HTTP_POST: 0x0501,

  // Message emission
  EMIT_CAST: 0x0310,
  EMIT_REACT: 0x0311,
  EMIT_UNREACT: 0x0312,
  // Deprecated aliases retained for draft bytecode. A follow is a link with
  // type "follow"; the compiler lowers @emit_follow/@emit_unfollow directly
  // to EMIT_LINK/EMIT_UNLINK and never emits these numbers. The VM accepts
  // them and normalizes to the same link/unlink message. Never reuse them.
  EMIT_FOLLOW: 0x0313,
  EMIT_UNFOLLOW: 0x0314,
  EMIT_USER_DATA: 0x0315,
  // The link primitives. These carry an explicit link type, so a snap can
  // mint any LinkAdd / LinkRemove its type-scoped capability authorizes:
  // `link:follow`, `link:attest`, and so on. There is no unscoped `link`.
  EMIT_LINK: 0x0316,
  EMIT_UNLINK: 0x0317,

  // Shared state
  SHARED_GET: 0x0600,
  SHARED_SET: 0x0601,
  SHARED_DEL: 0x0602,
  SHARED_KEYS: 0x0603,
  SHARED_GET_BY_FID: 0x0604,
  SHARED_GET_ALL: 0x0605,
  SHARED_COUNT: 0x0606,

  // Session control (§4.8) — continuous mode only
  SESSION_ID: 0x0700,
  SESSION_TICK: 0x0701,
  SESSION_SEED: 0x0702,
  SESSION_COMMIT: 0x0703,
  SESSION_END: 0x0704,
} as const;

/**
 * Where each syscall is legal.
 *
 * The spec scatters these constraints across §4.3, §4.4, §4.5, and §4.8, and
 * every one of them is a trap condition rather than a suggestion. Collecting
 * them in one table means a syscall cannot be added to the VM without a
 * decision about its mode, and means the finite and continuous rules cannot
 * drift apart as the interpreter grows.
 *
 *   - `finite`     — legal in a finite execution
 *   - `init`       — legal in a continuous session's `init`
 *   - `tick`       — legal inside a continuous tick
 */
export interface SyscallScope {
  finite: boolean;
  init: boolean;
  tick: boolean;
}

const ANYWHERE: SyscallScope = { finite: true, init: true, tick: true };
const FINITE_ONLY: SyscallScope = { finite: true, init: false, tick: false };
const CONTINUOUS_ONLY: SyscallScope = { finite: false, init: true, tick: true };
/** Unbounded fetch latency makes per-tick gas accounting meaningless (§4.4). */
const NOT_IN_TICK: SyscallScope = { finite: true, init: true, tick: false };

export const SYSCALL_SCOPE: Record<number, SyscallScope> = {
  // Protocol reads are available everywhere; in continuous mode they resolve
  // against the checkpoint's base state snapshot (§4.1).
  [SYSCALL.SELF_FID]: ANYWHERE,
  [SYSCALL.GET_USER_DATA]: ANYWHERE,
  [SYSCALL.GET_CAST]: ANYWHERE,
  [SYSCALL.GET_CASTS_BY_FID]: ANYWHERE,
  [SYSCALL.GET_FOLLOWERS]: ANYWHERE,
  [SYSCALL.GET_FOLLOWING]: ANYWHERE,
  [SYSCALL.GET_REACTIONS]: ANYWHERE,
  [SYSCALL.IS_FOLLOWING]: ANYWHERE,
  [SYSCALL.FARCASTER_TIMESTAMP]: ANYWHERE,
  [SYSCALL.GET_CHANNEL]: ANYWHERE,
  [SYSCALL.GET_VERIFICATIONS]: ANYWHERE,

  [SYSCALL.STATE_GET]: ANYWHERE,
  [SYSCALL.STATE_SET]: ANYWHERE,
  [SYSCALL.STATE_DEL]: ANYWHERE,
  [SYSCALL.STATE_KEYS]: ANYWHERE,

  // Finite executions produce a whole UI tree; continuous sessions keep a
  // retained scene and emit deltas (§4.3).
  [SYSCALL.UI_RENDER]: FINITE_ONLY,
  [SYSCALL.UI_EFFECT]: ANYWHERE,
  // §4.3 describes `ui.scene` as "Called from init", but that reads as
  // descriptive rather than normative: replacing the scene mid-session is what
  // a level transition does, the host handles it by clearing and rebuilding,
  // and scene state is outside the verified surface so nothing in consensus
  // depends on when it happens. Permitted throughout a continuous session.
  [SYSCALL.UI_SCENE]: CONTINUOUS_ONLY,
  [SYSCALL.UI_CREATE]: CONTINUOUS_ONLY,
  [SYSCALL.UI_UPDATE]: CONTINUOUS_ONLY,
  [SYSCALL.UI_DESTROY]: CONTINUOUS_ONLY,

  // Cross-snap calls are permitted in finite mode and in `init`, never in a
  // tick (§4.4).
  [SYSCALL.SNAP_CALL]: NOT_IN_TICK,
  [SYSCALL.SNAP_EXISTS]: NOT_IN_TICK,

  [SYSCALL.CRYPTO_SHA256]: ANYWHERE,
  [SYSCALL.CRYPTO_KECCAK256]: ANYWHERE,
  [SYSCALL.CRYPTO_VERIFY_ED25519]: ANYWHERE,

  // HTTP traps inside a tick; a continuous snap may fetch during `init` only
  // (§4.5).
  [SYSCALL.HTTP_GET]: NOT_IN_TICK,
  [SYSCALL.HTTP_POST]: NOT_IN_TICK,

  [SYSCALL.EMIT_CAST]: ANYWHERE,
  [SYSCALL.EMIT_REACT]: ANYWHERE,
  [SYSCALL.EMIT_UNREACT]: ANYWHERE,
  [SYSCALL.EMIT_FOLLOW]: ANYWHERE,
  [SYSCALL.EMIT_UNFOLLOW]: ANYWHERE,
  [SYSCALL.EMIT_USER_DATA]: ANYWHERE,
  [SYSCALL.EMIT_LINK]: ANYWHERE,
  [SYSCALL.EMIT_UNLINK]: ANYWHERE,

  [SYSCALL.SHARED_GET]: ANYWHERE,
  [SYSCALL.SHARED_SET]: ANYWHERE,
  [SYSCALL.SHARED_DEL]: ANYWHERE,
  [SYSCALL.SHARED_KEYS]: ANYWHERE,
  [SYSCALL.SHARED_GET_BY_FID]: ANYWHERE,
  [SYSCALL.SHARED_GET_ALL]: ANYWHERE,
  [SYSCALL.SHARED_COUNT]: ANYWHERE,

  // Session control is continuous-only; these trap in finite mode (§4.8).
  [SYSCALL.SESSION_ID]: CONTINUOUS_ONLY,
  [SYSCALL.SESSION_TICK]: CONTINUOUS_ONLY,
  [SYSCALL.SESSION_SEED]: CONTINUOUS_ONLY,
  [SYSCALL.SESSION_COMMIT]: CONTINUOUS_ONLY,
  [SYSCALL.SESSION_END]: CONTINUOUS_ONLY,
};

/** Human-readable names, for trap messages and diagnostics. */
export const SYSCALL_NAME: Record<number, string> = {};
for (const [name, index] of Object.entries(SYSCALL)) {
  SYSCALL_NAME[index] = name.toLowerCase();
}

export const SYSCALL_GAS: Record<number, number> = {
  [SYSCALL.SELF_FID]: 100,
  [SYSCALL.GET_USER_DATA]: 500,
  [SYSCALL.GET_CAST]: 1000,
  [SYSCALL.GET_CASTS_BY_FID]: 2000,
  [SYSCALL.GET_FOLLOWERS]: 2000,
  [SYSCALL.GET_FOLLOWING]: 2000,
  [SYSCALL.GET_REACTIONS]: 1000,
  [SYSCALL.IS_FOLLOWING]: 500,
  [SYSCALL.FARCASTER_TIMESTAMP]: 100,
  [SYSCALL.GET_CHANNEL]: 500,
  [SYSCALL.GET_VERIFICATIONS]: 1000,
  [SYSCALL.STATE_GET]: 100,
  [SYSCALL.STATE_SET]: 200,
  [SYSCALL.STATE_DEL]: 200,
  [SYSCALL.STATE_KEYS]: 500,
  [SYSCALL.UI_RENDER]: 1000,
  [SYSCALL.UI_EFFECT]: 100,
  [SYSCALL.UI_SCENE]: 1000,
  [SYSCALL.UI_CREATE]: 200,
  [SYSCALL.UI_UPDATE]: 50,
  [SYSCALL.UI_DESTROY]: 50,
  [SYSCALL.SNAP_CALL]: 5000,
  [SYSCALL.SNAP_EXISTS]: 500,
  [SYSCALL.CRYPTO_SHA256]: 500,
  [SYSCALL.CRYPTO_KECCAK256]: 500,
  [SYSCALL.CRYPTO_VERIFY_ED25519]: 2000,
  [SYSCALL.HTTP_GET]: 10000,
  [SYSCALL.HTTP_POST]: 10000,
  [SYSCALL.EMIT_CAST]: 2000,
  [SYSCALL.EMIT_REACT]: 1000,
  [SYSCALL.EMIT_UNREACT]: 1000,
  [SYSCALL.EMIT_FOLLOW]: 1000,
  [SYSCALL.EMIT_UNFOLLOW]: 1000,
  [SYSCALL.EMIT_USER_DATA]: 1000,
  [SYSCALL.EMIT_LINK]: 1000,
  [SYSCALL.EMIT_UNLINK]: 1000,
  [SYSCALL.SHARED_GET]: 500,
  [SYSCALL.SHARED_SET]: 1000,
  [SYSCALL.SHARED_DEL]: 1000,
  [SYSCALL.SHARED_KEYS]: 1000,
  [SYSCALL.SHARED_GET_BY_FID]: 500,
  [SYSCALL.SHARED_GET_ALL]: 2000,
  [SYSCALL.SHARED_COUNT]: 500,
  [SYSCALL.SESSION_ID]: 100,
  [SYSCALL.SESSION_TICK]: 50,
  [SYSCALL.SESSION_SEED]: 500,
  [SYSCALL.SESSION_COMMIT]: 500,
  [SYSCALL.SESSION_END]: 100,
};

export const SYSCALL_ARITY: Record<number, number> = {
  [SYSCALL.SELF_FID]: 0,
  [SYSCALL.GET_USER_DATA]: 2,
  [SYSCALL.GET_CAST]: 2,
  [SYSCALL.GET_CASTS_BY_FID]: 2,
  [SYSCALL.GET_FOLLOWERS]: 2,
  [SYSCALL.GET_FOLLOWING]: 2,
  [SYSCALL.GET_REACTIONS]: 2,
  [SYSCALL.IS_FOLLOWING]: 2,
  [SYSCALL.FARCASTER_TIMESTAMP]: 0,
  [SYSCALL.GET_CHANNEL]: 1,
  [SYSCALL.GET_VERIFICATIONS]: 1,
  [SYSCALL.STATE_GET]: 1,
  [SYSCALL.STATE_SET]: 2,
  [SYSCALL.STATE_DEL]: 1,
  [SYSCALL.STATE_KEYS]: 0,
  [SYSCALL.UI_RENDER]: 1,
  [SYSCALL.UI_EFFECT]: 1,
  [SYSCALL.UI_SCENE]: 1,
  [SYSCALL.UI_CREATE]: 3,
  [SYSCALL.UI_UPDATE]: 2,
  [SYSCALL.UI_DESTROY]: 1,
  [SYSCALL.SNAP_CALL]: 3,
  [SYSCALL.SNAP_EXISTS]: 1,
  [SYSCALL.CRYPTO_SHA256]: 1,
  [SYSCALL.CRYPTO_KECCAK256]: 1,
  [SYSCALL.CRYPTO_VERIFY_ED25519]: 3,
  [SYSCALL.HTTP_GET]: 2,
  [SYSCALL.HTTP_POST]: 3,
  [SYSCALL.EMIT_CAST]: 4,
  [SYSCALL.EMIT_REACT]: 3,
  [SYSCALL.EMIT_UNREACT]: 3,
  [SYSCALL.EMIT_FOLLOW]: 1,
  [SYSCALL.EMIT_UNFOLLOW]: 1,
  [SYSCALL.EMIT_USER_DATA]: 2,
  [SYSCALL.EMIT_LINK]: 2,
  [SYSCALL.EMIT_UNLINK]: 2,
  [SYSCALL.SHARED_GET]: 1,
  [SYSCALL.SHARED_SET]: 2,
  [SYSCALL.SHARED_DEL]: 1,
  [SYSCALL.SHARED_KEYS]: 0,
  [SYSCALL.SHARED_GET_BY_FID]: 2,
  [SYSCALL.SHARED_GET_ALL]: 1,
  [SYSCALL.SHARED_COUNT]: 1,
  [SYSCALL.SESSION_ID]: 0,
  [SYSCALL.SESSION_TICK]: 0,
  [SYSCALL.SESSION_SEED]: 1,
  [SYSCALL.SESSION_COMMIT]: 1,
  [SYSCALL.SESSION_END]: 1,
};
