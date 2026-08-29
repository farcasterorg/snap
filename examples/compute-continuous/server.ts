/**
 * Continuous Snap Compute example server.
 *
 * Run:   npx tsx examples/compute-continuous/server.ts
 * Then:  open the emulator and enter http://localhost:4447
 *
 * The snap serves a `compute` envelope with `execution_mode: "continuous"`, so
 * a client runs it as a persistent VM session at 60 Hz rather than executing
 * once per button press.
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
const CHECKPOINT_INTERVAL = 300;
// Physics for one ball needs very little; the default 4 MiB would be waste.
const HEAP_SIZE = 65536;

// The bytecode header is authoritative and a client MUST reject a snap whose
// envelope disagrees with it (§3.4), so both come from these constants rather
// than being written out twice.
const bytecode = compile(source, { tickRate: TICK_RATE, heapSize: HEAP_SIZE });
const base64url = Buffer.from(bytecode)
  .toString("base64")
  .replace(/\+/g, "-")
  .replace(/\//g, "_")
  .replace(/=+$/, "");

console.log(`compiled ${bytecode.length} bytes`);
console.log(`bytecode_hash ${toHex(bytecodeHash(bytecode))}`);

const RESPONSE = {
  version: "2.1",
  theme: { accent: "purple" },
  compute: {
    bytecode: base64url,
    execution_mode: "continuous",
    entrypoint: "tick",
    tick_rate: TICK_RATE,
    checkpoint_interval: CHECKPOINT_INTERVAL,
    heap_size: HEAP_SIZE,
    capabilities: ["user_state"],
  },
  // Static fallback for clients that do not implement continuous execution
  // (§8.5): they render this instead of refusing the snap.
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
        props: { content: "Bouncing Ball", size: "md", weight: "bold" },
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

const server = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(RESPONSE));
});

server.listen(4447, () => {
  console.log("listening on http://localhost:4447");
});
