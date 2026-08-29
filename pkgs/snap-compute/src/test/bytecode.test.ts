import { describe, it, expect } from "vitest";
import { assemble } from "../assembler.js";
import {
  assertEnvelopeMatchesHeader,
  bytecodeHash,
  decodeBytecode,
  encodeBytecode,
  FLAG_NONDETERMINISTIC,
  HEADER_SIZE,
  MAX_SESSION_GLOBALS,
} from "../bytecode.js";
import { sha256, toHex } from "../crypto/sha256.js";
import { Op } from "../opcodes.js";
import { instructionSize } from "../operands.js";

/** Minimal well-formed module: `.func main 0 1` returning a constant. */
function simpleModule(directives = "") {
  return assemble(`
    ${directives}
    .const "main"
    .const "hello"

    .func main 0 1
      push_str 1
      store 0
      load 0
      ret
    .end
  `);
}

describe("SHA-256", () => {
  it("matches the NIST vectors", () => {
    expect(toHex(sha256(new Uint8Array(0)))).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(toHex(sha256(new TextEncoder().encode("abc")))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(
      toHex(
        sha256(
          new TextEncoder().encode(
            "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
          ),
        ),
      ),
    ).toBe("248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
  });

  it("hashes inputs that straddle the padding block boundary", () => {
    // 55, 56 and 64 bytes exercise the three padding cases.
    const of = (n: number) =>
      toHex(sha256(new Uint8Array(n).fill(0x61)));
    expect(of(55)).toHaveLength(64);
    expect(of(56)).toHaveLength(64);
    expect(of(64)).toBe(
      "ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb",
    );
  });
});

describe("bytecode header (§3.4)", () => {
  it("emits a 24-byte header", () => {
    const bc = simpleModule();
    expect(bc[0]).toBe(0x53); // "S"
    const view = new DataView(bc.buffer, bc.byteOffset, bc.byteLength);
    expect(view.getUint32(16, true)).toBe(HEADER_SIZE); // const_offset
  });

  it("round-trips finite defaults", () => {
    const mod = decodeBytecode(simpleModule());
    expect(mod.executionMode).toBe("finite");
    expect(mod.tickRate).toBe(0);
    expect(mod.heapSize).toBe(0);
    expect(mod.flags).toBe(0);
  });

  it("round-trips continuous parameters", () => {
    const bc = assemble(`
      .mode continuous
      .tick_rate 30
      .heap_size 65536
      .const "tick"

      .func tick 0 0
        yield
        ret
      .end
    `);
    const mod = decodeBytecode(bc);
    expect(mod.executionMode).toBe("continuous");
    expect(mod.tickRate).toBe(30);
    expect(mod.heapSize).toBe(65536);
  });

  it("rejects a nonzero tick_rate in finite mode", () => {
    expect(() => assemble(`.tick_rate 60\n.const "main"\n.func main 0 0\nret\n.end`))
      .toThrow(/requires \.mode continuous/);
  });

  it("rejects reserved flag bits", () => {
    const mod = decodeBytecode(simpleModule());
    const bc = encodeBytecode({ ...mod, flags: 0b10 });
    expect(() => decodeBytecode(bc)).toThrow(/Reserved header flag/);
  });

  it("carries the nondeterministic flag", () => {
    const mod = decodeBytecode(simpleModule(".nondeterministic"));
    expect(mod.flags & FLAG_NONDETERMINISTIC).toBe(FLAG_NONDETERMINISTIC);
  });

  it("content-addresses the full byte sequence including the header", () => {
    const bc = simpleModule();
    expect(toHex(bytecodeHash(bc))).toBe(toHex(sha256(bc)));
    // A header-only difference must change the address.
    const other = simpleModule(".nondeterministic");
    expect(toHex(bytecodeHash(bc))).not.toBe(toHex(bytecodeHash(other)));
  });
});

describe("bytecode validation (§3.5)", () => {
  it("rejects yield outside continuous mode", () => {
    const bc = assemble(`.const "main"\n.func main 0 0\nyield\nret\n.end`);
    expect(() => decodeBytecode(bc)).toThrow(/yield requires execution_mode/);
  });

  it("rejects heap opcodes when no heap is declared", () => {
    const bc = assemble(`.const "main"\n.func main 0 0\nheap_used\nret\n.end`);
    expect(() => decodeBytecode(bc)).toThrow(/heap_used requires heap_size > 0/);
  });

  it("accepts heap opcodes when a heap is declared", () => {
    const bc = assemble(
      `.heap_size 4096\n.const "main"\n.func main 0 0\nheap_used\nret\n.end`,
    );
    expect(() => decodeBytecode(bc)).not.toThrow();
  });

  it("rejects an out-of-bounds constant index", () => {
    const bc = assemble(`.const "main"\n.func main 0 0\npush_str 99\nret\n.end`);
    expect(() => decodeBytecode(bc)).toThrow(/constant index 99 out of bounds/);
  });

  it("rejects a push_str pointing at a bytes constant", () => {
    const bc = assemble(
      `.const "main"\n.const 0xdeadbeef\n.func main 0 0\npush_str 1\nret\n.end`,
    );
    expect(() => decodeBytecode(bc)).toThrow(/references a bytes constant/);
  });

  it("rejects a local slot beyond the declared count", () => {
    // `.func main 0 1` declares one slot, so slot 5 is out of range.
    const bc = assemble(`.const "main"\n.func main 0 1\npush_null\nstore 5\nret\n.end`);
    expect(() => decodeBytecode(bc)).toThrow(/local slot 5 .* exceeds declared 1/);
  });

  it("rejects a global slot beyond the protocol maximum", () => {
    const bc = assemble(
      `.mode continuous\n.const "tick"\n.func tick 0 0\ngload ${MAX_SESSION_GLOBALS}\nret\n.end`,
    );
    expect(() => decodeBytecode(bc)).toThrow(/exceeds the 256-slot maximum/);
  });

  it("rejects a call to an unknown function index", () => {
    const bc = assemble(`.const "main"\n.func main 0 0\ncall 7\nret\n.end`);
    expect(() => decodeBytecode(bc)).toThrow(/call to unknown function 7/);
  });

  it("rejects a jump outside the function", () => {
    const mod = decodeBytecode(simpleModule());
    // Rewrite the whole body as a single far-forward jump.
    const jump = new Uint8Array(instructionSize(Op.JMP));
    jump[0] = Op.JMP;
    new DataView(jump.buffer).setInt32(1, 9999, true);
    const patched = { ...mod, functions: [{ ...mod.functions[0]!, code: jump }] };
    expect(() => decodeBytecode(encodeBytecode(patched))).toThrow(/outside function/);
  });

  it("rejects a jump into the middle of an instruction", () => {
    // push_i64 is 9 bytes; jumping to +1 lands inside its immediate.
    const body = new Uint8Array(instructionSize(Op.JMP) + instructionSize(Op.PUSH_I64));
    const view = new DataView(body.buffer);
    body[0] = Op.JMP;
    view.setInt32(1, 1, true); // target = 5 + 1 = 6, inside the push_i64 immediate
    body[5] = Op.PUSH_I64;
    view.setBigInt64(6, 1n, true);

    const mod = decodeBytecode(simpleModule());
    const patched = { ...mod, functions: [{ ...mod.functions[0]!, code: body }] };
    expect(() => decodeBytecode(encodeBytecode(patched))).toThrow(
      /not an instruction boundary/,
    );
  });

  it("rejects an unknown opcode", () => {
    const mod = decodeBytecode(simpleModule());
    const patched = {
      ...mod,
      functions: [{ ...mod.functions[0]!, code: new Uint8Array([0xfe]) }],
    };
    expect(() => decodeBytecode(encodeBytecode(patched))).toThrow(/unknown opcode 0xfe/);
  });

  it("rejects a truncated trailing instruction", () => {
    const mod = decodeBytecode(simpleModule());
    const patched = {
      ...mod,
      // push_i64 with only 3 of its 8 immediate bytes present.
      functions: [
        { ...mod.functions[0]!, code: new Uint8Array([Op.PUSH_I64, 0, 0, 0]) },
      ],
    };
    expect(() => decodeBytecode(encodeBytecode(patched))).toThrow(/truncated instruction/);
  });
});

describe("envelope / header agreement (§3.4)", () => {
  it("accepts a matching finite envelope", () => {
    const mod = decodeBytecode(simpleModule());
    expect(() => assertEnvelopeMatchesHeader(mod, {})).not.toThrow();
    expect(() =>
      assertEnvelopeMatchesHeader(mod, { execution_mode: "finite", heap_size: 0 }),
    ).not.toThrow();
  });

  it("rejects an envelope claiming finite over continuous bytecode", () => {
    const mod = decodeBytecode(
      assemble(`.mode continuous\n.const "tick"\n.func tick 0 0\nret\n.end`),
    );
    expect(() => assertEnvelopeMatchesHeader(mod, { execution_mode: "finite" })).toThrow(
      /execution_mode mismatch/,
    );
  });

  it("rejects an envelope understating the heap", () => {
    const mod = decodeBytecode(
      assemble(`.heap_size 4096\n.const "main"\n.func main 0 0\nret\n.end`),
    );
    expect(() => assertEnvelopeMatchesHeader(mod, { heap_size: 0 })).toThrow(
      /heap_size mismatch/,
    );
  });

  it("rejects a tick_rate the bytecode disagrees with", () => {
    const mod = decodeBytecode(
      assemble(`.mode continuous\n.tick_rate 30\n.const "tick"\n.func tick 0 0\nret\n.end`),
    );
    expect(() =>
      assertEnvelopeMatchesHeader(mod, { execution_mode: "continuous", tick_rate: 60 }),
    ).toThrow(/tick_rate mismatch/);
  });
});
