/**
 * Source of truth for normalization/unwrap logic: `apps/emulator/src/lib/snapProxyNormalize.ts`.
 * Duplicated here so the native emulator stays self-contained.
 */

import type { Spec } from "@json-render/core";

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/**
 * Declared device input a continuous snap reads from its tick trace (§6.4).
 *
 * `kind` matches `SnapInputDeclaration.kind` in the protocol, which admits only
 * these two. A two-dimensional control is not a third kind: it reports one axis
 * event per degree of freedom, named `<control>_x` and `<control>_y`.
 */
export type SnapInputDeclaration = {
  name: string;
  kind: "button" | "axis";
  label?: string;
};

/**
 * Compute envelope as it appears on the wire.
 *
 * Every field the author may omit is optional here; defaults are resolved by
 * validation rather than by consumers of this type.
 */
export type SnapCompute = {
  bytecode: string;
  entrypoint?: string;
  execution_mode?: "finite" | "continuous";
  gas_limit?: number;
  capabilities?: string[];
  exports?: string[];
  state_schema?: Record<string, string>;
  tick_rate?: number;
  tick_gas_limit?: number;
  session_gas_limit?: number;
  checkpoint_interval?: number;
  heap_size?: number;
  inputs?: SnapInputDeclaration[];
};

export type SnapPageResponse = {
  version: string;
  theme?: { accent?: string };
  effects?: string[];
  compute?: SnapCompute;
  ui: Spec;
};

/** Validate that the response has the expected spec shape. */
function validateSpec(
  spec: unknown,
): spec is SnapPageResponse["ui"] {
  if (!spec || typeof spec !== "object") return false;
  const s = spec as Record<string, unknown>;
  return (
    typeof s.root === "string" &&
    typeof s.elements === "object" &&
    s.elements !== null &&
    !Array.isArray(s.elements)
  );
}

/** Unwrap response and validate shape. */
export function parseSnapPayload(payload: unknown): SnapPageResponse {
  if (!payload || typeof payload !== "object") {
    throw new Error("Snap response is not valid JSON");
  }

  const candidate = payload as Record<string, unknown>;

  if (typeof candidate.version !== "string") {
    throw new Error("Snap response must include version");
  }

  if (!validateSpec(candidate.ui)) {
    throw new Error(
      'Snap response must include ui: { root: "...", elements: { ... } }',
    );
  }

  return {
    version: candidate.version,
    theme: candidate.theme as SnapPageResponse["theme"],
    effects: candidate.effects as SnapPageResponse["effects"],
    compute: candidate.compute as SnapPageResponse["compute"],
    ui: candidate.ui as SnapPageResponse["ui"],
  };
}

/** Prefer inner `{ version, spec }` for Zod validation. */
export function unwrapSnapResponseJsonForValidation(json: unknown): unknown {
  if (
    json &&
    typeof json === "object" &&
    !Array.isArray(json) &&
    "snap" in json &&
    (json as { snap?: unknown }).snap &&
    typeof (json as { snap: unknown }).snap === "object"
  ) {
    return (json as { snap: unknown }).snap;
  }
  return json;
}
