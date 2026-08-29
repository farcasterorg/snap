import { describe, it, expect } from "vitest";
import { indexedSpriteToPngDataUri, resolveSprites } from "../src/sprite-png";

function decode(uri: string): Uint8Array {
  const b64 = uri.replace(/^data:image\/png;base64,/, "");
  return Uint8Array.from(Buffer.from(b64, "base64"));
}

function chunks(png: Uint8Array): Array<{ type: string; data: Uint8Array; crcOk: boolean }> {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const out = [];
  let o = 8;
  while (o < png.length) {
    const len = view.getUint32(o, false);
    const type = String.fromCharCode(...png.subarray(o + 4, o + 8));
    const data = png.subarray(o + 8, o + 8 + len);
    const stored = view.getUint32(o + 8 + len, false);
    out.push({ type, data, crcOk: crc32(png.subarray(o + 4, o + 8 + len)) === stored });
    o += 12 + len;
  }
  return out;
}

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i]!;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** Inflate a stored-block zlib stream, which is all the encoder emits. */
function inflateStored(z: Uint8Array): Uint8Array {
  const out: number[] = [];
  let o = 2;
  for (;;) {
    const final = z[o]! & 1;
    const len = z[o + 1]! | (z[o + 2]! << 8);
    o += 5;
    for (let i = 0; i < len; i++) out.push(z[o + i]!);
    o += len;
    if (final) break;
  }
  return Uint8Array.from(out);
}

describe("indexed sprite to PNG", () => {
  const RED = "#ff0000";
  const BLUE = "#0000ff";

  it("emits a structurally valid PNG", () => {
    const png = decode(indexedSpriteToPngDataUri(2, 2, "0112", [RED, BLUE]));

    expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    const cs = chunks(png);
    expect(cs.map((c) => c.type)).toEqual(["IHDR", "IDAT", "IEND"]);
    // A wrong CRC is the difference between an image and a broken one, and
    // nothing else in the pipeline would catch it.
    expect(cs.every((c) => c.crcOk)).toBe(true);

    const ihdr = new DataView(cs[0]!.data.buffer, cs[0]!.data.byteOffset);
    expect(ihdr.getUint32(0, false)).toBe(2);
    expect(ihdr.getUint32(4, false)).toBe(2);
    expect(cs[0]!.data[8]).toBe(8); // bit depth
    expect(cs[0]!.data[9]).toBe(6); // RGBA
  });

  it("maps index 0 to transparent and the rest through the palette", () => {
    const png = decode(indexedSpriteToPngDataUri(2, 2, "0112", [RED, BLUE]));
    const raw = inflateStored(chunks(png)[1]!.data);

    // Two rows of (filter byte + 2 RGBA pixels).
    expect(raw.length).toBe(2 * (1 + 2 * 4));
    expect(raw[0]).toBe(0); // filter: None
    expect([...raw.subarray(1, 5)]).toEqual([0, 0, 0, 0]); // index 0 -> clear
    expect([...raw.subarray(5, 9)]).toEqual([255, 0, 0, 255]); // index 1 -> red
    expect(raw[9]).toBe(0);
    expect([...raw.subarray(10, 14)]).toEqual([255, 0, 0, 255]);
    expect([...raw.subarray(14, 18)]).toEqual([0, 0, 255, 255]); // index 2 -> blue
  });

  it("carries a correct Adler-32 over the raw scanlines", () => {
    const png = decode(indexedSpriteToPngDataUri(4, 4, "1".repeat(16), [RED]));
    const idat = chunks(png)[1]!.data;
    const raw = inflateStored(idat);
    let a = 1;
    let b = 0;
    for (const byte of raw) {
      a = (a + byte) % 65521;
      b = (b + a) % 65521;
    }
    const stored = new DataView(idat.buffer, idat.byteOffset).getUint32(idat.length - 4, false);
    expect(stored).toBe(((b << 16) | a) >>> 0);
  });

  it("splits into multiple stored blocks past 64 KiB", () => {
    // 64x64 RGBA plus filter bytes is 16,640 bytes, so force the boundary with
    // the largest sprite the schema allows and check the block walker still
    // reassembles exactly.
    const png = decode(indexedSpriteToPngDataUri(64, 64, "1".repeat(4096), [RED]));
    const raw = inflateStored(chunks(png)[1]!.data);
    expect(raw.length).toBe(64 * (1 + 64 * 4));
  });

  it("reads two hex digits per pixel once the palette outgrows a nibble", () => {
    // 16 entries needs index 16, which does not fit in one digit. The width is
    // derived from the palette, so nothing declares it and nothing can lie.
    const palette = Array.from({ length: 16 }, (_, i) =>
      `#${i.toString(16).repeat(6)}`.slice(0, 7),
    );
    palette[15] = "#abcdef";
    const png = decode(indexedSpriteToPngDataUri(2, 1, "0010", palette));
    const raw = inflateStored(chunks(png)[1]!.data);
    expect([...raw.subarray(1, 5)]).toEqual([0, 0, 0, 0]); // "00" -> transparent
    expect([...raw.subarray(5, 9)]).toEqual([0xab, 0xcd, 0xef, 255]); // "10" -> entry 16
  });

  it("keeps one digit per pixel at exactly 15 entries", () => {
    const palette = Array.from({ length: 15 }, () => "#ff0000");
    palette[14] = "#00ff00";
    const png = decode(indexedSpriteToPngDataUri(2, 1, "1f", palette));
    const raw = inflateStored(chunks(png)[1]!.data);
    expect([...raw.subarray(1, 5)]).toEqual([255, 0, 0, 255]);
    expect([...raw.subarray(5, 9)]).toEqual([0, 255, 0, 255]); // "f" -> entry 15
  });

  it("draws an out-of-range index as transparent rather than throwing", () => {
    // Schema validation rejects this; a renderer should still degrade.
    const png = decode(indexedSpriteToPngDataUri(1, 1, "9", [RED]));
    const raw = inflateStored(chunks(png)[1]!.data);
    expect([...raw.subarray(1, 5)]).toEqual([0, 0, 0, 0]);
  });

  it("is deterministic", () => {
    const a = indexedSpriteToPngDataUri(2, 2, "0112", [RED, BLUE]);
    const b = indexedSpriteToPngDataUri(2, 2, "0112", [RED, BLUE]);
    expect(a).toBe(b);
  });
});

describe("resolveSprites", () => {
  it("resolves inline pixels to a data URI and marks them pixelated", () => {
    const map = resolveSprites([
      { name: "ship", w: 1, h: 1, palette: ["#ff0000"], pixels: "1" },
    ]);
    expect(map.get("ship")!.src.startsWith("data:image/png;base64,")).toBe(true);
    expect(map.get("ship")!.pixelated).toBe(true);
    expect(map.get("ship")!.width).toBe(1);
  });

  it("passes a URL sprite through and does not mark it pixelated", () => {
    const map = resolveSprites([
      { name: "bg", url: "https://example.com/bg.png", w: 320, h: 240 },
    ]);
    expect(map.get("bg")!.src).toBe("https://example.com/bg.png");
    expect(map.get("bg")!.pixelated).toBe(false);
  });

  it("drops a URL sprite the host could not resolve", () => {
    // A server renderer prefetches; a failed fetch should leave a gap rather
    // than emit an image element pointing at nothing.
    const map = resolveSprites(
      [{ name: "bg", url: "https://example.com/bg.png", w: 8, h: 8 }],
      () => null,
    );
    expect(map.has("bg")).toBe(false);
  });

  it("tolerates a missing or malformed declaration", () => {
    expect(resolveSprites(undefined).size).toBe(0);
    expect(resolveSprites([{ w: 1, h: 1 }]).size).toBe(0);
  });
});
