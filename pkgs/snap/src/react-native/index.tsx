import type { ReactNode } from "react";
import type { ValidationResult } from "@farcaster/snap";
import { isV2SpecVersion } from "@farcaster/snap";
import type { SnapNativeColors } from "./theme";
import type {
  JsonValue,
  SnapActionHandlers,
  SnapPage,
  SnapRenderState,
} from "./types";
import { useSnapTheme } from "./theme";
import { hexToRgba } from "./use-snap-palette";
import type { SnapInputSink } from "../input-context";
import { SnapCardV1 } from "./v1/snap-view";
import { SnapCardV2 } from "./v2/snap-view";

// ─── Public types ──────────────────────────────────────

export type {
  JsonValue,
  SnapActionHandlers,
  SnapCompute,
  SnapPage,
  SnapRenderState,
} from "./types";

// ─── Re-exports ───────────────────────────────────────

export { useSnapTheme, hexToRgba };
export type { SnapNativeColors };
export {
  SnapInputProvider,
  useSnapInput,
  type SnapInputSignal,
  type SnapInputSink,
} from "../input-context";

// ─── SnapCard (version-switching) ─────────────────────

export function SnapCard({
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
  /** Border radius of the card (default 16). */
  borderRadius?: number;
  /** When true (v2 only), extends to 700px and shows a warning overlay below 500px. When false, clips at 500px. */
  showOverflowWarning?: boolean;
  /** Called when snap validation fails (v2 only). */
  onValidationError?: (result: ValidationResult) => void;
  /** Custom fallback rendered when validation fails (v2 only). */
  validationErrorFallback?: ReactNode;
  /** Server-side action error message to display inline. */
  actionError?: string | null;
  /** When true, renders without card frame (no border, background, or padding). */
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
  // Compute (2.1) renders through the v2 presenter: it adds an envelope and the
  // `canvas` element, not a different element set.
  if (isV2SpecVersion(snap.version)) {
    return (
      <SnapCardV2
        snap={snap}
        handlers={handlers}
        loading={loading}
        appearance={appearance}
        colors={colors}
        borderRadius={borderRadius}
        showOverflowWarning={showOverflowWarning}
        onValidationError={onValidationError}
        validationErrorFallback={validationErrorFallback}
        actionError={actionError}
        plain={plain}
        loadingOverlay={loadingOverlay}
        forceExpanded={forceExpanded}
        expandButtonLabel={expandButtonLabel}
        onExpandPress={onExpandPress}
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
      colors={colors}
      borderRadius={borderRadius}
      actionError={actionError}
      plain={plain}
      loadingOverlay={loadingOverlay}
      forceExpanded={forceExpanded}
      expandButtonLabel={expandButtonLabel}
      onExpandPress={onExpandPress}
      initialRenderState={initialRenderState}
      onRenderStateChange={onRenderStateChange}
      onInput={onInput}
    />
  );
}
