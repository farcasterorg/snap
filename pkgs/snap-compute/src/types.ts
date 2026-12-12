export type SnapValue =
  | { type: "null" }
  | { type: "bool"; value: boolean }
  | { type: "i64"; value: bigint }
  | { type: "f64"; value: number }
  | { type: "string"; value: string }
  | { type: "bytes"; value: Uint8Array }
  | { type: "array"; value: SnapValue[] }
  | { type: "map"; value: Map<string, SnapValue> }
  // An opaque VM-relative reference into the typed heap (§3.2): an allocation
  // handle plus a byte offset within it. Not a native pointer — it carries no
  // host address and is meaningless outside its session.
  //
  // The offset exists so `heap_offset` can derive a reference to an element of
  // an array at a runtime index. A derived reference is a value, not a new
  // allocation, so deriving one costs nothing and cannot exhaust the live
  // allocation budget.
  | { type: "heap_ref"; value: number; offset: number };

export const snapNull = (): SnapValue => ({ type: "null" });
export const snapBool = (v: boolean): SnapValue => ({ type: "bool", value: v });
export const snapI64 = (v: bigint | number): SnapValue => ({
  type: "i64",
  value: typeof v === "number" ? BigInt(v) : v,
});
export const snapF64 = (v: number): SnapValue => ({ type: "f64", value: v });
export const snapString = (v: string): SnapValue => ({
  type: "string",
  value: v,
});
export const snapBytes = (v: Uint8Array): SnapValue => ({
  type: "bytes",
  value: v,
});
export const snapArray = (v: SnapValue[]): SnapValue => ({
  type: "array",
  value: v,
});
export const snapMap = (
  entries: Array<[string, SnapValue]>,
): SnapValue => ({
  type: "map",
  value: new Map(entries),
});
export const snapHeapRef = (handle: number, offset = 0): SnapValue => ({
  type: "heap_ref",
  value: handle,
  offset,
});

export function isTruthy(v: SnapValue): boolean {
  switch (v.type) {
    case "null":
      return false;
    case "bool":
      return v.value;
    case "i64":
      return v.value !== 0n;
    case "f64":
      return v.value !== 0 && !Number.isNaN(v.value);
    case "string":
      return v.value.length > 0;
    case "bytes":
      return v.value.length > 0;
    case "array":
      return v.value.length > 0;
    case "map":
      return v.value.size > 0;
    case "heap_ref":
      // Handles start at 1, so every live reference is truthy.
      return v.value !== 0;
  }
}

export function snapValuesEqual(a: SnapValue, b: SnapValue): boolean {
  if (a.type !== b.type) return false;
  switch (a.type) {
    case "null":
      return true;
    case "bool":
      return a.value === (b as typeof a).value;
    case "i64":
      return a.value === (b as typeof a).value;
    case "f64":
      return a.value === (b as typeof a).value;
    case "string":
      return a.value === (b as typeof a).value;
    case "bytes": {
      const bb = (b as typeof a).value;
      if (a.value.length !== bb.length) return false;
      for (let i = 0; i < a.value.length; i++)
        if (a.value[i] !== bb[i]) return false;
      return true;
    }
    case "array": {
      const ba = (b as typeof a).value;
      if (a.value.length !== ba.length) return false;
      for (let i = 0; i < a.value.length; i++)
        if (!snapValuesEqual(a.value[i]!, ba[i]!)) return false;
      return true;
    }
    case "map": {
      const bm = (b as typeof a).value;
      if (a.value.size !== bm.size) return false;
      for (const [k, v] of a.value) {
        const bv = bm.get(k);
        if (bv === undefined || !snapValuesEqual(v, bv)) return false;
      }
      return true;
    }
    case "heap_ref": {
      // Identity, not contents: two allocations holding the same bytes are
      // still distinct, and two references into the same allocation at
      // different offsets point at different things.
      const bb = b as typeof a;
      return a.value === bb.value && a.offset === bb.offset;
    }
  }
}

export function snapValueToJSON(v: SnapValue): unknown {
  switch (v.type) {
    case "null":
      return null;
    case "bool":
      return v.value;
    case "i64":
      return Number(v.value);
    case "f64":
      return v.value;
    case "string":
      return v.value;
    case "bytes":
      return Array.from(v.value);
    case "array":
      return v.value.map(snapValueToJSON);
    case "map": {
      const obj: Record<string, unknown> = {};
      for (const [k, val] of v.value) obj[k] = snapValueToJSON(val);
      return obj;
    }
    case "heap_ref":
      // A reference has no meaning outside its session, so serializing one into
      // protocol state is a bug. Callers that persist values reject this type
      // before reaching here; rendering it as a tagged object keeps debug
      // output honest rather than silently emitting a bare integer.
      return { $heap_ref: v.value, $offset: v.offset };
  }
}

export function jsonToSnapValue(v: unknown): SnapValue {
  if (v === null || v === undefined) return snapNull();
  if (typeof v === "boolean") return snapBool(v);
  if (typeof v === "number") {
    return Number.isInteger(v) ? snapI64(BigInt(v)) : snapF64(v);
  }
  if (typeof v === "bigint") return snapI64(v);
  if (typeof v === "string") return snapString(v);
  if (v instanceof Uint8Array) return snapBytes(v);
  if (Array.isArray(v)) return snapArray(v.map(jsonToSnapValue));
  if (typeof v === "object") {
    const entries: Array<[string, SnapValue]> = Object.entries(
      v as Record<string, unknown>,
    ).map(([k, val]) => [k, jsonToSnapValue(val)]);
    return snapMap(entries);
  }
  return snapNull();
}

export function compareSnapValues(a: SnapValue, b: SnapValue): number {
  if (a.type === "i64" && b.type === "i64") {
    return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
  }
  if (a.type === "f64" && b.type === "f64") {
    return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
  }
  if (a.type === "i64" && b.type === "f64") {
    const af = Number(a.value);
    return af < b.value ? -1 : af > b.value ? 1 : 0;
  }
  if (a.type === "f64" && b.type === "i64") {
    const bf = Number(b.value);
    return a.value < bf ? -1 : a.value > bf ? 1 : 0;
  }
  if (a.type === "string" && b.type === "string") {
    return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
  }
  throw new Error(`Cannot compare ${a.type} and ${b.type}`);
}

// ─── Snap Compute execution types ──────────────────────────────

export interface SnapStateWrite {
  key: string;
  value: Uint8Array;
}

/**
 * A capability the user can approve (§2, §6.6).
 *
 * Link authority is scoped to one exact protocol link type:
 * `link:follow`, `link:attest`, `link:vouch`, and so on. There is no
 * unscoped `link` capability, because approving an ordinary follow must not
 * also authorize credential, delegation, or other custom links.
 */
export type SnapCapability =
  | "shared_state"
  | "user_state"
  | "cast"
  | "react"
  | "user_data"
  | `link:${string}`;

/** Protocol LinkBody type limit, in UTF-8 bytes. */
export const MAX_LINK_TYPE_BYTES = 8;

export function isValidLinkType(linkType: string): boolean {
  const bytes = new TextEncoder().encode(linkType).length;
  return bytes >= 1 && bytes <= MAX_LINK_TYPE_BYTES;
}

export function linkCapability(linkType: string): SnapCapability {
  if (!isValidLinkType(linkType)) {
    throw new Error(
      `link_type must be 1-${MAX_LINK_TYPE_BYTES} UTF-8 bytes, got ${JSON.stringify(linkType)}`,
    );
  }
  return `link:${linkType}`;
}

export interface SnapCapabilityApproval {
  snapCastHash: Uint8Array;
  fid: bigint;
  capabilities: SnapCapability[];
  signature: Uint8Array;
}

/**
 * A verified execution submitted to the network (§6.6, §7).
 *
 * One message covers both execution modes. §6.6 makes them mutually exclusive:
 * "A bundle is continuous if and only if `session_id` is set. A continuous
 * bundle MUST leave `action`, `inputs`, and `button_index` unset; a finite
 * bundle MUST leave fields 14–23 unset. Mixed bundles are rejected."
 *
 * That invariant is enforced by `assertBundleShape` rather than by the type
 * system, because it has to hold for bundles arriving over the wire too.
 */
export interface SnapExecutionBundle {
  // Identity (fields 1–5)
  snapCastHash: Uint8Array;
  fid: bigint;
  timestamp: number;
  nonce: Uint8Array;
  approval: SnapCapabilityApproval;

  // Finite execution replay context (fields 6–8)
  action?: "get" | "post";
  inputs?: Map<string, Uint8Array>;
  buttonIndex?: number;

  // VM outputs (fields 9–11)
  userStateWrites: SnapStateWrite[];
  sharedStateWrites: SnapStateWrite[];
  embeddedMessages: Uint8Array[];

  // Authenticity (fields 12–13)
  signer: Uint8Array;
  signature: Uint8Array;

  // Continuous execution (fields 14–23); unset for finite bundles
  sessionId?: Uint8Array;
  tickStart?: number;
  tickEnd?: number;
  tickRate?: number;
  baseBlock?: bigint;
  baseStateRoot?: Uint8Array;
  initialSessionRoot?: Uint8Array;
  finalSessionRoot?: Uint8Array;
  inputEvents?: SnapInputEventProto[];
  bytecodeHash?: Uint8Array;
}

/** Wire form of an input event (§6.4, §7). */
export interface SnapInputEventProto {
  tick: number;
  type: string;
  value: Uint8Array;
}

/** Node-side record of the last accepted checkpoint per session (§6.5). */
export interface SnapSessionRecord {
  tickEnd: number;
  finalSessionRoot: Uint8Array;
  timestamp: number;
  /** Pinned for the session's lifetime; a session may not change it mid-chain. */
  bytecodeHash: Uint8Array;
  tickRate: number;
}

/** True if the bundle carries a continuous checkpoint rather than a finite execution. */
export function isContinuousBundle(bundle: SnapExecutionBundle): boolean {
  return bundle.sessionId !== undefined;
}

const CONTINUOUS_FIELDS = [
  "sessionId",
  "tickStart",
  "tickEnd",
  "tickRate",
  "baseBlock",
  "baseStateRoot",
  "initialSessionRoot",
  "finalSessionRoot",
  "inputEvents",
  "bytecodeHash",
] as const;

const FINITE_FIELDS = ["action", "inputs", "buttonIndex"] as const;

/**
 * Enforce the finite/continuous mutual exclusion (§6.6).
 *
 * A mixed bundle is rejected rather than interpreted. Accepting one would mean
 * guessing which replay path the submitter intended, and the two verify against
 * different rules — a finite bundle re-executes a single entrypoint call, a
 * continuous one replays a tick range against a pinned base snapshot.
 */
export function assertBundleShape(bundle: SnapExecutionBundle): void {
  const continuous = isContinuousBundle(bundle);

  if (continuous) {
    for (const field of FINITE_FIELDS) {
      if (bundle[field] !== undefined) {
        throw new Error(`Continuous bundle must not set "${field}"`);
      }
    }
    for (const field of CONTINUOUS_FIELDS) {
      if (bundle[field] === undefined) {
        throw new Error(`Continuous bundle is missing "${field}"`);
      }
    }
  } else {
    for (const field of CONTINUOUS_FIELDS) {
      if (bundle[field] !== undefined) {
        throw new Error(
          `Finite bundle must not set "${field}" (only continuous bundles carry it)`,
        );
      }
    }
    if (bundle.action === undefined) {
      throw new Error('Finite bundle is missing "action"');
    }
  }
}

export interface EmittedMessage {
  type: "cast" | "react" | "unreact" | "user_data" | "link" | "unlink";
  args: SnapValue[];
}
