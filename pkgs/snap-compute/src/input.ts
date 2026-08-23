/**
 * Deterministic, tick-indexed input events (FIP §6.4).
 *
 * The VM never reads a device. The host translates device events into canonical
 * `SnapInputEvent` values and assigns each to a simulation tick, so a replay is
 * fully specified by initial state, tick rate, and the ordered input trace.
 *
 * Two rules carry the determinism, and both exist because hosts would otherwise
 * disagree in ways no amount of VM correctness could fix:
 *
 *   - **Values are canonical fixed-width encodings**, and float axes are
 *     quantized to i16 in units of 1/32768 rather than carried as raw floats.
 *     Two devices sampling "the stick is about 70% right" must produce the same
 *     bytes, and a raw float would preserve each device's exact sensor noise.
 *   - **Events within a tick are ordered by `(type, value)` bytewise ascending**,
 *     so the host's event arrival order — which depends on OS input queues and
 *     is not reproducible — cannot affect the simulation.
 */

export const MAX_INPUT_EVENTS_PER_TICK = 256;
export const MAX_INPUT_TRACE_PER_CHECKPOINT = 100_000;

/** Axis quantization scale: 1 unit = 1/32768 (§6.4). */
export const AXIS_SCALE = 32768;

export interface SnapInputEvent {
  tick: number;
  type: string;
  value: Uint8Array;
}

/** Encode a button or digital input: a single byte, 1 pressed / 0 released. */
export function encodeButton(pressed: boolean): Uint8Array {
  return Uint8Array.of(pressed ? 1 : 0);
}

/**
 * Encode an analog axis in [-1, 1] as a little-endian i16 in units of 1/32768.
 *
 * The value is clamped rather than wrapped, and rounded half away from zero so
 * the quantization is symmetric about the origin — a stick pushed equally far
 * left and right yields values of equal magnitude.
 */
export function encodeAxis(value: number): Uint8Array {
  const clamped = Number.isNaN(value) ? 0 : Math.max(-1, Math.min(1, value));
  const scaled = clamped * AXIS_SCALE;
  const rounded = scaled < 0 ? -Math.round(-scaled) : Math.round(scaled);
  const quantized = Math.max(-32768, Math.min(32767, rounded));
  const out = new Uint8Array(2);
  new DataView(out.buffer).setInt16(0, quantized, true);
  return out;
}

export function decodeAxis(value: Uint8Array): number {
  if (value.length < 2) throw new Error("Axis value must be 2 bytes");
  const raw = new DataView(value.buffer, value.byteOffset, value.byteLength).getInt16(
    0,
    true,
  );
  return raw / AXIS_SCALE;
}

/** Encode a scalar as a little-endian i64. */
export function encodeScalar(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigInt64(0, BigInt.asIntN(64, value), true);
  return out;
}

const encoder = new TextEncoder();

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}

/**
 * Order events within a tick by `(type, value)` bytewise ascending (§6.4).
 *
 * `type` is compared as UTF-8 bytes rather than with JavaScript's `<`, which
 * compares UTF-16 code units and would order non-ASCII input names differently
 * from an implementation comparing raw bytes.
 */
export function compareInputEvents(a: SnapInputEvent, b: SnapInputEvent): number {
  if (a.tick !== b.tick) return a.tick < b.tick ? -1 : 1;
  const byType = compareBytes(encoder.encode(a.type), encoder.encode(b.type));
  if (byType !== 0) return byType;
  return compareBytes(a.value, b.value);
}

/**
 * Sort a trace into canonical order and verify per-tick limits.
 *
 * Sorting is stable and total: `(tick, type, value)` fully orders the trace, so
 * there is no residual dependence on the incoming order even for events that
 * compare equal — those are duplicates and are indistinguishable by definition.
 */
export function canonicalizeInputTrace(
  events: readonly SnapInputEvent[],
): SnapInputEvent[] {
  if (events.length > MAX_INPUT_TRACE_PER_CHECKPOINT) {
    throw new Error(
      `Input trace of ${events.length} exceeds the ${MAX_INPUT_TRACE_PER_CHECKPOINT} event maximum`,
    );
  }

  const sorted = [...events].sort(compareInputEvents);

  let runTick = -1;
  let runLength = 0;
  for (const event of sorted) {
    if (event.tick !== runTick) {
      runTick = event.tick;
      runLength = 0;
    }
    runLength += 1;
    if (runLength > MAX_INPUT_EVENTS_PER_TICK) {
      throw new Error(
        `Tick ${runTick} has more than ${MAX_INPUT_EVENTS_PER_TICK} input events`,
      );
    }
  }

  return sorted;
}

/** True if a trace is already in canonical order. */
export function isCanonicalInputTrace(events: readonly SnapInputEvent[]): boolean {
  for (let i = 1; i < events.length; i++) {
    if (compareInputEvents(events[i - 1]!, events[i]!) > 0) return false;
  }
  return true;
}

/** Events assigned to a given tick, from an already-canonical trace. */
export function eventsForTick(
  events: readonly SnapInputEvent[],
  tick: number,
): SnapInputEvent[] {
  return events.filter((e) => e.tick === tick);
}
