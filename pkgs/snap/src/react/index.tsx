"use client";

import type { Spec } from "@json-render/core";
import { snapJsonRenderCatalog } from "../ui/index.js";
import { SnapCatalogView } from "./catalog-renderer";
import { SnapPreviewAccentProvider } from "./accent-context";
import { SnapInputProvider, type SnapInputSink } from "../input-context";
import { snapPageStructureKey } from "../page-structure-key";

export {
  SnapInputProvider,
  useSnapInput,
  type SnapInputSignal,
  type SnapInputSink,
} from "../input-context";
import { resolveSnapPaletteHex } from "./lib/resolve-palette-hex";
import { snapPreviewPrimaryCssProperties } from "./lib/preview-primary-css";
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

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
    "shared_state" | "user_state" | "cast" | "react" | "link" | "user_data"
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

export type SnapActionHandlers = {
  submit: (target: string, inputs: Record<string, JsonValue>) => void;
  open_url: (target: string) => void;
  open_mini_app: (target: string) => void;
  view_cast: (params: { hash: string }) => void;
  view_profile: (params: { fid: number }) => void;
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
  swap_token: (params: {
    sellToken?: string;
    buyToken?: string;
  }) => void;
};

// ─── Internal helpers ──────────────────────────────────

function applyStatePaths(
  model: Record<string, unknown>,
  changes: { path: string; value: unknown }[] | Record<string, unknown>,
): void {
  const entries = Array.isArray(changes)
    ? changes.map((c) => [c.path, c.value] as const)
    : Object.entries(changes);
  for (const [path, value] of entries) {
    const trimmed = path.startsWith("/") ? path : `/${path}`;
    const parts = trimmed.split("/").filter(Boolean);
    if (parts.length < 2) continue;
    const [top, ...rest] = parts;
    if (top === "inputs") {
      if (typeof model.inputs !== "object" || model.inputs === null) {
        model.inputs = {};
      }
      const inputs = model.inputs as Record<string, unknown>;
      if (rest.length === 1) {
        inputs[rest[0]!] = value;
      }
      continue;
    }
    if (top === "theme") {
      if (typeof model.theme !== "object" || model.theme === null) {
        model.theme = {};
      }
      const theme = model.theme as Record<string, unknown>;
      if (rest.length === 1) {
        theme[rest[0]!] = value;
      }
    }
  }
}

const CONFETTI_COLORS = [
  "#8B5CF6",
  "#EC4899",
  "#3B82F6",
  "#10B981",
  "#F59E0B",
  "#EF4444",
  "#06B6D4",
];

function ConfettiOverlay() {
  const pieces = useMemo(
    () =>
      Array.from({ length: 80 }, (_, i) => ({
        id: i,
        left: Math.random() * 100,
        delay: Math.random() * 1.2,
        duration: 2.5 + Math.random() * 2,
        color:
          CONFETTI_COLORS[Math.floor(Math.random() * CONFETTI_COLORS.length)],
        size: 6 + Math.random() * 8,
        rotation: Math.random() * 360,
      })),
    [],
  );

  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        overflow: "hidden",
        pointerEvents: "none",
        zIndex: 20,
      }}
    >
      {pieces.map(({ id, left, delay, duration, color, size, rotation }) => (
        <div
          key={id}
          style={{
            position: "absolute",
            left: `${left}%`,
            top: -20,
            width: size,
            height: size * 0.6,
            backgroundColor: color,
            borderRadius: 2,
            transform: `rotate(${rotation}deg)`,
            animation: `confettiFall ${duration}s ease-in ${delay}s forwards`,
          }}
        />
      ))}
      <style>{`@keyframes confettiFall{0%{top:-20px;opacity:1;transform:rotate(0deg) translateX(0)}50%{opacity:1}100%{top:110%;opacity:0;transform:rotate(720deg) translateX(${Math.random() > 0.5 ? "" : "-"}40px)}}`}</style>
    </div>
  );
}

const PALETTE = [
  "gray",
  "blue",
  "red",
  "amber",
  "green",
  "teal",
  "purple",
  "pink",
] as const;

// ─── SnapView ──────────────────────────────────────────

export function SnapView({
  snap,
  handlers,
  loading = false,
  appearance = "dark",
  onInput,
}: {
  snap: SnapPage;
  handlers: SnapActionHandlers;
  loading?: boolean;
  appearance?: "light" | "dark";
  /**
   * Sink for on-surface controls. Separate from `handlers` because continuous
   * input is a stream of values, not a discrete action the host routes.
   */
  onInput?: SnapInputSink;
}) {
  const spec = snap.ui;

  /**
   * Identity of the *page*, as opposed to the frame.
   *
   * A continuous session hands us a freshly built spec on every tick — the
   * retained scene is serialized anew each frame — so spec identity says
   * nothing about whether the user navigated. Keying on structure instead
   * means a tick that only patches props is reconciled, while a genuinely new
   * page still remounts.
   */
  const structureKey = useMemo(() => snapPageStructureKey(spec), [spec]);

  /**
   * Held stable across frames for the same reason: this is handed to the
   * renderer as `state`, and a new object every tick would reset controlled
   * inputs sixty times a second. `state` is small, so comparing its content is
   * cheaper than the churn.
   *
   * Structure is folded in so a genuinely new page always yields a fresh
   * object, and so clears whatever the last page left in `stateRef` — two
   * pages can carry identical `state` while being different pages.
   */
  const stateKey = useMemo(
    () => `${structureKey}|${JSON.stringify(spec.state ?? null)}`,
    [spec, structureKey],
  );
  const initialState = useMemo(
    () => spec.state ?? { inputs: {} },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stateKey],
  );

  const stateRef = useRef<Record<string, unknown>>(initialState);

  useEffect(() => {
    stateRef.current = {
      inputs: {
        ...((initialState.inputs ?? {}) as Record<string, unknown>),
      },
      theme: {
        ...((initialState.theme ?? {}) as Record<string, unknown>),
      },
    };
  }, [initialState]);

  useEffect(() => {
    const result = snapJsonRenderCatalog.validate(spec);
    if (!result.success) {
      // eslint-disable-next-line no-console
      console.warn("[SnapView] catalog validation issues:", result.error);
    }
  }, [spec]);

  // Remount on a new page so component-local state — an uncontrolled field, a
  // running animation — does not carry over. Never on a scene delta: remounting
  // mid-gesture destroys the element handling it, which is what made an
  // on-canvas joystick report its first touch and then go deaf to the drag.
  const [pageKey, setPageKey] = useState(0);
  useEffect(() => {
    setPageKey((k) => k + 1);
  }, [structureKey]);

  const showConfetti = snap.effects?.includes("confetti");

  const previewSurfaceStyle = useMemo(() => {
    const vars: Record<string, string> = {};
    for (const c of PALETTE)
      vars[`--snap-color-${c}`] = resolveSnapPaletteHex(c, appearance);
    return {
      ...snapPreviewPrimaryCssProperties(
        snap.theme?.accent ?? "purple",
        appearance,
      ),
      ...vars,
    } as CSSProperties;
  }, [snap.theme?.accent, appearance]);

  const handleAction = useCallback(
    (name: unknown, params: unknown) => {
      const inputs = (stateRef.current.inputs ?? {}) as Record<
        string,
        JsonValue
      >;
      const p = (params ?? {}) as Record<string, unknown>;
      switch (name) {
        case "submit":
          handlers.submit(String(p.target ?? ""), inputs);
          break;
        case "open_url":
          handlers.open_url(String(p.target ?? ""));
          break;
        case "open_mini_app":
          handlers.open_mini_app(String(p.target ?? ""));
          break;
        case "view_cast":
          handlers.view_cast({ hash: String(p.hash ?? "") });
          break;
        case "view_profile":
          handlers.view_profile({ fid: Number(p.fid ?? 0) });
          break;
        case "compose_cast":
          handlers.compose_cast({
            text: p.text ? String(p.text) : undefined,
            channelKey: p.channelKey ? String(p.channelKey) : undefined,
            embeds: Array.isArray(p.embeds)
              ? (p.embeds as string[])
              : undefined,
          });
          break;
        case "view_token":
          handlers.view_token({ token: String(p.token ?? "") });
          break;
        case "send_token":
          handlers.send_token({
            token: String(p.token ?? ""),
            amount: p.amount ? String(p.amount) : undefined,
            recipientFid: p.recipientFid
              ? Number(p.recipientFid)
              : undefined,
            recipientAddress: p.recipientAddress
              ? String(p.recipientAddress)
              : undefined,
          });
          break;
        case "swap_token":
          handlers.swap_token({
            sellToken: p.sellToken ? String(p.sellToken) : undefined,
            buyToken: p.buyToken ? String(p.buyToken) : undefined,
          });
          break;
        default:
          break;
      }
    },
    [handlers],
  );

  return (
    <div style={{ position: "relative", width: "100%" }}>
      {showConfetti && <ConfettiOverlay />}
      <div
        style={{
          position: "absolute",
          inset: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 10,
          fontSize: 14,
          color: appearance === "dark" ? "rgba(255,255,255,0.5)" : "rgba(0,0,0,0.4)",
          background: appearance === "dark" ? "rgba(0,0,0,0.3)" : "rgba(255,255,255,0.5)",
          backdropFilter: loading ? "blur(8px)" : "blur(0px)",
          opacity: loading ? 1 : 0,
          pointerEvents: loading ? "auto" : "none",
          transition: "opacity 0.3s ease, backdrop-filter 0.3s ease",
        }}
      >
        Loading...
      </div>

      <div style={previewSurfaceStyle}>
        <SnapPreviewAccentProvider pageAccent={snap.theme?.accent} appearance={appearance}>
          <SnapInputProvider onInput={onInput}>
          <SnapCatalogView
            key={pageKey}
            spec={spec}
            state={initialState}
            loading={false}
            onStateChange={(changes: Record<string, unknown> | { path: string; value: unknown }[]) => {
              applyStatePaths(stateRef.current, changes);
            }}
            onAction={handleAction}
          />
          </SnapInputProvider>
        </SnapPreviewAccentProvider>
      </div>
    </div>
  );
}
