// GENERATED FILE — do not edit by hand.
// Regenerate with: npx tsx pkgs/snap-compute/tools/build-softfloat-wasm.ts
//
// The pinned floating-point reference implementation (FIP §9.1). Its digest is
// a consensus parameter: changing these bytes changes the arithmetic every
// conforming implementation must reproduce, and is a consensus change.

/** SHA-256 of REFERENCE_WASM_BYTES, pinned per §12. */
export const REFERENCE_FP_DIGEST =
  "1c19bc52d42187cdfd1829e2caf4627cda2a615155fc3cf3d4dac8817e627748";

/** Exported function names, in module order. */
export const REFERENCE_FP_EXPORTS = [
  "add",
  "sub",
  "mul",
  "div",
  "sqrt",
  "abs",
  "neg",
  "floor",
  "ceil",
  "nearest",
  "round_f32",
  "eq",
  "ne",
  "lt",
  "gt",
  "le",
  "ge",
  "trunc_sat_i64",
  "convert_i64",
] as const;

const BASE64 =
  "AGFzbQEAAAABHAVgAnx8AXxgAXwBfGACfHwBf2ABfAF+YAF+AXwDFBMAAAAAAQEBAQEBAQICAgIC" +
  "AgMEB40BEwNhZGQAAANzdWIAAQNtdWwAAgNkaXYAAwRzcXJ0AAQDYWJzAAUDbmVnAAYFZmxvb3IA" +
  "BwRjZWlsAAgHbmVhcmVzdAAJCXJvdW5kX2YzMgAKAmVxAAsCbmUADAJsdAANAmd0AA4CbGUADwJn" +
  "ZQAQDXRydW5jX3NhdF9pNjQAEQtjb252ZXJ0X2k2NAASCokBEwcAIAAgAaALBwAgACABoQsHACAA" +
  "IAGiCwcAIAAgAaMLBQAgAJ8LBQAgAJkLBQAgAJoLBQAgAJwLBQAgAJsLBQAgAJ4LBgAgALa7CwcA" +
  "IAAgAWELBwAgACABYgsHACAAIAFjCwcAIAAgAWQLBwAgACABZQsHACAAIAFmCwYAIAD8BgsFACAA" +
  "uQs=";

function decode(b64: string): Uint8Array {
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(b64, "base64"));
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export const REFERENCE_WASM_BYTES: Uint8Array = decode(BASE64.replace(/\s+/g, ""));
