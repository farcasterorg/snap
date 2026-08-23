/**
 * Generates the pinned floating-point reference module (FIP §9.1).
 *
 * Run: npx tsx pkgs/snap-compute/tools/build-softfloat-wasm.ts
 *
 * Emits `src/softfloat/reference.ts` containing the module bytes and their
 * SHA-256 digest. The output is checked in: the digest is a consensus
 * parameter, so the artifact must be reviewable and stable, not rebuilt at
 * install time. Re-running this script on the same input reproduces the same
 * bytes.
 *
 * Why WebAssembly is the reference rather than a soft-float port:
 * WebAssembly specifies f64 add/sub/mul/div/sqrt as IEEE 754 correctly-rounded
 * under round-to-nearest-ties-to-even, forbids flush-to-zero and
 * denormals-are-zero, forbids contraction into a fused multiply-add, and
 * forbids extended-precision intermediates. Every conforming engine must ignore
 * the host floating-point control word. That is exactly the list of failure
 * modes §9.1 exists to eliminate, already enforced by an existing spec with
 * mature multi-vendor implementations — so the reference is a few hundred bytes
 * rather than a C library every host has to port.
 *
 * The one property WebAssembly deliberately leaves open is NaN payload
 * propagation. §3.3 canonicalizes NaN at every observable boundary, which makes
 * that freedom unobservable.
 */
import { writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

// ─── Value types ───────────────────────────────────────
const I32 = 0x7f;
const I64 = 0x7e;
const F64 = 0x7c;

// ─── Instructions ──────────────────────────────────────
const LOCAL_GET = 0x20;
const END = 0x0b;

const F64_ABS = 0x99;
const F64_NEG = 0x9a;
const F64_CEIL = 0x9b;
const F64_FLOOR = 0x9c;
const F64_NEAREST = 0x9e;
const F64_SQRT = 0x9f;
const F64_ADD = 0xa0;
const F64_SUB = 0xa1;
const F64_MUL = 0xa2;
const F64_DIV = 0xa3;

const F64_EQ = 0x61;
const F64_NE = 0x62;
const F64_LT = 0x63;
const F64_GT = 0x64;
const F64_LE = 0x65;
const F64_GE = 0x66;

const F32_DEMOTE_F64 = 0xb6;
const F64_PROMOTE_F32 = 0xbb;
const F64_CONVERT_I64_S = 0xb9;

const TRUNC_SAT_PREFIX = 0xfc;
const I64_TRUNC_SAT_F64_S = 0x06;

function uleb(n: number): number[] {
  const out: number[] = [];
  do {
    let byte = n & 0x7f;
    n >>>= 7;
    if (n !== 0) byte |= 0x80;
    out.push(byte);
  } while (n !== 0);
  return out;
}

/** Length-prefixed vector of already-encoded elements. */
function vec(elements: number[][]): number[] {
  return [...uleb(elements.length), ...elements.flat()];
}

/** A section: id, byte length, payload. */
function section(id: number, payload: number[]): number[] {
  return [id, ...uleb(payload.length), ...payload];
}

interface FnDef {
  name: string;
  type: number;
  body: number[];
}

// Signatures, in the order they appear in the type section.
const TYPES: number[][] = [
  [0x60, ...vec([[F64], [F64]]), ...vec([[F64]])], // 0: (f64, f64) -> f64
  [0x60, ...vec([[F64]]), ...vec([[F64]])], //        1: (f64) -> f64
  [0x60, ...vec([[F64], [F64]]), ...vec([[I32]])], // 2: (f64, f64) -> i32
  [0x60, ...vec([[F64]]), ...vec([[I64]])], //        3: (f64) -> i64
  [0x60, ...vec([[I64]]), ...vec([[F64]])], //        4: (i64) -> f64
];

const GET0 = [LOCAL_GET, 0x00];
const GET1 = [LOCAL_GET, 0x01];

const binary = (op: number): number[] => [...GET0, ...GET1, op];
const unary = (op: number): number[] => [...GET0, op];

const FUNCTIONS: FnDef[] = [
  { name: "add", type: 0, body: binary(F64_ADD) },
  { name: "sub", type: 0, body: binary(F64_SUB) },
  { name: "mul", type: 0, body: binary(F64_MUL) },
  { name: "div", type: 0, body: binary(F64_DIV) },

  { name: "sqrt", type: 1, body: unary(F64_SQRT) },
  { name: "abs", type: 1, body: unary(F64_ABS) },
  { name: "neg", type: 1, body: unary(F64_NEG) },
  { name: "floor", type: 1, body: unary(F64_FLOOR) },
  { name: "ceil", type: 1, body: unary(F64_CEIL) },
  // f64.nearest is round-half-to-even, which is what `round` means here (§3.3).
  { name: "nearest", type: 1, body: unary(F64_NEAREST) },
  // Narrow to f32 and widen back: the rounding step of `to_f32`/`store_f32`.
  {
    name: "round_f32",
    type: 1,
    body: [...GET0, F32_DEMOTE_F64, F64_PROMOTE_F32],
  },

  { name: "eq", type: 2, body: binary(F64_EQ) },
  { name: "ne", type: 2, body: binary(F64_NE) },
  { name: "lt", type: 2, body: binary(F64_LT) },
  { name: "gt", type: 2, body: binary(F64_GT) },
  { name: "le", type: 2, body: binary(F64_LE) },
  { name: "ge", type: 2, body: binary(F64_GE) },

  {
    name: "trunc_sat_i64",
    type: 3,
    body: [...GET0, TRUNC_SAT_PREFIX, I64_TRUNC_SAT_F64_S],
  },
  { name: "convert_i64", type: 4, body: [...GET0, F64_CONVERT_I64_S] },
];

function buildModule(): Uint8Array {
  const typeSection = section(1, vec(TYPES));
  const funcSection = section(3, vec(FUNCTIONS.map((f) => uleb(f.type))));

  const exportSection = section(
    7,
    vec(
      FUNCTIONS.map((f, i) => {
        const name = [...new TextEncoder().encode(f.name)];
        return [...uleb(name.length), ...name, 0x00, ...uleb(i)];
      }),
    ),
  );

  const codeSection = section(
    10,
    vec(
      FUNCTIONS.map((f) => {
        // No locals beyond the parameters.
        const body = [0x00, ...f.body, END];
        return [...uleb(body.length), ...body];
      }),
    ),
  );

  return Uint8Array.from([
    0x00, 0x61, 0x73, 0x6d, // "\0asm"
    0x01, 0x00, 0x00, 0x00, // version 1
    ...typeSection,
    ...funcSection,
    ...exportSection,
    ...codeSection,
  ]);
}

const bytes = buildModule();

// Fail loudly here rather than at every host's startup.
new WebAssembly.Module(bytes);

const digest = createHash("sha256").update(bytes).digest("hex");
const base64 = Buffer.from(bytes).toString("base64");

// Emit as concatenated chunks so the generated file stays readable without
// embedding raw newlines inside a string literal.
const chunks = base64.match(/.{1,76}/g) ?? [base64];
const wrapped = chunks.map((c) => `  "${c}"`).join(" +\n");

const out = `// GENERATED FILE — do not edit by hand.
// Regenerate with: npx tsx pkgs/snap-compute/tools/build-softfloat-wasm.ts
//
// The pinned floating-point reference implementation (FIP §9.1). Its digest is
// a consensus parameter: changing these bytes changes the arithmetic every
// conforming implementation must reproduce, and is a consensus change.

/** SHA-256 of REFERENCE_WASM_BYTES, pinned per §12. */
export const REFERENCE_FP_DIGEST =
  "${digest}";

/** Exported function names, in module order. */
export const REFERENCE_FP_EXPORTS = [
${FUNCTIONS.map((f) => `  "${f.name}",`).join("\n")}
] as const;

const BASE64 =
${wrapped};

function decode(b64: string): Uint8Array {
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(b64, "base64"));
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export const REFERENCE_WASM_BYTES: Uint8Array = decode(BASE64.replace(/\\s+/g, ""));
`;

const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, "..", "src", "softfloat", "reference.ts");
writeFileSync(target, out);

console.log(`wrote ${target}`);
console.log(`  ${bytes.length} bytes, ${FUNCTIONS.length} exports`);
console.log(`  sha256 = ${digest}`);
