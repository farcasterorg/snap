/**
 * Sprites — pixel art inside the snap, plus one image fetched from a URL.
 *
 * Run:   npx tsx examples/compute-sprites/server.ts
 * Then:  open the emulator, enter http://localhost:4449, press Start, and walk
 *        around with the stick.
 *
 * This server answers two things: the snap at `/`, and the backdrop PNG at
 * `/backdrop.png`. Hosting its own asset is what lets the example exercise the
 * remote-sprite path without depending on anything outside the repo.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import { compile } from "../../pkgs/snap-compute/src/compiler/index.js";
import { bytecodeHash } from "../../pkgs/snap-compute/src/bytecode.js";
import { toHex } from "../../pkgs/snap-compute/src/crypto/sha256.js";
import { indexedSpriteToPngDataUri } from "../../pkgs/snap/src/sprite-png.js";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "snap.snapscript"), "utf8");

const TICK_RATE = 60;
const CHECKPOINT_INTERVAL = 600;
const HEAP_SIZE = 65_536;
// Sprites are cheap to emit — one map per entity, no vertex maths — so a full
// field costs well under the default. The headroom is for the collision and
// chase loops rather than the drawing.
const TICK_GAS_LIMIT = 30_000;

const bytecode = compile(source, { tickRate: TICK_RATE, heapSize: HEAP_SIZE });

console.log(`compiled ${bytecode.length} bytes`);
console.log(`bytecode_hash ${toHex(bytecodeHash(bytecode))}`);

const base64url = Buffer.from(bytecode)
  .toString("base64")
  .replace(/\+/g, "-")
  .replace(/\//g, "_")
  .replace(/=+$/, "");

/**
 * A backdrop, built at 80x60 and drawn at 320x240.
 *
 * Deliberately small: a 320x240 RGBA PNG with no compression is around 300 KB,
 * and the point here is the fetch path, not the artwork. Scaled up it reads as
 * a soft gradient, which is what a backdrop should be.
 */
function backdropPng(): Buffer {
  const W = 80;
  const H = 60;
  const palette = ["#0b1026", "#141c3d", "#1d2a55", "#2a3c73", "#e8eaf6"];
  const pixels: string[] = [];
  // A deterministic LCG, so the same starfield comes back on every restart.
  let rng = 0x2545f491;
  const next = () => {
    rng = (Math.imul(rng, 1103515245) + 12345) >>> 0;
    return rng / 0x100000000;
  };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      // Vertical gradient, with a slight horizontal wash.
      const band = Math.min(3, Math.floor((y / H) * 3.4 + (x / W) * 0.5));
      pixels.push(next() > 0.994 ? "5" : String(4 - band));
    }
  }
  const uri = indexedSpriteToPngDataUri(W, H, pixels.join(""), palette);
  return Buffer.from(uri.slice("data:image/png;base64,".length), "base64");
}

const BACKDROP = backdropPng();
console.log(`backdrop ${BACKDROP.length} bytes`);

const RESPONSE = {
  version: "2.1",
  theme: { accent: "teal" },
  compute: {
    bytecode: base64url,
    execution_mode: "continuous",
    entrypoint: "tick",
    tick_rate: TICK_RATE,
    checkpoint_interval: CHECKPOINT_INTERVAL,
    tick_gas_limit: TICK_GAS_LIMIT,
    heap_size: HEAP_SIZE,
    // The canvas draws its own stick and button; these are the fallback for a
    // client that cannot draw the surface.
    inputs: [
      { name: "move_x", kind: "axis", label: "Left/Right" },
      { name: "move_y", kind: "axis", label: "Up/Down" },
      { name: "dash", kind: "button", label: "Dash" },
    ],
    capabilities: ["user_state"],
  },
  ui: {
    root: "main",
    elements: {
      main: {
        type: "stack",
        props: { direction: "vertical", gap: "md" },
        children: ["title", "note"],
      },
      title: { type: "text", props: { content: "Sprites", size: "md", weight: "bold" } },
      note: {
        type: "text",
        props: {
          content: "This snap needs a client with continuous execution support.",
          size: "sm",
        },
      },
    },
  },
};

http
  .createServer((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    if (req.url?.startsWith("/backdrop.png")) {
      res.setHeader("Content-Type", "image/png");
      res.setHeader("Cache-Control", "public, max-age=3600");
      res.end(BACKDROP);
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(RESPONSE));
  })
  .listen(4449, () => console.log("listening on http://localhost:4449"));
