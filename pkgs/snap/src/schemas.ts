import { z } from "zod";
import type { Spec } from "@json-render/core";
import {
  COMPUTE_DEFAULT_CHECKPOINT_INTERVAL,
  COMPUTE_DEFAULT_ENTRYPOINT,
  COMPUTE_DEFAULT_GAS_LIMIT,
  COMPUTE_DEFAULT_HEAP_SIZE,
  COMPUTE_DEFAULT_SESSION_GAS_LIMIT,
  COMPUTE_DEFAULT_TICK_GAS_LIMIT,
  COMPUTE_DEFAULT_TICK_RATE,
  COMPUTE_MAX_CHECKPOINT_INTERVAL,
  COMPUTE_MIN_CHECKPOINT_INTERVAL,
  COMPUTE_MAX_GAS_LIMIT,
  COMPUTE_MAX_HEAP_SIZE,
  COMPUTE_MAX_SESSION_GAS_LIMIT,
  COMPUTE_MAX_TICK_GAS_LIMIT,
  COMPUTE_MAX_TICK_RATE,
  COMPUTE_MAX_INPUTS,
  COMPUTE_INPUT_NAME_MAX_CHARS,
  COMPUTE_INPUT_LABEL_MAX_CHARS,
  SNAP_INPUT_KINDS,
  EFFECT_VALUES,
  isSnapCapability,
  SNAP_EXECUTION_MODES,
  SUPPORTED_SPEC_VERSIONS,
  type SpecVersion,
} from "./constants";
import { DEFAULT_THEME_ACCENT, PALETTE_COLOR_VALUES } from "./colors";

// ─── Theme ─────────────────────────────────────────────

const themeAccentSchema = z.enum(PALETTE_COLOR_VALUES, {
  message: `accent must be a palette color: ${PALETTE_COLOR_VALUES.join(", ")}`,
});

const themeSchema = z
  .object({
    accent: themeAccentSchema.default(DEFAULT_THEME_ACCENT),
  })
  .strict();

// ─── Snap response ─────────────────────────────────────
// `ui` is a json-render Spec — validated by the catalog at runtime,
// typed here via the json-render Spec type.

// ─── Compute ──────────────────────────────────────────

/**
 * Fields that only mean something under `execution_mode: "continuous"`.
 * The bytecode header pins `tick_rate` to 0 in finite mode (§3.4), so a finite
 * envelope carrying one of these can never agree with its own bytecode.
 */
const CONTINUOUS_ONLY_FIELDS = [
  "tick_rate",
  "tick_gas_limit",
  "session_gas_limit",
  "checkpoint_interval",
] as const;

/**
 * One declared input.
 *
 * `kind` is load-bearing rather than cosmetic: §6.4 encodes a button as a
 * single byte and an axis as a quantized i16 in units of 1/32768, so a client
 * needs it both to build the right control and to encode the value correctly.
 */
const computeInputSchema = z
  .object({
    /** Canonical name, matching `SnapInputEvent.type`. */
    name: z.string().min(1).max(COMPUTE_INPUT_NAME_MAX_CHARS),
    kind: z.enum(SNAP_INPUT_KINDS),
    /** Display label; the name is used when absent. */
    label: z.string().max(COMPUTE_INPUT_LABEL_MAX_CHARS).optional(),
  })
  .strict();

export type SnapComputeInput = z.infer<typeof computeInputSchema>;

const computeEnvelopeSchema = z
  .object({
    bytecode: z.string(),
    // Mode-dependent default ("main" finite / "tick" continuous), applied below.
    entrypoint: z.string().optional(),
    execution_mode: z.enum(SNAP_EXECUTION_MODES).default("finite"),
    gas_limit: z
      .number()
      .int()
      .positive()
      .max(COMPUTE_MAX_GAS_LIMIT)
      .default(COMPUTE_DEFAULT_GAS_LIMIT),
    capabilities: z
      .array(
        z.string().refine(isSnapCapability, {
          message:
            "capability must be a known capability or a type-scoped link capability such as link:follow",
        }),
      )
      .optional(),
    exports: z.array(z.string()).optional(),
    state_schema: z.record(z.string(), z.string()).optional(),

    /**
     * Inputs the snap listens for, so a client can render controls.
     *
     * Optional: a snap driven entirely by simulation needs none, and omitting
     * it means the client offers no controls rather than guessing at some.
     */
    inputs: z
      .array(computeInputSchema)
      .max(COMPUTE_MAX_INPUTS)
      .optional(),

    // A finite snap may request a typed heap; continuous snaps default to one.
    heap_size: z.number().int().nonnegative().max(COMPUTE_MAX_HEAP_SIZE).optional(),

    // Continuous only.
    tick_rate: z.number().int().positive().max(COMPUTE_MAX_TICK_RATE).optional(),
    tick_gas_limit: z
      .number()
      .int()
      .positive()
      .max(COMPUTE_MAX_TICK_GAS_LIMIT)
      .optional(),
    session_gas_limit: z
      .number()
      .int()
      .positive()
      .max(COMPUTE_MAX_SESSION_GAS_LIMIT)
      .optional(),
    checkpoint_interval: z
      .number()
      .int()
      .min(COMPUTE_MIN_CHECKPOINT_INTERVAL)
      .max(COMPUTE_MAX_CHECKPOINT_INTERVAL)
      .optional(),
  })
  .strict();

export const snapComputeSchema = computeEnvelopeSchema
  .superRefine((env, ctx) => {
    // Duplicate names would make an event ambiguous: two controls would emit
    // the same `type` and the snap could not tell them apart.
    const seen = new Set<string>();
    for (const [index, input] of (env.inputs ?? []).entries()) {
      if (seen.has(input.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["inputs", index, "name"],
          message: `Duplicate input name "${input.name}"`,
        });
      }
      seen.add(input.name);
    }

    if (env.execution_mode !== "finite") return;
    for (const field of CONTINUOUS_ONLY_FIELDS) {
      if (env[field] !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `${field} is only valid when execution_mode is "continuous"`,
        });
      }
    }
  })
  // Resolve mode-dependent defaults so hosts read concrete numbers rather than
  // re-deriving them (and disagreeing about them) at each call site.
  .transform((env) => ({
    ...env,
    entrypoint: env.entrypoint ?? COMPUTE_DEFAULT_ENTRYPOINT[env.execution_mode],
    heap_size:
      env.heap_size ??
      (env.execution_mode === "continuous" ? COMPUTE_DEFAULT_HEAP_SIZE : 0),
    tick_rate:
      env.execution_mode === "continuous"
        ? (env.tick_rate ?? COMPUTE_DEFAULT_TICK_RATE)
        : 0,
    tick_gas_limit:
      env.execution_mode === "continuous"
        ? (env.tick_gas_limit ?? COMPUTE_DEFAULT_TICK_GAS_LIMIT)
        : undefined,
    session_gas_limit:
      env.execution_mode === "continuous"
        ? (env.session_gas_limit ?? COMPUTE_DEFAULT_SESSION_GAS_LIMIT)
        : undefined,
    checkpoint_interval:
      env.execution_mode === "continuous"
        ? (env.checkpoint_interval ?? COMPUTE_DEFAULT_CHECKPOINT_INTERVAL)
        : undefined,
  }));

export type SnapCompute = z.infer<typeof snapComputeSchema>;

// ─── Snap response ────────────────────────────────────

export const snapResponseSchema = z
  .object({
    version: z.enum(SUPPORTED_SPEC_VERSIONS),
    theme: themeSchema.optional().default({ accent: DEFAULT_THEME_ACCENT }),
    effects: z.array(z.enum(EFFECT_VALUES)).optional(),
    compute: snapComputeSchema.optional(),
    ui: z.custom<Spec>(
      (val) =>
        val != null &&
        typeof val === "object" &&
        "root" in val &&
        "elements" in val,
      { message: "ui must be a json-render Spec with root and elements" },
    ),
  })
  .strict();

export type SnapResponse = z.infer<typeof snapResponseSchema>;

/**
 * Permissive element input type for snap handler authors.
 * Allows dynamic element construction without requiring exact UIElement types.
 */
export type SnapElementInput = {
  type: string;
  props?: Record<string, unknown>;
  children?: string[];
  on?: Record<string, unknown>;
  [key: string]: unknown;
};

/**
 * Permissive input type for the `ui` field in snap handler return values.
 * Accepts dynamically-built element maps (e.g. `Record<string, SnapElementInput>`)
 * without requiring exact UIElement types.
 */
export type SnapSpecInput = {
  root: string;
  elements: Record<string, SnapElementInput>;
  state?: Record<string, unknown>;
};

/**
 * Return type for snap handler functions.
 * Uses permissive input types so handlers can build elements dynamically
 * without type casts. Runtime validation via the Zod schema still catches invalid shapes.
 */
export type SnapHandlerResult = {
  version: SpecVersion;
  theme?: { accent?: z.input<typeof themeAccentSchema> };
  effects?: z.input<typeof snapResponseSchema>["effects"];
  compute?: z.input<typeof snapComputeSchema>;
  ui: SnapSpecInput;
};

// ─── POST payload ──────────────────────────────────────

const postInputValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
]);

const standaloneSurfaceSchema = z.object({
  type: z.literal("standalone"),
});

const castSurfaceSchema = z.object({
  type: z.literal("cast"),
  cast: z.object({
    hash: z.string(),
    author: z.object({
      fid: z.number().int().nonnegative(),
    }),
  }),
});

const surfaceSchema = z.discriminatedUnion("type", [
  castSurfaceSchema,
  standaloneSurfaceSchema,
]);

const fidSchema = z.number().int().nonnegative();
const userSchema = z.object({ fid: fidSchema });

const basePayloadSchema = z
  .object({
    fid: fidSchema.optional(), // deprecated in favor of user.fid
    timestamp: z.number().int(),
    audience: z.string(),
    user: userSchema,
    surface: surfaceSchema,
  })
  .strip();

const snapSendTransactionParamsSchema = z
  .object({
    chainId: z.string(),
    to: z.string(),
    data: z.string().optional(),
    value: z.string().optional(),
    gas: z.string().optional(),
    gasPrice: z.string().optional(),
    maxFeePerGas: z.string().optional(),
    maxPriorityFeePerGas: z.string().optional(),
  })
  .strict();

export type SnapSendTransactionParams = z.infer<
  typeof snapSendTransactionParamsSchema
>;

const snapTransactionSuccessSchema = z
  .object({
    success: z.literal(true),
    transactionHash: z.string(),
  })
  .strict();

const snapTransactionFailureSchema = z
  .object({
    success: z.literal(false),
    reason: z
      .enum(["rejected_by_user", "failed", "unknown"])
      .optional()
      .default("unknown"),
    message: z.string().optional(),
    code: z.union([z.string(), z.number()]).optional(),
    transactionHash: z.string().optional(),
  })
  .strict();

export const snapTransactionResultSchema = z.discriminatedUnion("success", [
  snapTransactionSuccessSchema,
  snapTransactionFailureSchema,
]);

export type SnapTransactionResult = z.infer<
  typeof snapTransactionResultSchema
>;

export const payloadSchema = basePayloadSchema
  .extend({
    inputs: z.record(z.string(), postInputValueSchema).default({}),
  })
  .strip();

export type SnapPayload = z.infer<typeof payloadSchema>;

/** JFS payload shape for POST minus deprecated `fid`; used for GET auth via payload header. */
export const getPayloadSchema = payloadSchema.omit({ inputs: true, fid: true });

export type SnapGetPayload = z.infer<typeof getPayloadSchema>;

export const ACTION_TYPE_GET = "get" as const;
export const ACTION_TYPE_POST = "post" as const;
export const ACTION_TYPE_TRANSACTION_RESULT = "transaction_result" as const;

const snapGetActionSchema = z.object({
  type: z.literal(ACTION_TYPE_GET),
  user: userSchema.optional(),
  timestamp: z.number().int().optional(),
  audience: z.string().optional(),
  surface: surfaceSchema.optional(),
});

export type SnapGetAction = z.infer<typeof snapGetActionSchema>;

const snapPostActionSchema = payloadSchema.extend({
  type: z.literal(ACTION_TYPE_POST),
});

export type SnapPostAction = z.infer<typeof snapPostActionSchema>;

export const transactionResultPayloadSchema = basePayloadSchema
  .extend({
    type: z.literal(ACTION_TYPE_TRANSACTION_RESULT),
    transaction: z
      .object({
        request: snapSendTransactionParamsSchema,
        result: snapTransactionResultSchema,
      })
      .strict(),
  })
  .strip();

export type SnapTransactionResultPayload = z.infer<
  typeof transactionResultPayloadSchema
>;

export type SnapTransactionResultAction = SnapTransactionResultPayload;

export const snapActionSchema = z.discriminatedUnion("type", [
  snapGetActionSchema,
  snapPostActionSchema,
  transactionResultPayloadSchema,
]);

export type SnapAction = z.infer<typeof snapActionSchema>;

export type SnapContext = {
  action: SnapAction;
  request: Request;
};

export type SnapFunction = (ctx: SnapContext) => Promise<SnapHandlerResult>;
