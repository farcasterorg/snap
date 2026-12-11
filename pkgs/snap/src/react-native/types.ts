import type { Spec } from "@json-render/core";
import type { SnapRenderState } from "../render-state";
import type { SnapTransactionResult } from "../schemas";

export type { SnapRenderState };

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
