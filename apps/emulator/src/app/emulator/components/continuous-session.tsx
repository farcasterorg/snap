"use client";

import { useState } from "react";
import type { ContinuousSession } from "../lib/useContinuousSession";

/**
 * Session controls and telemetry for a continuous Snap Compute snap.
 *
 * Shows what the harness is doing that a static snap never does: simulation
 * ticks advancing on their own, and checkpoints closing periodically instead of
 * a request per interaction.
 */
export function ContinuousSessionPanel({
  session,
  tickRate,
  checkpointInterval,
  inputs,
}: {
  session: ContinuousSession;
  tickRate: number;
  checkpointInterval: number;
  /** Inputs the snap declared, if any (§2). */
  inputs?: Array<{ name: string; kind: "button" | "axis"; label?: string }>;
}) {
  const { status, tick, checkpoints, error, sceneSpec } = session;

  // A snap that declares its inputs gets real controls. One that does not gets
  // a name field instead — the emulator has nothing to build from, and
  // inventing a plausible-looking set of buttons would be worse than admitting
  // it does not know.
  const declared = inputs ?? [];
  const [inputName, setInputName] = useState("");
  const [sentNames, setSentNames] = useState<string[]>([]);

  const send = (name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    session.pressButton(trimmed);
    setSentNames((prev) =>
      prev.includes(trimmed) ? prev : [...prev, trimmed].slice(-8),
    );
  };

  const statusColor =
    status === "running"
      ? "#4ade80"
      : status === "suspended"
        ? "#fbbf24"
        : status === "ended"
          ? "#f87171"
          : "#94a3b8";

  return (
    <div
      style={{
        padding: 8,
        background: "rgba(139, 92, 246, 0.12)",
        border: "1px solid rgba(139, 92, 246, 0.3)",
        borderRadius: 6,
        fontSize: 12,
        fontFamily: "monospace",
        color: "#c4b5fd",
        display: "grid",
        gap: 6,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <strong style={{ color: "#a78bfa" }}>Continuous session</strong>
        <span style={{ color: statusColor }}>● {status}</span>
        <span>
          tick {tick} @ {tickRate} Hz
        </span>
        <span>
          checkpoints {checkpoints.length} (every {checkpointInterval})
        </span>
      </div>

      <div style={{ display: "flex", gap: 8 }}>
        <button
          type="button"
          onClick={() => void session.start()}
          disabled={status === "running" || status === "suspended"}
          style={buttonStyle(status === "running" || status === "suspended")}
        >
          Start
        </button>
        <button
          type="button"
          onClick={() => void session.stop()}
          disabled={status !== "running" && status !== "suspended"}
          style={buttonStyle(status !== "running" && status !== "suspended")}
        >
          Stop
        </button>
      </div>

      {declared.length > 0 && (
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          {declared.map((input) =>
            input.kind === "axis" ? (
              <label
                key={input.name}
                style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11 }}
              >
                {input.label ?? input.name}
                <input
                  type="range"
                  min={-1}
                  max={1}
                  step={0.01}
                  defaultValue={0}
                  disabled={status !== "running"}
                  // Quantized to i16 in units of 1/32768 on the way out (§6.4).
                  onChange={(e) => session.moveAxis(input.name, Number(e.target.value))}
                  style={{ width: 96 }}
                />
              </label>
            ) : (
              <button
                key={input.name}
                type="button"
                // Press and release are reported separately so a program can
                // read a held button, not just an edge.
                onPointerDown={() => session.setButton(input.name, true)}
                onPointerUp={() => session.setButton(input.name, false)}
                onPointerLeave={() => session.setButton(input.name, false)}
                disabled={status !== "running"}
                style={buttonStyle(status !== "running")}
              >
                {input.label ?? input.name}
              </button>
            ),
          )}
        </div>
      )}

      {/* Sending input is only meaningful once the snap is ticking. */}
      <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
        <input
          value={inputName}
          onChange={(e) => setInputName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") send(inputName);
          }}
          placeholder="input name"
          disabled={status !== "running"}
          style={{
            padding: "4px 8px",
            fontSize: 12,
            fontFamily: "monospace",
            borderRadius: 4,
            border: "1px solid rgba(139, 92, 246, 0.4)",
            background: "rgba(0,0,0,0.25)",
            color: "#ddd6fe",
            width: 130,
          }}
        />
        <button
          type="button"
          onClick={() => send(inputName)}
          disabled={status !== "running" || inputName.trim().length === 0}
          style={buttonStyle(status !== "running" || inputName.trim().length === 0)}
        >
          Send
        </button>
        {sentNames.map((name) => (
          <button
            key={name}
            type="button"
            onClick={() => send(name)}
            disabled={status !== "running"}
            style={buttonStyle(status !== "running")}
          >
            {name}
          </button>
        ))}
      </div>

      {declared.length === 0 && (
        <div style={{ fontSize: 11, opacity: 0.7 }}>
          This snap declares no inputs — send a name directly. Names it does not
          recognize are ignored.
        </div>
      )}

      {error && (
        <div style={{ color: "#f87171", wordBreak: "break-word" }}>{error}</div>
      )}

      {sceneSpec && (
        <details>
          <summary style={{ cursor: "pointer", fontSize: 11 }}>
            Retained scene ({Object.keys(sceneSpec.elements).length} elements)
          </summary>
          <pre
            style={{
              margin: "8px 0 0",
              maxHeight: 180,
              overflow: "auto",
              fontSize: 11,
              color: "#ddd6fe",
            }}
          >
            {JSON.stringify(sceneSpec, null, 2)}
          </pre>
        </details>
      )}

      {checkpoints.length > 0 && (
        <details>
          <summary style={{ cursor: "pointer", fontSize: 11 }}>
            Checkpoints ({checkpoints.length})
          </summary>
          <div style={{ marginTop: 8, display: "grid", gap: 4 }}>
            {checkpoints.slice(-8).map((checkpoint, i) => (
              <div key={`${checkpoint.tickStart}-${i}`} style={{ fontSize: 11 }}>
                ticks {checkpoint.tickStart}–{checkpoint.tickEnd} · writes{" "}
                {checkpoint.stateWrites} · msgs {checkpoint.messages} · inputs{" "}
                {checkpoint.inputEvents} · root {checkpoint.finalSessionRoot}…
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

function buttonStyle(disabled: boolean): React.CSSProperties {
  return {
    padding: "4px 10px",
    fontSize: 12,
    fontFamily: "monospace",
    borderRadius: 4,
    border: "1px solid rgba(139, 92, 246, 0.4)",
    background: disabled ? "rgba(139, 92, 246, 0.08)" : "rgba(139, 92, 246, 0.25)",
    color: disabled ? "#6b7280" : "#ddd6fe",
    cursor: disabled ? "default" : "pointer",
  };
}
