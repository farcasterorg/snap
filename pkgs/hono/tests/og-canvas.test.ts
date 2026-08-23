import { describe, it, expect } from "vitest";
import { renderSnapPageToPng } from "../src/og-image";
import { renderSnapPage } from "../src/renderSnapPage";

/**
 * A canvas has to be reached through a container to be rendered at all:
 * `specToElementList` walks the root's children, so a spec whose root *is* the
 * canvas yields an empty card. Every case here nests it, which is also how a
 * real snap lays one out.
 */
function pageWith(ops: unknown[], controls?: unknown[], sprites?: unknown[]) {
  return {
    version: "1.1",
    ui: {
      root: "stage",
      elements: {
        stage: {
          type: "stack",
          props: { direction: "vertical", gap: "sm" },
          children: ["field", "readout"],
        },
        field: {
          type: "canvas",
          props: { width: 320, height: 240, background: "gray", ops, controls, sprites },
        },
        readout: { type: "text", props: { content: "score 1200" } },
      },
    },
  } as never;
}

const FILLED_CIRCLE = { op: "circle", x: 20, y: 20, r: 5, color: "red" };
const OUTLINE_RECT = { op: "rect", x: 2, y: 2, w: 9, h: 9, color: "red", fill: false };
const POLYGON = { op: "polygon", points: [5, 5, 40, 8, 30, 40], color: "teal" };
const CONTROLS = [
  { control: "joystick", name: "aim", x: 40, y: 200, r: 25, color: "teal" },
  { control: "button", name: "fire", x: 280, y: 200, r: 20, label: "fire", color: "amber" },
];

describe("og image: canvas", () => {
  it("renders a filled shape", async () => {
    // A filled shape has no border. Passing `border: undefined` rather than
    // omitting the key hands `undefined` to satori's CSS parser, which throws
    // on it — so this case is the one that regresses.
    const png = await renderSnapPageToPng(pageWith([FILLED_CIRCLE]));
    expect(png[0]).toBe(0x89);
    expect(png.length).toBeGreaterThan(0);
  });

  it("renders an outlined shape", async () => {
    const png = await renderSnapPageToPng(pageWith([OUTLINE_RECT]));
    expect(png[0]).toBe(0x89);
  });

  it("renders every op kind together", async () => {
    const png = await renderSnapPageToPng(
      pageWith([
        FILLED_CIRCLE,
        OUTLINE_RECT,
        POLYGON,
        { op: "line", x1: 0, y1: 0, x2: 50, y2: 40, color: "red", width: 2 },
        { op: "text", x: 5, y: 5, text: "1200", color: "green", size: 11 },
      ]),
    );
    expect(png[0]).toBe(0x89);
  });

  it("renders on-surface controls", async () => {
    const png = await renderSnapPageToPng(pageWith([POLYGON], CONTROLS));
    expect(png[0]).toBe(0x89);
  });

  it("draws more than an empty card once the canvas is reachable", async () => {
    // Guards the reason this bug stayed hidden: a root-level canvas is never
    // collected, so it renders a blank card that still looks like a success.
    const empty = await renderSnapPageToPng(pageWith([]));
    const drawn = await renderSnapPageToPng(
      pageWith([POLYGON, FILLED_CIRCLE], CONTROLS),
    );
    expect(drawn.length).toBeGreaterThan(empty.length);
  });
});

describe("html page: canvas", () => {
  it("emits a polygon outline and its controls", () => {
    const html = renderSnapPage(pageWith([POLYGON], CONTROLS), "https://example.com");
    expect(html).toContain('<polygon points="5,5 40,8 30,40"');
    expect(html).toContain('fill="none"');
    // The joystick ring and its knob, then the button disc and its caption.
    expect(html).toContain('r="25" fill="none"');
    expect(html).toContain(">fire</text>");
  });

  it("closes a polygon rather than leaving a trailing edge to the origin", () => {
    const html = renderSnapPage(pageWith([POLYGON]), "https://example.com");
    // `<polygon>` closes itself; a `<polyline>` would need an explicit repeat
    // of the first vertex and would stroke back to 0,0 without one.
    expect(html).not.toContain("<polyline");
  });
});

const SHIP_SPRITE = {
  name: "ship",
  w: 4,
  h: 4,
  palette: ["#28A948", "#00AC96"],
  pixels: "0110" + "1221" + "1221" + "0110",
};

describe("og image: sprites", () => {
  it("draws an inline palette sprite", async () => {
    // The strongest check on the hand-rolled PNG encoder: resvg has to decode
    // it. A malformed CRC, zlib stream, or IHDR fails here.
    const png = await renderSnapPageToPng(
      pageWith([{ op: "sprite", name: "ship", x: 160, y: 120, w: 64, h: 64 }], undefined, [
        SHIP_SPRITE,
      ]),
    );
    expect(png[0]).toBe(0x89);

    const blank = await renderSnapPageToPng(pageWith([], undefined, [SHIP_SPRITE]));
    // A declared but undrawn sprite must not appear; drawing one must.
    expect(png.length).toBeGreaterThan(blank.length);
  });

  it("draws a rotated and flipped sprite", async () => {
    const png = await renderSnapPageToPng(
      pageWith(
        [{ op: "sprite", name: "ship", x: 160, y: 120, w: 64, h: 64, rot: 0.7, flip_x: true }],
        undefined,
        [SHIP_SPRITE],
      ),
    );
    expect(png[0]).toBe(0x89);
  });

  it("skips a sprite op with no matching declaration", async () => {
    const png = await renderSnapPageToPng(
      pageWith([{ op: "sprite", name: "missing", x: 10, y: 10 }], undefined, [SHIP_SPRITE]),
    );
    const blank = await renderSnapPageToPng(pageWith([], undefined, [SHIP_SPRITE]));
    expect(png.length).toBe(blank.length);
  });

  it("skips a remote sprite that was not prefetched", async () => {
    // satori cannot fetch, so an unresolved URL must render as a gap rather
    // than an image element pointing at nothing.
    const png = await renderSnapPageToPng(
      pageWith([{ op: "sprite", name: "bg", x: 160, y: 120 }], undefined, [
        { name: "bg", url: "https://example.invalid/nope.png", w: 32, h: 32 },
      ]),
    );
    expect(png[0]).toBe(0x89);
  });
});

describe("html page: sprites", () => {
  it("emits an image with the encoded sprite and its transform", () => {
    const html = renderSnapPage(
      pageWith(
        [{ op: "sprite", name: "ship", x: 100, y: 80, w: 32, h: 32, rot: Math.PI / 2 }],
        undefined,
        [SHIP_SPRITE],
      ),
      "https://example.com",
    );
    expect(html).toContain("data:image/png;base64,");
    // Centre-anchored: a 32-unit sprite at (100,80) starts at (84,64).
    expect(html).toContain('x="84" y="64" width="32" height="32"');
    expect(html).toContain("rotate(90 100 80)");
    expect(html).toContain("image-rendering:pixelated");
  });

  it("passes a remote sprite through by URL and does not mark it pixelated", () => {
    const html = renderSnapPage(
      pageWith([{ op: "sprite", name: "bg", x: 160, y: 120 }], undefined, [
        { name: "bg", url: "https://example.com/bg.png", w: 320, h: 240 },
      ]),
      "https://example.com",
    );
    expect(html).toContain('href="https://example.com/bg.png"');
    expect(html).not.toContain("image-rendering:pixelated");
  });
});
