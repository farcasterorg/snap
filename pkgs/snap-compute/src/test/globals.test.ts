import { describe, it, expect } from "vitest";
import { assemble } from "../assembler.js";
import { decodeBytecode, MAX_SESSION_GLOBALS } from "../bytecode.js";
import { SnapVM } from "../vm.js";
import {
  VALUE_TAG,
  serializeGlobals,
  serializeOverlay,
  serializeValue,
} from "../canonical.js";
import { toHex } from "../crypto/sha256.js";
import {
  snapArray,
  snapBool,
  snapBytes,
  snapF64,
  snapI64,
  snapMap,
  snapNull,
  snapString,
  type SnapValue,
} from "../types.js";

/**
 * Build a continuous module whose `tick` body is the given assembly.
 *
 * Observations go through `ui.effect` (0x0201): `ui.render` is finite-only and
 * traps in a continuous module (§4.3).
 */
function continuousVM(body: string, gasLimit = 100_000) {
  const mod = decodeBytecode(
    assemble(`
      .mode continuous
      .const "tick"
      .func tick 0 1
        ${body}
        ret
      .end
    `),
  );
  const captured: SnapValue[] = [];
  const vm = new SnapVM(mod, {
    gasLimit,
    syscallHandler: (_i, args) => {
      captured.push(args[0]!);
      return snapNull();
    },
  });
  return { vm, captured };
}

describe("session globals (§3.3)", () => {
  it("persist across executions in continuous mode", async () => {
    // Each tick increments global slot 0 and reports it.
    const { vm, captured } = continuousVM(`
      gload 0
      to_i64
      push_i64 1
      add
      dup
      gstore 0
      syscall 0x0201
    `);

    for (let i = 0; i < 3; i++) {
      const result = await vm.execute("tick", []);
      expect(result.success, result.error).toBe(true);
    }

    expect(captured.map((v) => (v as { value: bigint }).value)).toEqual([1n, 2n, 3n]);
  });

  it("reset between executions in finite mode", async () => {
    const mod = decodeBytecode(
      assemble(`
        .const "main"
        .func main 0 0
          gload 0
          to_i64
          push_i64 1
          add
          dup
          gstore 0
          syscall 0x0201
          ret
        .end
      `),
    );
    const captured: SnapValue[] = [];
    const vm = new SnapVM(mod, {
      gasLimit: 100_000,
      syscallHandler: (_i, args) => {
        captured.push(args[0]!);
        return snapNull();
      },
    });

    for (let i = 0; i < 3; i++) await vm.execute("main", []);
    // Every finite execution starts from a clean slate.
    expect(captured.map((v) => (v as { value: bigint }).value)).toEqual([1n, 1n, 1n]);
  });

  it("reads an untouched slot as null", async () => {
    const { vm, captured } = continuousVM(`
      gload 5
      syscall 0x0201
    `);
    const result = await vm.execute("tick", []);
    expect(result.success).toBe(true);
    expect(captured[0]).toEqual(snapNull());
  });

  it("survives a trap in one tick", async () => {
    const { vm } = continuousVM(`
      push_i64 7
      gstore 0
      push_i64 1
      push_i64 0
      div
    `);
    const result = await vm.execute("tick", []);
    expect(result.success).toBe(false);
    // The global written before the trap is still there — the host decides
    // whether to discard the segment, not the VM.
    expect(vm.getGlobal(0)).toEqual(snapI64(7n));
  });

  it("rejects a slot beyond the maximum at validation time", () => {
    expect(() =>
      decodeBytecode(
        assemble(
          `.mode continuous\n.const "tick"\n.func tick 0 0\ngstore ${MAX_SESSION_GLOBALS}\nret\n.end`,
        ),
      ),
    ).toThrow(/exceeds the 256-slot maximum/);
  });

  it("round-trips through setGlobals for checkpoint restore", async () => {
    const { vm, captured } = continuousVM(`
      gload 0
      syscall 0x0201
    `);
    vm.setGlobals([snapString("restored"), snapI64(9n)]);
    await vm.execute("tick", []);
    expect(captured[0]).toEqual(snapString("restored"));
    expect(vm.getGlobal(1)).toEqual(snapI64(9n));
  });

  it("refuses to restore more globals than the maximum", () => {
    const { vm } = continuousVM(`nop`);
    expect(() => vm.setGlobals(new Array(MAX_SESSION_GLOBALS + 1).fill(snapNull()))).toThrow(
      /Too many session globals/,
    );
  });
});

describe("canonical value encoding (§6.5)", () => {
  it("tags each type per §3.2", () => {
    expect(serializeValue(snapNull())[0]).toBe(VALUE_TAG.null);
    expect(serializeValue(snapBool(true))[0]).toBe(VALUE_TAG.bool);
    expect(serializeValue(snapI64(1n))[0]).toBe(VALUE_TAG.i64);
    expect(serializeValue(snapF64(1))[0]).toBe(VALUE_TAG.f64);
    expect(serializeValue(snapString("a"))[0]).toBe(VALUE_TAG.string);
    expect(serializeValue(snapBytes(new Uint8Array([1])))[0]).toBe(VALUE_TAG.bytes);
    expect(serializeValue(snapArray([]))[0]).toBe(VALUE_TAG.array);
    expect(serializeValue(snapMap([]))[0]).toBe(VALUE_TAG.map);
  });

  it("writes i64 as little-endian two's complement", () => {
    expect(toHex(serializeValue(snapI64(1n)))).toBe("02" + "0100000000000000");
    expect(toHex(serializeValue(snapI64(-1n)))).toBe("02" + "ffffffffffffffff");
  });

  it("writes f64 as bits, not as a formatted decimal", () => {
    // 1.0 is 0x3FF0000000000000.
    expect(toHex(serializeValue(snapF64(1)))).toBe("03" + "000000000000f03f");
    // +0 and -0 are distinguishable, as their bit patterns differ.
    expect(toHex(serializeValue(snapF64(0)))).not.toBe(
      toHex(serializeValue(snapF64(-0))),
    );
  });

  it("canonicalizes NaN payloads so they cannot vary between hosts", () => {
    const view = new DataView(new ArrayBuffer(8));
    view.setBigUint64(0, 0x7ff8000000000abcn, true);
    const payloadNaN = view.getFloat64(0, true);
    expect(toHex(serializeValue(snapF64(payloadNaN)))).toBe(
      toHex(serializeValue(snapF64(Number.NaN))),
    );
  });

  it("encodes strings as UTF-8 byte length plus bytes", () => {
    // "é" is two UTF-8 bytes but one UTF-16 code unit.
    const out = serializeValue(snapString("é"));
    expect(out[0]).toBe(VALUE_TAG.string);
    expect(new DataView(out.buffer, out.byteOffset).getUint32(1, true)).toBe(2);
  });

  it("preserves map insertion order (§6.7)", () => {
    const forward = serializeValue(snapMap([["a", snapI64(1n)], ["b", snapI64(2n)]]));
    const reverse = serializeValue(snapMap([["b", snapI64(2n)], ["a", snapI64(1n)]]));
    expect(toHex(forward)).not.toBe(toHex(reverse));
  });

  it("serializes globals in slot order, bounded by slots used", () => {
    const globals = [snapI64(1n), snapI64(2n), snapNull(), snapNull()];
    // Only the first two slots were written, so trailing nulls are not hashed.
    const two = serializeGlobals(globals, 2);
    const four = serializeGlobals(globals, 4);
    expect(two.length).toBeLessThan(four.length);
    // The used count is part of the encoding, so the two cannot collide.
    expect(toHex(two)).not.toBe(toHex(four));
  });

  it("is stable for identical globals", () => {
    const a = serializeGlobals([snapString("x"), snapF64(1.5)], 2);
    const b = serializeGlobals([snapString("x"), snapF64(1.5)], 2);
    expect(toHex(a)).toBe(toHex(b));
  });
});

describe("canonical overlay encoding (§6.5)", () => {
  it("sorts keys regardless of insertion order", () => {
    const forward = serializeOverlay(
      new Map([["a", snapI64(1n)], ["b", snapI64(2n)]]),
    );
    const reverse = serializeOverlay(
      new Map([["b", snapI64(2n)], ["a", snapI64(1n)]]),
    );
    expect(toHex(forward)).toBe(toHex(reverse));
  });

  it("sorts by UTF-8 byte order, not UTF-16 code unit order", () => {
    // U+FFFD sorts after U+10000 by UTF-16 code unit but before it by UTF-8
    // bytes. Both orderings must produce the same output here.
    const bmp = "�";
    const astral = "\u{10000}";
    const one = serializeOverlay(new Map([[bmp, snapI64(1n)], [astral, snapI64(2n)]]));
    const two = serializeOverlay(new Map([[astral, snapI64(2n)], [bmp, snapI64(1n)]]));
    expect(toHex(one)).toBe(toHex(two));
    // And the byte-order winner is the BMP character.
    const firstKeyLen = new DataView(one.buffer, one.byteOffset).getUint32(4, true);
    expect(firstKeyLen).toBe(3); // U+FFFD is 3 UTF-8 bytes; U+10000 is 4
  });
});
