import { f64ToBits } from "./softfloat";
import type { SnapValue } from "./types";

/**
 * Canonical serialization of VM values (FIP §6.5).
 *
 * The session state root commits to session globals, so their byte encoding is
 * consensus-visible: two implementations that serialize the same globals
 * differently produce different roots and reject each other's checkpoints. This
 * module is the single definition of that encoding.
 *
 * Conventions, chosen to match the rest of the format:
 *   - little-endian throughout, as in the bytecode container (§3.4);
 *   - one type tag per value, using the `SnapValueType` numbering from §3.2;
 *   - lengths and counts as u32;
 *   - f64 written as its bit pattern with NaN canonicalized (§3.3), never as a
 *     decimal string, so no formatting question can enter a state root;
 *   - maps in insertion order, matching the iteration order §6.7 requires.
 */

/** Type tags, from `SnapValueType` in §3.2. */
export const VALUE_TAG = {
  null: 0,
  bool: 1,
  i64: 2,
  f64: 3,
  string: 4,
  bytes: 5,
  array: 6,
  map: 7,
  heap_ref: 8,
} as const;

class ByteSink {
  private chunks: Uint8Array[] = [];
  private len = 0;

  u8(v: number) {
    this.chunks.push(Uint8Array.of(v & 0xff));
    this.len += 1;
  }

  u32(v: number) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0, true);
    this.chunks.push(b);
    this.len += 4;
  }

  u64(v: bigint) {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, BigInt.asUintN(64, v), true);
    this.chunks.push(b);
    this.len += 8;
  }

  raw(data: Uint8Array) {
    this.chunks.push(data);
    this.len += data.length;
  }

  build(): Uint8Array {
    const out = new Uint8Array(this.len);
    let off = 0;
    for (const c of this.chunks) {
      out.set(c, off);
      off += c.length;
    }
    return out;
  }
}

const encoder = new TextEncoder();

function writeValue(sink: ByteSink, v: SnapValue): void {
  switch (v.type) {
    case "null":
      sink.u8(VALUE_TAG.null);
      break;
    case "bool":
      sink.u8(VALUE_TAG.bool);
      sink.u8(v.value ? 1 : 0);
      break;
    case "i64":
      sink.u8(VALUE_TAG.i64);
      sink.u64(v.value);
      break;
    case "f64":
      sink.u8(VALUE_TAG.f64);
      // Bit pattern, not a decimal rendering: `to_str` formatting is a
      // portability question (see `formatF64`) and must not reach a state root.
      sink.u64(f64ToBits(v.value));
      break;
    case "string": {
      sink.u8(VALUE_TAG.string);
      const bytes = encoder.encode(v.value);
      sink.u32(bytes.length);
      sink.raw(bytes);
      break;
    }
    case "bytes":
      sink.u8(VALUE_TAG.bytes);
      sink.u32(v.value.length);
      sink.raw(v.value);
      break;
    case "array":
      sink.u8(VALUE_TAG.array);
      sink.u32(v.value.length);
      for (const item of v.value) writeValue(sink, item);
      break;
    case "map":
      sink.u8(VALUE_TAG.map);
      sink.u32(v.value.size);
      for (const [k, val] of v.value) {
        const kb = encoder.encode(k);
        sink.u32(kb.length);
        sink.raw(kb);
        writeValue(sink, val);
      }
      break;
    case "heap_ref":
      // A reference held in a session global is part of session state and must
      // be committed, otherwise two sessions with different live allocations
      // could share a root. Both the handle and the offset matter: references
      // to different elements of one array are different values. The heap
      // contents they point at are committed separately, by the heap image.
      sink.u8(VALUE_TAG.heap_ref);
      sink.u32(v.value);
      sink.u32(v.offset);
      break;
  }
}

/** Canonical bytes for a single value. */
export function serializeValue(v: SnapValue): Uint8Array {
  const sink = new ByteSink();
  writeValue(sink, v);
  return sink.build();
}

/**
 * Canonical bytes for the session globals, "serialized in slot order with a
 * type tag per value" (§6.5).
 *
 * The full 256-slot array is not written. Only slots up to the highest one ever
 * touched are included, prefixed by that count, so a session that uses three
 * globals does not hash 253 null tags on every checkpoint. The count is part of
 * the encoding, so two sessions that used different numbers of slots cannot
 * collide.
 */
export function serializeGlobals(globals: readonly SnapValue[], used: number): Uint8Array {
  const sink = new ByteSink();
  sink.u32(used);
  for (let i = 0; i < used; i++) {
    writeValue(sink, globals[i] ?? { type: "null" });
  }
  return sink.build();
}

/**
 * Canonical bytes for a pending state overlay, "serialized as key-sorted
 * (key, value) pairs" (§6.5).
 *
 * Sorted by UTF-8 byte order rather than by JavaScript's `<`, which compares
 * UTF-16 code units and would order non-BMP keys differently from an
 * implementation sorting raw bytes.
 */
export function serializeOverlay(overlay: ReadonlyMap<string, SnapValue>): Uint8Array {
  const entries = Array.from(overlay.entries()).sort((a, b) =>
    compareUtf8(encoder.encode(a[0]), encoder.encode(b[0])),
  );

  const sink = new ByteSink();
  sink.u32(entries.length);
  for (const [key, value] of entries) {
    const kb = encoder.encode(key);
    sink.u32(kb.length);
    sink.raw(kb);
    writeValue(sink, value);
  }
  return sink.build();
}

function compareUtf8(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}
