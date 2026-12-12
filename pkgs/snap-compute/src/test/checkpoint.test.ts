import { describe, it, expect } from "vitest";
import { assemble } from "../assembler.js";
import { bytecodeHash, decodeBytecode } from "../bytecode.js";
import { SnapVM, type SessionConfig } from "../vm.js";
import { SessionStore, genesisSessionRoot } from "../session.js";
import { encodeButton, type SnapInputEvent } from "../input.js";
import {
  CheckpointAccumulator,
  CheckpointError,
  MAX_CHECKPOINT_INTERVAL,
  MAX_EMBEDDED_MESSAGES_PER_CHECKPOINT,
  MAX_STATE_WRITES_PER_CHECKPOINT,
  assertBaseBlockFresh,
  buildCheckpoint,
  sealCheckpoint,
  compareReplayOutputs,
  preflightCheckpoint,
  sessionRecordFor,
  verifyCapabilityCoverage,
  verifyCheckpointChain,
  type SealOptions,
} from "../checkpoint.js";
import { toHex } from "../crypto/sha256.js";
import {
  assertBundleShape,
  isContinuousBundle,
  snapI64,
  snapNull,
  snapString,
  type EmittedMessage,
  type SnapCapabilityApproval,
  type SnapExecutionBundle,
  type SnapValue,
} from "../types.js";

const APPROVAL: SnapCapabilityApproval = {
  snapCastHash: new Uint8Array(20).fill(3),
  fid: 1234n,
  capabilities: ["user_state", "shared_state", "cast"],
  signature: new Uint8Array(64),
};

const SESSION: SessionConfig = {
  sessionId: new Uint8Array(32).fill(7),
  snapCastHash: new Uint8Array(20).fill(3),
  fid: 1234n,
  checkpointNonce: new Uint8Array(32).fill(9),
  tickGasLimit: 20_000,
  sessionGasLimit: 100_000_000,
};

/** A continuous module that writes `score` (a state key) every tick. */
function scoringVM() {
  const source = `
    .mode continuous
    .tick_rate 60
    .const "tick"
    .const "score"

    .func tick 3 1
      push_str 1
      load 0
      syscall 0x0101
      pop
      ret
    .end
  `;
  const bytes = assemble(source);
  const mod = decodeBytecode(bytes);
  const vm = new SnapVM(mod, {
    gasLimit: 500_000,
    session: SESSION,
    syscallHandler: () => snapNull(),
  });
  return { vm, hash: bytecodeHash(bytes) };
}

function baseInputs(
  _vm: SnapVM,
  accumulator: CheckpointAccumulator,
  hash: Uint8Array,
): SealOptions {
  return {
    accumulator,
    snapCastHash: SESSION.snapCastHash,
    fid: SESSION.fid,
    sessionId: SESSION.sessionId,
    bytecodeHash: hash,
    tickRate: 60,
    baseBlock: 1000n,
    baseStateRoot: new Uint8Array(32).fill(1),
    timestamp: 12345,
    nonce: new Uint8Array(32).fill(2),
    approval: APPROVAL,
    embeddedMessages: [],
  };
}

describe("checkpoint accumulation (§6.5)", () => {
  it("collapses per-tick writes to one state write per key", async () => {
    const { vm, hash } = scoringVM();
    const acc = new CheckpointAccumulator(0, genesisSessionRoot(), 300);

    // 300 ticks each writing `score`.
    for (let t = 0; t < 300; t++) {
      const result = await vm.tick(t);
      expect(result.success, result.error).toBe(true);
      acc.recordTick([], result.emittedMessages);
    }

    const bundle = sealCheckpoint(vm, baseInputs(vm, acc, hash));
    // One overlay key, not 300 log entries — which is what makes the 32-write
    // limit reachable for a snap that updates a value every tick.
    expect(bundle.userStateWrites).toHaveLength(1);
    expect(bundle.userStateWrites[0]!.key).toBe("score");
    // The surviving value is the last tick's.
    expect(new TextDecoder().decode(bundle.userStateWrites[0]!.value)).toBe("299");
    expect(bundle.tickStart).toBe(0);
    expect(bundle.tickEnd).toBe(299);
  });

  it("refuses to exceed its interval", () => {
    const acc = new CheckpointAccumulator(0, genesisSessionRoot(), 2);
    acc.recordTick([], []);
    acc.recordTick([], []);
    expect(acc.full).toBe(true);
    expect(() => acc.recordTick([], [])).toThrow(/already spans its 2-tick interval/);
  });

  it("rejects an interval above the protocol maximum", () => {
    expect(
      () => new CheckpointAccumulator(0, genesisSessionRoot(), MAX_CHECKPOINT_INTERVAL + 1),
    ).toThrow(/outside 1\.\.600/);
  });

  it("bounds embedded messages per checkpoint", () => {
    const acc = new CheckpointAccumulator(0, genesisSessionRoot(), 600);
    const message: EmittedMessage = { type: "cast", args: [] };
    for (let i = 0; i < MAX_EMBEDDED_MESSAGES_PER_CHECKPOINT; i++) {
      acc.recordTick([], [message]);
    }
    expect(() => acc.recordTick([], [message])).toThrow(/embedded messages/);
  });

  it("canonicalizes the accumulated input trace", () => {
    const acc = new CheckpointAccumulator(0, genesisSessionRoot(), 600);
    acc.recordTick(
      [
        { tick: 0, type: "jump", value: encodeButton(true) },
        { tick: 0, type: "fire", value: encodeButton(true) },
      ],
      [],
    );
    expect(acc.inputTrace().map((e) => e.type)).toEqual(["fire", "jump"]);
  });

  it("refuses to seal a zero-tick checkpoint", () => {
    const { vm, hash } = scoringVM();
    const acc = new CheckpointAccumulator(0, genesisSessionRoot(), 300);
    expect(() => sealCheckpoint(vm, baseInputs(vm, acc, hash))).toThrow(/zero ticks/);
  });

  it("rejects a checkpoint carrying too many state writes", async () => {
    const source = `
      .mode continuous
      .tick_rate 60
      .const "tick"
      ${Array.from({ length: 40 }, (_, i) => `.const "k${i}"`).join("\n      ")}

      .func tick 3 0
        ${Array.from(
          { length: 40 },
          (_, i) => `push_str ${i + 1}\npush_i64 ${i}\nsyscall 0x0101\npop`,
        ).join("\n        ")}
        ret
      .end
    `;
    const bytes = assemble(source);
    const vm = new SnapVM(decodeBytecode(bytes), {
      gasLimit: 500_000,
      session: SESSION,
      syscallHandler: () => snapNull(),
    });
    const acc = new CheckpointAccumulator(0, genesisSessionRoot(), 300);
    const result = await vm.tick(0);
    expect(result.success, result.error).toBe(true);
    acc.recordTick([], []);

    expect(() => sealCheckpoint(vm, baseInputs(vm, acc, bytecodeHash(bytes)))).toThrow(
      new RegExp(`over the ${MAX_STATE_WRITES_PER_CHECKPOINT} maximum`),
    );
  });
});

describe("seal ordering (§6.5)", () => {
  it("leaves the VM at exactly the root it declared", async () => {
    const { vm, hash } = scoringVM();
    const acc = new CheckpointAccumulator(0, genesisSessionRoot(), 300);
    for (let t = 0; t < 3; t++) {
      await vm.tick(t);
      acc.recordTick([], []);
    }
    const bundle = sealCheckpoint(vm, baseInputs(vm, acc, hash));

    // The next segment's initial root is recomputed from live VM state, so
    // this equality is what makes the chain linkable at all.
    expect(toHex(vm.sessionRoot())).toBe(toHex(bundle.finalSessionRoot!));
    expect(vm.stateOverlay().user.size).toBe(0);
  });

  it("still carries the drained writes in the bundle", async () => {
    const { vm, hash } = scoringVM();
    const acc = new CheckpointAccumulator(0, genesisSessionRoot(), 300);
    await vm.tick(0);
    acc.recordTick([], []);
    const bundle = sealCheckpoint(vm, baseInputs(vm, acc, hash));

    // Clearing the overlay does not drop the writes; they travel in the bundle
    // and are compared against replay separately from the root.
    expect(bundle.userStateWrites).toHaveLength(1);
    expect(bundle.userStateWrites[0]!.key).toBe("score");
  });
});

describe("bundle shape (§6.6)", () => {
  it("accepts a well-formed continuous bundle", async () => {
    const { vm, hash } = scoringVM();
    const acc = new CheckpointAccumulator(0, genesisSessionRoot(), 300);
    await vm.tick(0);
    acc.recordTick([], []);
    const bundle = sealCheckpoint(vm, baseInputs(vm, acc, hash));
    expect(isContinuousBundle(bundle)).toBe(true);
    expect(() => assertBundleShape(bundle)).not.toThrow();
  });

  it("rejects a bundle mixing finite and continuous fields", async () => {
    const { vm, hash } = scoringVM();
    const acc = new CheckpointAccumulator(0, genesisSessionRoot(), 300);
    await vm.tick(0);
    acc.recordTick([], []);
    const bundle = sealCheckpoint(vm, baseInputs(vm, acc, hash));
    const mixed = { ...bundle, action: "post" as const };
    expect(() => assertBundleShape(mixed)).toThrow(/must not set "action"/);
  });

  it("rejects a finite bundle carrying continuous fields", () => {
    const finite: SnapExecutionBundle = {
      snapCastHash: SESSION.snapCastHash,
      fid: SESSION.fid,
      timestamp: 1,
      nonce: new Uint8Array(32),
      approval: APPROVAL,
      action: "post",
      inputs: new Map(),
      buttonIndex: 0,
      userStateWrites: [],
      sharedStateWrites: [],
      embeddedMessages: [],
      signer: new Uint8Array(32),
      signature: new Uint8Array(64),
      tickStart: 5,
    };
    expect(() => assertBundleShape(finite)).toThrow(/must not set "tickStart"/);
  });

  it("rejects a continuous bundle missing a required field", () => {
    const partial: SnapExecutionBundle = {
      snapCastHash: SESSION.snapCastHash,
      fid: SESSION.fid,
      timestamp: 1,
      nonce: new Uint8Array(32),
      approval: APPROVAL,
      userStateWrites: [],
      sharedStateWrites: [],
      embeddedMessages: [],
      signer: new Uint8Array(32),
      signature: new Uint8Array(64),
      sessionId: SESSION.sessionId,
    };
    expect(() => assertBundleShape(partial)).toThrow(/missing "tickStart"/);
  });

  it("requires an action on a finite bundle", () => {
    const noAction: SnapExecutionBundle = {
      snapCastHash: SESSION.snapCastHash,
      fid: SESSION.fid,
      timestamp: 1,
      nonce: new Uint8Array(32),
      approval: APPROVAL,
      userStateWrites: [],
      sharedStateWrites: [],
      embeddedMessages: [],
      signer: new Uint8Array(32),
      signature: new Uint8Array(64),
    };
    expect(() => assertBundleShape(noAction)).toThrow(/missing "action"/);
  });
});

describe("checkpoint chaining (§6.5)", () => {
  async function sealSegment(
    vm: SnapVM,
    hash: Uint8Array,
    tickStart: number,
    initialRoot: Uint8Array,
    ticks: number,
  ) {
    const acc = new CheckpointAccumulator(tickStart, initialRoot, 300);
    for (let i = 0; i < ticks; i++) {
      await vm.tick(tickStart + i);
      acc.recordTick([], []);
    }
    return sealCheckpoint(vm, baseInputs(vm, acc, hash));
  }

  it("accepts a first checkpoint starting at tick 0", async () => {
    const { vm, hash } = scoringVM();
    const bundle = await sealSegment(vm, hash, 0, genesisSessionRoot(), 3);
    expect(() => verifyCheckpointChain(bundle, null)).not.toThrow();
  });

  it("rejects a first checkpoint that does not start at tick 0", async () => {
    const { vm, hash } = scoringVM();
    const bundle = await sealSegment(vm, hash, 5, genesisSessionRoot(), 2);
    expect(() => verifyCheckpointChain(bundle, null)).toThrow(/must start at tick 0/);
  });

  it("links successive checkpoints", async () => {
    const { vm, hash } = scoringVM();
    const first = await sealSegment(vm, hash, 0, genesisSessionRoot(), 3);
    const record = sessionRecordFor(first);

    const second = await sealSegment(vm, hash, 3, first.finalSessionRoot!, 3);
    expect(() => verifyCheckpointChain(second, record)).not.toThrow();
    expect(second.tickStart).toBe(record.tickEnd + 1);
  });

  it("rejects a gap in the tick sequence", async () => {
    const { vm, hash } = scoringVM();
    const first = await sealSegment(vm, hash, 0, genesisSessionRoot(), 3);
    const record = sessionRecordFor(first);
    const skipped = await sealSegment(vm, hash, 10, first.finalSessionRoot!, 2);
    expect(() => verifyCheckpointChain(skipped, record)).toThrow(
      /starts at tick 10, expected 3/,
    );
  });

  it("rejects a broken session root link", async () => {
    const { vm, hash } = scoringVM();
    const first = await sealSegment(vm, hash, 0, genesisSessionRoot(), 3);
    const record = sessionRecordFor(first);
    const second = await sealSegment(vm, hash, 3, new Uint8Array(32).fill(0xaa), 3);
    expect(() => verifyCheckpointChain(second, record)).toThrow(
      /does not match the predecessor's final_session_root/,
    );
  });

  it("refuses a bytecode change mid-chain", async () => {
    const { vm, hash } = scoringVM();
    const first = await sealSegment(vm, hash, 0, genesisSessionRoot(), 3);
    const record = sessionRecordFor(first);
    const second = await sealSegment(vm, new Uint8Array(32).fill(0xbb), 3, first.finalSessionRoot!, 3);
    expect(() => verifyCheckpointChain(second, record)).toThrow(
      /may not change bytecode_hash mid-chain/,
    );
  });

  it("refuses a tick rate change mid-chain", async () => {
    const { vm, hash } = scoringVM();
    const first = await sealSegment(vm, hash, 0, genesisSessionRoot(), 3);
    const record = sessionRecordFor(first);
    const second = await sealSegment(vm, hash, 3, first.finalSessionRoot!, 3);
    expect(() => verifyCheckpointChain({ ...second, tickRate: 30 }, record)).toThrow(
      /may not change tick_rate mid-chain/,
    );
  });

  it("rejects a segment longer than the maximum interval", async () => {
    const { vm, hash } = scoringVM();
    const bundle = await sealSegment(vm, hash, 0, genesisSessionRoot(), 2);
    expect(() =>
      verifyCheckpointChain({ ...bundle, tickEnd: MAX_CHECKPOINT_INTERVAL + 1 }, null),
    ).toThrow(/over the 600 maximum/);
  });
});

describe("base block staleness (§6.5)", () => {
  const bundle = { baseBlock: 1000n } as SnapExecutionBundle;

  it("accepts a base block inside the window", () => {
    expect(() => assertBaseBlockFresh(bundle, 1100n)).not.toThrow();
    expect(() => assertBaseBlockFresh(bundle, 1256n)).not.toThrow();
  });

  it("rejects a base block past the window", () => {
    expect(() => assertBaseBlockFresh(bundle, 1257n)).toThrow(/is stale/);
  });

  it("rejects a base block ahead of the chain", () => {
    expect(() => assertBaseBlockFresh(bundle, 999n)).toThrow(/ahead of the current block/);
  });
});

describe("capability coverage (§6.6)", () => {
  const base: SnapExecutionBundle = {
    snapCastHash: SESSION.snapCastHash,
    fid: SESSION.fid,
    timestamp: 1,
    nonce: new Uint8Array(32),
    approval: { ...APPROVAL, capabilities: [] },
    action: "post",
    userStateWrites: [],
    sharedStateWrites: [],
    embeddedMessages: [],
    signer: new Uint8Array(32),
    signature: new Uint8Array(64),
  };

  it("rejects a user state write without the capability", () => {
    const bundle = { ...base, userStateWrites: [{ key: "k", value: new Uint8Array() }] };
    expect(() => verifyCapabilityCoverage(bundle, [])).toThrow(/without the user_state/);
  });

  it("rejects a shared state write without the capability", () => {
    const bundle = { ...base, sharedStateWrites: [{ key: "k", value: new Uint8Array() }] };
    expect(() => verifyCapabilityCoverage(bundle, [])).toThrow(/without the shared_state/);
  });

  it("maps each message type to its capability", () => {
    const cases: Array<[EmittedMessage, string]> = [
      [{ type: "cast", args: [] }, "cast"],
      [{ type: "react", args: [] }, "react"],
      [{ type: "unreact", args: [] }, "react"],
      [{ type: "user_data", args: [] }, "user_data"],
      [
        { type: "link", args: [snapI64(42n), snapString("attest")] },
        "link:attest",
      ],
      [
        { type: "unlink", args: [snapI64(42n), snapString("follow")] },
        "link:follow",
      ],
    ];
    for (const [message, capability] of cases) {
      expect(() => verifyCapabilityCoverage(base, [message])).toThrow(
        new RegExp(`without the ${capability} capability`),
      );
    }
  });

  it("accepts outputs the approval covers", () => {
    const bundle = {
      ...base,
      approval: APPROVAL,
      userStateWrites: [{ key: "k", value: new Uint8Array() }],
      sharedStateWrites: [{ key: "s", value: new Uint8Array() }],
    };
    expect(() =>
      verifyCapabilityCoverage(bundle, [{ type: "cast", args: [] }]),
    ).not.toThrow();
  });
});

describe("preflight (§6.5 steps 3-7)", () => {
  async function firstCheckpoint() {
    const { vm, hash } = scoringVM();
    const acc = new CheckpointAccumulator(0, genesisSessionRoot(), 300);
    for (let t = 0; t < 3; t++) {
      await vm.tick(t);
      acc.recordTick([{ tick: t, type: "fire", value: encodeButton(true) }], []);
    }
    return sealCheckpoint(vm, baseInputs(vm, acc, hash));
  }

  it("passes a well-formed bundle", async () => {
    const bundle = await firstCheckpoint();
    expect(() =>
      preflightCheckpoint(bundle, { predecessor: null, currentBlock: 1000n }),
    ).not.toThrow();
  });

  it("rejects a reused nonce", async () => {
    const bundle = await firstCheckpoint();
    const seen = new Set([toHex(bundle.nonce)]);
    expect(() =>
      preflightCheckpoint(bundle, {
        predecessor: null,
        currentBlock: 1000n,
        seenNonces: seen,
      }),
    ).toThrow(/Nonce has already been used/);
  });

  it("rejects a non-canonical input trace", async () => {
    const bundle = await firstCheckpoint();
    const shuffled = {
      ...bundle,
      inputEvents: [...bundle.inputEvents!].reverse(),
    };
    expect(() =>
      preflightCheckpoint(shuffled, { predecessor: null, currentBlock: 1000n }),
    ).toThrow(/not in canonical order/);
  });

  it("rejects an input event outside the segment", async () => {
    const bundle = await firstCheckpoint();
    const strayed = {
      ...bundle,
      inputEvents: [
        ...bundle.inputEvents!,
        { tick: 99, type: "fire", value: encodeButton(true) },
      ],
    };
    expect(() =>
      preflightCheckpoint(strayed, { predecessor: null, currentBlock: 1000n }),
    ).toThrow(/falls outside the segment 0\.\.2/);
  });

  it("rejects a stale base block before spending anything on replay", async () => {
    const bundle = await firstCheckpoint();
    expect(() =>
      preflightCheckpoint(bundle, { predecessor: null, currentBlock: 99_999n }),
    ).toThrow(/is stale/);
  });
});

describe("replay comparison (§6.5 steps 10-11)", () => {
  /**
   * The full loop a node performs: replay the segment independently, then
   * compare against what the bundle claimed.
   */
  async function replaySegment(bundle: SnapExecutionBundle) {
    const { vm } = scoringVM();
    for (let t = bundle.tickStart!; t <= bundle.tickEnd!; t++) {
      await vm.tick(t);
    }
    // Mirror the seal ordering: read the overlay, clear it, then take the
    // root. A node that computed the root with a populated overlay would
    // disagree with every honest client.
    const overlay = {
      user: new Map(vm.stateOverlay().user),
      shared: new Map(vm.stateOverlay().shared),
    };
    vm.clearOverlay();
    const encoder = new TextEncoder();
    return {
      finalSessionRoot: vm.sessionRoot(),
      userStateWrites: Array.from(overlay.user.entries())
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([key, value]) => ({
          key,
          value: encoder.encode(JSON.stringify(Number((value as { value: bigint }).value))),
        })),
      sharedStateWrites: [],
      embeddedMessages: [],
    };
  }

  async function sealed(ticks = 5) {
    const { vm, hash } = scoringVM();
    const acc = new CheckpointAccumulator(0, genesisSessionRoot(), 300);
    for (let t = 0; t < ticks; t++) {
      await vm.tick(t);
      acc.recordTick([], []);
    }
    return sealCheckpoint(vm, baseInputs(vm, acc, hash));
  }

  it("accepts a bundle whose outputs match an independent replay", async () => {
    const bundle = await sealed();
    const replay = await replaySegment(bundle);
    expect(() => compareReplayOutputs(bundle, replay)).not.toThrow();
  });

  it("rejects a forged final session root", async () => {
    const bundle = await sealed();
    const replay = await replaySegment(bundle);
    const forged = { ...bundle, finalSessionRoot: new Uint8Array(32).fill(0xff) };
    expect(() => compareReplayOutputs(forged, replay)).toThrow(
      /final_session_root does not match/,
    );
  });

  it("rejects a state write replay did not produce", async () => {
    const bundle = await sealed();
    const replay = await replaySegment(bundle);
    const forged = {
      ...bundle,
      userStateWrites: [
        ...bundle.userStateWrites,
        { key: "injected", value: new TextEncoder().encode("999") },
      ],
    };
    expect(() => compareReplayOutputs(forged, replay)).toThrow(
      /declares 2 user state writes, replay produced 1/,
    );
  });

  it("rejects a tampered state write value", async () => {
    const bundle = await sealed();
    const replay = await replaySegment(bundle);
    const forged = {
      ...bundle,
      userStateWrites: [
        { key: "score", value: new TextEncoder().encode("999999") },
      ],
    };
    expect(() => compareReplayOutputs(forged, replay)).toThrow(
      /value does not match replay/,
    );
  });

  it("rejects an injected embedded message", async () => {
    const bundle = await sealed();
    const replay = await replaySegment(bundle);
    const forged = { ...bundle, embeddedMessages: [new Uint8Array([1, 2, 3])] };
    expect(() => compareReplayOutputs(forged, replay)).toThrow(
      /declares 1 embedded messages, replay produced 0/,
    );
  });
});

describe("session record", () => {
  it("captures what the next checkpoint must chain to", async () => {
    const { vm, hash } = scoringVM();
    const acc = new CheckpointAccumulator(0, genesisSessionRoot(), 300);
    await vm.tick(0);
    acc.recordTick([], []);
    const bundle = sealCheckpoint(vm, baseInputs(vm, acc, hash));
    const record = sessionRecordFor(bundle);
    expect(record.tickEnd).toBe(0);
    expect(toHex(record.finalSessionRoot)).toBe(toHex(bundle.finalSessionRoot!));
    expect(toHex(record.bytecodeHash)).toBe(toHex(hash));
    expect(record.tickRate).toBe(60);
  });
});

describe("end-to-end: chained session with restore", () => {
  it("runs two checkpoints, stores each by root, and resumes from the second", async () => {
    const { vm, hash } = scoringVM();
    const store = new SessionStore();

    // Checkpoint 1: ticks 0-4, starting from genesis.
    const acc1 = new CheckpointAccumulator(0, genesisSessionRoot(), 300);
    for (let t = 0; t < 5; t++) {
      await vm.tick(t);
      acc1.recordTick([], []);
    }
    const cp1 = sealCheckpoint(vm, baseInputs(vm, acc1, hash));
    store.put(cp1.finalSessionRoot!, vm.snapshot(hash));
    verifyCheckpointChain(cp1, null);
    const record1 = sessionRecordFor(cp1);


    // Checkpoint 2: ticks 5-9, chaining to checkpoint 1.
    const acc2 = new CheckpointAccumulator(5, cp1.finalSessionRoot!, 300);
    for (let t = 5; t < 10; t++) {
      await vm.tick(t);
      acc2.recordTick([], []);
    }
    const cp2 = sealCheckpoint(vm, baseInputs(vm, acc2, hash));
    verifyCheckpointChain(cp2, record1);
    store.put(cp2.finalSessionRoot!, vm.snapshot(hash));

    expect(cp2.tickStart).toBe(5);
    expect(cp2.tickEnd).toBe(9);
    expect(new TextDecoder().decode(cp2.userStateWrites[0]!.value)).toBe("9");

    // A client whose local session was lost restores from the latest accepted
    // checkpoint by looking its root up, then continues the chain.
    const revived = scoringVM();
    revived.vm.restore(store.get(cp2.finalSessionRoot!)!);
    expect(toHex(revived.vm.sessionRoot())).toBe(toHex(cp2.finalSessionRoot!));

    const acc3 = new CheckpointAccumulator(10, cp2.finalSessionRoot!, 300);
    for (let t = 10; t < 12; t++) {
      await revived.vm.tick(t);
      acc3.recordTick([], []);
    }
    const cp3 = sealCheckpoint(revived.vm, baseInputs(revived.vm, acc3, hash));
    // The restored session produces a checkpoint that chains cleanly.
    expect(() => verifyCheckpointChain(cp3, sessionRecordFor(cp2))).not.toThrow();
  });
});
