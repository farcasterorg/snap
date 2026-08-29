import { describe, it, expect } from "vitest";
import { compile } from "../compiler/index.js";
import { decodeBytecode } from "../bytecode.js";
import { SnapVM } from "../vm.js";
import { Op } from "../opcodes.js";
import {
  snapArray,
  snapBytes,
  snapI64,
  snapMap,
  snapNull,
  snapString,
  type SnapValue,
} from "../types.js";

/** Run a finite snap, returning whatever reached `ui.effect`. */
async function evaluate(body: string, handler?: SnapVM["execute"] extends never ? never : (i: number) => SnapValue) {
  const bytecode = compile(`
    export fn main(action: string, inputs: map, button_index: i64) {
      ${body}
    }
  `);
  const captured: SnapValue[] = [];
  const vm = new SnapVM(decodeBytecode(bytecode), {
    gasLimit: 500_000,
    syscallHandler: (index, args) => {
      if (index === 0x0201) {
        captured.push(args[0] ?? snapNull());
        return snapNull();
      }
      return handler ? handler(index) : snapNull();
    },
  });
  const result = await vm.execute("main", [
    snapString("get"),
    snapMap([]),
    snapI64(0n),
  ]);
  return { result, captured };
}

describe("index dispatches on the receiver (§5.2)", () => {
  it("indexes an array with a computed index", async () => {
    // The case that previously compiled to MAP_GET and trapped at runtime.
    const { result, captured } = await evaluate(`
      let items = [10, 20, 30]
      var i = 0
      var total = 0
      while i < 3 {
        total = total + items[i]
        i = i + 1
      }
      @effect(to_str(total))
    `);
    expect(result.success, result.error).toBe(true);
    expect((captured[0] as { value: string }).value).toBe("60");
  });

  it("still indexes an array with a literal index", async () => {
    const { result, captured } = await evaluate(`
      let items = ["a", "b", "c"]
      @effect(items[1])
    `);
    expect(result.success, result.error).toBe(true);
    expect((captured[0] as { value: string }).value).toBe("b");
  });

  it("indexes a map with a computed key", async () => {
    // The FIP's own poll example (§4.6) does exactly this over map_keys.
    const { result, captured } = await evaluate(`
      let votes = { "red": 2, "blue": 5 }
      var total = 0
      for k in @map_keys(votes) {
        total = total + votes[k]
      }
      @effect(to_str(total))
    `);
    expect(result.success, result.error).toBe(true);
    expect((captured[0] as { value: string }).value).toBe("7");
  });

  it("still indexes a map with a literal key", async () => {
    const { result, captured } = await evaluate(`
      let m = { "x": 42 }
      @effect(to_str(m["x"]))
    `);
    expect(result.success, result.error).toBe(true);
    expect((captured[0] as { value: string }).value).toBe("42");
  });

  it("indexes bytes with a computed index", async () => {
    const { result, captured } = await evaluate(
      `
      let h = @sha256("x")
      var i = 0
      var total = 0
      while i < 4 {
        total = total + h[i]
        i = i + 1
      }
      @effect(to_str(total))
    `,
      (index) => (index === 0x0400 ? snapBytes(new Uint8Array([1, 2, 3, 4])) : snapNull()),
    );
    expect(result.success, result.error).toBe(true);
    expect((captured[0] as { value: string }).value).toBe("10");
  });

  it("returns null past the end rather than trapping", async () => {
    const { result, captured } = await evaluate(`
      let items = [1, 2]
      @effect(to_str(items[9] ?? 0 - 1))
    `);
    expect(result.success, result.error).toBe(true);
    expect((captured[0] as { value: string }).value).toBe("-1");
  });

  it("returns null for a missing map key", async () => {
    const { result, captured } = await evaluate(`
      let m = { "a": 1 }
      @effect(to_str(m["zz"] ?? 0 - 1))
    `);
    expect(result.success, result.error).toBe(true);
    expect((captured[0] as { value: string }).value).toBe("-1");
  });
});

describe("index reports real type errors", () => {
  it("rejects a string index into an array", async () => {
    const { result } = await evaluate(`
      let items = [1, 2, 3]
      let key = "nope"
      @effect(to_str(items[key]))
    `);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/array index must be a number, got string/);
  });

  it("rejects a numeric index into a map", async () => {
    const { result } = await evaluate(`
      let m = { "a": 1 }
      var i = 0
      @effect(to_str(m[i]))
    `);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Map index must be a string, got i64/);
  });

  it("rejects indexing a scalar", async () => {
    const { result } = await evaluate(`
      let n = 5
      var i = 0
      @effect(to_str(n[i]))
    `);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Cannot index i64/);
  });
});

describe("lowering", () => {
  it("emits one opcode regardless of how the index is written", () => {
    const literal = decodeBytecode(
      compile(`export fn main(a: string, i: map, b: i64) { let x = [1]  @effect(to_str(x[0])) }`),
    );
    const computed = decodeBytecode(
      compile(`export fn main(a: string, i: map, b: i64) { let x = [1]  var j = 0  @effect(to_str(x[j])) }`),
    );

    const usesIndex = (mod: ReturnType<typeof decodeBytecode>) =>
      mod.functions.some((f) => f.code.includes(Op.INDEX));
    const usesLegacy = (mod: ReturnType<typeof decodeBytecode>) =>
      mod.functions.some(
        (f) => f.code.includes(Op.ARRAY_GET) || f.code.includes(Op.MAP_GET),
      );

    expect(usesIndex(literal)).toBe(true);
    expect(usesIndex(computed)).toBe(true);
    // Neither form falls back to the old syntax-directed choice.
    expect(usesLegacy(literal)).toBe(false);
    expect(usesLegacy(computed)).toBe(false);
  });

  it("leaves typed heap indexing on the heap path", () => {
    const mod = decodeBytecode(
      compile(`
        session var samples: array<f32> = heap f32[8]
        export fn init() { samples[0] = 1.0 }
        export fn tick(t: i64, dt: f64, inputs: array) {}
      `),
    );
    // A typed heap array resolves statically to a heap store, never to INDEX.
    const init = mod.functions.find((f) => f.name === "init")!;
    expect(init.code.includes(Op.STORE_F32)).toBe(true);
    expect(init.code.includes(Op.INDEX)).toBe(false);
  });

  it("keeps the explicit builtins available", async () => {
    // @array_get and @map_get still lower to their own opcodes, so hand-written
    // assembly and existing programs are unaffected.
    const { result, captured } = await evaluate(`
      let items = [7, 8]
      let m = { "k": 9 }
      @effect(to_str(@array_get(items, 1)) + "|" + to_str(@map_get(m, "k")))
    `);
    expect(result.success, result.error).toBe(true);
    expect((captured[0] as { value: string }).value).toBe("8|9");
  });
});
