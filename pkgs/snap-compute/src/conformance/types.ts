/**
 * Conformance vector types (FIP §9.4).
 *
 * A vector is a tuple:
 *
 *     (bytecode, initial_session_root, input_trace, base_state_fixture)
 *         →  (final_session_root, output_log, gas_consumed, trap_status)
 *
 * "A vector passes when the implementation reproduces the expected outputs
 * exactly, including the session state root, the ordered output log, the gas
 * consumed, and whether execution trapped and at which instruction. Approximate
 * agreement is failure; that is the point."
 */

export const CONFORMANCE_CATEGORIES = [
  "arithmetic",
  "integer",
  "encoding",
  "heap",
  "gas",
  "continuous",
  "stdlib",
] as const;

export type ConformanceCategory = (typeof CONFORMANCE_CATEGORIES)[number];

/**
 * What a program vector observes.
 *
 * `trap` carries the instruction where execution halted, not just that it did:
 * two implementations that both trap but at different instructions have
 * diverged, and only the offset makes that visible.
 */
export interface VectorOutcome {
  finalSessionRoot: string;
  /** Ordered output log: state writes, messages, and scene deltas. */
  outputLog: string[];
  gasConsumed: number;
  trapped: boolean;
  /** Trap message, or null. */
  trap: string | null;
}

export interface ProgramVector {
  id: string;
  category: ConformanceCategory;
  /** SnapScript or assembly source; `kind` selects which. */
  source: string;
  kind: "asm" | "snapscript";
  /** Ticks to run for a continuous vector; a finite vector runs `main` once. */
  ticks?: number;
  /** Entrypoint for finite vectors. */
  entrypoint?: string;
  expected: VectorOutcome;
}

/**
 * An arithmetic vector: operand bit patterns in, result bit pattern out.
 *
 * Kept separate from program vectors because the arithmetic surface is dense —
 * §9.4 wants it exhaustive where the domain permits — and wrapping each of
 * millions of operand pairs in its own bytecode module would be pure overhead.
 */
export interface ArithmeticVector {
  op: string;
  /** Operand bit patterns, as hex. */
  operands: string[];
  /** Expected result bit pattern, as hex. */
  result: string;
}

export interface CategoryReport {
  category: ConformanceCategory;
  total: number;
  passed: number;
  failures: VectorFailure[];
}

export interface VectorFailure {
  id: string;
  /** What diverged: a field name, or a heap offset range. */
  component: string;
  expected: string;
  actual: string;
}

export interface ConformanceReport {
  categories: CategoryReport[];
  passed: boolean;
  /** SHA-256 of the canonical corpus serialization (§12). */
  corpusDigest: string;
}
