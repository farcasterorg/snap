import { describe, it, expect } from "vitest";
import { assemble } from "../assembler.js";
import { decodeBytecode } from "../bytecode.js";
import { SnapVM } from "../vm.js";
import { snapValueToJSON, type SnapValue } from "../types.js";
import {
  I64_MAX,
  I64_MIN,
  addI64,
  divI64,
  modI64,
  mulI64,
  negI64,
  shlI64,
  shrI64,
} from "../int64.js";
import {
  REFERENCE_FP_DIGEST,
  REFERENCE_WASM_BYTES,
  f32ToBits,
  f64ToBits,
  loadFloatOps,
  CANONICAL_NAN_F32_BITS,
  CANONICAL_NAN_F64_BITS,
} from "../softfloat/index.js";
import { sha256, toHex } from "../crypto/sha256.js";
import {
  codePointLength,
  compareCodePoints,
  findCodePoint,
  sliceCodePoints,
  utf8Length,
} from "../strings.js";

/**
 * Assemble and run a snippet, capturing the value it leaves on the stack.
 *
 * `ui.render` is used purely as an observation port: the syscall handler
 * records its argument, which is whatever the snippet computed.
 */
async function run(body: string, extraConsts: string[] = []) {
  const mod = decodeBytecode(
    assemble(`
      .const "main"
      ${extraConsts.map((c) => `.const ${JSON.stringify(c)}`).join("\n      ")}
      .func main 0 0
        ${body}
        syscall 0x0200
        ret
      .end
    `),
  );
  const captured: SnapValue[] = [];
  const vm = new SnapVM(mod, {
    gasLimit: 100_000,
    syscallHandler: (_i, args) => {
      captured.push(args[0]!);
      return { type: "null" };
    },
  });
  const result = await vm.execute("main", []);
  return { result, value: captured[0] };
}

describe("floating-point reference (§9.1)", () => {
  const f = loadFloatOps();

  it("matches its pinned digest", () => {
    expect(toHex(sha256(REFERENCE_WASM_BYTES))).toBe(REFERENCE_FP_DIGEST);
  });

  it("computes IEEE 754 basic operations", () => {
    expect(f.add(0.1, 0.2)).toBe(0.30000000000000004);
    expect(f.mul(1e308, 10)).toBe(Infinity);
    expect(f.div(1, 0)).toBe(Infinity);
    expect(f.div(-1, 0)).toBe(-Infinity);
    expect(f.sqrt(2)).toBe(1.4142135623730951);
    expect(Number.isNaN(f.sqrt(-1))).toBe(true);
    expect(Number.isNaN(f.div(0, 0))).toBe(true);
  });

  it("preserves subnormals rather than flushing to zero", () => {
    // 5e-324 is the smallest positive subnormal double. Under flush-to-zero
    // this would be 0, which is the failure mode §9.1 calls out as most likely
    // to bite real physics code.
    const tiny = 5e-324;
    expect(f.div(tiny, 2)).toBe(0);
    expect(f.mul(tiny, 2)).toBe(1e-323);
    expect(f.add(tiny, 0)).toBe(tiny);
  });

  it("rounds half to even", () => {
    expect(f.nearest(0.5)).toBe(0);
    expect(f.nearest(1.5)).toBe(2);
    expect(f.nearest(2.5)).toBe(2);
    expect(f.nearest(-0.5)).toBe(-0);
    expect(f.nearest(-1.5)).toBe(-2);
  });

  it("narrows to f32 with round half to even", () => {
    // 1 + 2^-24 sits exactly halfway between two f32 values; ties-to-even
    // selects 1.0.
    expect(f.roundF32(1 + 2 ** -24)).toBe(1);
    expect(f.roundF32(0.1)).toBe(0.10000000149011612);
    // Overflow goes to infinity, not a clamp to f32 max.
    expect(f.roundF32(1e39)).toBe(Infinity);
    // Underflow preserves f32 subnormals rather than flushing.
    expect(f.roundF32(1e-45)).toBe(1.401298464324817e-45);
  });

  it("gives every ordered comparison with NaN as false", () => {
    const nan = Number.NaN;
    expect(f.lt(nan, 1)).toBe(false);
    expect(f.gt(nan, 1)).toBe(false);
    expect(f.le(nan, nan)).toBe(false);
    expect(f.ge(nan, nan)).toBe(false);
    expect(f.eq(nan, nan)).toBe(false);
    expect(f.ne(nan, nan)).toBe(true);
  });

  it("treats +0 and -0 as equal but distinguishes their bits", () => {
    expect(f.eq(0, -0)).toBe(true);
    expect(f64ToBits(0)).toBe(0n);
    expect(f64ToBits(-0)).toBe(0x8000000000000000n);
  });

  it("saturates float to integer conversion", () => {
    expect(f.truncSatI64(1.9)).toBe(1n);
    expect(f.truncSatI64(-1.9)).toBe(-1n);
    expect(f.truncSatI64(1e300)).toBe(I64_MAX);
    expect(f.truncSatI64(-1e300)).toBe(I64_MIN);
    expect(f.truncSatI64(Number.NaN)).toBe(0n);
  });

  it("canonicalizes NaN at the bit level (§3.3)", () => {
    // A NaN with a non-canonical payload must not reach a state root.
    const view = new DataView(new ArrayBuffer(8));
    view.setBigUint64(0, 0x7ff8000000000abcn, true);
    const payloadNaN = view.getFloat64(0, true);
    expect(Number.isNaN(payloadNaN)).toBe(true);
    expect(f64ToBits(payloadNaN)).toBe(CANONICAL_NAN_F64_BITS);
    expect(f32ToBits(payloadNaN)).toBe(CANONICAL_NAN_F32_BITS);
  });
});

describe("i64 semantics (§9.4 integer edges)", () => {
  it("wraps on overflow instead of growing", () => {
    expect(addI64(I64_MAX, 1n)).toBe(I64_MIN);
    expect(subI64Helper()).toBe(I64_MAX);
    expect(mulI64(I64_MAX, 2n)).toBe(-2n);
    function subI64Helper() {
      return addI64(I64_MIN, -1n);
    }
  });

  it("traps on i64::MIN / -1", () => {
    // The true quotient is 2^63, which no i64 holds. Matching WebAssembly's
    // i64.div_s so an implementation lowering to Wasm is correct by default.
    expect(() => divI64(I64_MIN, -1n)).toThrow(/not representable/);
    // The remainder is 0 and representable, so it does not trap.
    expect(modI64(I64_MIN, -1n)).toBe(0n);
    // Negation still wraps: two's-complement negation of MIN is MIN.
    expect(negI64(I64_MIN)).toBe(I64_MIN);
  });

  it("traps on division and modulo by zero", () => {
    expect(() => divI64(1n, 0n)).toThrow(/Division by zero/);
    expect(() => modI64(1n, 0n)).toThrow(/Division by zero/);
  });

  it("masks shift counts to 64", () => {
    expect(shlI64(1n, 64n)).toBe(1n);
    expect(shlI64(1n, 65n)).toBe(2n);
    expect(shrI64(-1n, 63n)).toBe(-1n);
    // Without masking this would allocate a multi-gigabyte BigInt.
    expect(shlI64(1n, 10_000_000_000n)).toBe(shlI64(1n, 10_000_000_000n % 64n));
  });

  it("truncates division toward zero", () => {
    expect(divI64(-7n, 2n)).toBe(-3n);
    expect(modI64(-7n, 2n)).toBe(-1n);
  });
});

describe("i64 arithmetic through the VM", () => {
  it("wraps addition at the 64-bit boundary", async () => {
    const { value } = await run(`
      push_i64 ${I64_MAX}
      push_i64 1
      add
    `);
    expect(snapValueToJSON(value!)).toBe(Number(I64_MIN));
  });

  it("traps on integer division by zero", async () => {
    const { result } = await run(`
      push_i64 1
      push_i64 0
      div
    `);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Division by zero/);
  });

  it("does not trap on float division by zero", async () => {
    const { result, value } = await run(`
      push_f64 1
      push_f64 0
      div
    `);
    expect(result.success).toBe(true);
    expect((value as { value: number }).value).toBe(Infinity);
  });

  it("masks a huge shift count instead of exhausting memory", async () => {
    const { result, value } = await run(`
      push_i64 1
      push_i64 4000000000
      shl
    `);
    expect(result.success).toBe(true);
    // 4_000_000_000 % 64 === 0
    expect((value as { value: bigint }).value).toBe(1n);
  });
});

describe("float opcodes through the VM (§3.3)", () => {
  it("computes sqrt, floor, ceil, round and abs", async () => {
    const cases: Array<[string, number]> = [
      ["push_f64 2\nsqrt", 1.4142135623730951],
      ["push_f64 -3.5\nfloor", -4],
      ["push_f64 -3.5\nceil", -3],
      ["push_f64 2.5\nround", 2],
      ["push_f64 3.5\nround", 4],
      ["push_f64 -7.25\nabs", 7.25],
    ];
    for (const [body, expected] of cases) {
      const { result, value } = await run(body);
      expect(result.success, `${body} -> ${result.error}`).toBe(true);
      expect((value as { value: number }).value, body).toBe(expected);
    }
  });

  it("rounds to f32 precision via to_f32", async () => {
    const { value } = await run(`push_f64 0.1\nto_f32`);
    expect((value as { value: number }).value).toBe(0.10000000149011612);
  });

  it("charges sqrt 2 gas and floor 1 gas", async () => {
    const sqrtRun = await run(`push_f64 4\nsqrt`);
    const floorRun = await run(`push_f64 4\nfloor`);
    expect(sqrtRun.result.gasUsed - floorRun.result.gasUsed).toBe(1);
  });
});

describe("string semantics (§3.2)", () => {
  it("measures length in code points, not UTF-16 units", () => {
    expect(codePointLength("héllo")).toBe(5);
    expect(codePointLength("👋🌍")).toBe(2);
    expect("👋🌍".length).toBe(4); // what the old implementation reported
  });

  it("measures the size limit in UTF-8 bytes", () => {
    expect(utf8Length("abc")).toBe(3);
    expect(utf8Length("é")).toBe(2);
    expect(utf8Length("👋")).toBe(4);
  });

  it("slices without splitting a surrogate pair", () => {
    expect(sliceCodePoints("👋🌍!", 0, 1)).toBe("👋");
    expect(sliceCodePoints("👋🌍!", 1, 3)).toBe("🌍!");
    // Out-of-range indices clamp rather than wrap.
    expect(sliceCodePoints("abc", -5, 99)).toBe("abc");
    expect(sliceCodePoints("abc", 2, 1)).toBe("");
  });

  it("reports find offsets in code points", () => {
    expect(findCodePoint("👋🌍!", "!")).toBe(2);
    expect(findCodePoint("abc", "z")).toBe(-1);
  });

  it("orders strings by code point, not UTF-16 code unit", () => {
    // U+FFFD sorts before U+10000 by code point, but a UTF-16 comparison puts
    // the surrogate pair first.
    const bmp = "�";
    const astral = "\u{10000}";
    expect(compareCodePoints(bmp, astral)).toBeLessThan(0);
    expect(bmp < astral).toBe(false); // the host operator disagrees
  });

  it("reports str_len in code points through the VM", async () => {
    const { result, value } = await run(`push_str 1\nstr_len`, ["👋🌍"]);
    expect(result.success).toBe(true);
    // Four UTF-16 code units, two code points.
    expect((value as { value: bigint }).value).toBe(2n);
  });
});

describe("comparison semantics", () => {
  it("makes NaN comparisons false through the VM", async () => {
    // 0/0 produces NaN; NaN <= NaN must be false.
    const { result, value } = await run(`
      push_f64 0
      push_f64 0
      div
      dup
      le
    `);
    expect(result.success).toBe(true);
    expect((value as { value: boolean }).value).toBe(false);
  });

  it("compares mixed i64 and f64 operands", async () => {
    const { value } = await run(`
      push_i64 2
      push_f64 2.5
      lt
    `);
    expect((value as { value: boolean }).value).toBe(true);
  });
});

describe("SnapScript float builtins (§5.4)", () => {
  it("lowers sqrt/abs/floor/ceil/round/to_f32 to opcodes", async () => {
    const { compile } = await import("../compiler/index.js");
    const bytecode = compile(`
      export fn main(action: string, inputs: map, button_index: i64) {
        let a = sqrt(16.0)
        let b = abs(-3.5)
        let c = floor(2.7)
        let d = ceil(2.1)
        let e = round(2.5)
        let g = @to_f32(0.1)
        @render({ "root": "r", "elements": {
          "r": { "type": "text", "props": {
            "content": to_str(a) + "|" + to_str(b) + "|" + to_str(c) + "|" +
                       to_str(d) + "|" + to_str(e) + "|" + to_str(g)
          }}
        }})
      }
    `);
    const mod = decodeBytecode(bytecode);
    let rendered: unknown = null;
    const vm = new SnapVM(mod, {
      gasLimit: 100_000,
      syscallHandler: (i, args) => {
        if (i === 0x0200) rendered = snapValueToJSON(args[0]!);
        return { type: "null" };
      },
    });
    const result = await vm.execute("main", [
      { type: "string", value: "get" },
      { type: "map", value: new Map() },
      { type: "i64", value: 0n },
    ]);
    expect(result.success, result.error).toBe(true);
    const content = (rendered as any).elements.r.props.content as string;
    expect(content).toBe("4|3.5|2|3|2|0.10000000149011612");
  });
});
