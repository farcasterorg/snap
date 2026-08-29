/**
 * Particle fountain — the continuous features that `compute-continuous` does
 * not reach.
 *
 * Run:   npx tsx examples/compute-particles/server.ts
 * Then:  open the emulator, enter http://localhost:4446, press Start, press Spawn.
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
const CHECKPOINT_INTERVAL = 120;
// 48 particles at 24 bytes each is well under a page; the 4 MiB default would
// be waste, and the header must agree with the envelope either way (§3.4).
const HEAP_SIZE = 65536;
// A saturated pool costs about 25,000 gas per tick — 48 live particles each
// integrating, calling `hypot`, and emitting a scene delta — so the 20,000
// default would trap once the field filled. This leaves roughly 60% headroom
// and stays well under the 100,000 maximum in §12.
const TICK_GAS_LIMIT = 40_000;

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
  theme: { accent: "purple" },
  compute: {
    bytecode: base64url,
    execution_mode: "continuous",
    entrypoint: "tick",
    tick_rate: TICK_RATE,
    checkpoint_interval: CHECKPOINT_INTERVAL,
    tick_gas_limit: TICK_GAS_LIMIT,
    heap_size: HEAP_SIZE,
    // Declared so a client can render a control for it rather than guessing.
    // The on-canvas controls report `aim_x`/`aim_y`/`fire`; `spawn` stays so a
    // client that cannot draw the surface still has something to send.
    inputs: [
      { name: "spawn", kind: "button", label: "Spawn" },
      { name: "fire", kind: "button", label: "Fire" },
      { name: "aim_x", kind: "axis", label: "Aim X" },
      { name: "aim_y", kind: "axis", label: "Aim Y" },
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
        props: { content: "Particle Fountain", size: "md", weight: "bold" },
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
  .listen(4446, () => console.log("listening on http://localhost:4446"));
