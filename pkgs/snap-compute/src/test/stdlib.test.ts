import { describe, it, expect } from "vitest";
import { compile, stdlibDigestHex, STDLIB_VERSION } from "../compiler/index.js";
import { decodeBytecode } from "../bytecode.js";
import { SnapVM } from "../vm.js";
import { snapNull, type SnapValue } from "../types.js";

/**
 * Evaluate a SnapScript expression that calls into the standard library and
 * return the resulting number.
 */
async function evaluate(expression: string): Promise<number> {
  const bytecode = compile(`
    export fn main(action: string, inputs: map, button_index: i64) {
      @effect(to_str(${expression}))
    }
  `);
  const captured: SnapValue[] = [];
  const vm = new SnapVM(decodeBytecode(bytecode), {
    gasLimit: 2_000_000,
    syscallHandler: (_i, args) => {
      captured.push(args[0] ?? snapNull());
      return snapNull();
    },
  });
  const result = await vm.execute("main", []);
  if (!result.success) throw new Error(result.error);
  return Number((captured[0] as { value: string }).value);
}

/** Accuracy target: the library is deterministic first, accurate second. */
const TOLERANCE = 1e-12;

async function expectClose(expression: string, expected: number) {
  const actual = await evaluate(expression);
  expect(Math.abs(actual - expected), `${expression} = ${actual}, want ${expected}`)
    .toBeLessThan(Math.max(TOLERANCE, Math.abs(expected) * TOLERANCE));
}

describe("exp and log", () => {
  it("computes exp across its range", async () => {
    await expectClose("exp(0.0)", 1);
    await expectClose("exp(1.0)", Math.E);
    await expectClose("exp(-1.0)", Math.exp(-1));
    await expectClose("exp(10.0)", Math.exp(10));
    await expectClose("exp(-10.0)", Math.exp(-10));
    await expectClose("exp(0.5)", Math.exp(0.5));
    await expectClose("exp(700.0)", Math.exp(700));
  });

  it("saturates exp at the ends of the double range", async () => {
    expect(await evaluate("exp(800.0)")).toBe(Infinity);
    expect(await evaluate("exp(0.0 - 800.0)")).toBe(0);
  });

  it("computes log across its range", async () => {
    await expectClose("log(1.0)", 0);
    await expectClose("log(2.0)", Math.LN2);
    await expectClose("log(10.0)", Math.log(10));
    await expectClose("log(0.5)", Math.log(0.5));
    await expectClose("log(1000000.0)", Math.log(1000000));
    await expectClose("log(0.000001)", Math.log(0.000001));
  });

  it("handles log's boundary values", async () => {
    expect(await evaluate("log(0.0)")).toBe(-Infinity);
    expect(Number.isNaN(await evaluate("log(0.0 - 1.0)"))).toBe(true);
  });

  it("round-trips exp and log", async () => {
    await expectClose("log(exp(3.7))", 3.7);
    await expectClose("exp(log(42.0))", 42);
  });

  it("computes log2 and log10", async () => {
    await expectClose("log2(1024.0)", 10);
    await expectClose("log10(1000.0)", 3);
  });
});

describe("pow", () => {
  it("computes ordinary powers", async () => {
    await expectClose("pow(2.0, 10.0)", 1024);
    await expectClose("pow(2.0, 0.5)", Math.SQRT2);
    await expectClose("pow(9.0, 0.5)", 3);
    await expectClose("pow(1.5, 3.0)", 3.375);
  });

  it("follows the exponent's parity for a negative base", async () => {
    await expectClose("pow(0.0 - 2.0, 3.0)", -8);
    await expectClose("pow(0.0 - 2.0, 2.0)", 4);
    expect(Number.isNaN(await evaluate("pow(0.0 - 2.0, 0.5)"))).toBe(true);
  });

  it("handles the identity cases", async () => {
    expect(await evaluate("pow(5.0, 0.0)")).toBe(1);
    expect(await evaluate("pow(0.0, 0.0)")).toBe(1);
    expect(await evaluate("pow(0.0, 2.0)")).toBe(0);
    expect(await evaluate("pow(0.0, 0.0 - 1.0)")).toBe(Infinity);
  });
});

describe("sin, cos and tan", () => {
  it("computes sin over several periods", async () => {
    await expectClose("sin(0.0)", 0);
    await expectClose("sin(1.0)", Math.sin(1));
    await expectClose("sin(3.141592653589793)", Math.sin(Math.PI));
    await expectClose("sin(1.5707963267948966)", 1);
    await expectClose("sin(0.0 - 2.5)", Math.sin(-2.5));
    await expectClose("sin(100.0)", Math.sin(100));
  });

  it("computes cos over several periods", async () => {
    await expectClose("cos(0.0)", 1);
    await expectClose("cos(1.0)", Math.cos(1));
    await expectClose("cos(3.141592653589793)", -1);
    await expectClose("cos(0.0 - 2.5)", Math.cos(-2.5));
    await expectClose("cos(100.0)", Math.cos(100));
  });

  it("satisfies the Pythagorean identity", async () => {
    for (const x of ["0.3", "1.7", "4.2", "0.0 - 9.1"]) {
      await expectClose(`sin(${x}) * sin(${x}) + cos(${x}) * cos(${x})`, 1);
    }
  });

  it("computes tan", async () => {
    await expectClose("tan(0.0)", 0);
    await expectClose("tan(1.0)", Math.tan(1));
    await expectClose("tan(0.0 - 0.7)", Math.tan(-0.7));
  });
});

describe("inverse trigonometry", () => {
  it("computes atan across its range", async () => {
    await expectClose("atan(0.0)", 0);
    await expectClose("atan(1.0)", Math.PI / 4);
    await expectClose("atan(0.0 - 1.0)", -Math.PI / 4);
    await expectClose("atan(0.5)", Math.atan(0.5));
    await expectClose("atan(100.0)", Math.atan(100));
    await expectClose("atan(0.0 - 0.3)", Math.atan(-0.3));
  });

  it("computes atan2 in every quadrant", async () => {
    const cases: Array<[string, string, number]> = [
      ["1.0", "1.0", Math.atan2(1, 1)],
      ["1.0", "0.0 - 1.0", Math.atan2(1, -1)],
      ["0.0 - 1.0", "0.0 - 1.0", Math.atan2(-1, -1)],
      ["0.0 - 1.0", "1.0", Math.atan2(-1, 1)],
      ["1.0", "0.0", Math.PI / 2],
      ["0.0 - 1.0", "0.0", -Math.PI / 2],
      ["0.0", "0.0", 0],
    ];
    for (const [y, x, expected] of cases) {
      await expectClose(`atan2(${y}, ${x})`, expected);
    }
  });

  it("computes asin and acos", async () => {
    await expectClose("asin(0.0)", 0);
    await expectClose("asin(1.0)", Math.PI / 2);
    await expectClose("asin(0.5)", Math.asin(0.5));
    await expectClose("acos(1.0)", 0);
    await expectClose("acos(0.0)", Math.PI / 2);
    await expectClose("acos(0.5)", Math.acos(0.5));
  });

  it("round-trips sin and asin", async () => {
    await expectClose("asin(sin(0.4))", 0.4);
    await expectClose("atan(tan(0.9))", 0.9);
  });
});

describe("utility functions", () => {
  it("computes hypot without overflowing", async () => {
    await expectClose("hypot(3.0, 4.0)", 5);
    await expectClose("hypot(0.0, 0.0)", 0);
    // Scaling keeps the intermediate square in range.
    const huge = await evaluate("hypot(100000000000000000000.0, 0.0)");
    expect(huge).toBe(1e20);
  });

  it("provides min, max, sign, clamp and lerp", async () => {
    expect(await evaluate("min(2.0, 5.0)")).toBe(2);
    expect(await evaluate("max(2.0, 5.0)")).toBe(5);
    expect(await evaluate("sign(0.0 - 3.0)")).toBe(-1);
    expect(await evaluate("sign(0.0)")).toBe(0);
    expect(await evaluate("clamp(9.0, 0.0, 5.0)")).toBe(5);
    expect(await evaluate("lerp(0.0, 10.0, 0.25)")).toBe(2.5);
  });

  it("provides the constants", async () => {
    await expectClose("PI()", Math.PI);
    await expectClose("TAU()", Math.PI * 2);
    await expectClose("E()", Math.E);
  });
});

describe("linking (§5.4)", () => {
  it("includes only what the program reaches", () => {
    const small = compile(`
      export fn main(action: string, inputs: map, button_index: i64) {
        @effect(to_str(min(1.0, 2.0)))
      }
    `);
    const large = compile(`
      export fn main(action: string, inputs: map, button_index: i64) {
        @effect(to_str(atan2(1.0, 2.0)))
      }
    `);
    // `min` pulls in one function; `atan2` pulls in atan and its kernels.
    expect(small.length).toBeLessThan(large.length);

    const names = decodeBytecode(small).functions.map((f) => f.name);
    expect(names).toContain("min");
    expect(names).not.toContain("atan");
    expect(names).not.toContain("exp");
  });

  it("pulls in transitive dependencies", () => {
    const mod = decodeBytecode(
      compile(`
        export fn main(action: string, inputs: map, button_index: i64) {
          @effect(to_str(pow(2.0, 3.0)))
        }
      `),
    );
    const names = mod.functions.map((f) => f.name);
    // pow calls exp and log; exp calls __std_exp2i.
    expect(names).toContain("pow");
    expect(names).toContain("exp");
    expect(names).toContain("log");
    expect(names).toContain("__std_exp2i");
  });

  it("lets a program shadow a stdlib name", async () => {
    const bytecode = compile(`
      fn min(a: f64, b: f64) -> f64 { 999.0 }
      export fn main(action: string, inputs: map, button_index: i64) {
        @effect(to_str(min(1.0, 2.0)))
      }
    `);
    const mod = decodeBytecode(bytecode);
    expect(mod.functions.filter((f) => f.name === "min")).toHaveLength(1);

    const captured: SnapValue[] = [];
    const vm = new SnapVM(mod, {
      gasLimit: 100_000,
      syscallHandler: (_i, args) => {
        captured.push(args[0]!);
        return snapNull();
      },
    });
    await vm.execute("main", []);
    expect((captured[0] as { value: string }).value).toBe("999");
  });

  it("can be disabled", () => {
    expect(() =>
      compile(
        `export fn main(action: string, inputs: map, button_index: i64) {
           @effect(to_str(sin(1.0)))
         }`,
        { stdlib: false },
      ),
    ).toThrow(/Undefined function: sin/);
  });

  it("adds nothing to a program that uses none of it", () => {
    const mod = decodeBytecode(
      compile(`
        export fn main(action: string, inputs: map, button_index: i64) {
          @effect("hi")
        }
      `),
    );
    expect(mod.functions.map((f) => f.name)).toEqual(["main"]);
  });
});

describe("digest pinning (§9.3)", () => {
  it("is stable for a given library version", () => {
    expect(stdlibDigestHex()).toBe(stdlibDigestHex());
    expect(stdlibDigestHex()).toHaveLength(64);
  });

  it("declares a version", () => {
    expect(STDLIB_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe("determinism", () => {
  it("produces identical results across independent compilations", async () => {
    // The whole point of stdlib-as-bytecode: no platform math library is
    // consulted, so two runs cannot disagree in the last bits.
    const a = await evaluate("sin(1.234) * exp(0.5) + atan2(3.0, 4.0)");
    const b = await evaluate("sin(1.234) * exp(0.5) + atan2(3.0, 4.0)");
    expect(a).toBe(b);
  });

  it("costs bounded gas per call", async () => {
    const bytecode = compile(`
      export fn main(action: string, inputs: map, button_index: i64) {
        @effect(to_str(sin(1.0)))
      }
    `);
    const vm = new SnapVM(decodeBytecode(bytecode), { gasLimit: 2_000_000 });
    const result = await vm.execute("main", []);
    expect(result.success, result.error).toBe(true);
    // Unrolled polynomials mean the cost does not depend on the argument, so a
    // tick budget can account for a fixed number of calls.
    expect(result.gasUsed).toBeLessThan(1000);
  });
});
