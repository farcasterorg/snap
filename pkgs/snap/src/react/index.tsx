"use client";

import type { Spec } from "@json-render/core";
import type { ReactNode } from "react";
import type { ValidationResult } from "../validator.js";
import { isV2SpecVersion } from "../constants";
import type { SnapRenderState } from "../render-state";
import type { SnapTransactionResult } from "../schemas";
import type { SnapInputSink } from "../input-context";
import { SnapCardV1 } from "./v1/snap-view";
import { SnapCardV2 } from "./v2/snap-view";

export {
  SnapInputProvider,
  useSnapInput,
  type SnapInputSignal,
  type SnapInputSink,
} from "../input-context";

// ─── Public types ──────────────────────────────────────

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/**
 * Compute envelope as it appears on the wire. This mirrors the input side of
 * `snapComputeSchema` — every field the author may omit is optional here, and
 * defaults are resolved by validation rather than by consumers of this type.
 */
export type SnapCompute = {
  bytecode: string;
  entrypoint?: string;
  execution_mode?: "finite" | "continuous";
  gas_limit?: number;
  capabilities?: Array<
    | "shared_state"
    | "user_state"
    | "cast"
    | "react"
    | "user_data"
    | `link:${string}`
  >;
  exports?: string[];
  state_schema?: Record<string, string>;
  /** Inputs the snap listens for, so a client can render controls (§2, §6.4). */
  inputs?: Array<{
    name: string;
    kind: "button" | "axis";
    label?: string;
  }>;
  heap_size?: number;
  // Continuous only.
  tick_rate?: number;
  tick_gas_limit?: number;
  session_gas_limit?: number;
  checkpoint_interval?: number;
};

export type SnapPage = {
  version: string;
  theme?: { accent?: string };
  effects?: string[];
  compute?: SnapCompute;
  ui: Spec;
};

export type SnapSendTransactionParams = {
  chainId: string;
  to: string;
  data?: string;
  value?: string;
  gas?: string;
  gasPrice?: string;
  maxFeePerGas?: string;
  maxPriorityFeePerGas?: string;
};

export type SnapActionHandlers = {
  submit: (target: string, inputs: Record<string, JsonValue>) => void;
  open_url: (target: string) => void;
  open_snap: (target: string) => void;
  open_mini_app: (target: string) => void;
  view_cast: (params: { hash: string }) => void;
  view_profile: (params: { fid: number }) => void;
  view_channel: (params: { channelKey: string }) => void;
  compose_cast: (params: {
    text?: string;
    channelKey?: string;
    embeds?: string[];
  }) => void;
  view_token: (params: { token: string }) => void;
  send_token: (params: {
    token: string;
    amount?: string;
    recipientFid?: number;
    recipientAddress?: string;
  }) => void;
  swap_token: (params: { sellToken?: string; buyToken?: string }) => void;
  send_transaction?: (
    params: SnapSendTransactionParams,
  ) => void | Promise<void | SnapTransactionResult>;
};

export type { SnapRenderState };

// ─── SnapCard ────────────────────────────────────────

export function SnapCard({
  snap,
  handlers,
  loading = false,
  appearance = "dark",
  maxWidth = 480,
  showOverflowWarning = false,
  onValidationError,
  validationErrorFallback,
  actionError,
  plain = false,
  loadingOverlay,
  initialRenderState,
  onRenderStateChange,
  onInput,
}: {
  snap: SnapPage;
  handlers: SnapActionHandlers;
  loading?: boolean;
  appearance?: "light" | "dark";
  maxWidth?: number;
  /** When true, extends to 700px and shows a warning overlay below 500px. When false, clips at 500px. Only applies to v2 snaps. */
  showOverflowWarning?: boolean;
  onValidationError?: (result: ValidationResult) => void;
  validationErrorFallback?: ReactNode;
  /** Server-side action error message to display inline. */
  actionError?: string | null;
  /** When true, renders without card frame (no border, background, or padding). */
  plain?: boolean;
  /** Custom content rendered while `loading` is true. Pass `null` to render nothing. */
  loadingOverlay?: ReactNode;
  /** JSON-render local state used to seed this presenter mount. */
  initialRenderState?: SnapRenderState;
  /** Called with the full JSON-render local state after state changes. */
  onRenderStateChange?: (state: SnapRenderState) => void;
  /**
   * Sink for on-surface controls. Separate from `handlers` because continuous
   * input is a stream of values, not a discrete action the host routes.
   */
  onInput?: SnapInputSink;
}) {
  // Compute (2.1) renders through the v2 presenter: it adds an envelope and the
  // `canvas` element, not a different element set.
  if (isV2SpecVersion(snap.version)) {
    return (
      <SnapCardV2
        snap={snap}
        handlers={handlers}
        loading={loading}
        appearance={appearance}
        maxWidth={maxWidth}
        showOverflowWarning={showOverflowWarning}
        onValidationError={onValidationError}
        validationErrorFallback={validationErrorFallback}
        actionError={actionError}
        plain={plain}
        loadingOverlay={loadingOverlay}
        initialRenderState={initialRenderState}
        onRenderStateChange={onRenderStateChange}
        onInput={onInput}
      />
    );
  }

  return (
    <SnapCardV1
      snap={snap}
      handlers={handlers}
      loading={loading}
      appearance={appearance}
      maxWidth={maxWidth}
      actionError={actionError}
      plain={plain}
      loadingOverlay={loadingOverlay}
      initialRenderState={initialRenderState}
      onRenderStateChange={onRenderStateChange}
      onInput={onInput}
    />
  );
}
