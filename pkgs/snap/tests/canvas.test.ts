import { describe, it, expect } from "vitest";
import { canvasProps, canvasOp, canvasControl, canvasSprite } from "../src/ui/canvas";
import { CANVAS_SPRITE_MAX_PALETTE } from "../src/constants";

const base = { width: 160, height: 120, ops: [] };

describe("canvas surface", () => {
  it("accepts a bare surface with no ops", () => {
    expect(canvasProps.safeParse(base).success).toBe(true);
  });

  it("requires a coordinate space", () => {
    expect(canvasProps.safeParse({ ops: [] }).success).toBe(false);
    expect(canvasProps.safeParse({ width: 100, ops: [] }).success).toBe(false);
  });

  it("does not bound the coordinate space, but requires it positive", () => {
    // Two integers feeding a viewBox cost nothing to make large. Zero or
    // negative is a different matter: every renderer divides by them.
    expect(canvasProps.safeParse({ ...base, width: 4096, height: 4096 }).success).toBe(true);
    expect(canvasProps.safeParse({ ...base, width: 1, height: 1 }).success).toBe(true);
    expect(canvasProps.safeParse({ ...base, width: 0 }).success).toBe(false);
    expect(canvasProps.safeParse({ ...base, height: -8 }).success).toBe(false);
  });

  it("requires an integer coordinate space", () => {
    expect(canvasProps.safeParse({ ...base, width: 160.5 }).success).toBe(false);
  });

  it("takes an optional palette background", () => {
    expect(canvasProps.safeParse({ ...base, background: "blue" }).success).toBe(true);
    expect(canvasProps.safeParse({ ...base, background: "chartreuse" }).success).toBe(
      false,
    );
  });

});

describe("draw ops", () => {
  it("accepts a rect", () => {
    expect(
      canvasOp.safeParse({ op: "rect", x: 1, y: 2, w: 3, h: 4, color: "green" })
        .success,
    ).toBe(true);
  });

  it("accepts an outlined shape", () => {
    expect(
      canvasOp.safeParse({
        op: "circle", x: 5, y: 5, r: 2, color: "teal", fill: false,
      }).success,
    ).toBe(true);
  });

  it("accepts a line with a width", () => {
    expect(
      canvasOp.safeParse({
        op: "line", x1: 0, y1: 0, x2: 10, y2: 10, color: "amber", width: 2,
      }).success,
    ).toBe(true);
  });

  it("accepts text with optional color and size", () => {
    expect(canvasOp.safeParse({ op: "text", x: 0, y: 0, text: "hi" }).success).toBe(
      true,
    );
    expect(
      canvasOp.safeParse({
        op: "text", x: 0, y: 0, text: "hi", color: "pink", size: 12,
      }).success,
    ).toBe(true);
  });

  it("accepts text align and rejects unknown anchors", () => {
    for (const align of ["left", "center", "right"]) {
      expect(
        canvasOp.safeParse({ op: "text", x: 80, y: 0, text: "hi", align })
          .success,
      ).toBe(true);
    }
    expect(
      canvasOp.safeParse({ op: "text", x: 80, y: 0, text: "hi", align: "middle" })
        .success,
    ).toBe(false);
  });

  it("rejects an unknown op", () => {
    expect(canvasOp.safeParse({ op: "bezier", x: 0, y: 0 }).success).toBe(false);
  });

  it("rejects a non-palette color", () => {
    expect(
      canvasOp.safeParse({ op: "rect", x: 0, y: 0, w: 1, h: 1, color: "#ff0000" })
        .success,
    ).toBe(false);
  });

  it("rejects negative extents", () => {
    expect(
      canvasOp.safeParse({ op: "rect", x: 0, y: 0, w: -1, h: 1, color: "red" })
        .success,
    ).toBe(false);
    expect(
      canvasOp.safeParse({ op: "circle", x: 0, y: 0, r: -1, color: "red" }).success,
    ).toBe(false);
  });

  it("allows negative positions so objects can move off-surface", () => {
    // Clipping is the renderer's job; a simulation should not have to clamp
    // every coordinate before drawing.
    expect(
      canvasOp.safeParse({ op: "circle", x: -20, y: -5, r: 3, color: "red" })
        .success,
    ).toBe(true);
  });

  it("rejects non-finite coordinates", () => {
    // NaN reaches here from a diverging simulation; drawing it would silently
    // produce nothing rather than surfacing the bug.
    expect(
      canvasOp.safeParse({ op: "rect", x: NaN, y: 0, w: 1, h: 1, color: "red" })
        .success,
    ).toBe(false);
    expect(
      canvasOp.safeParse({
        op: "circle", x: Infinity, y: 0, r: 1, color: "red",
      }).success,
    ).toBe(false);
  });


  it("accepts a polygon of flat x,y pairs", () => {
    expect(
      canvasOp.safeParse({
        op: "polygon", points: [0, 0, 10, 0, 5, 8], color: "teal",
      }).success,
    ).toBe(true);
    expect(
      canvasOp.safeParse({
        op: "polygon", points: [0, 0, 10, 0, 5, 8], color: "teal", width: 2,
      }).success,
    ).toBe(true);
  });

  it("does not cap op count, text length, or polygon vertices", () => {
    // All three were proxies for payload, which the bytecode limits already
    // bound for a compute snap and the response bounds for a plain one.
    const rect = { op: "rect", x: 0, y: 0, w: 1, h: 1, color: "red" };
    expect(canvasProps.safeParse({ ...base, ops: Array(4096).fill(rect) }).success).toBe(true);
    expect(
      canvasOp.safeParse({ op: "text", x: 0, y: 0, text: "x".repeat(4096) }).success,
    ).toBe(true);
    expect(
      canvasOp.safeParse({
        op: "polygon", points: Array(256).fill(1), color: "red",
      }).success,
    ).toBe(true);
  });

  it("requires a polygon to close a shape", () => {
    // Two vertices is a line, not a shape, and the `line` op already says that.
    expect(
      canvasOp.safeParse({ op: "polygon", points: [0, 0, 10, 0], color: "red" })
        .success,
    ).toBe(false);
  });

  it("requires whole x,y pairs", () => {
    // An odd count means the last vertex has no y, which would silently drop it.
    expect(
      canvasOp.safeParse({
        op: "polygon", points: [0, 0, 10, 0, 5], color: "red",
      }).success,
    ).toBe(false);
  });


  it("rejects non-finite polygon vertices", () => {
    expect(
      canvasOp.safeParse({
        op: "polygon", points: [0, 0, NaN, 0, 5, 8], color: "red",
      }).success,
    ).toBe(false);
  });

  it("rejects a zero-width line", () => {
    expect(
      canvasOp.safeParse({
        op: "line", x1: 0, y1: 0, x2: 1, y2: 1, color: "red", width: 0,
      }).success,
    ).toBe(false);
  });
});

describe("on-surface controls", () => {
  const button = { control: "button", name: "fire", x: 20, y: 20, r: 8 };
  const stick = { control: "joystick", name: "aim", x: 30, y: 90, r: 14 };

  it("accepts a button and a joystick", () => {
    expect(canvasControl.safeParse(button).success).toBe(true);
    expect(canvasControl.safeParse(stick).success).toBe(true);
  });

  it("takes an optional label and palette color on a button", () => {
    expect(
      canvasControl.safeParse({ ...button, label: "go", color: "amber" }).success,
    ).toBe(true);
    expect(
      canvasControl.safeParse({ ...button, color: "chartreuse" }).success,
    ).toBe(false);
  });


  it("requires a name to report under", () => {
    // A control with no name reports events no program can read.
    expect(canvasControl.safeParse({ ...button, name: "" }).success).toBe(false);
  });

  it("requires a positive touch radius", () => {
    // Radius is the hit target, so a zero-radius control could never be hit.
    expect(canvasControl.safeParse({ ...button, r: 0 }).success).toBe(false);
    expect(canvasControl.safeParse({ ...stick, r: -4 }).success).toBe(false);
  });

  it("rejects an unknown control kind", () => {
    expect(
      canvasControl.safeParse({ ...button, control: "dpad" }).success,
    ).toBe(false);
  });

  it("drops a label from a joystick", () => {
    // A stick reports two axes and has nothing to caption. Like every other
    // element in the catalog this strips rather than rejects, so the stray key
    // is dropped and the control still parses.
    const parsed = canvasControl.safeParse({ ...stick, label: "aim" });
    expect(parsed.success).toBe(true);
    expect(parsed.success && "label" in parsed.data).toBe(false);
  });

  it("is optional on a surface", () => {
    expect(canvasProps.safeParse(base).success).toBe(true);
    expect(
      canvasProps.safeParse({ ...base, controls: [button, stick] }).success,
    ).toBe(true);
  });
});

describe("sprites", () => {
  const inline = {
    name: "ship", w: 2, h: 2, palette: ["#28A948", "#00AC96"], pixels: "0112",
  };
  const remote = {
    name: "bg", url: "https://example.com/bg.png", w: 320, h: 240,
  };

  it("accepts inline pixel art and a remote image", () => {
    expect(canvasSprite.safeParse(inline).success).toBe(true);
    expect(canvasSprite.safeParse(remote).success).toBe(true);
  });

  it("requires the pixel count to match the declared size", () => {
    // A short row shifts every pixel after it, so this renders silently wrong
    // rather than failing — worth rejecting up front.
    const short = canvasSprite.safeParse({ ...inline, pixels: "011" });
    expect(short.success).toBe(false);
    expect(JSON.stringify(short.error?.issues)).toContain("expected 4 characters");
  });

  it("rejects a pixel that indexes past the palette", () => {
    const bad = canvasSprite.safeParse({ ...inline, pixels: "0113" });
    expect(bad.success).toBe(false);
    expect(JSON.stringify(bad.error?.issues)).toContain("palette entry 3");
  });

  it("rejects a non-hex pixel", () => {
    expect(canvasSprite.safeParse({ ...inline, pixels: "011z" }).success).toBe(false);
  });

  it("treats index 0 as transparent rather than a palette entry", () => {
    // "0000" is a fully transparent sprite, not four references to entry 0.
    expect(canvasSprite.safeParse({ ...inline, pixels: "0000" }).success).toBe(true);
  });

  it("takes literal hex, not palette names", () => {
    // Pixel art is authored against specific colours; eight theme names cannot
    // express a gradient. The trade is that a sprite does not follow the
    // viewer's light/dark mode.
    expect(canvasSprite.safeParse({ ...inline, palette: ["green", "teal"] }).success).toBe(false);
    expect(canvasSprite.safeParse({ ...inline, palette: ["#28a948", "#00AC96"] }).success).toBe(true);
    expect(canvasSprite.safeParse({ ...inline, palette: ["#abc", "#00AC96"] }).success).toBe(false);
    expect(canvasSprite.safeParse({ ...inline, palette: ["28A948", "#00AC96"] }).success).toBe(false);
  });

  it("bounds the palette", () => {
    const many = Array(CANVAS_SPRITE_MAX_PALETTE + 1).fill("#ff0000");
    expect(canvasSprite.safeParse({ ...inline, palette: many, pixels: "01020304" }).success).toBe(false);
    expect(canvasSprite.safeParse({ ...inline, palette: [] }).success).toBe(false);
  });

  it("derives pixel width from the palette at the nibble boundary", () => {
    const at15 = Array(15).fill("#ff0000");
    const at16 = Array(16).fill("#ff0000");
    // 15 entries still address in one digit; 16 needs two, so the same 2x2
    // sprite goes from 4 characters to 8.
    expect(
      canvasSprite.safeParse({ ...inline, palette: at15, pixels: "0112" }).success,
    ).toBe(true);
    expect(
      canvasSprite.safeParse({ ...inline, palette: at16, pixels: "0112" }).success,
    ).toBe(false);
    expect(
      canvasSprite.safeParse({ ...inline, palette: at16, pixels: "00010210" }).success,
    ).toBe(true);
  });

  it("rejects an index past a wide palette", () => {
    const at16 = Array(16).fill("#ff0000");
    const bad = canvasSprite.safeParse({ ...inline, palette: at16, pixels: "00010211" });
    expect(bad.success).toBe(false);
    expect(JSON.stringify(bad.error?.issues)).toContain("palette entry 17");
  });


  it("lets a remote sprite be larger than an inline one, having no pixel data", () => {
    expect(canvasSprite.safeParse({ ...remote, w: 512, h: 512 }).success).toBe(true);
  });

  it("requires a name to reference the sprite by", () => {
    expect(canvasSprite.safeParse({ ...inline, name: "" }).success).toBe(false);
    expect(
      canvasProps.safeParse({ ...base, sprites: [inline, remote] }).success,
    ).toBe(true);
  });

  it("does not cap how much art a snap carries", () => {
    // For a compute snap the art is constants in the bytecode, already bounded
    // by the 64 KiB pool and the 256 KiB module; a second canvas-specific cap
    // would only be a worse proxy for those. The trade between many small
    // sprites and a few large ones belongs to the author.
    const many = Array.from({ length: 64 }, (_, i) => ({ ...inline, name: `s${i}` }));
    expect(canvasProps.safeParse({ ...base, sprites: many }).success).toBe(true);

    const large = {
      name: "big", w: 128, h: 128,
      palette: ["#ff0000"], pixels: "1".repeat(128 * 128),
    };
    expect(canvasSprite.safeParse(large).success).toBe(true);
  });
});

describe("sprite op", () => {
  it("accepts a bare draw and a transformed one", () => {
    expect(canvasOp.safeParse({ op: "sprite", name: "ship", x: 10, y: 20 }).success).toBe(true);
    expect(
      canvasOp.safeParse({
        op: "sprite", name: "ship", x: 10, y: 20,
        w: 32, h: 32, rot: 1.57, flip_x: true,
      }).success,
    ).toBe(true);
  });

  it("requires a name to look up", () => {
    expect(canvasOp.safeParse({ op: "sprite", x: 1, y: 2 }).success).toBe(false);
    expect(canvasOp.safeParse({ op: "sprite", name: "", x: 1, y: 2 }).success).toBe(false);
  });

  it("rejects a non-positive draw size", () => {
    expect(
      canvasOp.safeParse({ op: "sprite", name: "a", x: 1, y: 2, w: 0 }).success,
    ).toBe(false);
  });

  it("rejects non-finite placement", () => {
    expect(
      canvasOp.safeParse({ op: "sprite", name: "a", x: NaN, y: 2 }).success,
    ).toBe(false);
    expect(
      canvasOp.safeParse({ op: "sprite", name: "a", x: 1, y: 2, rot: Infinity }).success,
    ).toBe(false);
  });
});
