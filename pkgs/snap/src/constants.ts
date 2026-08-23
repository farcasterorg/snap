export const SPEC_VERSION = "1.0" as const;
export const SPEC_VERSION_COMPUTE = "1.1" as const;

export const MEDIA_TYPE = "application/vnd.farcaster.snap+json" as const;

export const EFFECT_VALUES = ["confetti"] as const;

// ─── Pixel grid ────────────────────────────────────────
export const POST_GRID_TAP_KEY = "grid_tap" as const;
export const GRID_MIN_COLS = 2;
export const GRID_MAX_COLS = 32;
export const GRID_MIN_ROWS = 2;
export const GRID_MAX_ROWS = 16;
export const GRID_GAP_VALUES = ["none", "sm", "md", "lg"] as const;

// ─── Canvas ────────────────────────────────────────────
// Canvas content carries no size caps of its own. For a compute snap the art
// and the op-building code are constants and instructions in the bytecode,
// already bounded by the 64 KiB constant pool and the 256 KiB module; for a
// plain snap the response is bounded by whatever the client agrees to read.
// A second, canvas-specific bound would just be a worse proxy for those, and
// the trade between many small sprites and a few large ones belongs to the
// author.
//
// The coordinate space is unbounded too: `width` and `height` are two integers
// feeding a viewBox, and a surface is scaled to whatever the device gives it, so
// a larger space costs nothing. They must still be positive — every renderer
// divides by them to derive that scale.
//
// What remains is the sprite palette, whose ceiling falls out of the pixel
// encoding rather than from a judgement about size.
/**
 * Palette entries per sprite. Index 0 is reserved for transparent.
 *
 * Pixel width follows from the palette rather than being declared: a palette of
 * 15 or fewer addresses every index in one hex digit, and a larger one needs
 * two. Deriving it means a small sprite never pays for the larger range, and
 * there is no width field that can disagree with the data.
 */
export const CANVAS_SPRITE_PALETTE_NIBBLE_MAX = 15;
export const CANVAS_SPRITE_MAX_PALETTE = 255;

/**
 * Cap on one image a server renderer fetches while drawing a share image —
 * an `image` element's URL, or a canvas's remote sprite.
 *
 * A per-request bound rather than a count: the fetching server is the snap
 * author's own, serving their own snap from their own URLs, so how many they
 * reference is their tradeoff. What a single unbounded response can do to that
 * render is not.
 */
export const SNAP_REMOTE_IMAGE_MAX_BYTES = 1024 * 1024;

// ─── Bar chart ─────────────────────────────────────────
export const BAR_CHART_MAX_BARS = 6;
export const BAR_CHART_LABEL_MAX_CHARS = 40;

// ─── Snap Compute ──────────────────────────────────────
// Protocol parameters from FIP: Snap Compute §12. These are governance
// parameters rather than immutable constants, but a client MUST NOT honor a
// declared value above the maximum (§2): it either clamps or refuses.

export const SNAP_EXECUTION_MODES = ["finite", "continuous"] as const;
export type SnapExecutionMode = (typeof SNAP_EXECUTION_MODES)[number];

export const SNAP_CAPABILITY_VALUES = [
  "shared_state",
  "user_state",
  "cast",
  "react",
  "link",
  "user_data",
] as const;

export const COMPUTE_MAX_BYTECODE_SIZE = 256 * 1024;
export const COMPUTE_MAX_CONST_POOL_SIZE = 64 * 1024;

export const COMPUTE_DEFAULT_GAS_LIMIT = 500_000;
export const COMPUTE_MAX_GAS_LIMIT = 2_000_000;

export const COMPUTE_DEFAULT_TICK_RATE = 60;
export const COMPUTE_MAX_TICK_RATE = 120;

export const COMPUTE_DEFAULT_TICK_GAS_LIMIT = 20_000;
export const COMPUTE_MAX_TICK_GAS_LIMIT = 100_000;

export const COMPUTE_DEFAULT_SESSION_GAS_LIMIT = 100_000_000;
export const COMPUTE_MAX_SESSION_GAS_LIMIT = 1_000_000_000;

export const COMPUTE_DEFAULT_CHECKPOINT_INTERVAL = 300;
export const COMPUTE_MAX_CHECKPOINT_INTERVAL = 600;
/**
 * Fewest ticks a checkpoint may span.
 *
 * Verification is the expensive side of the protocol and both paths to a
 * checkpoint are the snap's to choose — the declared interval and
 * `session.commit`. Without a floor a snap could ask for one checkpoint per
 * tick and hand the network sixty verifications a second. No real boundary —
 * a level completion, a match end — arrives twice in half a second, so the
 * floor costs legitimate snaps nothing.
 */
export const COMPUTE_MIN_CHECKPOINT_INTERVAL = 30;

export const COMPUTE_DEFAULT_HEAP_SIZE = 4 * 1024 * 1024;
export const COMPUTE_MAX_HEAP_SIZE = 16 * 1024 * 1024;

/**
 * Declared inputs (§2, §6.4).
 *
 * A continuous snap names the inputs it listens for so a client can build
 * controls for them. Without this a host knows how to *encode* an event but not
 * which events to send, and every snap would need out-of-band documentation for
 * its own controls.
 */
export const SNAP_INPUT_KINDS = ["button", "axis"] as const;
export type SnapInputKind = (typeof SNAP_INPUT_KINDS)[number];

export const COMPUTE_MAX_INPUTS = 16;
export const COMPUTE_INPUT_NAME_MAX_CHARS = 32;
export const COMPUTE_INPUT_LABEL_MAX_CHARS = 24;

/** Default entrypoint per execution mode (§2). */
export const COMPUTE_DEFAULT_ENTRYPOINT = {
  finite: "main",
  continuous: "tick",
} as const satisfies Record<SnapExecutionMode, string>;
