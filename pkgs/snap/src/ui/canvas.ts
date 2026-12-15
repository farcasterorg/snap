import { z } from "zod";
import { PALETTE_COLOR_VALUES } from "../colors.js";
import {
  CANVAS_SPRITE_MAX_PALETTE,
  CANVAS_SPRITE_PALETTE_NIBBLE_MAX,
} from "../constants.js";

/**
 * A drawing surface for snaps that render a scene rather than a form.
 *
 * The catalog's other elements lay out flow content — stacks, text, inputs —
 * and `cell_grid` addresses a coarse 32×16 lattice. Neither can express a
 * moving object at an arbitrary position, which is what a simulation needs.
 *
 * Content is an ordered list of draw operations rather than a pixel buffer.
 * Pixels would be the wrong unit at every level: a modest 320×240 RGBA frame is
 * 300 KB, far past the 1 KiB shared-state and 4 KiB user-state value limits,
 * and a program emitting one per tick would exhaust its gas budget before it
 * drew anything. A few dozen ops cost almost nothing to emit, diff, or send,
 * and they scale to any display density because they are resolution
 * independent.
 */

const coordinate = z.number().finite();
const color = z.enum(PALETTE_COLOR_VALUES);

const rectOp = z.object({
  op: z.literal("rect"),
  x: coordinate,
  y: coordinate,
  w: coordinate.nonnegative(),
  h: coordinate.nonnegative(),
  color,
  /** Filled by default; false draws an outline. */
  fill: z.boolean().optional(),
});

const circleOp = z.object({
  op: z.literal("circle"),
  x: coordinate,
  y: coordinate,
  r: coordinate.nonnegative(),
  color,
  fill: z.boolean().optional(),
});

const lineOp = z.object({
  op: z.literal("line"),
  x1: coordinate,
  y1: coordinate,
  x2: coordinate,
  y2: coordinate,
  color,
  width: coordinate.positive().optional(),
});

const textOp = z.object({
  op: z.literal("text"),
  x: coordinate,
  y: coordinate,
  text: z.string(),
  color: color.optional(),
  /** Font size in canvas units, scaled with the surface. */
  size: coordinate.positive().optional(),
  /**
   * Horizontal anchor at x: left (default) puts x at the text's left
   * edge, center centers the text on x, right puts x at its right edge.
   * The snap has no text measurement, so centering is the host's job.
   */
  align: z.enum(["left", "center", "right"]).optional(),
});

/**
 * A closed outline through a list of vertices — the op that makes a shape a
 * shape rather than a dot.
 *
 * The same figure built from `line` ops costs one op per edge and rotates each
 * shared vertex twice, once for the edge that ends there and once for the edge
 * that starts there. As one op it costs one rotation per vertex, which is what
 * makes a field of rotating sprites affordable inside a tick's gas budget.
 *
 * Outline rather than filled: the catalog renders on surfaces that have no
 * polygon primitive to fill — the native renderer composes shapes from views —
 * and a fill that worked on some clients and not others would be worse than
 * one that never existed.
 */
const polygonOp = z.object({
  op: z.literal("polygon"),
  /**
   * Flat `[x0, y0, x1, y1, ...]`, closed automatically from the last vertex
   * back to the first.
   *
   * Flat rather than nested pairs because a program builds this in a loop:
   * pushing two numbers per vertex is half the allocations of pushing a
   * two-element array per vertex, and half the size on the wire.
   */
  points: z
    .array(coordinate)
    // Three vertices is the fewest that enclose anything; two is a `line`.
    .min(6)
    .refine((p) => p.length % 2 === 0, {
      message: "points must hold an even count: x, y per vertex",
    }),
  color,
  width: coordinate.positive().optional(),
});

/**
 * Draw a declared sprite.
 *
 * Anchored at its centre rather than its top-left, matching `circle` and making
 * `rot` mean the obvious thing: a game entity's position is its centre, and a
 * ship rotates about itself.
 */
const spriteOp = z.object({
  op: z.literal("sprite"),
  /** Names an entry in the canvas's `sprites`. */
  name: z.string().min(1),
  x: coordinate,
  y: coordinate,
  /** Draw size, in canvas units. Defaults to the sprite's declared size. */
  w: coordinate.positive().optional(),
  h: coordinate.positive().optional(),
  /** Rotation about the centre, in radians — the same unit the VM's trig uses. */
  rot: coordinate.optional(),
  flip_x: z.boolean().optional(),
  flip_y: z.boolean().optional(),
});

export const canvasOp = z.discriminatedUnion("op", [
  rectOp,
  circleOp,
  lineOp,
  textOp,
  polygonOp,
  spriteOp,
]);

export type CanvasOp = z.infer<typeof canvasOp>;

/**
 * A control drawn on the surface.
 *
 * On-surface controls exist because a simulation's controls belong where the
 * simulation is: a d-pad below the viewport is a different thing from a thumb
 * stick over it, and only the snap knows where its own controls should sit
 * relative to what it is drawing. They are declared rather than drawn as ops
 * because a control has behavior — it reports input — which an op does not.
 */
const buttonControl = z.object({
  control: z.literal("button"),
  /** Event name, matching an entry in the envelope's `inputs`. */
  name: z.string().min(1),
  x: coordinate,
  y: coordinate,
  r: coordinate.positive(),
  label: z.string().optional(),
  color: color.optional(),
});

const joystickControl = z.object({
  control: z.literal("joystick"),
  /**
   * Base name. A joystick reports two axes, `<name>_x` and `<name>_y`, because
   * Section 6.4 encodes an axis as a single scalar — a two-dimensional stick
   * has to arrive as two events.
   */
  name: z.string().min(1),
  x: coordinate,
  y: coordinate,
  r: coordinate.positive(),
  color: color.optional(),
});

export const canvasControl = z.discriminatedUnion("control", [
  buttonControl,
  joystickControl,
]);

export type CanvasControl = z.infer<typeof canvasControl>;

/**
 * Literal `#rrggbb`, not a palette name.
 *
 * Every other colour in the catalog is a named theme colour, which resolves
 * differently in light and dark mode. Sprites are the exception: pixel art is
 * authored against specific colours, and eight names cannot express a gradient
 * or a shade ramp. The cost is that a sprite does not adapt to the viewer's
 * theme — an author who wants that draws with `polygon` and named colours
 * instead.
 */
const spriteColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, {
  message: "sprite palette entries are literal #rrggbb colours",
});

/** Hex digits per pixel, implied by how many indices the palette needs. */
export function spritePixelWidth(paletteLength: number): 1 | 2 {
  return paletteLength <= CANVAS_SPRITE_PALETTE_NIBBLE_MAX ? 1 : 2;
}

/**
 * Pixel art carried inside the snap itself.
 *
 * `pixels` is a row-major string of hex indices: `0` is transparent and the
 * rest index `palette`. Indices rather than colours because a sprite is mostly
 * repetition — at one nibble per pixel a 16x16 sprite is 256 characters, where
 * the same image as a base64 PNG is several times that.
 *
 * The width of each index follows from the palette instead of being declared:
 * one hex digit while the palette fits in a nibble, two beyond that. A small
 * sprite therefore never pays for the larger range, and there is no width field
 * that can contradict the data.
 *
 * A snap carrying its own art needs no asset host, works offline, and stays a
 * single verifiable artifact.
 */
const inlineSprite = z
  .object({
    name: z.string().min(1),
    w: z.number().int().min(1),
    h: z.number().int().min(1),
    palette: z.array(spriteColor).min(1).max(CANVAS_SPRITE_MAX_PALETTE),
    pixels: z.string(),
  })
  .superRefine((sprite, ctx) => {
    // A length mismatch would render silently wrong — every pixel after the
    // short row shifts — so it is worth rejecting rather than padding.
    const stride = spritePixelWidth(sprite.palette.length);
    const expected = sprite.w * sprite.h * stride;
    if (sprite.pixels.length !== expected) {
      ctx.addIssue({
        code: "custom",
        path: ["pixels"],
        message: `expected ${expected} characters for ${sprite.w}x${sprite.h} at ${stride} hex digit(s) per pixel, got ${sprite.pixels.length}`,
      });
      return;
    }
    for (let i = 0; i < sprite.pixels.length; i += stride) {
      const digits = sprite.pixels.slice(i, i + stride);
      const index = Number.parseInt(digits, 16);
      if (Number.isNaN(index) || !/^[0-9a-fA-F]+$/.test(digits)) {
        ctx.addIssue({
          code: "custom",
          path: ["pixels"],
          message: `pixel ${i / stride} is not ${stride} hex digit(s)`,
        });
        return;
      }
      if (index > sprite.palette.length) {
        ctx.addIssue({
          code: "custom",
          path: ["pixels"],
          message: `pixel ${i / stride} selects palette entry ${index}, but only ${sprite.palette.length} are declared`,
        });
        return;
      }
    }
  });

/**
 * Artwork fetched from a URL — full colour, any resolution.
 *
 * The trade against inline pixels is a network dependency: the client has to
 * fetch this before the first frame that uses it, and a snap whose asset host
 * is unreachable draws nothing where the sprite should be.
 */
const remoteSprite = z.object({
  name: z.string().min(1),
  url: z.string(),
  /** Natural draw size, in canvas units. */
  w: coordinate.positive(),
  h: coordinate.positive(),
});

export const canvasSprite = z.union([inlineSprite, remoteSprite]);

export type CanvasSprite = z.infer<typeof canvasSprite>;

export const canvasProps = z.object({
  /**
   * Logical coordinate space. The surface scales to the available width and
   * keeps this aspect ratio, so a snap positions objects in its own units and
   * never has to know the device's.
   *
   * Positive rather than bounded: these are two integers feeding a viewBox, so
   * a larger space costs nothing, but every renderer divides by them to derive
   * the scale.
   */
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  background: color.optional(),
  /**
   * Draw operations, painted in order — later ops cover earlier ones.
   *
   * Unbounded here: for a compute snap the code that builds this list is priced
   * by gas, and for a plain snap it is part of a response the client bounds.
   */
  ops: z.array(canvasOp),
  /**
   * Interactive controls drawn over the ops, in declaration order.
   *
   * Drawn by the client rather than by the snap, so they look native to the
   * device and follow its touch conventions instead of being reimplemented per
   * snap out of rectangles.
   */
  controls: z.array(canvasControl).optional(),
  /**
   * Sprites a `sprite` op may draw, by name.
   *
   * Declared on the element rather than named per op because the scene is
   * retained: this list travels once, and each tick's delta replaces only
   * `ops` — so a frame costs a position and an angle per sprite, not the
   * artwork again.
   */
  sprites: z.array(canvasSprite).optional(),
});

export type CanvasProps = z.infer<typeof canvasProps>;
