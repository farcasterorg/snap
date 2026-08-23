/**
 * Encodes an indexed sprite as a PNG data URI.
 *
 * Every renderer in this package draws a sprite as an image, so they need one
 * shared way to turn `pixels` + `palette` into something a browser, a native
 * image view, and satori all accept. A PNG is the only raster format all three
 * take reliably, and encoding one by hand is cheap: PNG's zlib wrapper permits
 * *stored* (uncompressed) deflate blocks, so no compressor is needed — just
 * CRC-32, Adler-32, and a chunk writer. That keeps the package dependency-free,
 * which matters more here than the few hundred bytes compression would save on
 * an image that never crosses the wire.
 *
 * The wire carries the compact hex indices; this expansion happens at draw
 * time, on the client, and is memoized by the caller.
 */

const CRC_TABLE = /* @__PURE__ */ (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]!) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * Base64 without `btoa` or `Buffer`: neither is guaranteed on every surface
 * this package renders on.
 */
function base64(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]! + B64[(n >> 6) & 63]! + B64[n & 63]!;
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i]! << 16;
    out += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]! + "==";
  } else if (rest === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]! + B64[(n >> 6) & 63]! + "=";
  }
  return out;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  // The CRC covers the type and the data, but not the length.
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

/** `#rrggbb` to a byte triple. Anything unparseable renders as opaque black. */
function parseHexColor(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  const full = h.length === 3 ? h[0]! + h[0]! + h[1]! + h[1]! + h[2]! + h[2]! : h;
  const n = Number.parseInt(full.slice(0, 6), 16);
  return Number.isNaN(n) ? [0, 0, 0] : [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * Hex digits per pixel, implied by how many indices the palette needs.
 *
 * Mirrors `spritePixelWidth` in the schema. Duplicated rather than imported so
 * this module stays free of the schema layer, which pulls in zod; the rule is
 * one line and the schema's tests pin both sides to the same boundary.
 */
function pixelWidth(paletteLength: number): 1 | 2 {
  return paletteLength <= 15 ? 1 : 2;
}

/**
 * Build a `data:image/png;base64,...` URI from indexed pixel data.
 *
 * `pixels` is a row-major string of hex indices, one digit each while the
 * palette fits in a nibble and two beyond that. Index 0 is transparent; the
 * rest select `paletteHex[index - 1]`. An index past the end of the palette is
 * drawn transparent rather than throwing: validation rejects that at the
 * schema, and a renderer should degrade rather than take down the frame.
 */
export function indexedSpriteToPngDataUri(
  width: number,
  height: number,
  pixels: string,
  paletteHex: readonly string[],
): string {
  const rgb = paletteHex.map(parseHexColor);
  const digits = pixelWidth(paletteHex.length);

  // Raw scanlines: PNG prefixes each row with a filter byte, and filter 0
  // (None) keeps this a straight copy.
  const stride = width * 4 + 1;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    let o = y * stride + 1;
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * digits;
      const index = Number.parseInt(pixels.slice(at, at + digits) || "0", 16);
      const color = index > 0 ? rgb[index - 1] : undefined;
      if (color) {
        raw[o] = color[0];
        raw[o + 1] = color[1];
        raw[o + 2] = color[2];
        raw[o + 3] = 255;
      }
      o += 4;
    }
  }

  // zlib stream: 0x78 0x01 header, stored deflate blocks, Adler-32 trailer.
  const blocks = Math.max(1, Math.ceil(raw.length / 65535));
  const z = new Uint8Array(2 + blocks * 5 + raw.length + 4);
  z[0] = 0x78;
  z[1] = 0x01;
  let zo = 2;
  for (let b = 0; b < blocks; b++) {
    const start = b * 65535;
    const len = Math.min(65535, raw.length - start);
    z[zo++] = b === blocks - 1 ? 1 : 0;
    z[zo++] = len & 255;
    z[zo++] = (len >> 8) & 255;
    z[zo++] = ~len & 255;
    z[zo++] = (~len >> 8) & 255;
    z.set(raw.subarray(start, start + len), zo);
    zo += len;
  }
  new DataView(z.buffer).setUint32(zo, adler32(raw), false);

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  // 10..12 are compression, filter, and interlace methods, all 0.

  const signature = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  const parts = [
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", z),
    chunk("IEND", new Uint8Array(0)),
  ];
  const png = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let po = 0;
  for (const part of parts) {
    png.set(part, po);
    po += part.length;
  }

  return `data:image/png;base64,${base64(png)}`;
}

/** A sprite resolved to something a renderer can draw. */
export interface ResolvedSprite {
  /** Image source: a PNG data URI for inline pixels, or the declared URL. */
  src: string;
  /** Natural size, used when a `sprite` op does not give its own. */
  width: number;
  height: number;
  /** True for inline pixel art, which should not be smoothed when scaled. */
  pixelated: boolean;
}

/**
 * Resolve a canvas's `sprites` declaration into drawable sources, keyed by name.
 *
 * Sprite palettes are literal `#rrggbb`, so nothing here depends on the
 * viewer's theme and every renderer resolves a sprite the same way.
 *
 * `resolveUrl` lets a renderer substitute a prefetched data URI for a remote
 * URL; returning null drops that sprite, which is what a server renderer does
 * when a fetch failed.
 */
export function resolveSprites(
  sprites: readonly unknown[] | undefined,
  resolveUrl: (url: string) => string | null = (url) => url,
): Map<string, ResolvedSprite> {
  const out = new Map<string, ResolvedSprite>();
  if (!Array.isArray(sprites)) return out;

  for (const raw of sprites) {
    const s = raw as Record<string, unknown>;
    const name = String(s.name ?? "");
    if (!name) continue;
    const width = Number(s.w ?? 0);
    const height = Number(s.h ?? 0);

    if (typeof s.pixels === "string") {
      const palette = Array.isArray(s.palette) ? (s.palette as string[]) : [];
      out.set(name, {
        src: indexedSpriteToPngDataUri(
          width,
          height,
          s.pixels,
          palette.map(String),
        ),
        width,
        height,
        pixelated: true,
      });
    } else if (typeof s.url === "string") {
      const src = resolveUrl(s.url);
      if (src) out.set(name, { src, width, height, pixelated: false });
    }
  }
  return out;
}
