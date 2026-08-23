import type { Spec } from "@json-render/core";
import { snapJsonRenderCatalog } from "@farcaster/snap/ui";
import { SnapCatalogView } from "./catalog-renderer";
import { SnapThemeProvider, useSnapTheme, type SnapNativeColors } from "./theme";
import { hexToRgba } from "./use-snap-palette";
import { SnapInputProvider, type SnapInputSink } from "../input-context";
import { snapPageStructureKey } from "../page-structure-key";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import {
  DEFAULT_THEME_ACCENT,
  PALETTE_LIGHT_HEX,
  PALETTE_DARK_HEX,
  type PaletteColor,
} from "@farcaster/snap";

// ─── Public types ──────────────────────────────────────

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type SnapPage = {
  version: string;
  theme?: { accent?: string };
  effects?: string[];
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

// ─── Re-exports ───────────────────────────────────────

export { useSnapTheme, hexToRgba };
export type { SnapNativeColors };
export {
  SnapInputProvider,
  useSnapInput,
  type SnapInputSignal,
  type SnapInputSink,
} from "../input-context";

// ─── Internal helpers ─────────────────────────────────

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

function resolveAccentHex(accent: string | undefined, appearance: "light" | "dark"): string {
  const map = appearance === "dark" ? PALETTE_DARK_HEX : PALETTE_LIGHT_HEX;
  const name = accent && Object.hasOwn(map, accent) ? (accent as PaletteColor) : DEFAULT_THEME_ACCENT;
  return map[name];
}

// ─── SnapView ─────────────────────────────────────────

function SnapViewInner({
  snap,
  handlers,
  loading = false,
}: {
  snap: SnapPage;
  handlers: SnapActionHandlers;
  loading?: boolean;
}) {
  const { mode } = useSnapTheme();
  const spec = snap.ui;
  const accentHex = resolveAccentHex(snap.theme?.accent, mode);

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
    () => ({
      ...(spec.state ?? {}),
      inputs: { ...((spec.state?.inputs ?? {}) as Record<string, unknown>) },
      theme: {
        ...((spec.state?.theme ?? {}) as Record<string, unknown>),
        ...(snap.theme ? { accent: snap.theme.accent } : {}),
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stateKey, snap.theme],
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
  // mid-gesture destroys the view handling it, which is what made an on-canvas
  // joystick report its first touch and then go deaf to the drag.
  const [pageKey, setPageKey] = useState(0);
  useEffect(() => {
    setPageKey((k) => k + 1);
  }, [structureKey]);

  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  const handleAction = useCallback((name: unknown, params: unknown) => {
    const inputs = (stateRef.current.inputs ?? {}) as Record<string, JsonValue>;
    const p = (params ?? {}) as Record<string, unknown>;
    const h = handlersRef.current;
    switch (name) {
      case "submit":
        h.submit(String(p.target ?? ""), inputs);
        break;
      case "open_url":
        h.open_url(String(p.target ?? ""));
        break;
      case "open_mini_app":
        h.open_mini_app(String(p.target ?? ""));
        break;
      case "view_cast":
        h.view_cast({ hash: String(p.hash ?? "") });
        break;
      case "view_profile":
        h.view_profile({ fid: Number(p.fid ?? 0) });
        break;
      case "compose_cast":
        h.compose_cast({
          text: p.text ? String(p.text) : undefined,
          channelKey: p.channelKey ? String(p.channelKey) : undefined,
          embeds: Array.isArray(p.embeds) ? (p.embeds as string[]) : undefined,
        });
        break;
      case "view_token":
        h.view_token({ token: String(p.token ?? "") });
        break;
      case "send_token":
        h.send_token({
          token: String(p.token ?? ""),
          amount: p.amount ? String(p.amount) : undefined,
          recipientFid: p.recipientFid ? Number(p.recipientFid) : undefined,
          recipientAddress: p.recipientAddress ? String(p.recipientAddress) : undefined,
        });
        break;
      case "swap_token":
        h.swap_token({
          sellToken: p.sellToken ? String(p.sellToken) : undefined,
          buyToken: p.buyToken ? String(p.buyToken) : undefined,
        });
        break;
      default:
        break;
    }
  }, []);

  return (
    <View style={styles.container}>
      {loading && (
        <View
          style={[
            styles.overlay,
            {
              backgroundColor:
                mode === "dark" ? "rgba(0,0,0,0.3)" : "rgba(255,255,255,0.5)",
            },
          ]}
        >
          <ActivityIndicator size="large" color={accentHex} />
        </View>
      )}
      <SnapCatalogView
        key={pageKey}
        spec={spec}
        state={initialState}
        loading={false}
        onStateChange={(changes) => {
          applyStatePaths(stateRef.current, changes);
        }}
        onAction={handleAction}
      />
    </View>
  );
}

export function SnapView({
  snap,
  handlers,
  loading = false,
  appearance = "dark",
  colors,
  onInput,
}: {
  snap: SnapPage;
  handlers: SnapActionHandlers;
  loading?: boolean;
  appearance?: "light" | "dark";
  colors?: Partial<SnapNativeColors>;
  /**
   * Sink for on-surface controls. Separate from `handlers` because continuous
   * input is a stream of values, not a discrete action the host routes.
   */
  onInput?: SnapInputSink;
}) {
  return (
    <SnapThemeProvider appearance={appearance} colors={colors}>
      <SnapInputProvider onInput={onInput}>
        <SnapViewInner snap={snap} handlers={handlers} loading={loading} />
      </SnapInputProvider>
    </SnapThemeProvider>
  );
}

const styles = StyleSheet.create({
  container: {
    width: "100%",
  },
  overlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 10,
  },
});
