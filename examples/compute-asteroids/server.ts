/**
 * Asteroids — a playable game over the continuous execution path.
 *
 * Run:   npx tsx examples/compute-asteroids/server.ts
 * Then:  open the emulator, enter http://localhost:4448, press Start, and play
 *        with the stick and buttons drawn on the field itself.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import { compile } from "../../pkgs/snap-compute/src/compiler/index.js";
import { bytecodeHash } from "../../pkgs/snap-compute/src/bytecode.js";
import { toHex } from "../../pkgs/snap-compute/src/crypto/sha256.js";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "snap.snapscript"), "utf8");

const TICK_RATE = 60;
// 10 seconds of play per checkpoint. The game also commits at its own
// boundaries — a wave cleared, a run lost — so most segments close early.
const CHECKPOINT_INTERVAL = 600;
// 14 rocks at 44 bytes and 10 bullets at 24 is under a kilobyte; the 4 MiB
// default would be waste, and the header must agree with the envelope
// either way (§3.4).
const HEAP_SIZE = 65_536;
// A full field — 14 rocks each rotating an eight-vertex outline, 10 bullets in
// flight, and every pair collision-tested — peaks near 31,000 gas, so the
// 20,000 default would trap mid-wave. This leaves about 60% headroom and stays
// well under the 100,000 maximum in §12.
const TICK_GAS_LIMIT = 50_000;

const bytecode = compile(source, { tickRate: TICK_RATE, heapSize: HEAP_SIZE });

console.log(`compiled ${bytecode.length} bytes`);
console.log(`bytecode_hash ${toHex(bytecodeHash(bytecode))}`);

const base64url = Buffer.from(bytecode)
  .toString("base64")
  .replace(/\+/g, "-")
  .replace(/\//g, "_")
  .replace(/=+$/, "");

const RESPONSE = {
  version: "2.1",
  theme: { accent: "green" },
  compute: {
    bytecode: base64url,
    execution_mode: "continuous",
    entrypoint: "tick",
    tick_rate: TICK_RATE,
    checkpoint_interval: CHECKPOINT_INTERVAL,
    tick_gas_limit: TICK_GAS_LIMIT,
    heap_size: HEAP_SIZE,
    // The canvas draws its own stick and buttons, which is how the game is
    // meant to be played. These declarations are what a client falls back to
    // when it cannot draw the surface — and `steer_x`/`steer_y` are two entries
    // because §6.4 encodes an axis as a single scalar.
    inputs: [
      { name: "steer_x", kind: "axis", label: "Turn" },
      { name: "steer_y", kind: "axis", label: "Thrust" },
      { name: "fire", kind: "button", label: "Fire" },
      { name: "warp", kind: "button", label: "Warp" },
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
      title: {
        type: "text",
        props: { content: "Asteroids", size: "md", weight: "bold" },
      },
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
  .createServer((_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(RESPONSE));
  })
  .listen(4448, () => console.log("listening on http://localhost:4448"));
