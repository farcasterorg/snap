import { describe, it, expect } from "vitest";
import { compile } from "../compiler/index.js";
import { assemble } from "../assembler.js";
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
 * EMIT_LINK / EMIT_UNLINK (§2, §4.4): the link primitives. A snap can mint
 * any LinkAdd / LinkRemove with an explicit type, e.g. an "attest"
 * credential link. @emit_follow/@emit_unfollow are compiler sugar for the
 * "follow" type; the deprecated follow syscall numbers normalize to the
 * same messages. Authority is scoped by exact type (`link:follow`,
 * `link:attest`), with the same 8-embedded-message checkpoint cap and
 * replay verification as every other emit.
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

  it("lowers emit_follow and emit_unfollow sugar to follow links", async () => {
    const result = await runMain(`
      export fn main(action: string, inputs: map, fid: i64) {
        @emit_follow(42)
        @emit_unfollow(43)
      }
    `);
    expect(result.success, result.error).toBe(true);
    expect(result.emittedMessages).toEqual([
      { type: "link", args: [snapI64(42n), snapString("follow")] },
      { type: "unlink", args: [snapI64(43n), snapString("follow")] },
    ]);
  });

  it("normalizes deprecated follow syscall numbers to follow links", async () => {
    const bytecode = assemble(`
      .const "main"
      .func main 0 0
        push_i64 42
        syscall 0x0313
        pop
        push_i64 43
        syscall 0x0314
        pop
        ret
      .end
    `);
    const vm = new SnapVM(decodeBytecode(bytecode), { gasLimit: 500_000 });
    const result = await vm.execute("main", []);
    expect(result.success, result.error).toBe(true);
    expect(result.emittedMessages).toEqual([
      { type: "link", args: [snapI64(42n), snapString("follow")] },
      { type: "unlink", args: [snapI64(43n), snapString("follow")] },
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
      expect(result.error).toMatch(new RegExp(`${name} link_type must be 1-8 UTF-8 bytes`));
    }
  });

  it("traps on a non-i64 target fid", async () => {
    const result = await runMain(`
      export fn main(action: string, inputs: map, fid: i64) {
        @emit_link("not-a-fid", "attest")
      }
    `);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/emit_link target_fid must be a positive i64/);
  });

  it("traps on a link type over the protocol byte limit", async () => {
    const result = await runMain(`
      export fn main(action: string, inputs: map, fid: i64) {
        @emit_link(42, "123456789")
      }
    `);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/emit_link link_type must be 1-8 UTF-8 bytes/);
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

  it("requires approval for the exact link type", () => {
    const bundleWith = (capabilities: string[]) =>
      ({
        approval: { capabilities },
        userStateWrites: [],
        sharedStateWrites: [],
      }) as unknown as SnapExecutionBundle;
    const attest: EmittedMessage = {
      type: "link",
      args: [snapI64(42n), snapString("attest")],
    };
    const follow: EmittedMessage = {
      type: "link",
      args: [snapI64(42n), snapString("follow")],
    };

    expect(() =>
      verifyCapabilityCoverage(bundleWith(["link:attest"]), [attest]),
    ).not.toThrow();
    expect(() =>
      verifyCapabilityCoverage(bundleWith(["link:attest"]), [follow]),
    ).toThrow(/without the link:follow capability/);
    expect(() =>
      verifyCapabilityCoverage(bundleWith(["link:follow"]), [attest]),
    ).toThrow(/without the link:attest capability/);
    expect(() =>
      verifyCapabilityCoverage(bundleWith(["link"]), [follow]),
    ).toThrow(/without the link:follow capability/);
  });
});
