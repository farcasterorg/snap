import { sha256, toHex } from "../crypto/sha256";
import {
  REFERENCE_FP_DIGEST,
  REFERENCE_WASM_BYTES,
} from "./reference";

/**
 * Floating-point semantics for SnapVM (FIP §9.1, §9.2).
 *
 * Every f64 operation the VM performs goes through the pinned WebAssembly
 * reference module. Hardware fast paths are NOT permitted: §9.2 allows them in
 * principle, but this implementation forbids them, so conformance to the
 * arithmetic categories of §9.4 holds by construction rather than by testing.
 * There is deliberately no alternate code path to fall back to.
 *
 * Host JavaScript arithmetic is not used for VM floats even where it would
 * agree. `a + b` in JS is IEEE double addition and would nearly always match,
 * but "nearly always" is what §9 exists to eliminate, and an engine that
 * constant-folds or reassociates under an optimizing JIT is outside the spec's
 * control in a way the reference module is not.
 */

/** Canonical NaN bit patterns (§3.3). */
export const CANONICAL_NAN_F64_BITS = 0x7ff8000000000000n;
export const CANONICAL_NAN_F32_BITS = 0x7fc00000;

export interface FloatOps {
  add(a: number, b: number): number;
  sub(a: number, b: number): number;
  mul(a: number, b: number): number;
  div(a: number, b: number): number;
  sqrt(a: number): number;
  abs(a: number): number;
  neg(a: number): number;
  floor(a: number): number;
  ceil(a: number): number;
  /** Round half to even. */
  nearest(a: number): number;
  /** Round to f32 precision, keeping the f64 representation. */
  roundF32(a: number): number;
  eq(a: number, b: number): boolean;
  ne(a: number, b: number): boolean;
  lt(a: number, b: number): boolean;
  gt(a: number, b: number): boolean;
  le(a: number, b: number): boolean;
  ge(a: number, b: number): boolean;
  /** Saturating truncation toward zero; NaN maps to 0. */
  truncSatI64(a: number): bigint;
  convertI64(a: bigint): number;
}

interface RawExports {
  add(a: number, b: number): number;
  sub(a: number, b: number): number;
  mul(a: number, b: number): number;
  div(a: number, b: number): number;
  sqrt(a: number): number;
  abs(a: number): number;
  neg(a: number): number;
  floor(a: number): number;
  ceil(a: number): number;
  nearest(a: number): number;
  round_f32(a: number): number;
  eq(a: number, b: number): number;
  ne(a: number, b: number): number;
  lt(a: number, b: number): number;
  gt(a: number, b: number): number;
  le(a: number, b: number): number;
  ge(a: number, b: number): number;
  trunc_sat_i64(a: number): bigint;
  convert_i64(a: bigint): number;
}

let cached: FloatOps | null = null;

/**
 * Instantiate the reference module.
 *
 * Synchronous by design: the VM's arithmetic path and the session state root
 * (§6.5) are not async, and threading a promise through them would make gas
 * accounting and replay ordering harder to reason about for no benefit. The
 * module is a few hundred bytes, well under the 4 KiB limit browsers place on
 * synchronous compilation on the main thread.
 */
export function loadFloatOps(): FloatOps {
  if (cached) return cached;

  if (typeof WebAssembly === "undefined") {
    throw new Error(
      "SnapVM requires WebAssembly for the pinned floating-point reference (§9.1)",
    );
  }

  // The digest is a consensus parameter. Verifying it here turns a corrupted or
  // substituted artifact into a startup failure instead of a divergent client
  // that silently produces bundles the network rejects.
  const actual = toHex(sha256(REFERENCE_WASM_BYTES));
  if (actual !== REFERENCE_FP_DIGEST) {
    throw new Error(
      `Floating-point reference digest mismatch: expected ${REFERENCE_FP_DIGEST}, got ${actual}`,
    );
  }

  // Copy into a freshly allocated buffer: the pinned bytes may be backed by a
  // pooled or shared buffer depending on how the host decoded them, and
  // WebAssembly.Module wants a plain ArrayBuffer.
  const image = new Uint8Array(REFERENCE_WASM_BYTES.length);
  image.set(REFERENCE_WASM_BYTES);

  const module = new WebAssembly.Module(image.buffer);
  const instance = new WebAssembly.Instance(module, {});
  const e = instance.exports as unknown as RawExports;

  cached = {
    add: (a, b) => canonicalizeF64(e.add(a, b)),
    sub: (a, b) => canonicalizeF64(e.sub(a, b)),
    mul: (a, b) => canonicalizeF64(e.mul(a, b)),
    div: (a, b) => canonicalizeF64(e.div(a, b)),
    sqrt: (a) => canonicalizeF64(e.sqrt(a)),
    abs: (a) => canonicalizeF64(e.abs(a)),
    neg: (a) => canonicalizeF64(e.neg(a)),
    floor: (a) => canonicalizeF64(e.floor(a)),
    ceil: (a) => canonicalizeF64(e.ceil(a)),
    nearest: (a) => canonicalizeF64(e.nearest(a)),
    roundF32: (a) => canonicalizeF64(e.round_f32(a)),
    eq: (a, b) => e.eq(a, b) !== 0,
    ne: (a, b) => e.ne(a, b) !== 0,
    lt: (a, b) => e.lt(a, b) !== 0,
    gt: (a, b) => e.gt(a, b) !== 0,
    le: (a, b) => e.le(a, b) !== 0,
    ge: (a, b) => e.ge(a, b) !== 0,
    truncSatI64: (a) => e.trunc_sat_i64(a),
    convertI64: (a) => canonicalizeF64(e.convert_i64(a)),
  };

  return cached;
}

/**
 * Normalize any NaN to the canonical quiet NaN (§3.3).
 *
 * JavaScript exposes a single observable NaN at the Number level, so this is a
 * no-op numerically; it exists so that NaN handling is explicit at each
 * boundary and so the bit-level encoders below have an obvious counterpart.
 * The bit patterns are what actually matter, since those are what reach the
 * typed heap and the session state root.
 */
export function canonicalizeF64(v: number): number {
  return Number.isNaN(v) ? Number.NaN : v;
}

const scratch = new DataView(new ArrayBuffer(8));

/** Bit pattern of an f64, with NaN canonicalized (§3.3). */
export function f64ToBits(v: number): bigint {
  if (Number.isNaN(v)) return CANONICAL_NAN_F64_BITS;
  scratch.setFloat64(0, v, true);
  return scratch.getBigUint64(0, true);
}

export function bitsToF64(bits: bigint): number {
  scratch.setBigUint64(0, BigInt.asUintN(64, bits), true);
  const v = scratch.getFloat64(0, true);
  return Number.isNaN(v) ? Number.NaN : v;
}

/**
 * Bit pattern of an f32, with NaN canonicalized (§3.3).
 *
 * The caller is responsible for having already rounded through
 * `FloatOps.roundF32`; this only encodes.
 */
export function f32ToBits(v: number): number {
  if (Number.isNaN(v)) return CANONICAL_NAN_F32_BITS;
  scratch.setFloat32(0, v, true);
  return scratch.getUint32(0, true);
}

export function bitsToF32(bits: number): number {
  scratch.setUint32(0, bits >>> 0, true);
  const v = scratch.getFloat32(0, true);
  return Number.isNaN(v) ? Number.NaN : v;
}

export { REFERENCE_FP_DIGEST, REFERENCE_WASM_BYTES } from "./reference";
