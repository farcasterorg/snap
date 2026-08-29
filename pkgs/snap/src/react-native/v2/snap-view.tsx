import type { ReactNode } from "react";
import { useEffect, useMemo, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { SnapThemeProvider, useSnapTheme, type SnapNativeColors } from "../theme";
import type { SnapInputSink } from "../../input-context";
import {
  SnapLoadingOverlay,
  SnapViewCoreInner,
  resolveAccentHex,
} from "../snap-view-core";
import {
  validateSnapResponse,
  type ValidationResult,
} from "@farcaster/snap";
import type { SnapActionHandlers, SnapPage, SnapRenderState } from "../types";
import { getSnapExpansionState, SNAP_MAX_HEIGHT } from "../expand-state";

// ─── Constants ───────────────────────────────────────

const SNAP_WARNING_HEIGHT = 700;
const SHOW_MORE_OVERHANG = 14;

// ─── Validation fallback ─────────────────────────────

function SnapValidationFallback({ message }: { message?: string }) {
  const { colors } = useSnapTheme();
  return (
    <View style={fallbackStyles.container}>
      <Text style={[fallbackStyles.text, { color: colors.textSecondary }]}>
        {message ? `Unable to render snap: ${message}` : "Unable to render snap"}
      </Text>
    </View>
  );
}

const fallbackStyles = StyleSheet.create({
  container: {
    width: "100%",
    padding: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  text: {
    fontSize: 14,
  },
});

// ─── SnapViewV2 (with validation) ────────────────────

export function SnapViewV2Inner({
  snap,
  handlers,
  loading = false,
  onValidationError,
  validationErrorFallback,
  loadingOverlay,
  initialRenderState,
  onRenderStateChange,
  onInput,
}: {
  snap: SnapPage;
  handlers: SnapActionHandlers;
  loading?: boolean;
  onValidationError?: (result: ValidationResult) => void;
  validationErrorFallback?: ReactNode;
  loadingOverlay?: ReactNode;
  initialRenderState?: SnapRenderState;
  onRenderStateChange?: (state: SnapRenderState) => void;
  /**
   * Sink for on-surface controls. Separate from `handlers` because continuous
   * input is a stream of values, not a discrete action the host routes.
   */
  onInput?: SnapInputSink;
}) {
  const validation = useMemo(() => validateSnapResponse(snap), [snap]);
  const valid = validation.valid;
  const validationMessage = validation.issues[0]?.message;

  useEffect(() => {
    if (!valid) {
      if (onValidationError) {
        onValidationError(validation);
      } else {
        // eslint-disable-next-line no-console
        console.warn("[Snap] validation issues:", validation.issues);
      }
    }
  }, [valid, validation, onValidationError]);

  if (!valid) {
    if (validationErrorFallback === null) return null;
    return (
      <>{validationErrorFallback ?? <SnapValidationFallback message={validationMessage} />}</>
    );
  }

  return (
    <SnapViewCoreInner
      snap={snap}
      handlers={handlers}
      loading={loading}
      loadingOverlay={loadingOverlay}
      initialRenderState={initialRenderState}
      onRenderStateChange={onRenderStateChange}
      onInput={onInput}
    />
  );
}

export function SnapViewV2({
  snap,
  handlers,
  loading = false,
  appearance = "dark",
  colors,
  onValidationError,
  validationErrorFallback,
  loadingOverlay,
  initialRenderState,
  onRenderStateChange,
  onInput,
}: {
  snap: SnapPage;
  handlers: SnapActionHandlers;
  loading?: boolean;
  appearance?: "light" | "dark";
  colors?: Partial<SnapNativeColors>;
  onValidationError?: (result: ValidationResult) => void;
  validationErrorFallback?: ReactNode;
  /** Custom content rendered while `loading` is true. Pass `null` to render nothing. */
  loadingOverlay?: ReactNode;
  initialRenderState?: SnapRenderState;
  onRenderStateChange?: (state: SnapRenderState) => void;
  /**
   * Sink for on-surface controls. Separate from `handlers` because continuous
   * input is a stream of values, not a discrete action the host routes.
   */
  onInput?: SnapInputSink;
}) {
  return (
    <SnapThemeProvider appearance={appearance} colors={colors}>
      <SnapViewV2Inner
        snap={snap}
        handlers={handlers}
        loading={loading}
        onValidationError={onValidationError}
        validationErrorFallback={validationErrorFallback}
        loadingOverlay={loadingOverlay}
        initialRenderState={initialRenderState}
        onRenderStateChange={onRenderStateChange}
        onInput={onInput}
      />
    </SnapThemeProvider>
  );
}

// ─── SnapCardV2 (card frame + height limits) ─────────

function SnapCardV2Inner({
  snap,
  handlers,
  loading,
  borderRadius,
  showOverflowWarning,
  onValidationError,
  validationErrorFallback,
  actionError,
  appearance,
  plain,
  loadingOverlay,
  forceExpanded,
  expandButtonLabel,
  onExpandPress,
  initialRenderState,
  onRenderStateChange,
  onInput,
}: {
  snap: SnapPage;
  handlers: SnapActionHandlers;
  loading?: boolean;
  borderRadius: number;
  showOverflowWarning: boolean;
  onValidationError?: (result: ValidationResult) => void;
  validationErrorFallback?: ReactNode;
  actionError?: string | null;
  appearance: "light" | "dark";
  plain: boolean;
  loadingOverlay?: ReactNode;
  forceExpanded?: boolean;
  expandButtonLabel?: string;
  onExpandPress?: () => void;
  initialRenderState?: SnapRenderState;
  onRenderStateChange?: (state: SnapRenderState) => void;
  /**
   * Sink for on-surface controls. Separate from `handlers` because continuous
   * input is a stream of values, not a discrete action the host routes.
   */
  onInput?: SnapInputSink;
}) {
  const { colors, mode } = useSnapTheme();
  const accentHex = resolveAccentHex(snap.theme?.accent, mode);
  const [contentHeight, setContentHeight] = useState(0);
  const [isExpanded, setIsExpanded] = useState(false);

  useEffect(() => {
    setIsExpanded(false);
    setContentHeight(0);
  }, [snap]);

  const expansion = getSnapExpansionState({
    contentHeight,
    internalExpanded: isExpanded,
    forceExpanded,
    onExpandPress,
    expandButtonLabel,
    showOverflowWarning,
  });
  const expandButtonInsideCard = typeof onExpandPress === "function";

  const content = (
    <SnapViewV2Inner
      snap={snap}
      handlers={handlers}
      loading={loading}
      onValidationError={onValidationError}
      validationErrorFallback={validationErrorFallback}
      loadingOverlay={null}
      initialRenderState={initialRenderState}
      onRenderStateChange={onRenderStateChange}
      onInput={onInput}
    />
  );

  if (plain) {
    return (
      <>
        <View
          style={
            expansion.clipped
              ? { maxHeight: expansion.maxHeight, overflow: "hidden" }
              : undefined
          }
        >
          <View
            collapsable={false}
            onLayout={(e) => {
              const nextHeight = Math.round(e.nativeEvent.layout.height);
              setContentHeight((current) =>
                expansion.clipped
                  ? Math.max(current, nextHeight)
                  : current === nextHeight
                    ? current
                    : nextHeight,
              );
            }}
          >
            {content}
          </View>
        </View>
        {loading
          ? loadingOverlay === undefined
            ? <SnapLoadingOverlay appearance={mode} accentHex={accentHex} />
            : loadingOverlay
          : null}
        {expansion.showButton ? (
          <View style={[cardStyles.expandRow, cardStyles.expandRowPlain]}>
            <Pressable
              style={({ pressed }) => [
                cardStyles.expandButton,
                {
                  backgroundColor: pressed ? colors.mutedHover : colors.muted,
                },
              ]}
              onPress={() => {
                if (expansion.useInternalToggle) {
                  setIsExpanded((value) => !value);
                } else {
                  onExpandPress?.();
                }
              }}
            >
              <Text style={[cardStyles.expandButtonText, { color: colors.text }]}>
                {expansion.buttonLabel}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </>
    );
  }

  const overflowAmount = expansion.showOverflowWarning
    ? contentHeight - SNAP_MAX_HEIGHT
    : 0;
  const isDark = mode === "dark";
  const pillBg = isDark ? "rgba(40,40,40,0.92)" : "rgba(255,255,255,0.92)";
  const pillBgPressed = isDark ? "rgba(60,60,60,0.95)" : "rgba(240,240,240,0.95)";

  return (
    <View
      style={{
        paddingBottom:
          expansion.showButton && !expandButtonInsideCard ? SHOW_MORE_OVERHANG : 0,
      }}
    >
      <View style={{ position: "relative" }}>
        <View
          style={{
            borderRadius,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface,
            maxHeight: expansion.showOverflowWarning
              ? undefined
              : expansion.maxHeight,
            overflow: "hidden",
            minHeight: 120,
          }}
        >
          <View
            collapsable={false}
            onLayout={(e) => {
              const nextHeight = Math.round(e.nativeEvent.layout.height);
              setContentHeight((current) =>
                expansion.clipped
                  ? Math.max(current, nextHeight)
                  : current === nextHeight
                    ? current
                    : nextHeight,
              );
            }}
            style={cardStyles.body}
          >
            {content}
          </View>
          {expansion.showOverflowWarning && contentHeight > SNAP_MAX_HEIGHT && (
            <View style={{ position: "absolute", top: SNAP_MAX_HEIGHT, left: 0, right: 0, height: overflowAmount, zIndex: 10, pointerEvents: "none" }}>
              <View style={{ height: 1, borderTopWidth: 1, borderStyle: "dashed", borderColor: "rgba(255,100,100,0.6)" }} />
              <View style={{ position: "absolute", top: -10, right: 4, backgroundColor: "rgba(0,0,0,0.7)", paddingHorizontal: 4, paddingVertical: 1, borderRadius: 3 }}>
                <Text style={{ fontSize: 10, color: "rgba(255,100,100,0.7)", fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }) }}>{SNAP_MAX_HEIGHT}px</Text>
              </View>
              <View style={{ flex: 1, backgroundColor: "rgba(255,50,50,0.15)" }} />
            </View>
          )}
          {loading
            ? loadingOverlay === undefined
              ? <SnapLoadingOverlay appearance={mode} accentHex={accentHex} />
              : loadingOverlay
            : null}
        </View>
        {expansion.showButton ? (
          <View
            pointerEvents="box-none"
            style={
              expandButtonInsideCard
                ? cardStyles.expandFloatInset
                : cardStyles.expandFloat
            }
          >
            <Pressable
              style={({ pressed }) => [
                cardStyles.expandButton,
                {
                  backgroundColor: pressed ? pillBgPressed : pillBg,
                  borderColor: colors.border,
                },
              ]}
              onPress={() => {
                if (expansion.useInternalToggle) {
                  setIsExpanded((value) => !value);
                } else {
                  onExpandPress?.();
                }
              }}
            >
              <Text style={[cardStyles.expandButtonText, { color: colors.text }]}>
                {expansion.buttonLabel}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </View>
      {actionError && (
        <Text
          style={{
            paddingHorizontal: 12,
            paddingVertical: 8,
            fontSize: 13,
            color:
              appearance === "dark"
                ? "rgba(255,100,100,0.9)"
                : "rgba(200,0,0,0.8)",
          }}
        >
          {actionError}
        </Text>
      )}
    </View>
  );
}

export function SnapCardV2({
  snap,
  handlers,
  loading = false,
  appearance = "dark",
  colors,
  borderRadius = 16,
  showOverflowWarning = false,
  onValidationError,
  validationErrorFallback,
  actionError,
  plain = false,
  loadingOverlay,
  forceExpanded,
  expandButtonLabel,
  onExpandPress,
  initialRenderState,
  onRenderStateChange,
  onInput,
}: {
  snap: SnapPage;
  handlers: SnapActionHandlers;
  loading?: boolean;
  appearance?: "light" | "dark";
  colors?: Partial<SnapNativeColors>;
  borderRadius?: number;
  showOverflowWarning?: boolean;
  onValidationError?: (result: ValidationResult) => void;
  validationErrorFallback?: ReactNode;
  actionError?: string | null;
  plain?: boolean;
  /** Custom content rendered while `loading` is true. Pass `null` to render nothing. */
  loadingOverlay?: ReactNode;
  /** When true, render full content height without 500px clipping or expand controls. */
  forceExpanded?: boolean;
  /** Custom label for the collapsed expand button. */
  expandButtonLabel?: string;
  /** Called from the collapsed expand button instead of toggling internal state. */
  onExpandPress?: () => void;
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
  return (
    <SnapThemeProvider appearance={appearance} colors={colors}>
      <SnapCardV2Inner
        snap={snap}
        handlers={handlers}
        loading={loading}
        borderRadius={borderRadius}
        showOverflowWarning={showOverflowWarning}
        onValidationError={onValidationError}
        validationErrorFallback={validationErrorFallback}
        actionError={actionError}
        appearance={appearance}
        plain={plain}
        loadingOverlay={loadingOverlay}
        forceExpanded={forceExpanded}
        expandButtonLabel={expandButtonLabel}
        onExpandPress={onExpandPress}
        initialRenderState={initialRenderState}
        onRenderStateChange={onRenderStateChange}
        onInput={onInput}
      />
    </SnapThemeProvider>
  );
}

const cardStyles = StyleSheet.create({
  frameRing: { alignSelf: "stretch" },
  card: { borderWidth: 1, minHeight: 120, overflow: "hidden" },
  body: { paddingHorizontal: 8, paddingVertical: 8 },
  actionError: { paddingHorizontal: 12, paddingVertical: 8, fontSize: 13 },
  expandFloat: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: -14,
    height: 28,
    alignItems: "center",
    justifyContent: "center",
  },
  expandFloatInset: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 10,
    height: 28,
    alignItems: "center",
    justifyContent: "center",
  },
  expandRow: {
    alignItems: "center",
  },
  expandRowPlain: {
    paddingTop: 8,
    alignItems: "center",
  },
  expandButton: {
    minWidth: 92,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 9999,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  expandButtonText: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: "600",
  },
  warningOverlay: {
    position: "absolute",
    top: SNAP_MAX_HEIGHT,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 10,
  },
  warningLine: {
    height: 1,
    borderTopWidth: 1,
    borderStyle: "dashed",
    borderColor: "rgba(255,100,100,0.6)",
  },
  warningLabel: {
    position: "absolute",
    top: -10,
    right: 4,
    backgroundColor: "rgba(0,0,0,0.7)",
    paddingHorizontal: 4,
    paddingVertical: 1,
    borderRadius: 3,
  },
  warningLabelText: {
    fontSize: 10,
    color: "rgba(255,100,100,0.7)",
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
  },
});
