import { describe, it, expect } from "vitest";
import { compile } from "../compiler/index.js";
import { decodeBytecode } from "../bytecode.js";
import { SnapVM } from "../vm.js";
import {
  CheckpointAccumulator,
  MAX_EMBEDDED_MESSAGES_PER_CHECKPOINT,
  verifyCapabilityCoverage,
} from "../checkpoint.js";
import { genesisSessionRoot } from "../session.js";
import {
  snapI64,
  snapMap,
  snapNull,
  snapString,
  type EmittedMessage,
  type SnapExecutionBundle,
} from "../types.js";

/**
 * EMIT_LINK / EMIT_UNLINK (§2, §4.4): a snap can mint an arbitrary link —
 * a LinkAdd / LinkRemove with an explicit type, e.g. an "attest" credential
 * link — rather than only the "follow" link EMIT_FOLLOW produces. Both
 * syscalls stay under the existing `link` capability, the same
 * 8-embedded-message checkpoint cap, and the same replay verification as
 * every other emit.
 */

/** Compile a finite SnapScript program and run its `main`. */
async function runMain(source: string) {
  const bytecode = compile(source);
  const mod = decodeBytecode(bytecode);
  const vm = new SnapVM(mod, { gasLimit: 500_000 });
  return vm.execute("main", [snapString("post"), snapMap([]), snapI64(0n)]);
}

describe("emit_link / emit_unlink", () => {
  it("emits a link message with the target fid and link type", async () => {
    const result = await runMain(`
      export fn main(action: string, inputs: map, fid: i64) {
        @emit_link(42, "attest")
      }
    `);
    expect(result.success, result.error).toBe(true);
    expect(result.emittedMessages).toEqual([
      { type: "link", args: [snapI64(42n), snapString("attest")] },
    ]);
  });

  it("emits an unlink message with the target fid and link type", async () => {
    const result = await runMain(`
      export fn main(action: string, inputs: map, fid: i64) {
        @emit_unlink(42, "attest")
      }
    `);
    expect(result.success, result.error).toBe(true);
    expect(result.emittedMessages).toEqual([
      { type: "unlink", args: [snapI64(42n), snapString("attest")] },
    ]);
  });

  it("traps on an empty link type", async () => {
    for (const name of ["emit_link", "emit_unlink"]) {
      const result = await runMain(`
        export fn main(action: string, inputs: map, fid: i64) {
          @${name}(42, "")
        }
      `);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(new RegExp(`${name} link_type must not be empty`));
    }
  });

  it("traps on a non-i64 target fid", async () => {
    const result = await runMain(`
      export fn main(action: string, inputs: map, fid: i64) {
        @emit_link("not-a-fid", "attest")
      }
    `);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/emit_link target_fid must be an i64/);
  });

  it("is rejected by the compiler with the wrong arity", () => {
    expect(() =>
      compile(`
        export fn main(action: string, inputs: map, fid: i64) {
          @emit_link(42)
        }
      `),
    ).toThrow(/@emit_link takes 2 argument\(s\), got 1/);
    expect(() =>
      compile(`
        export fn main(action: string, inputs: map, fid: i64) {
          @emit_unlink(42, "attest", 1)
        }
      `),
    ).toThrow(/@emit_unlink takes 2 argument\(s\), got 3/);
  });

  it("counts toward the 8-embedded-message checkpoint cap", () => {
    const acc = new CheckpointAccumulator(0, genesisSessionRoot(), 300);
    const links: EmittedMessage[] = Array.from(
      { length: MAX_EMBEDDED_MESSAGES_PER_CHECKPOINT },
      () => ({ type: "link", args: [] }),
    );
    expect(() => acc.recordTick([], links)).not.toThrow();
    expect(() => acc.recordTick([], [{ type: "link", args: [] }])).toThrow(
      /exceeds 8 embedded messages/,
    );
  });

  it("is covered by the link capability when approved", () => {
    const bundle = {
      approval: { capabilities: ["link"] },
      userStateWrites: [],
      sharedStateWrites: [],
    } as unknown as SnapExecutionBundle;
    expect(() =>
      verifyCapabilityCoverage(bundle, [{ type: "link", args: [] }]),
    ).not.toThrow();
    expect(() =>
      verifyCapabilityCoverage(bundle, [{ type: "unlink", args: [] }]),
    ).not.toThrow();
  });
});
