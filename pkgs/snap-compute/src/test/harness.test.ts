import { describe, it, expect } from "vitest";
import { compile } from "../compiler/index.js";
import { bytecodeHash, decodeBytecode } from "../bytecode.js";
import { SnapVM } from "../vm.js";
import { ContinuousSnapHarness, HarnessError, type HarnessClock } from "../harness.js";
import { encodeButton } from "../input.js";
import { genesisSessionRoot } from "../session.js";
import { sessionRecordFor, verifyCheckpointChain } from "../checkpoint.js";
import { toHex } from "../crypto/sha256.js";
import {
  snapNull,
  type SnapCapability,
  type SnapExecutionBundle,
} from "../types.js";

/** A deterministic clock, so tests never depend on wall time or randomness. */
function fakeClock(): HarnessClock {
  let counter = 0;
  return {
    randomBytes: (length) => {
      counter += 1;
      return new Uint8Array(length).fill(counter & 0xff);
    },
    now: () => 1_700_000_000,
  };
}

const IDENTITY = {
  snapCastHash: new Uint8Array(20).fill(3),
  fid: 1234n,
  sessionId: new Uint8Array(32).fill(7),
  bytecodeHash: new Uint8Array(32),
  approval: {
    snapCastHash: new Uint8Array(20).fill(3),
    fid: 1234n,
    capabilities: ["user_state", "shared_state"] as SnapCapability[],
    signature: new Uint8Array(64),
  },
};

const COUNTER_SNAP = `
  session var count = 0

  export fn init() {
    @ui_scene({ "root": "world", "elements": { "world": { "props": {} } } })
  }

  export fn tick(tick: i64, dt: f64, inputs: array) {
    count = count + 1
    @state_set("count", count)
    @ui_update("world", { "count": count })
  }
`;

function harnessFor(
  source = COUNTER_SNAP,
  opts: {
    checkpointInterval?: number;
    tickRate?: number;
    maxTicksPerAdvance?: number;
    minCheckpointInterval?: number;
  } = {},
) {
  const bytes = compile(source);
  const mod = decodeBytecode(bytes);
  const checkpoints: SnapExecutionBundle[] = [];
  const errors: Error[] = [];

  const vm = new SnapVM(mod, {
    gasLimit: 500_000,
    session: {
      sessionId: IDENTITY.sessionId,
      snapCastHash: IDENTITY.snapCastHash,
      fid: IDENTITY.fid,
      checkpointNonce: new Uint8Array(32),
      tickGasLimit: 100_000,
      sessionGasLimit: 100_000_000,
    },
    syscallHandler: () => snapNull(),
  });

  const harness = new ContinuousSnapHarness({
    vm,
    identity: { ...IDENTITY, bytecodeHash: bytecodeHash(bytes) },
    clock: fakeClock(),
    baseState: { baseBlock: 1000n, baseStateRoot: new Uint8Array(32).fill(1) },
    tickRate: opts.tickRate ?? 60,
    checkpointInterval: opts.checkpointInterval ?? 10,
    maxTicksPerAdvance: opts.maxTicksPerAdvance,
    minCheckpointInterval: opts.minCheckpointInterval,
    onCheckpoint: (bundle) => {
      checkpoints.push(bundle);
    },
    onError: (error) => {
      errors.push(error);
    },
  });

  return { harness, vm, checkpoints, errors };
}

describe("fixed timestep loop (§6.3)", () => {
  it("runs whole ticks and keeps the remainder", async () => {
    // 64 Hz rather than 60 so dt is exactly representable, and the assertion
    // tests the accumulator rather than the binary expansion of 1/60.
    const { harness } = harnessFor(COUNTER_SNAP, { tickRate: 64 });
    await harness.start();

    await harness.advance(2.5 / 64);
    expect(harness.tick).toBe(2);

    // The leftover half-tick carries forward rather than being discarded, so
    // pacing error does not compound across frames.
    await harness.advance(0.5 / 64);
    expect(harness.tick).toBe(3);
  });

  it("runs nothing for less than one tick of elapsed time", async () => {
    const { harness } = harnessFor();
    await harness.start();
    await harness.advance(0.001);
    expect(harness.tick).toBe(0);
  });

  it("derives dt from the tick rate, not from elapsed time", async () => {
    const { harness } = harnessFor(COUNTER_SNAP, { tickRate: 30 });
    expect(harness.fixedDt).toBe(1 / 30);
    await harness.start();
    // A frame twice as long as the timestep still advances by exactly two ticks.
    await harness.advance(2 / 30);
    expect(harness.tick).toBe(2);
  });

  it("caps catch-up after a long stall", async () => {
    const { harness } = harnessFor(COUNTER_SNAP, { maxTicksPerAdvance: 5 });
    await harness.start();
    // Thirty seconds of missed time would be 1800 ticks; the cap drops it.
    await harness.advance(30);
    expect(harness.tick).toBe(5);
  });

  it("ignores nonsensical elapsed times", async () => {
    const { harness } = harnessFor();
    await harness.start();
    await harness.advance(-1);
    await harness.advance(Number.NaN);
    expect(harness.tick).toBe(0);
  });
});

describe("session lifecycle (§6.2)", () => {
  it("runs init on start and establishes the scene", async () => {
    const { harness } = harnessFor();
    await harness.start();
    expect(harness.state).toBe("running");
    expect(harness.scene.root).toBe("world");
  });

  it("refuses to start twice", async () => {
    const { harness } = harnessFor();
    await harness.start();
    await expect(harness.start()).rejects.toThrow(HarnessError);
  });

  it("suspends and resumes without losing the continuation", async () => {
    const { harness } = harnessFor();
    await harness.start();
    await harness.advance(3 / 60);
    const at = harness.tick;

    harness.suspend();
    expect(harness.state).toBe("suspended");
    // Time passing while backgrounded is not simulation time.
    await harness.advance(10);
    expect(harness.tick).toBe(at);

    harness.resume();
    await harness.advance(1 / 60);
    expect(harness.tick).toBe(at + 1);
  });

  it("ends on session.end and seals a final checkpoint", async () => {
    const { harness, checkpoints } = harnessFor(`
      session var count = 0
      export fn init() {}
      export fn tick(tick: i64, dt: f64, inputs: array) {
        count = count + 1
        if count == 3 {
          @session_end("done")
        }
      }
    `);
    await harness.start();
    await harness.advance(10 / 60);

    expect(harness.state).toBe("ended");
    expect(harness.reason).toBe("done");
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]!.tickEnd).toBe(2);
  });

  it("stops advancing once ended", async () => {
    const { harness } = harnessFor();
    await harness.start();
    await harness.advance(3 / 60);
    await harness.end("bye");
    const at = harness.tick;
    await harness.advance(10 / 60);
    expect(harness.tick).toBe(at);
  });
});

describe("checkpoints", () => {
  it("seals on the configured interval", async () => {
    const { harness, checkpoints } = harnessFor(COUNTER_SNAP, {
      checkpointInterval: 5,
    });
    await harness.start();
    // One tick past 2 intervals: a full segment seals at the start of the next
    // tick, not at the end of the tick that filled it.
    await harness.advance(12 / 60);

    expect(checkpoints).toHaveLength(2);
    expect(checkpoints[0]!.tickStart).toBe(0);
    expect(checkpoints[0]!.tickEnd).toBe(4);
    expect(checkpoints[1]!.tickStart).toBe(5);
    expect(checkpoints[1]!.tickEnd).toBe(9);
  });

  it("chains each checkpoint to its predecessor", async () => {
    const { harness, checkpoints } = harnessFor(COUNTER_SNAP, {
      checkpointInterval: 4,
    });
    await harness.start();
    await harness.advance(13 / 60);

    expect(checkpoints.length).toBeGreaterThanOrEqual(3);
    expect(() => verifyCheckpointChain(checkpoints[0]!, null)).not.toThrow();
    for (let i = 1; i < checkpoints.length; i++) {
      expect(() =>
        verifyCheckpointChain(checkpoints[i]!, sessionRecordFor(checkpoints[i - 1]!)),
      ).not.toThrow();
    }
  });

  it("leaves the VM at exactly the root it just committed to", async () => {
    // This is what makes chaining work at all: the next segment's initial root
    // is recomputed from live VM state, so sealing must leave the VM matching
    // the root it declared. Checked right after `end()` seals, since a
    // deferred interval seal is immediately followed by a tick that moves the
    // VM past that root.
    const { harness, vm, checkpoints } = harnessFor(COUNTER_SNAP, {
      checkpointInterval: 300,
    });
    await harness.start();
    await harness.advance(4 / 60);
    await harness.end("stopped");

    expect(checkpoints).toHaveLength(1);
    expect(toHex(vm.sessionRoot())).toBe(toHex(checkpoints[0]!.finalSessionRoot!));
  });

  it("links a deferred seal to the segment that follows it", async () => {
    const { harness, checkpoints } = harnessFor(COUNTER_SNAP, {
      checkpointInterval: 3,
    });
    await harness.start();
    await harness.advance(7 / 60);

    expect(checkpoints.length).toBeGreaterThanOrEqual(2);
    expect(toHex(checkpoints[1]!.initialSessionRoot!)).toBe(
      toHex(checkpoints[0]!.finalSessionRoot!),
    );
  });

  it("starts the first checkpoint from the genesis root", async () => {
    const { harness, checkpoints } = harnessFor(COUNTER_SNAP, {
      checkpointInterval: 2,
    });
    await harness.start();
    await harness.advance(3 / 60);
    expect(toHex(checkpoints[0]!.initialSessionRoot!)).toBe(
      toHex(genesisSessionRoot()),
    );
  });

  it("honors session.commit before the interval elapses", async () => {
    const { harness, checkpoints } = harnessFor(
      `
      session var count = 0
      export fn init() {}
      export fn tick(tick: i64, dt: f64, inputs: array) {
        count = count + 1
        if count == 2 {
          @session_commit("level_complete")
        }
      }
      `,
      { checkpointInterval: 100, minCheckpointInterval: 3 },
    );
    await harness.start();
    await harness.advance(5 / 60);

    // The interval is 100 ticks. The commit at tick 1 could not close a
    // checkpoint spanning fewer than the 3-tick minimum, so it was held and
    // honored at the first tick that allowed it.
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]!.tickEnd).toBe(2);
  });

  it("collapses repeated writes to one per key", async () => {
    const { harness, checkpoints } = harnessFor(COUNTER_SNAP, {
      checkpointInterval: 10,
    });
    await harness.start();
    await harness.advance(11 / 60);

    // Ten ticks each wrote `count`; the overlay carries one entry.
    expect(checkpoints[0]!.userStateWrites).toHaveLength(1);
    expect(new TextDecoder().decode(checkpoints[0]!.userStateWrites[0]!.value)).toBe("10");
  });

  it("rotates the checkpoint nonce so seeds differ per segment", async () => {
    const { harness, checkpoints } = harnessFor(COUNTER_SNAP, {
      checkpointInterval: 2,
    });
    await harness.start();
    await harness.advance(5 / 60);
    expect(toHex(checkpoints[0]!.nonce)).not.toBe(toHex(checkpoints[1]!.nonce));
  });

  it("stores each checkpoint's snapshot by root", async () => {
    const { harness, checkpoints } = harnessFor(COUNTER_SNAP, {
      checkpointInterval: 3,
    });
    await harness.start();
    await harness.advance(4 / 60);
    expect(harness.store.has(checkpoints[0]!.finalSessionRoot!)).toBe(true);
  });

  it("rejects an out-of-range checkpoint interval", () => {
    expect(() => harnessFor(COUNTER_SNAP, { checkpointInterval: 601 })).toThrow(
      HarnessError,
    );
  });
});

describe("input handling (§6.4)", () => {
  it("delivers queued events to the next tick", async () => {
    const { harness } = harnessFor(`
      session var seen = 0
      export fn init() {}
      export fn tick(tick: i64, dt: f64, inputs: array) {
        seen = seen + @array_len(inputs)
        @state_set("seen", seen)
      }
    `);
    await harness.start();
    harness.queueInput("jump", encodeButton(true));
    harness.queueInput("fire", encodeButton(true));
    await harness.advance(1 / 60);

    expect(harness.tick).toBe(1);
    // Both events landed on tick 0 and the queue drained.
    await harness.advance(1 / 60);
    expect(harness.tick).toBe(2);
  });

  it("records inputs into the checkpoint trace in canonical order", async () => {
    const { harness, checkpoints } = harnessFor(COUNTER_SNAP, {
      checkpointInterval: 2,
    });
    await harness.start();
    harness.queueInput("jump", encodeButton(true));
    harness.queueInput("fire", encodeButton(true));
    await harness.advance(3 / 60);

    const trace = checkpoints[0]!.inputEvents!;
    expect(trace.map((e) => e.type)).toEqual(["fire", "jump"]);
    expect(trace.every((e) => e.tick === 0)).toBe(true);
  });

  it("drops queued input while suspended", async () => {
    const { harness, checkpoints } = harnessFor(COUNTER_SNAP, {
      checkpointInterval: 2,
    });
    await harness.start();
    harness.queueInput("jump", encodeButton(true));
    harness.suspend();
    harness.resume();
    await harness.advance(3 / 60);
    expect(checkpoints[0]!.inputEvents).toHaveLength(0);
  });
});

describe("scene integration (§4.3)", () => {
  it("folds tick deltas into the retained scene", async () => {
    const { harness } = harnessFor();
    await harness.start();
    await harness.advance(3 / 60);
    expect(harness.scene.get("world")!.props).toEqual({ count: 3 });
  });

  it("reports a malformed delta without ending the session", async () => {
    const { harness, errors } = harnessFor(`
      export fn init() {
        @ui_scene({ "root": "world", "elements": { "world": { "props": {} } } })
      }
      export fn tick(tick: i64, dt: f64, inputs: array) {
        @ui_update("ghost", { "x": 1 })
      }
    `);
    await harness.start();
    await harness.advance(1 / 60);

    expect(errors.some((e) => /does not exist/.test(e.message))).toBe(true);
    // Simulation is unaffected: rendering is outside the verified surface.
    expect(harness.state).toBe("running");
    expect(harness.tick).toBe(1);
  });
});

describe("trap handling (§6.8)", () => {
  it("ends the session and discards the trapping segment", async () => {
    const { harness, checkpoints, errors } = harnessFor(
      `
      session var count = 0
      export fn init() {}
      export fn tick(tick: i64, dt: f64, inputs: array) {
        count = count + 1
        if count == 6 {
          let boom = 1 / 0
        }
      }
      `,
      { checkpointInterval: 3 },
    );
    await harness.start();
    await harness.advance(10 / 60);

    expect(harness.state).toBe("ended");
    expect(errors.some((e) => /Division by zero/.test(e.message))).toBe(true);

    // The checkpoint covering ticks 0-2 was accepted before the trap; the
    // partial segment containing the trap produced nothing.
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]!.tickEnd).toBe(2);
  });
});

describe("base state (§6.5)", () => {
  it("carries the declared protocol snapshot into each checkpoint", async () => {
    const { harness, checkpoints } = harnessFor(COUNTER_SNAP, {
      checkpointInterval: 2,
    });
    await harness.start();
    await harness.advance(3 / 60);
    expect(checkpoints[0]!.baseBlock).toBe(1000n);

    // A client refreshes the snapshot between segments as the chain advances.
    harness.setBaseState({
      baseBlock: 1100n,
      baseStateRoot: new Uint8Array(32).fill(2),
    });
    await harness.advance(3 / 60);
    expect(checkpoints[1]!.baseBlock).toBe(1100n);
  });
});

describe("end to end", () => {
  it("simulates the platformer and produces a verifiable chain", async () => {
    const { harness, checkpoints } = harnessFor(
      `
      struct Player { f32 x  f32 y  f32 vy }

      session var player: Player = heap Player

      export fn init() {
        player.x = 32.0
        player.y = 0.0
        player.vy = 0.0
        @ui_scene({ "root": "world", "elements": {
          "world": { "props": {} }
        }})
      }

      export fn tick(tick: i64, dt: f64, inputs: array) {
        player.vy = player.vy + 9.8 * dt
        player.y = player.y + player.vy * dt
        @ui_update("world", { "y": player.y })
      }
      `,
      { checkpointInterval: 30 },
    );

    await harness.start();
    // Two seconds of gameplay at 60 Hz.
    for (let frame = 0; frame < 121; frame++) {
      await harness.advance(1 / 60);
    }

    expect(harness.state).toBe("running");
    expect(harness.tick).toBe(121);
    expect(checkpoints).toHaveLength(4);

    // Every checkpoint chains, and none of the 120 ticks reached the network
    // individually — the node sees four segments.
    expect(() => verifyCheckpointChain(checkpoints[0]!, null)).not.toThrow();
    for (let i = 1; i < checkpoints.length; i++) {
      expect(() =>
        verifyCheckpointChain(checkpoints[i]!, sessionRecordFor(checkpoints[i - 1]!)),
      ).not.toThrow();
    }

    // Simulation state stayed in the heap; nothing touched protocol state.
    expect(checkpoints.every((c) => c.userStateWrites.length === 0)).toBe(true);
    expect(harness.scene.get("world")!.props.y).toBeGreaterThan(0);
  });
});

describe("commit frequency", () => {
  it("bounds a snap that commits every tick to the minimum interval", async () => {
    // A commit condition that is always true — the shape of a monotone counter
    // compared against its own previous value — would otherwise force a
    // checkpoint every tick and hand the network sixty verifications a second.
    const { harness, checkpoints } = harnessFor(
      `
      session var n = 0
      session var best = 0
      export fn init() {}
      export fn tick(tick: i64, dt: f64, inputs: array) {
        n = n + 1
        if n > best {
          best = n
          @session_commit("new_best")
        }
      }
      `,
      { checkpointInterval: 300 },
    );
    await harness.start();
    await harness.advance(60 / 60);

    // Roughly one per 30 ticks rather than one per tick, and every segment
    // spans at least the minimum.
    expect(harness.tick).toBeGreaterThan(50);
    expect(checkpoints.length).toBeLessThanOrEqual(2);
    expect(
      checkpoints.every((c) => c.tickEnd! - c.tickStart! + 1 >= 30),
    ).toBe(true);
  });

  it("honors a held commit rather than dropping it", async () => {
    const { harness, checkpoints } = harnessFor(
      `
      session var n = 0
      export fn init() {}
      export fn tick(tick: i64, dt: f64, inputs: array) {
        n = n + 1
        if n == 1 { @session_commit("early") }
      }
      `,
      { checkpointInterval: 600, minCheckpointInterval: 10 },
    );
    await harness.start();
    await harness.advance(20 / 60);

    // One commit, at tick 0, far below both the interval and the minimum. It
    // is delayed to the first permitted tick, not discarded — the snap's
    // boundary survives.
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]!.tickEnd).toBe(9);
  });

  it("runs shutdown before the final seal so its writes are carried (§5.5)", async () => {
    const { harness, checkpoints } = harnessFor(
      `
      session var total = 0
      export fn init() {}
      export fn tick(tick: i64, dt: f64, inputs: array) { total = total + 1 }
      export fn shutdown(reason: string) { @state_set("total", total) }
      `,
      { checkpointInterval: 5 },
    );
    await harness.start();
    // End exactly on an interval boundary — the case that used to strand the
    // write, because the segment had already been sealed.
    await harness.advance(5 / 60);
    await harness.end("stopped");

    const last = checkpoints[checkpoints.length - 1]!;
    expect(last.userStateWrites.map((w) => w.key)).toContain("total");
    expect(new TextDecoder().decode(last.userStateWrites[0]!.value)).toBe("5");
  });

  it("reports shutdown writes it cannot checkpoint", async () => {
    const { harness, errors } = harnessFor(
      `
      session var n = 0
      export fn init() {}
      export fn tick(tick: i64, dt: f64, inputs: array) {
        n = n + 1
        @session_commit("every_tick")
      }
      export fn shutdown(reason: string) { @state_set("n", n) }
      `,
      { checkpointInterval: 300, minCheckpointInterval: 3 },
    );
    await harness.start();
    // Exactly enough ticks for a held commit to seal on the last one, leaving
    // no open segment for shutdown's write.
    await harness.advance(3 / 60);
    await harness.end("stopped");

    expect(errors.some((e) => /could not be checkpointed/.test(e.message))).toBe(true);
  });
});
