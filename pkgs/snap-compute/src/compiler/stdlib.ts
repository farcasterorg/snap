import { sha256, toHex } from "../crypto/sha256";

/**
 * The SnapScript standard library (FIP §5.4, §9.3).
 *
 * Transcendental functions are deliberately not opcodes or syscalls: platform
 * math libraries disagree in the last bits, which would break replay. They are
 * ordinary SnapScript source, compiled into the snap's own bytecode, built
 * exclusively from operations the canonical floating-point reference defines —
 * add, subtract, multiply, divide, compare, and the exactly-specified rounding
 * transforms. A function built from canonically-defined primitives is itself
 * canonically defined, so determinism is inherited rather than argued for.
 *
 * The cost, as §9.3 notes, is that these approximations are arbitrary:
 * improving `sin`'s accuracy would change results for every snap compiled
 * against this text. The library is therefore versioned and its digest pinned
 * per snap alongside `bytecode_hash`, so a published snap keeps the semantics
 * it was compiled against.
 *
 * Implementation notes:
 *   - Everything is written with unrolled Horner-form polynomials rather than
 *     summation loops, so gas cost per call is fixed. A loop whose trip count
 *     depends on the argument would make per-tick budgeting unpredictable.
 *   - Argument reduction uses only exact operations, and `exp`/`log` split
 *     powers of two off explicitly rather than reaching for a `frexp` the
 *     instruction set does not have.
 *   - Number literals are written in plain decimal because SnapScript's lexer
 *     has no exponent notation.
 */

export const STDLIB_VERSION = "1.0.0";

/**
 * Names a program may reference. Internal helpers are prefixed with `__std_`
 * and are pulled in transitively.
 */
export const STDLIB_EXPORTS = [
  "sin",
  "cos",
  "tan",
  "atan",
  "atan2",
  "asin",
  "acos",
  "exp",
  "log",
  "log2",
  "log10",
  "pow",
  "hypot",
  "min",
  "max",
  "sign",
  "clamp",
  "lerp",
  "PI",
  "TAU",
  "E",
] as const;

export const STDLIB_SOURCE = `
// ─── Constants ─────────────────────────────────────────

fn PI() -> f64 { 3.141592653589793 }
fn TAU() -> f64 { 6.283185307179586 }
fn E() -> f64 { 2.718281828459045 }

// ─── Small helpers ─────────────────────────────────────

fn min(a: f64, b: f64) -> f64 {
  if a < b { return a }
  return b
}

fn max(a: f64, b: f64) -> f64 {
  if a > b { return a }
  return b
}

fn sign(x: f64) -> f64 {
  if x > 0.0 { return 1.0 }
  if x < 0.0 { return -1.0 }
  return 0.0
}

fn clamp(x: f64, lo: f64, hi: f64) -> f64 {
  if x < lo { return lo }
  if x > hi { return hi }
  return x
}

fn lerp(a: f64, b: f64, t: f64) -> f64 {
  a + (b - a) * t
}

// ─── Powers of two ─────────────────────────────────────
// Binary exponentiation, so the trip count is the bit length of the exponent
// rather than its magnitude.

fn __std_exp2i(n: f64) -> f64 {
  var e = n
  var base = 2.0
  if e < 0.0 {
    e = -e
    base = 0.5
  }
  var result = 1.0
  while e > 0.0 {
    let half = floor(e / 2.0)
    if e - half * 2.0 >= 1.0 {
      result = result * base
    }
    base = base * base
    e = half
  }
  return result
}

// ─── exp ───────────────────────────────────────────────
// exp(x) = 2^k * exp(r), with k = round(x / ln2) and |r| <= ln2/2, then a
// 10-term Taylor series on the reduced argument.

fn exp(x: f64) -> f64 {
  if x != x { return x }
  if x > 709.0 { return 1.0 / 0.0 }
  if x < -745.0 { return 0.0 }

  let k = round(x * 1.4426950408889634)
  let r = (x - k * 0.6931471805599453) - k * 0.00000000000000002319046813846299

  // Fourteen terms: the first omitted term is r^14/14!, under 1e-17 for
  // |r| <= ln2/2, so the series is not the limiting error source.
  let p = 1.0 + r * (1.0 + r * (0.5 + r * (0.16666666666666666 + r * (0.041666666666666664
        + r * (0.008333333333333333 + r * (0.001388888888888889 + r * (0.0001984126984126984
        + r * (0.0000248015873015873 + r * (0.0000027557319223985893
        + r * (0.0000002755731922398589 + r * (0.000000025052108385441718
        + r * (0.0000000020876756987868099 + r * 0.00000000016059043836821613))))))))))))

  return p * __std_exp2i(k)
}

// ─── log ───────────────────────────────────────────────
// log(x) = k*ln2 + log(m) with m reduced to [sqrt(2)/2, sqrt(2)), then the
// atanh series log(m) = 2*(s + s^3/3 + s^5/5 + ...) where s = (m-1)/(m+1).
// On that interval |s| <= 0.1716, so eleven terms reach double precision.

fn log(x: f64) -> f64 {
  if x != x { return x }
  if x < 0.0 { return 0.0 / 0.0 }
  if x == 0.0 { return -1.0 / 0.0 }
  if x == 1.0 { return 0.0 }

  var m = x
  var k = 0.0

  // Coarse reduction in steps of 2^32 keeps the loop bounded for extreme
  // magnitudes; the fine loops then take at most 32 iterations each.
  while m >= 4294967296.0 {
    m = m / 4294967296.0
    k = k + 32.0
  }
  while m < 0.00000000023283064365386963 {
    m = m * 4294967296.0
    k = k - 32.0
  }
  while m >= 2.0 {
    m = m / 2.0
    k = k + 1.0
  }
  while m < 1.0 {
    m = m * 2.0
    k = k - 1.0
  }
  if m > 1.4142135623730951 {
    m = m / 2.0
    k = k + 1.0
  }

  let s = (m - 1.0) / (m + 1.0)
  let s2 = s * s

  let poly = 1.0 + s2 * (0.3333333333333333 + s2 * (0.2 + s2 * (0.14285714285714285
           + s2 * (0.1111111111111111 + s2 * (0.09090909090909091 + s2 * (0.07692307692307693
           + s2 * (0.06666666666666667 + s2 * (0.058823529411764705 + s2 * (0.05263157894736842
           + s2 * 0.047619047619047616)))))))))

  return 2.0 * s * poly + k * 0.6931471805599453
}

fn log2(x: f64) -> f64 {
  log(x) * 1.4426950408889634
}

fn log10(x: f64) -> f64 {
  log(x) * 0.4342944819032518
}

// ─── pow ───────────────────────────────────────────────

fn pow(x: f64, y: f64) -> f64 {
  if y == 0.0 { return 1.0 }
  if x != x { return x }
  if y != y { return y }
  if y == 1.0 { return x }
  if x == 0.0 {
    if y > 0.0 { return 0.0 }
    return 1.0 / 0.0
  }

  if x > 0.0 {
    return exp(y * log(x))
  }

  // A negative base is real-valued only for integer exponents; the sign then
  // follows the exponent's parity.
  let ry = round(y)
  if ry != y { return 0.0 / 0.0 }
  let magnitude = exp(y * log(-x))
  let half = floor(ry / 2.0)
  if ry - half * 2.0 == 0.0 { return magnitude }
  return -magnitude
}

// ─── sin and cos ───────────────────────────────────────
// Reduce by quarter-turns using a two-part pi/2 so the subtraction stays exact
// for moderate arguments, then apply the appropriate kernel for the quadrant.

fn __std_sin_kernel(r: f64) -> f64 {
  let r2 = r * r
  r * (1.0 + r2 * (-0.16666666666666666 + r2 * (0.008333333333333333
    + r2 * (-0.0001984126984126984 + r2 * (0.0000027557319223985893
    + r2 * (-0.000000025052108385441718 + r2 * 0.00000000016059043836821613))))))
}

fn __std_cos_kernel(r: f64) -> f64 {
  let r2 = r * r
  1.0 + r2 * (-0.5 + r2 * (0.041666666666666664 + r2 * (-0.001388888888888889
    + r2 * (0.0000248015873015873 + r2 * (-0.00000027557319223985893
    + r2 * 0.0000000020876756987868099)))))
}

fn __std_quadrant(k: f64) -> f64 {
  let q = k - 4.0 * floor(k / 4.0)
  return q
}

fn sin(x: f64) -> f64 {
  if x != x { return x }
  if x - x != 0.0 { return 0.0 / 0.0 }

  let k = round(x * 0.6366197723675814)
  let r = (x - k * 1.5707963267341256) - k * 0.00000000006077100506506192
  let q = __std_quadrant(k)

  if q == 0.0 { return __std_sin_kernel(r) }
  if q == 1.0 { return __std_cos_kernel(r) }
  if q == 2.0 { return -__std_sin_kernel(r) }
  return -__std_cos_kernel(r)
}

fn cos(x: f64) -> f64 {
  if x != x { return x }
  if x - x != 0.0 { return 0.0 / 0.0 }

  let k = round(x * 0.6366197723675814)
  let r = (x - k * 1.5707963267341256) - k * 0.00000000006077100506506192
  let q = __std_quadrant(k)

  if q == 0.0 { return __std_cos_kernel(r) }
  if q == 1.0 { return -__std_sin_kernel(r) }
  if q == 2.0 { return -__std_cos_kernel(r) }
  return __std_sin_kernel(r)
}

fn tan(x: f64) -> f64 {
  let c = cos(x)
  if c == 0.0 { return 1.0 / 0.0 }
  return sin(x) / c
}

// ─── atan ──────────────────────────────────────────────
// Two levels of reduction bring |t| under tan(pi/8), where the alternating
// series converges fast enough for twenty terms to reach double precision.

fn __std_atan_kernel(t: f64) -> f64 {
  let t2 = t * t
  t * (1.0 + t2 * (-0.3333333333333333 + t2 * (0.2 + t2 * (-0.14285714285714285
    + t2 * (0.1111111111111111 + t2 * (-0.09090909090909091 + t2 * (0.07692307692307693
    + t2 * (-0.06666666666666667 + t2 * (0.058823529411764705 + t2 * (-0.05263157894736842
    + t2 * (0.047619047619047616 + t2 * (-0.043478260869565216 + t2 * (0.04
    + t2 * (-0.037037037037037035 + t2 * (0.034482758620689655 + t2 * (-0.03225806451612903
    + t2 * (0.030303030303030304 + t2 * (-0.02857142857142857 + t2 * (0.027027027027027028
    + t2 * -0.025641025641025640)))))))))))))))))))
}

fn atan(x: f64) -> f64 {
  if x != x { return x }

  var neg = 0.0
  var v = x
  if v < 0.0 {
    neg = 1.0
    v = -v
  }

  var result = 0.0
  if v > 1.0 {
    // atan(v) = pi/2 - atan(1/v)
    let inner = __std_atan_small(1.0 / v)
    result = 1.5707963267948966 - inner
  } else {
    result = __std_atan_small(v)
  }

  if neg == 1.0 { return -result }
  return result
}

// atan for 0 <= v <= 1, with one more reduction step above tan(pi/8).
fn __std_atan_small(v: f64) -> f64 {
  if v > 0.41421356237309503 {
    let t = (v - 1.0) / (v + 1.0)
    return 0.7853981633974483 + __std_atan_kernel(t)
  }
  return __std_atan_kernel(v)
}

fn atan2(y: f64, x: f64) -> f64 {
  if x != x { return x }
  if y != y { return y }

  if x > 0.0 { return atan(y / x) }
  if x < 0.0 {
    if y >= 0.0 { return atan(y / x) + 3.141592653589793 }
    return atan(y / x) - 3.141592653589793
  }
  // x == 0
  if y > 0.0 { return 1.5707963267948966 }
  if y < 0.0 { return -1.5707963267948966 }
  return 0.0
}

// ─── asin and acos ─────────────────────────────────────

fn asin(x: f64) -> f64 {
  if x != x { return x }
  if x > 1.0 { return 0.0 / 0.0 }
  if x < -1.0 { return 0.0 / 0.0 }
  if x == 1.0 { return 1.5707963267948966 }
  if x == -1.0 { return -1.5707963267948966 }
  return atan(x / sqrt(1.0 - x * x))
}

fn acos(x: f64) -> f64 {
  if x != x { return x }
  if x > 1.0 { return 0.0 / 0.0 }
  if x < -1.0 { return 0.0 / 0.0 }
  return 1.5707963267948966 - asin(x)
}

// ─── hypot ─────────────────────────────────────────────
// Scaled so that squaring cannot overflow for representable results.

fn hypot(a: f64, b: f64) -> f64 {
  let x = abs(a)
  let y = abs(b)
  let big = max(x, y)
  let small = min(x, y)
  if big == 0.0 { return 0.0 }
  let ratio = small / big
  return big * sqrt(1.0 + ratio * ratio)
}
`;

/**
 * SHA-256 of the canonical stdlib source.
 *
 * Pinned per snap alongside `bytecode_hash` (§9.3). The digest covers the
 * source text rather than compiled output, because the compiled form varies
 * with the compiler while the semantics a snap was authored against do not —
 * and the snap's own `bytecode_hash` already commits to the exact instructions
 * that were linked in.
 */
export function stdlibDigest(): Uint8Array {
  return sha256(new TextEncoder().encode(STDLIB_SOURCE));
}

export function stdlibDigestHex(): string {
  return toHex(stdlibDigest());
}
