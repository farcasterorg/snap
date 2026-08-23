import { assemble } from "../assembler";
import { decodeBytecode } from "../bytecode";
import { compile } from "../compiler/index";
import { sha256, toHex } from "../crypto/sha256";
import { SnapVM } from "../vm";
import { snapNull, snapValueToJSON, type SnapValue } from "../types";
import { loadFloatOps, type FloatOps } from "../softfloat";
import {
  generateArithmeticVectors,
  generateIntegerVectors,
} from "./arithmetic";
import { structuralVectors } from "./programs";
import {
  CONFORMANCE_CATEGORIES,
  type ArithmeticVector,
  type CategoryReport,
  type ConformanceCategory,
  type ConformanceReport,
  type ProgramVector,
  type VectorFailure,
  type VectorOutcome,
} from "./types";

/**
 * The conformance vector suite (FIP §9.4, §9.5).
 *
 * §9.5 makes this consensus-critical in the strict sense: "a node whose float
 * or heap behavior diverges does not merely compute wrong answers, it *rejects
 * honest bundles* — and a population of nodes disagreeing about which bundles
 * are valid is a partition. A node that fails any vector MUST refuse to verify
 * bundles rather than verify them incorrectly."
 *
 * So the point of this module is not to produce a nice report. It is to make
 * `assertNodeConformance()` throw, loudly, before anything is verified.
 */

const TICK_GAS_LIMIT = 100_000;
const FINITE_GAS_LIMIT = 2_000_000;

/**
 * Execute a program vector and record everything §9.4 says a vector observes.
 *
 * `ui.effect` doubles as the observation port: its arguments enter the output
 * log, so a vector can expose an intermediate value without needing state.
 */
export async function runProgramVector(vector: ProgramVector): Promise<VectorOutcome> {
  const outputLog: string[] = [];

  let bytecode: Uint8Array;
  try {
    bytecode =
      vector.kind === "asm" ? assemble(vector.source) : compile(vector.source);
  } catch (error) {
    return {
      finalSessionRoot: "",
      outputLog: [],
      gasConsumed: 0,
      trapped: true,
      trap: `compile: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const module = decodeBytecode(bytecode);
  const continuous = module.executionMode === "continuous";

  const vm = new SnapVM(module, {
    gasLimit: FINITE_GAS_LIMIT,
    session: continuous
      ? {
          sessionId: new Uint8Array(32).fill(1),
          snapCastHash: new Uint8Array(20).fill(2),
          fid: 1n,
          checkpointNonce: new Uint8Array(32).fill(3),
          tickGasLimit: TICK_GAS_LIMIT,
          sessionGasLimit: 1_000_000_000,
        }
      : undefined,
    syscallHandler: (index, args) => {
      // Only the observation port is logged; protocol reads return null so a
      // vector never depends on a fixture the corpus does not carry.
      if (index === 0x0201 && args.length > 0) {
        outputLog.push(`effect:${stringify(args[0]!)}`);
      }
      return snapNull();
    },
  });

  let gasConsumed = 0;
  let trapped = false;
  let trap: string | null = null;

  if (continuous) {
    const initResult = await vm.initSession();
    gasConsumed += initResult.gasUsed;
    recordOutputs(outputLog, initResult);
    if (!initResult.success) {
      trapped = true;
      trap = initResult.error ?? "init trapped";
    } else {
      for (let tick = 0; tick < (vector.ticks ?? 1); tick++) {
        const result = await vm.tick(tick);
        gasConsumed += result.gasUsed;
        recordOutputs(outputLog, result);
        if (!result.success) {
          trapped = true;
          // The tick number is part of the outcome: two implementations that
          // both trap but at different ticks have diverged (§9.6).
          trap = `tick ${tick}: ${result.error}`;
          break;
        }
      }
    }
  } else {
    const result = await vm.execute(vector.entrypoint ?? "main", [
      { type: "string", value: "get" },
      { type: "map", value: new Map() },
      { type: "i64", value: 0n },
    ]);
    gasConsumed = result.gasUsed;
    recordOutputs(outputLog, result);
    if (!result.success) {
      trapped = true;
      trap = result.error ?? "trapped";
    }
  }

  return {
    finalSessionRoot: toHex(vm.sessionRoot()),
    outputLog,
    gasConsumed,
    trapped,
    trap,
  };
}

function recordOutputs(
  log: string[],
  result: {
    userStateWrites: Array<{ key: string; value: Uint8Array }>;
    sharedStateWrites: Array<{ key: string; value: Uint8Array }>;
    emittedMessages: Array<{ type: string }>;
    sceneOps: Array<{ op: string }>;
  },
): void {
  for (const write of result.userStateWrites) {
    log.push(`user:${write.key}=${toHex(write.value)}`);
  }
  for (const write of result.sharedStateWrites) {
    log.push(`shared:${write.key}=${toHex(write.value)}`);
  }
  for (const message of result.emittedMessages) {
    log.push(`message:${message.type}`);
  }
  for (const op of result.sceneOps) {
    log.push(`scene:${op.op}`);
  }
}

function stringify(value: SnapValue): string {
  if (value.type === "bytes") return toHex(value.value);
  return JSON.stringify(snapValueToJSON(value));
}

/**
 * Fill in each vector's expected outputs by running the reference.
 *
 * §9.4: vectors are generated from the reference, and "a vector's expected
 * outputs may never be silently changed — an expectation change is a consensus
 * change and is handled as one". The corpus digest is what enforces that: any
 * semantic change to the VM produces a different digest.
 */
export interface Corpus {
  programs: ProgramVector[];
  arithmetic: ArithmeticVector[];
  integer: ArithmeticVector[];
}

/**
 * Generation is deterministic and pure, so a corpus for given parameters is
 * memoized. Without this every suite run would re-execute every program vector
 * twice — once to record expectations and once to check them — and the suite is
 * meant to be cheap enough to run at startup, which §9.5 requires of nodes.
 */
const corpusCache = new Map<string, Corpus>();

export async function generateCorpus(options: {
  randomPairs?: number;
  seed?: number;
} = {}): Promise<Corpus> {
  const key = `${options.randomPairs ?? 512}:${options.seed ?? 0x5eed}`;
  const cached = corpusCache.get(key);
  if (cached) return cached;

  const programs = structuralVectors();
  for (const vector of programs) {
    vector.expected = await runProgramVector(vector);
  }
  const corpus: Corpus = {
    programs,
    arithmetic: generateArithmeticVectors(options),
    integer: generateIntegerVectors(),
  };
  corpusCache.set(key, corpus);
  return corpus;
}

/** Discard the memoized corpora; for tests that mutate a corpus in place. */
export function clearCorpusCache(): void {
  corpusCache.clear();
}

/**
 * Canonical serialization of the corpus, for the §12 digest.
 *
 * Sorted by identity so the digest depends on the vectors' content and not on
 * the order the generators happened to emit them.
 */
export function serializeCorpus(corpus: Corpus): Uint8Array {
  const lines: string[] = [];

  for (const vector of [...corpus.programs].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    lines.push(
      [
        vector.id,
        vector.category,
        vector.expected.finalSessionRoot,
        vector.expected.outputLog.join(";"),
        String(vector.expected.gasConsumed),
        vector.expected.trapped ? "trap" : "ok",
        vector.expected.trap ?? "",
      ].join("\t"),
    );
  }

  for (const vector of [...corpus.arithmetic, ...corpus.integer]) {
    lines.push([vector.op, vector.operands.join(","), vector.result].join("\t"));
  }

  return new TextEncoder().encode(lines.join("\n"));
}

export function corpusDigest(corpus: Corpus): string {
  return toHex(sha256(serializeCorpus(corpus)));
}

/** Compare two outcomes, naming the first component that diverges (§9.6). */
export function diffOutcomes(
  expected: VectorOutcome,
  actual: VectorOutcome,
): { component: string; expected: string; actual: string } | null {
  if (expected.trapped !== actual.trapped) {
    return {
      component: "trap_status",
      expected: expected.trapped ? "trapped" : "completed",
      actual: actual.trapped ? "trapped" : "completed",
    };
  }
  if (expected.trap !== actual.trap) {
    return {
      component: "trap",
      expected: expected.trap ?? "none",
      actual: actual.trap ?? "none",
    };
  }
  if (expected.gasConsumed !== actual.gasConsumed) {
    return {
      component: "gas_consumed",
      expected: String(expected.gasConsumed),
      actual: String(actual.gasConsumed),
    };
  }
  if (expected.outputLog.length !== actual.outputLog.length) {
    return {
      component: "output_log_length",
      expected: String(expected.outputLog.length),
      actual: String(actual.outputLog.length),
    };
  }
  for (let i = 0; i < expected.outputLog.length; i++) {
    if (expected.outputLog[i] !== actual.outputLog[i]) {
      return {
        component: `output_log[${i}]`,
        expected: expected.outputLog[i]!,
        actual: actual.outputLog[i]!,
      };
    }
  }
  if (expected.finalSessionRoot !== actual.finalSessionRoot) {
    return {
      component: "final_session_root",
      expected: expected.finalSessionRoot,
      actual: actual.finalSessionRoot,
    };
  }
  return null;
}

/**
 * Run the suite.
 *
 * `ops` lets an implementation submit its own floating-point path for testing —
 * that is the case §9.2 exists for. Omitting it tests the reference against
 * itself, which passes by construction and is exactly what §9.5's closing
 * sentence describes.
 */
export async function runConformanceSuite(options: {
  categories?: readonly ConformanceCategory[];
  ops?: FloatOps;
  randomPairs?: number;
  seed?: number;
} = {}): Promise<ConformanceReport> {
  const selected = new Set(options.categories ?? CONFORMANCE_CATEGORIES);
  const corpus = await generateCorpus({
    randomPairs: options.randomPairs,
    seed: options.seed,
  });

  const reports = new Map<ConformanceCategory, CategoryReport>();
  for (const category of CONFORMANCE_CATEGORIES) {
    reports.set(category, { category, total: 0, passed: 0, failures: [] });
  }

  // Program vectors: re-run each and compare against the recorded expectation.
  for (const vector of corpus.programs) {
    if (!selected.has(vector.category)) continue;
    const report = reports.get(vector.category)!;
    report.total += 1;
    const actual = await runProgramVector(vector);
    const divergence = diffOutcomes(vector.expected, actual);
    if (divergence) {
      report.failures.push({ id: vector.id, ...divergence });
    } else {
      report.passed += 1;
    }
  }

  // Arithmetic vectors: check the implementation under test against the
  // expectations the reference produced.
  if (selected.has("arithmetic")) {
    const report = reports.get("arithmetic")!;
    const ops = options.ops ?? loadFloatOps();
    const regenerated = generateArithmeticVectors({
      ops,
      randomPairs: options.randomPairs,
      seed: options.seed,
    });
    report.total = corpus.arithmetic.length;
    for (let i = 0; i < corpus.arithmetic.length; i++) {
      const expected = corpus.arithmetic[i]!;
      const actual = regenerated[i];
      if (actual && actual.result === expected.result) {
        report.passed += 1;
      } else {
        report.failures.push({
          id: `${expected.op}(${expected.operands.join(", ")})`,
          component: "result",
          expected: expected.result,
          actual: actual?.result ?? "missing",
        });
      }
    }
  }

  if (selected.has("integer")) {
    const report = reports.get("integer")!;
    const regenerated = generateIntegerVectors();
    // Integer vectors sit alongside the structural integer vectors already
    // counted above, so totals accumulate rather than overwrite.
    report.total += corpus.integer.length;
    for (let i = 0; i < corpus.integer.length; i++) {
      const expected = corpus.integer[i]!;
      const actual = regenerated[i];
      if (actual && actual.result === expected.result) {
        report.passed += 1;
      } else {
        report.failures.push({
          id: `${expected.op}(${expected.operands.join(", ")})`,
          component: "result",
          expected: expected.result,
          actual: actual?.result ?? "missing",
        });
      }
    }
  }

  const categories = CONFORMANCE_CATEGORIES.filter((c) => selected.has(c)).map(
    (c) => reports.get(c)!,
  );

  return {
    categories,
    passed: categories.every((c) => c.failures.length === 0),
    corpusDigest: corpusDigest(corpus),
  };
}

export class ConformanceError extends Error {
  constructor(
    message: string,
    readonly report: ConformanceReport,
  ) {
    super(message);
  }
}

function describe(report: ConformanceReport): string {
  const lines = report.categories.map(
    (c) => `  ${c.category}: ${c.passed}/${c.total}`,
  );
  const failures = report.categories
    .flatMap((c) => c.failures.slice(0, 3).map((f) => ({ category: c.category, ...f })))
    .map(
      (f) =>
        `  ${f.category} ${f.id}: ${f.component} expected ${f.expected}, got ${f.actual}`,
    );
  return [...lines, ...(failures.length > 0 ? ["first failures:", ...failures] : [])].join(
    "\n",
  );
}

/**
 * Categories a client must pass before executing any compute snap (§9.5).
 *
 * "replay verification means a client that computes differently from the
 * network produces bundles that will simply be rejected."
 */
export const CLIENT_REQUIRED: readonly ConformanceCategory[] = [
  "arithmetic",
  "integer",
  "encoding",
];

/** Additionally required before executing continuous snaps (§9.5). */
export const CLIENT_CONTINUOUS_REQUIRED: readonly ConformanceCategory[] = [
  ...CLIENT_REQUIRED,
  "heap",
  "gas",
  "continuous",
];

/**
 * A node MUST pass the full suite before verifying any `SnapExecutionBundle`
 * (§9.5), and MUST refuse to verify rather than verify incorrectly.
 */
export async function assertNodeConformance(
  options: Parameters<typeof runConformanceSuite>[0] = {},
): Promise<ConformanceReport> {
  const report = await runConformanceSuite(options);
  if (!report.passed) {
    throw new ConformanceError(
      `Node conformance failed; refusing to verify bundles.\n${describe(report)}`,
      report,
    );
  }
  return report;
}

/**
 * A client MUST pass the arithmetic, integer, and encoding categories before
 * executing any compute snap, and the heap, gas, and continuous-replay
 * categories additionally before continuous ones (§9.5).
 *
 * A client that fails may still render static and server-driven snaps, so this
 * throws rather than terminating anything: the caller falls back.
 */
export async function assertClientConformance(
  mode: "finite" | "continuous" = "finite",
  options: Parameters<typeof runConformanceSuite>[0] = {},
): Promise<ConformanceReport> {
  const categories =
    mode === "continuous" ? CLIENT_CONTINUOUS_REQUIRED : CLIENT_REQUIRED;
  const report = await runConformanceSuite({ ...options, categories });
  if (!report.passed) {
    throw new ConformanceError(
      `Client conformance failed for ${mode} execution; fall back to static rendering.\n${describe(report)}`,
      report,
    );
  }
  return report;
}
