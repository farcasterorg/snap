import { describe, it, expect } from "vitest";
import {
  assertClientConformance,
  assertNodeConformance,
  ConformanceError,
  CLIENT_CONTINUOUS_REQUIRED,
  CLIENT_REQUIRED,
  corpusDigest,
  diffOutcomes,
  generateArithmeticVectors,
  generateCorpus,
  generateIntegerVectors,
  runConformanceSuite,
  runProgramVector,
  serializeCorpus,
  structuralVectors,
  sweepF32Unary,
  Xorshift,
} from "../conformance/index.js";
import { loadFloatOps, type FloatOps } from "../softfloat/index.js";

/** Small but representative corpus, so the suite stays fast in CI. */
const FAST = { randomPairs: 32, seed: 0x5eed } as const;

describe("suite execution (§9.4)", () => {
  it("passes against the reference implementation", async () => {
    const report = await runConformanceSuite(FAST);
    expect(report.passed, JSON.stringify(report.categories, null, 2)).toBe(true);
  });

  it("covers every category", async () => {
    const report = await runConformanceSuite(FAST);
    expect(report.categories.map((c) => c.category).sort()).toEqual([
      "arithmetic",
      "continuous",
      "encoding",
      "gas",
      "heap",
      "integer",
      "stdlib",
    ]);
    for (const category of report.categories) {
      expect(category.total, `${category.category} has no vectors`).toBeGreaterThan(0);
    }
  });

  it("covers each §9.4 structural requirement", () => {
    const ids = structuralVectors().map((v) => v.id);
    // Every row of the §9.4 structural coverage table.
    expect(ids).toContain("integer/div-by-zero-traps");
    expect(ids).toContain("integer/min-div-negative-one");
    expect(ids).toContain("integer/shift-count-beyond-width");
    expect(ids).toContain("integer/narrowing-heap-store-wraps");
    expect(ids).toContain("integer/load-u64-bit-pattern");
    expect(ids).toContain("heap/allocation-order");
    expect(ids).toContain("heap/free-list-reuse-order");
    expect(ids).toContain("heap/struct-padding-is-zero");
    expect(ids).toContain("heap/stale-handle-traps");
    expect(ids).toContain("heap/image-serialization");
    expect(ids).toContain("encoding/session-globals");
    expect(ids).toContain("encoding/state-overlay-key-order");
    expect(ids).toContain("gas/trap-on-exhaustion");
    expect(ids).toContain("continuous/init-inside-first-segment");
    expect(ids).toContain("continuous/mid-segment-trap");

    // Bounds-check traps at every element width.
    for (const width of ["i8", "i16", "i32", "i64", "u8", "u16", "u32", "u64", "f32", "f64"]) {
      expect(ids).toContain(`heap/bounds-trap-${width}`);
    }
  });
});

describe("the suite detects divergence", () => {
  /** Wrap the reference, corrupting one operation the way a real bug would. */
  function corrupted(mutate: (ops: FloatOps) => Partial<FloatOps>): FloatOps {
    const base = loadFloatOps();
    return { ...base, ...mutate(base) };
  }

  it("catches flush-to-zero on subnormals", async () => {
    // The exact failure §9.1 calls out as "most likely to bite real physics
    // code": an FPU with FTZ enabled silently zeroes subnormal results.
    const ftz = corrupted((base) => ({
      mul: (a, b) => {
        const r = base.mul(a, b);
        return Math.abs(r) < 2.2250738585072014e-308 ? 0 : r;
      },
    }));

    const report = await runConformanceSuite({
      ...FAST,
      categories: ["arithmetic"],
      ops: ftz,
    });
    expect(report.passed).toBe(false);
    expect(report.categories[0]!.failures.length).toBeGreaterThan(0);
  });

  it("catches a wrong rounding mode on f32 narrowing", async () => {
    const truncating = corrupted(() => ({
      // Round toward zero instead of ties-to-even.
      roundF32: (a) => Math.fround(a > 0 ? Math.floor(a * 1e7) / 1e7 : a),
    }));
    const report = await runConformanceSuite({
      ...FAST,
      categories: ["arithmetic"],
      ops: truncating,
    });
    expect(report.passed).toBe(false);
  });

  it("makes NaN payloads unobservable rather than divergent", () => {
    // §9.1 keeps canonicalization "load-bearing here for a specific reason":
    // soft-float references parameterize NaN propagation per architecture, so
    // the pin must not have to settle an architecture-specific question.
    // Canonicalizing at every observable boundary is what achieves that — a
    // hardware NaN and the canonical one produce the same vector.
    const view = new DataView(new ArrayBuffer(8));
    view.setBigUint64(0, 0x7ff8000000000abcn, true);
    const payloadNaN = view.getFloat64(0, true);

    const withPayload = generateArithmeticVectors({
      ...FAST,
      ops: { ...loadFloatOps(), div: () => payloadNaN },
    }).filter((v) => v.op === "div");
    const withCanonical = generateArithmeticVectors({
      ...FAST,
      ops: { ...loadFloatOps(), div: () => Number.NaN },
    }).filter((v) => v.op === "div");

    expect(withPayload).toEqual(withCanonical);
    expect(withPayload[0]!.result).toBe("7ff8000000000000");
  });

  it("sweeps the f32 domain against the reference (§9.4)", () => {
    const reference = loadFloatOps();
    // A coarse stride here; `stride: 1` is the exhaustive 2^32 pass §9.4
    // describes, which belongs to implementation qualification rather than CI.
    const clean = sweepF32Unary("sqrt", reference, { stride: 0x400000 });
    expect(clean.divergence).toBeNull();
    expect(clean.checked).toBeGreaterThan(1000);

    const broken = sweepF32Unary(
      "sqrt",
      { ...reference, sqrt: (a: number) => (a > 4 ? a : reference.sqrt(a)) },
      { stride: 0x400000 },
    );
    expect(broken.divergence).not.toBeNull();
  });

  it("catches a comparison that mishandles NaN", async () => {
    const sloppy = corrupted(() => ({
      le: (a, b) => !(a > b), // true for NaN, which IEEE forbids
    }));
    const report = await runConformanceSuite({
      ...FAST,
      categories: ["arithmetic"],
      ops: sloppy,
    });
    expect(report.passed).toBe(false);
    expect(
      report.categories[0]!.failures.some((f) => f.id.startsWith("le(")),
    ).toBe(true);
  });

  it("reports which component diverged (§9.6)", () => {
    const base = {
      finalSessionRoot: "aa",
      outputLog: ["x", "y"],
      gasConsumed: 10,
      trapped: false,
      trap: null,
    };
    expect(diffOutcomes(base, { ...base, gasConsumed: 11 })).toEqual({
      component: "gas_consumed",
      expected: "10",
      actual: "11",
    });
    expect(diffOutcomes(base, { ...base, outputLog: ["x", "z"] })).toEqual({
      component: "output_log[1]",
      expected: "y",
      actual: "z",
    });
    expect(diffOutcomes(base, { ...base, finalSessionRoot: "bb" })?.component).toBe(
      "final_session_root",
    );
    expect(diffOutcomes(base, { ...base, trapped: true })?.component).toBe(
      "trap_status",
    );
    expect(diffOutcomes(base, base)).toBeNull();
  });
});

describe("corpus digest (§12)", () => {
  it("is reproducible", async () => {
    const a = await generateCorpus(FAST);
    const b = await generateCorpus(FAST);
    expect(corpusDigest(a)).toBe(corpusDigest(b));
  });

  it("changes if any expectation changes", async () => {
    const corpus = await generateCorpus(FAST);
    const before = corpusDigest(corpus);
    // The corpus is memoized and shared, so mutate a copy.
    const tweaked = {
      ...corpus,
      programs: corpus.programs.map((v, i) =>
        i === 0
          ? { ...v, expected: { ...v.expected, gasConsumed: v.expected.gasConsumed + 1 } }
          : v,
      ),
    };
    expect(corpusDigest(tweaked)).not.toBe(before);
  });

  it("does not depend on generator emission order", async () => {
    const corpus = await generateCorpus(FAST);
    const before = corpusDigest(corpus);
    const shuffled = { ...corpus, programs: [...corpus.programs].reverse() };
    expect(corpusDigest(shuffled)).toBe(before);
  });

  it("serializes every vector", async () => {
    const corpus = await generateCorpus(FAST);
    const lines = new TextDecoder().decode(serializeCorpus(corpus)).split("\n");
    expect(lines).toHaveLength(
      corpus.programs.length + corpus.arithmetic.length + corpus.integer.length,
    );
  });
});

describe("generators are deterministic", () => {
  it("produces identical arithmetic vectors for a given seed", () => {
    const a = generateArithmeticVectors(FAST);
    const b = generateArithmeticVectors(FAST);
    expect(a).toEqual(b);
  });

  it("produces different vectors for different seeds", () => {
    const a = generateArithmeticVectors({ randomPairs: 32, seed: 1 });
    const b = generateArithmeticVectors({ randomPairs: 32, seed: 2 });
    expect(a).not.toEqual(b);
  });

  it("uses a reproducible PRNG rather than Math.random", () => {
    const a = new Xorshift(42);
    const b = new Xorshift(42);
    for (let i = 0; i < 100; i++) expect(a.next()).toBe(b.next());
  });

  it("covers integer edges exhaustively over the edge set", () => {
    const vectors = generateIntegerVectors();
    // Division by zero must appear as an expected trap, not as a value.
    expect(
      vectors.some((v) => v.op === "div_i64" && v.result.startsWith("trap:")),
    ).toBe(true);
    // i64::MIN / -1 must appear as an expected trap, not as a wrapped value.
    const minDivNegOne = vectors.find(
      (v) =>
        v.op === "div_i64" &&
        v.operands[0] === "8000000000000000" &&
        v.operands[1] === "ffffffffffffffff",
    );
    expect(minDivNegOne?.result).toMatch(/^trap:.*not representable/);
  });
});

describe("enforcement (§9.5)", () => {
  it("lets a conformant node verify", async () => {
    await expect(assertNodeConformance(FAST)).resolves.toBeDefined();
  });

  it("makes a divergent node refuse to verify", async () => {
    const broken = { ...loadFloatOps(), sqrt: (a: number) => a };
    await expect(assertNodeConformance({ ...FAST, ops: broken })).rejects.toThrow(
      ConformanceError,
    );
    await expect(assertNodeConformance({ ...FAST, ops: broken })).rejects.toThrow(
      /refusing to verify bundles/,
    );
  });

  it("requires fewer categories of a finite client than a continuous one", () => {
    expect(CLIENT_REQUIRED).toEqual(["arithmetic", "integer", "encoding"]);
    expect(CLIENT_CONTINUOUS_REQUIRED).toEqual([
      "arithmetic",
      "integer",
      "encoding",
      "heap",
      "gas",
      "continuous",
    ]);
  });

  it("gates a client by execution mode", async () => {
    const finite = await assertClientConformance("finite", FAST);
    expect(finite.categories.map((c) => c.category)).toEqual([...CLIENT_REQUIRED]);

    const continuous = await assertClientConformance("continuous", FAST);
    expect(continuous.categories.map((c) => c.category)).toEqual([
      ...CLIENT_CONTINUOUS_REQUIRED,
    ]);
  });

  it("tells a failing client to fall back to static rendering", async () => {
    const broken = { ...loadFloatOps(), add: (a: number, b: number) => a + b + 1 };
    await expect(
      assertClientConformance("finite", { ...FAST, ops: broken }),
    ).rejects.toThrow(/fall back to static rendering/);
  });
});

describe("vector outcomes are exact", () => {
  it("records the trap and its instruction, not just that one happened", async () => {
    const vector = structuralVectors().find(
      (v) => v.id === "continuous/mid-segment-trap",
    )!;
    const outcome = await runProgramVector(vector);
    expect(outcome.trapped).toBe(true);
    // The tick where it trapped is part of the outcome: trapping at a
    // different tick is a divergence, not an equivalent result.
    expect(outcome.trap).toMatch(/^tick 3: /);
  });

  it("records gas exactly", async () => {
    const vector = structuralVectors().find((v) => v.id === "gas/stack-ops")!;
    const a = await runProgramVector(vector);
    const b = await runProgramVector(vector);
    expect(a.gasConsumed).toBe(b.gasConsumed);
    expect(a.gasConsumed).toBeGreaterThan(0);
  });

  it("records the ordered output log", async () => {
    const vector = structuralVectors().find(
      (v) => v.id === "encoding/state-overlay-key-order",
    )!;
    const outcome = await runProgramVector(vector);
    // Writes appear in program order in the log; the overlay sorts them only
    // when it is hashed.
    expect(outcome.outputLog).toEqual([
      "user:zebra=31",
      "user:alpha=32",
      "user:middle=33",
    ]);
  });

  it("commits struct padding to the session root", async () => {
    const vector = structuralVectors().find(
      (v) => v.id === "heap/struct-padding-is-zero",
    )!;
    const outcome = await runProgramVector(vector);
    expect(outcome.trapped).toBe(false);
    expect(outcome.outputLog[0]).toBe('effect:"1,2.5,3"');
  });
});
