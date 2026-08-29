import { serializeGlobals, serializeOverlay } from "./canonical";
import { sha256, toHex } from "./crypto/sha256";
import type { HeapSnapshot } from "./heap";
import type { SnapValue } from "./types";

/**
 * Session state and its root (FIP §6.5).
 *
 * Two distinct things share the same hash and must not be confused:
 *
 *   - the **session state root** is consensus data — a commitment over the
 *     canonical heap image, session globals, and pending state overlay, which
 *     a node recomputes and compares;
 *   - a **session snapshot** is local data — the full restorable state,
 *     including allocator bookkeeping the root does not cover — stored by its
 *     root so that "initialize SnapVM at `initial_session_root`" resolves to an
 *     already-stored session rather than trying to invert a hash.
 */

/** Pending, uncommitted state writes visible to reads within a checkpoint. */
export interface StateOverlay {
  user: Map<string, SnapValue>;
  shared: Map<string, SnapValue>;
}

export function emptyOverlay(): StateOverlay {
  return { user: new Map(), shared: new Map() };
}

/**
 * Canonical bytes of the pending state overlay.
 *
 * §6.5 names a single "canonical_pending_state_overlay" without saying whether
 * per-user and shared writes share one namespace. They cannot: the same key may
 * legitimately be written to both, and they commit to different tries
 * (`SnapUserState` vs `SnapSharedState`). This encoding therefore writes two
 * key-sorted sections, user first, each length-prefixed — which is unambiguous
 * and collision-free, but is a choice the spec should make explicit.
 */
export function serializeStateOverlay(overlay: StateOverlay): Uint8Array {
  const user = serializeOverlay(overlay.user);
  const shared = serializeOverlay(overlay.shared);
  const out = new Uint8Array(user.length + shared.length);
  out.set(user, 0);
  out.set(shared, user.length);
  return out;
}

/**
 * The session state root:
 *
 *     SHA256(canonical_heap_image || canonical_session_globals ||
 *            canonical_pending_state_overlay)
 *
 * Host rendering and interpolation state are excluded — they are not part of
 * the verified surface (§4.3).
 */
export function sessionRoot(parts: {
  heapImage: Uint8Array;
  globalsImage: Uint8Array;
  overlayImage: Uint8Array;
}): Uint8Array {
  const { heapImage, globalsImage, overlayImage } = parts;
  const buf = new Uint8Array(
    heapImage.length + globalsImage.length + overlayImage.length,
  );
  buf.set(heapImage, 0);
  buf.set(globalsImage, heapImage.length);
  buf.set(overlayImage, heapImage.length + globalsImage.length);
  return sha256(buf);
}

/**
 * The genesis session root — a zeroed heap and uninitialized globals (§6.5).
 *
 * The first checkpoint of a session uses this as its `initial_session_root`, so
 * that `init()` itself falls inside the replayed segment rather than being an
 * unverified prologue.
 */
export function genesisSessionRoot(): Uint8Array {
  return sessionRoot({
    heapImage: new Uint8Array(0),
    globalsImage: serializeGlobals([], 0),
    overlayImage: serializeStateOverlay(emptyOverlay()),
  });
}

/** Everything needed to reconstitute a suspended VM session. */
export interface SessionSnapshot {
  /** Pins the program for the session's lifetime (§6.5). */
  bytecodeHash: Uint8Array;
  sessionId: Uint8Array;
  tick: number;
  heap: HeapSnapshot | null;
  globals: SnapValue[];
  overlay: StateOverlay;
  /** Cumulative gas spent, against `session_gas_limit`. */
  sessionGasUsed: number;
  /** Suspended execution state, or null if no tick is in progress. */
  continuation: ContinuationSnapshot | null;
}

/** A suspended VM continuation: everything `yield` preserves (§6.2). */
export interface ContinuationSnapshot {
  stack: SnapValue[];
  frames: Array<{
    funcIndex: number;
    ip: number;
    locals: SnapValue[];
    returnStackDepth: number;
  }>;
}

/**
 * A content-addressed store of session snapshots, keyed by session state root.
 *
 * This is the mechanism that makes checkpoint restore work: a client keeps the
 * snapshot it produced at each checkpoint boundary, and a node keeps the
 * snapshot it reached while verifying. Either can then start from a given
 * `initial_session_root` by looking it up. If the lookup misses, the only
 * recourse is replaying the session from genesis — which is always possible,
 * since genesis is deterministic and the input trace is carried in the bundles.
 */
export class SessionStore {
  private entries = new Map<string, SessionSnapshot>();

  put(root: Uint8Array, snapshot: SessionSnapshot): void {
    this.entries.set(toHex(root), snapshot);
  }

  get(root: Uint8Array): SessionSnapshot | undefined {
    return this.entries.get(toHex(root));
  }

  has(root: Uint8Array): boolean {
    return this.entries.has(toHex(root));
  }

  delete(root: Uint8Array): boolean {
    return this.entries.delete(toHex(root));
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}
