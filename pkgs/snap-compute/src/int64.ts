/**
 * Two's-complement 64-bit integer semantics (FIP §9.4, "Integer edges").
 *
 * The operand stack's `i64` is a 64-bit type, but JavaScript's BigInt is
 * arbitrary precision. Without explicit wrapping, `2^63 + 1` stays representable
 * here and does not on an implementation using a real i64 — a divergence that
 * only shows up as a rejected bundle. Every arithmetic result is therefore
 * wrapped back into range at the point it is produced.
 *
 * Shift counts are a second, sharper case: `1n << 10_000_000_000n` is a valid
 * BigInt operation that allocates gigabytes, so an unmasked shift is a memory
 * exhaustion vector as well as a correctness one.
 */

// Written as literals rather than `2n ** 63n` so the module compiles under any
// TypeScript target that supports BigInt at all.
export const I64_MIN = -9223372036854775808n;
export const I64_MAX = 9223372036854775807n;

/** Wrap into the signed 64-bit range, two's complement. */
export function wrapI64(v: bigint): bigint {
  return BigInt.asIntN(64, v);
}

export function addI64(a: bigint, b: bigint): bigint {
  return wrapI64(a + b);
}

export function subI64(a: bigint, b: bigint): bigint {
  return wrapI64(a - b);
}

export function mulI64(a: bigint, b: bigint): bigint {
  return wrapI64(a * b);
}

/**
 * Truncating signed division. Division by zero traps (§3.3).
 *
 * `I64_MIN / -1` also traps. Its true quotient is `2^63`, which no i64 can
 * hold, and the ecosystem is split on what to do: x86's `idiv` faults,
 * WebAssembly's `i64.div_s` traps, while Rust's `wrapping_div` and Go wrap to
 * `I64_MIN`. §9.4 lists the case as a required conformance vector without
 * saying which, so it has to be decided somewhere.
 *
 * Trapping is chosen for the same reason §9.1 pins WebAssembly for floats: an
 * implementation that lowers i64 arithmetic straight to Wasm is then correct by
 * construction rather than by remembering a special case. It is also the safer
 * failure — wrapping silently returns a negative number from dividing two
 * values whose true quotient is positive, which propagates rather than halts.
 */
export function divI64(a: bigint, b: bigint): bigint {
  if (b === 0n) throw new Error("Division by zero");
  if (a === I64_MIN && b === -1n) {
    throw new Error("Integer overflow: i64::MIN / -1 is not representable");
  }
  return wrapI64(a / b);
}

/**
 * Remainder with the sign of the dividend. Modulo by zero traps.
 *
 * `I64_MIN % -1` does *not* trap: its result is 0, which is representable.
 * WebAssembly's `i64.rem_s` agrees — it traps only on a zero divisor. The `-1`
 * case is special-cased because computing it through the quotient would
 * overflow on a hardware implementation even though the remainder itself is
 * fine.
 */
export function modI64(a: bigint, b: bigint): bigint {
  if (b === 0n) throw new Error("Division by zero");
  if (b === -1n) return 0n;
  return wrapI64(a % b);
}

export function negI64(a: bigint): bigint {
  return wrapI64(-a);
}

/**
 * Shift counts are taken modulo 64, matching WebAssembly and every mainstream
 * 64-bit ISA. A negative count is interpreted through the same modulo, so the
 * operation is total.
 */
function shiftCount(b: bigint): bigint {
  return ((b % 64n) + 64n) % 64n;
}

export function shlI64(a: bigint, b: bigint): bigint {
  return wrapI64(a << shiftCount(b));
}

/** Arithmetic (sign-propagating) right shift. */
export function shrI64(a: bigint, b: bigint): bigint {
  return wrapI64(a >> shiftCount(b));
}

export function andI64(a: bigint, b: bigint): bigint {
  return wrapI64(a & b);
}

export function orI64(a: bigint, b: bigint): bigint {
  return wrapI64(a | b);
}

export function xorI64(a: bigint, b: bigint): bigint {
  return wrapI64(a ^ b);
}

export function absI64(a: bigint): bigint {
  // `abs(I64_MIN)` is not representable; wrapping returns I64_MIN, which is the
  // same result two's-complement negation gives.
  return a < 0n ? wrapI64(-a) : wrapI64(a);
}
