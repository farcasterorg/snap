import { createContext, useContext, type ReactNode } from "react";

/**
 * Continuous input raised by an on-surface control.
 *
 * Shared by the web and native renderers rather than living beside either: the
 * signal is a protocol concept, and both surfaces raise the same one.
 *
 * Semantic rather than encoded: a control reports that a button is down or
 * where a stick is, and the host turns that into the canonical wire encoding.
 * The UI layer has no business knowing that an axis travels as a quantized
 * i16 — that belongs to whoever builds the input event.
 */
export type SnapInputSignal =
  | { name: string; kind: "button"; pressed: boolean }
  | { name: string; kind: "axis"; value: number };

export type SnapInputSink = (signal: SnapInputSignal) => void;

/**
 * Carries the input sink to on-surface controls.
 *
 * A context rather than a prop because controls are arbitrarily deep in a
 * rendered scene, and unlike `emit` — which routes a named action with no
 * payload — continuous input carries a value on every report.
 */
const SnapInputContext = createContext<SnapInputSink | null>(null);

export function SnapInputProvider({
  onInput,
  children,
}: {
  onInput?: SnapInputSink;
  children: ReactNode;
}) {
  return (
    <SnapInputContext.Provider value={onInput ?? null}>
      {children}
    </SnapInputContext.Provider>
  );
}

/**
 * The input sink, or null when the host offers none.
 *
 * Null is the ordinary case for a finite snap: controls still draw, but nothing
 * consumes what they report, so a component must treat the absence as "inert"
 * rather than an error.
 */
export function useSnapInput(): SnapInputSink | null {
  return useContext(SnapInputContext);
}
