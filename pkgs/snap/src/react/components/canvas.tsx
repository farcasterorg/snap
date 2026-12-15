"use client";

import { useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useSnapColors } from "../hooks/use-snap-colors";
import { useSnapInput } from "../../input-context";
import { resolveSprites } from "../../sprite-png";

/**
 * Renders a `canvas` element's draw ops as SVG.
 *
 * SVG rather than `<canvas>` because the ops are declarative and already in a
 * logical coordinate space: a `viewBox` does the scaling, the browser does the
 * rasterizing, and re-rendering is a normal React diff instead of an imperative
 * repaint driven by an effect. It also means no dependency and no ref juggling.
 */
export function SnapCanvas({
  element: { props },
}: {
  element: { props: Record<string, unknown> };
}) {
  const colors = useSnapColors();
  const onInput = useSnapInput();
  const svgRef = useRef<SVGSVGElement | null>(null);

  // Which pointer is driving which control. Tracking by pointer id is what
  // makes two thumbs work: a stick held by one finger must not be cancelled by
  // a button pressed with another.
  const activeRef = useRef(new Map<number, number>());
  const [sticks, setSticks] = useState<Record<number, { dx: number; dy: number }>>({});
  const [pressed, setPressed] = useState<Record<number, boolean>>({});

  const width = Number(props.width ?? 100);
  const height = Number(props.height ?? 100);
  const ops = Array.isArray(props.ops) ? props.ops : [];
  const controls = Array.isArray(props.controls)
    ? (props.controls as Array<Record<string, unknown>>)
    : [];

  // Keyed on the `sprites` array's identity, not its contents: a tick's delta
  // replaces only `ops`, so this survives every frame that does not change the
  // artwork — which is all of them.
  const sprites = useMemo(
    () => resolveSprites(props.sprites as unknown[] | undefined),
    [props.sprites],
  );
  const background = props.background
    ? colors.colorHex(String(props.background))
    : colors.muted;

  const paint = (raw: unknown, key: number): ReactNode => {
    const op = raw as Record<string, unknown>;
    const stroke = op.color ? colors.colorHex(String(op.color)) : colors.text;
    // `fill` defaults to true: the common case is a solid shape, and an
    // outline is the deliberate choice.
    const filled = op.fill !== false;

    switch (op.op) {
      case "rect":
        return (
          <rect
            key={key}
            x={Number(op.x)}
            y={Number(op.y)}
            width={Number(op.w)}
            height={Number(op.h)}
            fill={filled ? stroke : "none"}
            stroke={filled ? undefined : stroke}
            strokeWidth={filled ? undefined : 1}
          />
        );

      case "circle":
        return (
          <circle
            key={key}
            cx={Number(op.x)}
            cy={Number(op.y)}
            r={Number(op.r)}
            fill={filled ? stroke : "none"}
            stroke={filled ? undefined : stroke}
            strokeWidth={filled ? undefined : 1}
          />
        );

      case "line":
        return (
          <line
            key={key}
            x1={Number(op.x1)}
            y1={Number(op.y1)}
            x2={Number(op.x2)}
            y2={Number(op.y2)}
            stroke={stroke}
            strokeWidth={op.width != null ? Number(op.width) : 1}
            strokeLinecap="round"
          />
        );

      case "polygon": {
        const pts = (op.points as number[]) ?? [];
        const path: string[] = [];
        for (let i = 0; i + 1 < pts.length; i += 2) path.push(`${pts[i]},${pts[i + 1]}`);
        return (
          <polygon
            key={key}
            points={path.join(" ")}
            fill="none"
            stroke={stroke}
            strokeWidth={op.width != null ? Number(op.width) : 1}
            strokeLinejoin="round"
          />
        );
      }

      case "sprite": {
        const sprite = sprites.get(String(op.name));
        // A missing sprite draws nothing. The alternative — a placeholder — is
        // worse in a game loop, where it would flash on every frame.
        if (!sprite) return null;
        const w = op.w != null ? Number(op.w) : sprite.width;
        const h = op.h != null ? Number(op.h) : sprite.height;
        const cx = Number(op.x);
        const cy = Number(op.y);
        const parts: string[] = [];
        if (op.rot) parts.push(`rotate(${(Number(op.rot) * 180) / Math.PI} ${cx} ${cy})`);
        if (op.flip_x || op.flip_y) {
          // Mirror about the sprite's own centre, so a flip does not move it.
          parts.push(
            `translate(${cx} ${cy}) scale(${op.flip_x ? -1 : 1} ${op.flip_y ? -1 : 1}) translate(${-cx} ${-cy})`,
          );
        }
        return (
          <image
            key={key}
            href={sprite.src}
            x={cx - w / 2}
            y={cy - h / 2}
            width={w}
            height={h}
            transform={parts.length > 0 ? parts.join(" ") : undefined}
            preserveAspectRatio="none"
            style={sprite.pixelated ? { imageRendering: "pixelated" } : undefined}
          />
        );
      }

      case "text":
        return (
          <text
            key={key}
            x={Number(op.x)}
            y={Number(op.y)}
            fill={stroke}
            fontSize={op.size != null ? Number(op.size) : 8}
            fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
            textAnchor={
              op.align === "center"
                ? "middle"
                : op.align === "right"
                  ? "end"
                  : "start"
            }
            dominantBaseline="hanging"
          >
            {String(op.text ?? "")}
          </text>
        );

      default:
        return null;
    }
  };

  /** Pointer position in canvas units. */
  const toCanvas = (event: ReactPointerEvent) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return null;
    // The viewBox preserves aspect ratio and centers, so both axes share a
    // scale and the surface may be letterboxed inside the element.
    const scale = Math.min(rect.width / width, rect.height / height);
    const offsetX = (rect.width - width * scale) / 2;
    const offsetY = (rect.height - height * scale) / 2;
    return {
      x: (event.clientX - rect.left - offsetX) / scale,
      y: (event.clientY - rect.top - offsetY) / scale,
    };
  };

  const hit = (point: { x: number; y: number }): number => {
    // Last declared wins, matching paint order: a control drawn on top of
    // another should receive the touch.
    for (let i = controls.length - 1; i >= 0; i--) {
      const c = controls[i]!;
      const dx = point.x - Number(c.x);
      const dy = point.y - Number(c.y);
      if (dx * dx + dy * dy <= Number(c.r) * Number(c.r)) return i;
    }
    return -1;
  };

  const driveStick = (index: number, point: { x: number; y: number }) => {
    const c = controls[index]!;
    const r = Number(c.r);
    let dx = (point.x - Number(c.x)) / r;
    let dy = (point.y - Number(c.y)) / r;
    // Clamp to the unit disc so a drag beyond the ring reads as full deflection
    // rather than an out-of-range axis.
    const mag = Math.hypot(dx, dy);
    if (mag > 1) {
      dx /= mag;
      dy /= mag;
    }
    setSticks((prev) => ({ ...prev, [index]: { dx, dy } }));
    onInput?.({ name: `${String(c.name)}_x`, kind: "axis", value: dx });
    onInput?.({ name: `${String(c.name)}_y`, kind: "axis", value: dy });
  };

  const releaseStick = (index: number) => {
    const c = controls[index]!;
    setSticks((prev) => ({ ...prev, [index]: { dx: 0, dy: 0 } }));
    // A released stick must report center, or the simulation keeps moving.
    onInput?.({ name: `${String(c.name)}_x`, kind: "axis", value: 0 });
    onInput?.({ name: `${String(c.name)}_y`, kind: "axis", value: 0 });
  };

  const handleDown = (event: ReactPointerEvent) => {
    if (controls.length === 0) return;
    const point = toCanvas(event);
    if (!point) return;
    const index = hit(point);
    if (index < 0) return;

    event.preventDefault();
    svgRef.current?.setPointerCapture(event.pointerId);
    activeRef.current.set(event.pointerId, index);

    const c = controls[index]!;
    if (c.control === "joystick") {
      driveStick(index, point);
    } else {
      setPressed((prev) => ({ ...prev, [index]: true }));
      onInput?.({ name: String(c.name), kind: "button", pressed: true });
    }
  };

  const handleMove = (event: ReactPointerEvent) => {
    const index = activeRef.current.get(event.pointerId);
    if (index === undefined) return;
    const c = controls[index]!;
    if (c.control !== "joystick") return;
    const point = toCanvas(event);
    if (point) driveStick(index, point);
  };

  const handleUp = (event: ReactPointerEvent) => {
    const index = activeRef.current.get(event.pointerId);
    if (index === undefined) return;
    activeRef.current.delete(event.pointerId);

    const c = controls[index]!;
    if (c.control === "joystick") {
      releaseStick(index);
    } else {
      setPressed((prev) => ({ ...prev, [index]: false }));
      onInput?.({ name: String(c.name), kind: "button", pressed: false });
    }
  };

  const paintControl = (raw: unknown, index: number): ReactNode => {
    const c = raw as Record<string, unknown>;
    const tint = c.color ? colors.colorHex(String(c.color)) : colors.text;
    const cx = Number(c.x);
    const cy = Number(c.y);
    const r = Number(c.r);

    if (c.control === "joystick") {
      const stick = sticks[index] ?? { dx: 0, dy: 0 };
      return (
        <g key={`control-${index}`} opacity={0.85}>
          <circle cx={cx} cy={cy} r={r} fill="none" stroke={tint} strokeWidth={1.5} opacity={0.5} />
          <circle
            cx={cx + stick.dx * r * 0.72}
            cy={cy + stick.dy * r * 0.72}
            r={r * 0.42}
            fill={tint}
            opacity={0.85}
          />
        </g>
      );
    }

    return (
      <g key={`control-${index}`} opacity={pressed[index] ? 1 : 0.8}>
        <circle
          cx={cx}
          cy={cy}
          r={r}
          fill={tint}
          opacity={pressed[index] ? 0.9 : 0.45}
          stroke={tint}
          strokeWidth={1.5}
        />
        {c.label != null && (
          <text
            x={cx}
            y={cy}
            fill={colors.accentFg ?? "#fff"}
            fontSize={r * 0.8}
            fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
            textAnchor="middle"
            dominantBaseline="central"
          >
            {String(c.label)}
          </text>
        )}
      </g>
    );
  };

  return (
    <svg
      ref={svgRef}
      onPointerDown={controls.length > 0 ? handleDown : undefined}
      onPointerMove={controls.length > 0 ? handleMove : undefined}
      onPointerUp={controls.length > 0 ? handleUp : undefined}
      onPointerCancel={controls.length > 0 ? handleUp : undefined}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="xMidYMid meet"
      style={{
        width: "100%",
        height: "auto",
        display: "block",
        borderRadius: 8,
        background,
        // Controls must own their gestures, or a drag on a stick scrolls the
        // page instead of moving the stick.
        touchAction: controls.length > 0 ? "none" : undefined,
      }}
      // Decorative: the ops carry no accessible text of their own, and a snap
      // that needs a label should place one beside the canvas.
      role="img"
    >
      {ops.map(paint)}
      {controls.map(paintControl)}
    </svg>
  );
}
