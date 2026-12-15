import type { ComponentRenderProps } from "@json-render/react-native";
import { useMemo, useState } from "react";
import { Image } from "expo-image";
import { Text, View, type GestureResponderEvent } from "react-native";
import { useSnapPalette } from "../use-snap-palette";
import { useSnapTheme } from "../theme";
import { useSnapInput } from "../../input-context";
import { resolveSprites } from "../../sprite-png";

/**
 * Renders a `canvas` element's draw ops with positioned views.
 *
 * The web renderer uses SVG; React Native has no SVG primitive without a
 * dependency this package deliberately does not take, so shapes are composed
 * from views instead. Rectangles and circles map cleanly — a circle is a view
 * with half its width as border radius — and a line is a thin view rotated to
 * its own angle, which is exact rather than an approximation.
 *
 * Layout is measured rather than assumed: the canvas fills the available width
 * and scales its logical coordinate space to match, so a snap's coordinates
 * mean the same thing on both renderers.
 */
export function SnapCanvas({
  element: { props },
}: ComponentRenderProps<Record<string, unknown>>) {
  const { hex } = useSnapPalette();
  const { colors } = useSnapTheme();
  const onInput = useSnapInput();
  const [measuredWidth, setMeasuredWidth] = useState(0);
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

  // Uniform scale keeps the aspect ratio, matching the web renderer's
  // `preserveAspectRatio`.
  const scale = measuredWidth > 0 ? measuredWidth / width : 0;

  /**
   * One straight segment as a positioned, rotated view.
   *
   * Shared by `line` and `polygon`: with no SVG primitive available, every
   * stroke on this renderer is a thin box turned to its own angle, which is
   * exact rather than an approximation.
   */
  const edge = (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    thickness: number,
    tint: string,
  ) => {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const length = Math.sqrt(dx * dx + dy * dy);
    return {
      position: "absolute" as const,
      left: x1,
      top: y1 - thickness / 2,
      width: length,
      height: thickness,
      backgroundColor: tint,
      // Rotate about the start point so the view spans exactly from
      // (x1,y1) to (x2,y2).
      transform: [
        { translateX: -length / 2 },
        { rotate: `${Math.atan2(dy, dx)}rad` },
        { translateX: length / 2 },
      ],
    };
  };

  /**
   * Deflection from a touch inside a control's own box, in unit-disc terms.
   *
   * `locationX`/`locationY` are relative to the responder view and are not
   * clamped to it, so a drag past the ring reads as an over-range vector that
   * the caller normalizes.
   */
  const deflection = (event: GestureResponderEvent, diameter: number) => {
    const { locationX, locationY } = event.nativeEvent;
    let dx = (locationX - diameter / 2) / (diameter / 2);
    let dy = (locationY - diameter / 2) / (diameter / 2);
    const mag = Math.hypot(dx, dy);
    if (mag > 1) {
      dx /= mag;
      dy /= mag;
    }
    return { dx, dy };
  };

  const reportStick = (index: number, name: string, dx: number, dy: number) => {
    setSticks((prev) => ({ ...prev, [index]: { dx, dy } }));
    onInput?.({ name: `${name}_x`, kind: "axis", value: dx });
    onInput?.({ name: `${name}_y`, kind: "axis", value: dy });
  };

  const renderControl = (raw: unknown, index: number) => {
    const c = raw as Record<string, unknown>;
    const name = String(c.name);
    const tint = c.color ? hex(String(c.color)) : colors.text;
    const r = Number(c.r) * scale;
    const d = r * 2;
    const box = {
      position: "absolute" as const,
      left: Number(c.x) * scale - r,
      top: Number(c.y) * scale - r,
      width: d,
      height: d,
    };

    if (c.control === "joystick") {
      const stick = sticks[index] ?? { dx: 0, dy: 0 };
      const knob = r * 0.42;
      return (
        <View
          key={`control-${index}`}
          style={[box, { borderRadius: r, borderWidth: 1.5, borderColor: tint, opacity: 0.85 }]}
          // Claiming the responder on start is what keeps subsequent moves
          // coming here instead of to whatever scroll view contains the canvas.
          onStartShouldSetResponder={() => true}
          onMoveShouldSetResponder={() => true}
          onResponderGrant={(e) => {
            const { dx, dy } = deflection(e, d);
            reportStick(index, name, dx, dy);
          }}
          onResponderMove={(e) => {
            const { dx, dy } = deflection(e, d);
            reportStick(index, name, dx, dy);
          }}
          onResponderRelease={() => reportStick(index, name, 0, 0)}
          onResponderTerminate={() => reportStick(index, name, 0, 0)}
        >
          <View
            style={{
              position: "absolute",
              left: r + stick.dx * r * 0.72 - knob,
              top: r + stick.dy * r * 0.72 - knob,
              width: knob * 2,
              height: knob * 2,
              borderRadius: knob,
              backgroundColor: tint,
              opacity: 0.85,
            }}
          />
        </View>
      );
    }

    const down = pressed[index] === true;
    return (
      <View
        key={`control-${index}`}
        style={[
          box,
          {
            borderRadius: r,
            borderWidth: 1.5,
            borderColor: tint,
            backgroundColor: tint,
            opacity: down ? 0.9 : 0.45,
            alignItems: "center",
            justifyContent: "center",
          },
        ]}
        onStartShouldSetResponder={() => true}
        onResponderGrant={() => {
          setPressed((prev) => ({ ...prev, [index]: true }));
          onInput?.({ name, kind: "button", pressed: true });
        }}
        onResponderRelease={() => {
          setPressed((prev) => ({ ...prev, [index]: false }));
          onInput?.({ name, kind: "button", pressed: false });
        }}
        onResponderTerminate={() => {
          setPressed((prev) => ({ ...prev, [index]: false }));
          onInput?.({ name, kind: "button", pressed: false });
        }}
      >
        {c.label != null && (
          <Text style={{ color: colors.background, fontSize: r * 0.8, fontWeight: "600" }}>
            {String(c.label)}
          </Text>
        )}
      </View>
    );
  };

  return (
    <View
      onLayout={(e) => setMeasuredWidth(e.nativeEvent.layout.width)}
      style={{
        width: "100%",
        aspectRatio: width / height,
        borderRadius: 8,
        overflow: "hidden",
        backgroundColor: props.background
          ? hex(String(props.background))
          : colors.muted,
      }}
    >
      {scale > 0 &&
        ops.map((raw, key) => {
          const op = raw as Record<string, unknown>;
          const tint = op.color ? hex(String(op.color)) : colors.text;
          const filled = op.fill !== false;

          switch (op.op) {
            case "rect":
              return (
                <View
                  key={key}
                  style={{
                    position: "absolute",
                    left: Number(op.x) * scale,
                    top: Number(op.y) * scale,
                    width: Number(op.w) * scale,
                    height: Number(op.h) * scale,
                    backgroundColor: filled ? tint : "transparent",
                    borderColor: filled ? undefined : tint,
                    borderWidth: filled ? 0 : 1,
                  }}
                />
              );

            case "circle": {
              const d = Number(op.r) * 2 * scale;
              return (
                <View
                  key={key}
                  style={{
                    position: "absolute",
                    left: (Number(op.x) - Number(op.r)) * scale,
                    top: (Number(op.y) - Number(op.r)) * scale,
                    width: d,
                    height: d,
                    borderRadius: d / 2,
                    backgroundColor: filled ? tint : "transparent",
                    borderColor: filled ? undefined : tint,
                    borderWidth: filled ? 0 : 1,
                  }}
                />
              );
            }

            case "line": {
              const thickness = (op.width != null ? Number(op.width) : 1) * scale;
              return (
                <View
                  key={key}
                  style={edge(
                    Number(op.x1) * scale,
                    Number(op.y1) * scale,
                    Number(op.x2) * scale,
                    Number(op.y2) * scale,
                    thickness,
                    tint,
                  )}
                />
              );
            }

            case "polygon": {
              const pts = Array.isArray(op.points) ? (op.points as number[]) : [];
              const n = Math.floor(pts.length / 2);
              if (n < 3) return null;
              const thickness = (op.width != null ? Number(op.width) : 1) * scale;
              const edges = [];
              for (let v = 0; v < n; v++) {
                // Wrap on the last vertex: the outline is closed.
                const w = (v + 1) % n;
                edges.push(
                  <View
                    key={`${key}-${v}`}
                    style={edge(
                      Number(pts[v * 2]) * scale,
                      Number(pts[v * 2 + 1]) * scale,
                      Number(pts[w * 2]) * scale,
                      Number(pts[w * 2 + 1]) * scale,
                      thickness,
                      tint,
                    )}
                  />,
                );
              }
              return <View key={key}>{edges}</View>;
            }

            case "sprite": {
              const sprite = sprites.get(String(op.name));
              // A missing sprite draws nothing. A placeholder would flash on
              // every frame of a game loop, which is worse than a gap.
              if (!sprite) return null;
              const w = (op.w != null ? Number(op.w) : sprite.width) * scale;
              const h = (op.h != null ? Number(op.h) : sprite.height) * scale;
              const transform = [];
              if (op.rot) transform.push({ rotate: `${Number(op.rot)}rad` });
              // Scale mirrors about the view's own centre, so a flip leaves
              // the sprite where it was.
              if (op.flip_x) transform.push({ scaleX: -1 });
              if (op.flip_y) transform.push({ scaleY: -1 });
              return (
                <Image
                  key={key}
                  source={{ uri: sprite.src }}
                  style={{
                    position: "absolute",
                    left: Number(op.x) * scale - w / 2,
                    top: Number(op.y) * scale - h / 2,
                    width: w,
                    height: h,
                    transform,
                  }}
                  contentFit="fill"
                />
              );
            }

            case "text":
              return (
                <Text
                  key={key}
                  style={{
                    position: "absolute",
                    left: Number(op.x) * scale,
                    top: Number(op.y) * scale,
                    color: tint,
                    fontSize: (op.size != null ? Number(op.size) : 8) * scale,
                    fontVariant: ["tabular-nums"],
                    transform:
                      op.align === "center"
                        ? [{ translateX: "-50%" }]
                        : op.align === "right"
                          ? [{ translateX: "-100%" }]
                          : undefined,
                  }}
                >
                  {String(op.text ?? "")}
                </Text>
              );

            default:
              return null;
          }
        })}
      {scale > 0 && controls.map(renderControl)}
    </View>
  );
}
