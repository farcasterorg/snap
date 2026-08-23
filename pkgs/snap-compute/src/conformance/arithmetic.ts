import { f32ToBits, f64ToBits, bitsToF32, bitsToF64, loadFloatOps, type FloatOps } from "../softfloat";
import {
  I64_MAX,
  I64_MIN,
  addI64,
  divI64,
  modI64,
  mulI64,
  shlI64,
  shrI64,
  subI64,
} from "../int64";
import type { ArithmeticVector } from "./types";

/**
 * Arithmetic conformance vectors (FIP §9.4).
 *
 * "Vectors are therefore *generated from the reference*, not hand-curated" —
 * so the expected result of every vector here is produced by running the pinned
 * implementation, never by transcribing a value someone believed to be correct.
 * The corpus is a derived artifact whose job is to verify another
 * implementation's claim of equivalence, most importantly any hardware fast
 * path taken under §9.2.
 */

/**
 * Deterministic PRNG.
 *
 * `Math.random` cannot be used: the corpus has a pinned digest, so generating
 * it twice must produce identical bytes. xorshift128 is small, has no state
 * beyond four words, and is reproducible in any language a port might use.
 */
export class Xorshift {
  private x: number;
  private y: number;
  private z: number;
  private w: number;

  constructor(seed: number) {
    this.x = seed >>> 0 || 0x9e3779b9;
    this.y = 0x243f6a88;
    this.z = 0xb7e15162;
    this.w = 0xdeadbeef;
  }

  next(): number {
    const t = this.x ^ (this.x << 11);
    this.x = this.y;
    this.y = this.z;
    this.z = this.w;
    this.w = (this.w ^ (this.w >>> 19) ^ (t ^ (t >>> 8))) >>> 0;
    return this.w;
  }

  nextBigUint64(): bigint {
    return (BigInt(this.next()) << 32n) | BigInt(this.next());
  }
}

/**
 * f64 edge values, from §9.4: "zero, ±∞, NaN, subnormal boundaries, exact
 * halfway cases, powers of two, and the extremes of the exponent range".
 */
export const F64_EDGES: readonly number[] = [
  0,
  -0,
  1,
  -1,
  2,
  -2,
  0.5,
  -0.5,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  Number.NaN,
  // Subnormal boundaries.
  Number.MIN_VALUE, // 2^-1074, smallest positive subnormal
  -Number.MIN_VALUE,
  Number.MIN_VALUE * 2,
  2.2250738585072014e-308, // smallest normal
  2.225073858507201e-308, // largest subnormal
  // Exponent extremes.
  Number.MAX_VALUE,
  -Number.MAX_VALUE,
  1e308,
  1e-308,
  // Exact halfway cases: 1 + 2^-53 sits midway between 1 and its successor.
  1 + Number.EPSILON,
  1 + Number.EPSILON / 2,
  1 - Number.EPSILON / 2,
  // Powers of two across the range.
  2 ** -1022,
  2 ** -100,
  2 ** -1,
  2 ** 52,
  2 ** 53,
  2 ** 100,
  2 ** 1023,
  // Values with no exact binary representation.
  0.1,
  0.2,
  0.3,
  1 / 3,
  -1 / 3,
  Math.PI,
];

/**
 * f32 edge values, chosen so `store_f32` narrowing is exercised at every
 * boundary where it could round differently: f32 subnormals, the f32 overflow
 * threshold, and halfway cases between adjacent f32 values.
 */
export const F32_EDGE_INPUTS: readonly number[] = [
  0,
  -0,
  1,
  -1,
  1.401298464324817e-45, // smallest f32 subnormal
  1.1754943508222875e-38, // smallest f32 normal
  1.1754942106924411e-38, // largest f32 subnormal
  3.4028234663852886e38, // f32 max
  3.4028235677973366e38, // just over f32 max: must overflow to infinity
  1e39,
  -1e39,
  1e-46, // underflows to zero
  0.1,
  1 + 2 ** -24, // exact halfway between 1 and the next f32
  1 + 2 ** -23,
  1 + 3 * 2 ** -24, // halfway, ties-to-even rounds up here
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  Number.NaN,
];

const UNARY_F64_OPS = ["sqrt", "abs", "neg", "floor", "ceil", "nearest", "roundF32"] as const;
const BINARY_F64_OPS = ["add", "sub", "mul", "div"] as const;
const COMPARE_OPS = ["eq", "ne", "lt", "gt", "le", "ge"] as const;

function hex64(v: bigint): string {
  return v.toString(16).padStart(16, "0");
}

function hex32(v: number): string {
  return (v >>> 0).toString(16).padStart(8, "0");
}

/**
 * Generate the arithmetic corpus.
 *
 * Edge-biased and randomized for f64 and binary operations, per §9.4. The
 * randomized half uses raw 64-bit patterns rather than sampled doubles, so NaN
 * payloads and subnormals appear at their natural density instead of never.
 */
export function generateArithmeticVectors(options: {
  ops?: FloatOps;
  randomPairs?: number;
  seed?: number;
} = {}): ArithmeticVector[] {
  const f = options.ops ?? loadFloatOps();
  const randomPairs = options.randomPairs ?? 512;
  const rng = new Xorshift(options.seed ?? 0x5eed);
  const vectors: ArithmeticVector[] = [];

  const randoms: number[] = [];
  for (let i = 0; i < randomPairs; i++) {
    randoms.push(bitsToF64(rng.nextBigUint64()));
  }
  const unaryInputs = [...F64_EDGES, ...randoms];

  for (const op of UNARY_F64_OPS) {
    for (const a of unaryInputs) {
      vectors.push({
        op,
        operands: [hex64(f64ToBits(a))],
        result: hex64(f64ToBits(f[op](a))),
      });
    }
  }

  // Binary operations over every edge pair, plus randomized pairs.
  for (const op of BINARY_F64_OPS) {
    for (const a of F64_EDGES) {
      for (const b of F64_EDGES) {
        vectors.push({
          op,
          operands: [hex64(f64ToBits(a)), hex64(f64ToBits(b))],
          result: hex64(f64ToBits(f[op](a, b))),
        });
      }
    }
    for (let i = 0; i < randomPairs; i++) {
      const a = randoms[i % randoms.length]!;
      const b = randoms[(i * 7 + 3) % randoms.length]!;
      vectors.push({
        op,
        operands: [hex64(f64ToBits(a)), hex64(f64ToBits(b))],
        result: hex64(f64ToBits(f[op](a, b))),
      });
    }
  }

  // Comparisons: every ordered comparison involving NaN must be false, which
  // only shows up if NaN appears on both sides.
  for (const op of COMPARE_OPS) {
    for (const a of F64_EDGES) {
      for (const b of F64_EDGES) {
        vectors.push({
          op,
          operands: [hex64(f64ToBits(a)), hex64(f64ToBits(b))],
          result: f[op](a, b) ? "01" : "00",
        });
      }
    }
  }

  // f32 narrowing at every boundary where rounding could differ.
  for (const a of F32_EDGE_INPUTS) {
    vectors.push({
      op: "f32_narrow",
      operands: [hex64(f64ToBits(a))],
      result: hex32(f32ToBits(f.roundF32(a))),
    });
  }

  // Conversions.
  for (const a of unaryInputs) {
    vectors.push({
      op: "trunc_sat_i64",
      operands: [hex64(f64ToBits(a))],
      result: hex64(BigInt.asUintN(64, f.truncSatI64(a))),
    });
  }
  for (const v of [I64_MIN, I64_MAX, 0n, 1n, -1n, 2n ** 53n, -(2n ** 53n)]) {
    vectors.push({
      op: "convert_i64",
      operands: [hex64(BigInt.asUintN(64, v))],
      result: hex64(f64ToBits(f.convertI64(v))),
    });
  }

  return vectors;
}

/**
 * Exhaustive sweep of a unary operation over the f32 domain (§9.4).
 *
 * "Every unary f32 operation has only 2³² inputs; testing all of them against
 * the reference is a matter of minutes and leaves no gaps at all."
 *
 * This is deliberately not part of the default corpus: four billion vectors is
 * the right thing to run when qualifying an implementation or a hardware fast
 * path, and the wrong thing to run on every commit. `stride` samples the domain
 * for a cheaper pass; `stride: 1` is the exhaustive one §9.4 describes.
 *
 * Returns the count checked and the first divergence, rather than four billion
 * vector objects — materializing the corpus would exhaust memory long before
 * the sweep finished.
 */
export function sweepF32Unary(
  op: "sqrt" | "abs" | "neg" | "floor" | "ceil" | "nearest" | "roundF32",
  candidate: FloatOps,
  options: { stride?: number; reference?: FloatOps } = {},
): { checked: number; divergence: { input: string; expected: string; actual: string } | null } {
  const reference = options.reference ?? loadFloatOps();
  const stride = options.stride ?? 0x10000;

  let checked = 0;
  for (let bits = 0; bits <= 0xffffffff; bits += stride) {
    const input = bitsToF32(bits >>> 0);
    const expected = f32ToBits(reference.roundF32(reference[op](input)));
    const actual = f32ToBits(candidate.roundF32(candidate[op](input)));
    checked += 1;
    if (expected !== actual) {
      return {
        checked,
        divergence: {
          input: hex32(bits >>> 0),
          expected: hex32(expected),
          actual: hex32(actual),
        },
      };
    }
  }

  return { checked, divergence: null };
}

/**
 * Integer edge vectors (§9.4, "Integer edges").
 *
 * These are not generated from the float reference — they come from the i64
 * semantics module, which is itself the normative definition for wrapping,
 * shift masking, and the division edge cases.
 */
export function generateIntegerVectors(): ArithmeticVector[] {
  const edges: bigint[] = [
    0n,
    1n,
    -1n,
    2n,
    -2n,
    I64_MAX,
    I64_MIN,
    I64_MAX - 1n,
    I64_MIN + 1n,
    2n ** 32n,
    -(2n ** 32n),
    2n ** 62n,
    -(2n ** 62n),
    0x7fffffffn,
    -0x80000000n,
  ];

  const vectors: ArithmeticVector[] = [];
  const record = (op: string, operands: bigint[], compute: () => bigint) => {
    let result: string;
    try {
      result = hex64(BigInt.asUintN(64, compute()));
    } catch (error) {
      // A trap is an expected outcome, and which inputs trap is exactly what a
      // port has to reproduce.
      result = `trap:${error instanceof Error ? error.message : String(error)}`;
    }
    vectors.push({
      op,
      operands: operands.map((v) => hex64(BigInt.asUintN(64, v))),
      result,
    });
  };

  for (const a of edges) {
    for (const b of edges) {
      record("add_i64", [a, b], () => addI64(a, b));
      record("sub_i64", [a, b], () => subI64(a, b));
      record("mul_i64", [a, b], () => mulI64(a, b));
      record("div_i64", [a, b], () => divI64(a, b));
      record("mod_i64", [a, b], () => modI64(a, b));
    }
  }

  // Shift counts at, above, and far beyond the width.
  const shifts = [0n, 1n, 31n, 32n, 63n, 64n, 65n, 127n, 1000n, 10_000_000_000n, -1n];
  for (const a of edges) {
    for (const b of shifts) {
      record("shl_i64", [a, b], () => shlI64(a, b));
      record("shr_i64", [a, b], () => shrI64(a, b));
    }
  }

  return vectors;
}
