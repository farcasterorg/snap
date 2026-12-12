import { describe, it, expect } from "vitest";
import { snapComputeSchema } from "../src/schemas";
import {
  COMPUTE_DEFAULT_CHECKPOINT_INTERVAL,
  COMPUTE_DEFAULT_HEAP_SIZE,
  COMPUTE_DEFAULT_SESSION_GAS_LIMIT,
  COMPUTE_DEFAULT_TICK_GAS_LIMIT,
  COMPUTE_DEFAULT_TICK_RATE,
  COMPUTE_MAX_TICK_RATE,
  COMPUTE_MAX_INPUTS,
  COMPUTE_MIN_CHECKPOINT_INTERVAL,
} from "../src/constants";

const bytecode = "U05BUA";

describe("compute envelope — finite (§2)", () => {
  it("defaults execution_mode to finite and entrypoint to main", () => {
    const env = snapComputeSchema.parse({ bytecode });
    expect(env.execution_mode).toBe("finite");
    expect(env.entrypoint).toBe("main");
    expect(env.gas_limit).toBe(500_000);
    // A finite snap gets no heap unless it asks for one.
    expect(env.heap_size).toBe(0);
    expect(env.tick_rate).toBe(0);
    expect(env.tick_gas_limit).toBeUndefined();
  });

  it("lets a finite snap request a typed heap", () => {
    const env = snapComputeSchema.parse({ bytecode, heap_size: 65_536 });
    expect(env.heap_size).toBe(65_536);
  });

  it("rejects continuous-only fields in finite mode", () => {
    for (const field of [
      "tick_rate",
      "tick_gas_limit",
      "session_gas_limit",
      "checkpoint_interval",
    ]) {
      const result = snapComputeSchema.safeParse({ bytecode, [field]: 30 });
      expect(result.success, `${field} should be rejected`).toBe(false);
    }
  });
});

describe("compute envelope — continuous (§2)", () => {
  it("applies continuous defaults", () => {
    const env = snapComputeSchema.parse({
      bytecode,
      execution_mode: "continuous",
    });
    expect(env.entrypoint).toBe("tick");
    expect(env.tick_rate).toBe(COMPUTE_DEFAULT_TICK_RATE);
    expect(env.tick_gas_limit).toBe(COMPUTE_DEFAULT_TICK_GAS_LIMIT);
    expect(env.session_gas_limit).toBe(COMPUTE_DEFAULT_SESSION_GAS_LIMIT);
    expect(env.checkpoint_interval).toBe(COMPUTE_DEFAULT_CHECKPOINT_INTERVAL);
    expect(env.heap_size).toBe(COMPUTE_DEFAULT_HEAP_SIZE);
  });

  it("honors an explicit entrypoint", () => {
    const env = snapComputeSchema.parse({
      bytecode,
      execution_mode: "continuous",
      entrypoint: "step",
    });
    expect(env.entrypoint).toBe("step");
  });

  it("accepts the full continuous parameter set", () => {
    const env = snapComputeSchema.parse({
      bytecode,
      execution_mode: "continuous",
      tick_rate: 30,
      tick_gas_limit: 50_000,
      session_gas_limit: 1_000_000,
      checkpoint_interval: 30,
      heap_size: 1_048_576,
      capabilities: ["user_state", "shared_state"],
    });
    expect(env.tick_rate).toBe(30);
    expect(env.checkpoint_interval).toBe(30);
    expect(env.capabilities).toEqual(["user_state", "shared_state"]);
  });
});

describe("protocol maxima (§12)", () => {
  // §2: a client MUST NOT silently run with a value above the maximum. Failing
  // validation is the "refuse to run the snap" branch, and it is not silent.
  const over = [
    ["gas_limit", 2_000_001, {}],
    ["tick_rate", COMPUTE_MAX_TICK_RATE + 1, { execution_mode: "continuous" }],
    ["tick_gas_limit", 100_001, { execution_mode: "continuous" }],
    ["session_gas_limit", 1_000_000_001, { execution_mode: "continuous" }],
    ["checkpoint_interval", 601, { execution_mode: "continuous" }],
    ["heap_size", 16 * 1024 * 1024 + 1, {}],
  ] as const;

  for (const [field, value, extra] of over) {
    it(`rejects ${field} above the maximum`, () => {
      const result = snapComputeSchema.safeParse({ bytecode, ...extra, [field]: value });
      expect(result.success).toBe(false);
    });
  }

  it("accepts values exactly at the maximum", () => {
    const env = snapComputeSchema.parse({
      bytecode,
      execution_mode: "continuous",
      gas_limit: 2_000_000,
      tick_rate: COMPUTE_MAX_TICK_RATE,
      tick_gas_limit: 100_000,
      session_gas_limit: 1_000_000_000,
      checkpoint_interval: 600,
      heap_size: 16 * 1024 * 1024,
    });
    expect(env.tick_rate).toBe(COMPUTE_MAX_TICK_RATE);
  });

  it("rejects unknown fields", () => {
    expect(snapComputeSchema.safeParse({ bytecode, nonsense: 1 }).success).toBe(false);
  });

  it("rejects an unknown execution mode", () => {
    expect(
      snapComputeSchema.safeParse({ bytecode, execution_mode: "realtime" }).success,
    ).toBe(false);
  });

  it("rejects an unknown capability", () => {
    expect(
      snapComputeSchema.safeParse({ bytecode, capabilities: ["root"] }).success,
    ).toBe(false);
  });

  it("accepts type-scoped link capabilities and rejects unscoped link", () => {
    expect(
      snapComputeSchema.safeParse({
        bytecode,
        capabilities: ["link:follow", "link:attest"],
      }).success,
    ).toBe(true);
    expect(
      snapComputeSchema.safeParse({ bytecode, capabilities: ["link"] }).success,
    ).toBe(false);
    expect(
      snapComputeSchema.safeParse({
        bytecode,
        capabilities: ["link:123456789"],
      }).success,
    ).toBe(false);
  });
});

describe("declared inputs (§2, §6.4)", () => {
  it("accepts buttons and axes with optional labels", () => {
    const env = snapComputeSchema.parse({
      bytecode,
      execution_mode: "continuous",
      inputs: [
        { name: "jump", kind: "button" },
        { name: "move_x", kind: "axis", label: "Move" },
      ],
    });
    expect(env.inputs).toHaveLength(2);
    expect(env.inputs![1]!.label).toBe("Move");
  });

  it("is optional — a simulation-driven snap declares none", () => {
    const env = snapComputeSchema.parse({ bytecode, execution_mode: "continuous" });
    expect(env.inputs).toBeUndefined();
  });

  it("rejects an unknown kind", () => {
    // `kind` decides both the control a client builds and the §6.4 encoding,
    // so it cannot be open-ended.
    expect(
      snapComputeSchema.safeParse({
        bytecode,
        inputs: [{ name: "jump", kind: "gesture" }],
      }).success,
    ).toBe(false);
  });

  it("rejects duplicate names", () => {
    // Two controls emitting the same event type would be indistinguishable to
    // the snap.
    const result = snapComputeSchema.safeParse({
      bytecode,
      inputs: [
        { name: "fire", kind: "button" },
        { name: "fire", kind: "axis" },
      ],
    });
    expect(result.success).toBe(false);
    // ZodError's issues are not enumerable, so read them rather than
    // stringifying the result.
    expect(
      result.success ? [] : result.error.issues.map((i) => i.message),
    ).toContain('Duplicate input name "fire"');
  });

  it("rejects an empty name", () => {
    expect(
      snapComputeSchema.safeParse({ bytecode, inputs: [{ name: "", kind: "button" }] })
        .success,
    ).toBe(false);
  });

  it("bounds the number of inputs", () => {
    const many = Array.from({ length: COMPUTE_MAX_INPUTS + 1 }, (_, i) => ({
      name: `k${i}`,
      kind: "button" as const,
    }));
    expect(snapComputeSchema.safeParse({ bytecode, inputs: many }).success).toBe(false);
  });

  it("rejects unknown fields on an input", () => {
    expect(
      snapComputeSchema.safeParse({
        bytecode,
        inputs: [{ name: "jump", kind: "button", icon: "arrow" }],
      }).success,
    ).toBe(false);
  });
});

describe("checkpoint frequency floor (§4.8, §12)", () => {
  it("rejects a checkpoint interval below the minimum", () => {
    // Declaring a one-tick interval would be a checkpoint per tick without
    // ever calling session.commit.
    expect(
      snapComputeSchema.safeParse({
        bytecode,
        execution_mode: "continuous",
        checkpoint_interval: 1,
      }).success,
    ).toBe(false);
    expect(
      snapComputeSchema.safeParse({
        bytecode,
        execution_mode: "continuous",
        checkpoint_interval: COMPUTE_MIN_CHECKPOINT_INTERVAL - 1,
      }).success,
    ).toBe(false);
  });

  it("accepts the minimum exactly", () => {
    const env = snapComputeSchema.parse({
      bytecode,
      execution_mode: "continuous",
      checkpoint_interval: COMPUTE_MIN_CHECKPOINT_INTERVAL,
    });
    expect(env.checkpoint_interval).toBe(COMPUTE_MIN_CHECKPOINT_INTERVAL);
  });
});
