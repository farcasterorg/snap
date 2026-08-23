/**
 * String semantics (FIP §3.2, §3.3).
 *
 * Strings are UTF-8 with a 64 KiB maximum, and `str_len` is defined as "length
 * in chars". JavaScript strings are sequences of UTF-16 code units, so `.length`
 * answers neither question: it counts a 4-byte emoji as 2 and a 3-byte CJK
 * character as 1.
 *
 * This module fixes both to the definitions an implementation in another
 * language would naturally reach:
 *   - the size limit is measured in UTF-8 bytes, since that is what the wire
 *     format and the constant pool store;
 *   - "chars" are Unicode scalar values (code points), since that is what a
 *     Rust `char` or a Go rune counts, and slicing by code unit would let a
 *     program split a surrogate pair and produce a string that is not valid
 *     UTF-8 at all.
 */

export const MAX_STRING_BYTES = 64 * 1024;

const encoder = new TextEncoder();

/** Length in UTF-8 bytes — the measure the 64 KiB limit applies to. */
export function utf8Length(s: string): number {
  return encoder.encode(s).length;
}

/** Length in Unicode code points — the measure `str_len` reports. */
export function codePointLength(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/** Code points as an array, for index-based operations. */
export function toCodePoints(s: string): string[] {
  return Array.from(s);
}

/**
 * Substring by code point index, clamped to the string's bounds.
 *
 * Negative indices clamp to 0 rather than counting from the end: the spec gives
 * `str_slice` a plain `(start, end)` signature with no wrap-around behavior, and
 * inventing one here would be a divergence from any implementation that reads
 * it literally.
 */
export function sliceCodePoints(s: string, start: number, end: number): string {
  const cps = toCodePoints(s);
  const lo = Math.max(0, Math.min(start, cps.length));
  const hi = Math.max(lo, Math.min(end, cps.length));
  return cps.slice(lo, hi).join("");
}

/** Index of `needle` in `haystack` in code points, or -1. */
export function findCodePoint(haystack: string, needle: string): number {
  const unitIndex = haystack.indexOf(needle);
  if (unitIndex < 0) return -1;
  // Convert the UTF-16 code-unit index the host gave us into a code point index.
  return codePointLength(haystack.slice(0, unitIndex));
}

/**
 * Case conversion is locale-independent.
 *
 * `toUpperCase` without a locale is defined by the Unicode Default Case
 * Conversion algorithm and does not consult the host locale, so it is
 * deterministic. `toLocaleUpperCase` would not be, and must never be used here:
 * the Turkish dotless-i mapping alone would make a snap's output depend on the
 * device's language setting.
 */
export function toUpper(s: string): string {
  return s.toUpperCase();
}

export function toLower(s: string): string {
  return s.toLowerCase();
}

/**
 * Trim ASCII and Unicode whitespace.
 *
 * `String.prototype.trim` is specified against a fixed set of code points
 * (WhiteSpace plus LineTerminator), not a locale- or version-dependent one, so
 * it is stable across engines.
 */
export function trim(s: string): string {
  return s.trim();
}

/**
 * Compare two strings by Unicode code point.
 *
 * JavaScript's `<` compares UTF-16 code units, which orders surrogate pairs
 * (U+10000 and above) *before* U+E000–U+FFFF — the opposite of both code point
 * order and UTF-8 byte order. An implementation comparing raw UTF-8 bytes would
 * disagree with the host operator on exactly that range.
 */
export function compareCodePoints(a: string, b: string): number {
  if (a === b) return 0;
  const ca = toCodePoints(a);
  const cb = toCodePoints(b);
  const n = Math.min(ca.length, cb.length);
  for (let i = 0; i < n; i++) {
    const x = ca[i]!.codePointAt(0)!;
    const y = cb[i]!.codePointAt(0)!;
    if (x !== y) return x < y ? -1 : 1;
  }
  return ca.length === cb.length ? 0 : ca.length < cb.length ? -1 : 1;
}

/**
 * Canonical f64 → string conversion for `to_str` and string concatenation.
 *
 * This is a determinism surface, because a formatted float can flow into a
 * state write and therefore into a bundle the network compares byte-for-byte.
 * Native formatters disagree: the same double prints as `1e+21` in JavaScript
 * and `1000000000000000000000` in Rust, and `-0` prints as `0` in JavaScript but
 * `-0` in Rust and Go.
 *
 * The pinned form is ECMAScript's `Number::toString` (ECMA-262 §6.1.6.1.20) —
 * shortest round-tripping decimal, with the exponent threshold at 1e21 and
 * 1e-7, `Infinity`/`-Infinity`/`NaN` spelled out, and negative zero rendered as
 * `0`. It is chosen because it is fully specified and needs no code here; an
 * implementation in another language must reproduce this algorithm rather than
 * call its own formatter.
 */
export function formatF64(v: number): string {
  return String(v);
}

export function assertStringSize(s: string): string {
  const bytes = utf8Length(s);
  if (bytes > MAX_STRING_BYTES) {
    throw new Error(
      `String exceeds max length (${bytes} > ${MAX_STRING_BYTES} UTF-8 bytes)`,
    );
  }
  return s;
}
