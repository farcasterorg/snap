import { describe, it, expect } from "vitest";
import { assemble } from "../assembler.js";
import { bytecodeHash, decodeBytecode } from "../bytecode.js";
import { SnapVM, type SessionConfig } from "../vm.js";
import {
  SessionStore,
  emptyOverlay,
  genesisSessionRoot,
  serializeStateOverlay,
  sessionRoot,
} from "../session.js";
import {
  AXIS_SCALE,
  canonicalizeInputTrace,
  compareInputEvents,
  decodeAxis,
  encodeAxis,
  encodeButton,
  isCanonicalInputTrace,
  MAX_INPUT_EVENTS_PER_TICK,
  type SnapInputEvent,
} from "../input.js";
import { toHex } from "../crypto/sha256.js";
import { HEAP_TYPE } from "../heap.js";
import { snapI64, snapNull, snapString, type SnapValue } from "../types.js";

const SESSION: SessionConfig = {
  sessionId: new Uint8Array(32).fill(7),
  snapCastHash: new Uint8Array(20).fill(3),
  fid: 1234n,
  checkpointNonce: new Uint8Array(32).fill(9),
  tickGasLimit: 20_000,
  sessionGasLimit: 100_000_000,
};

function continuousVM(
  body: string,
  opts: { heapSize?: number; session?: Partial<SessionConfig>; init?: string } = {},
) {
  const source = `
    .mode continuous
    .tick_rate 60
    ${opts.heapSize ? `.heap_size ${opts.heapSize}` : ""}
    .const "tick"
    .const "init"
    .const "domain"

    .func init 0 1
      ${opts.init ?? "nop"}
      ret
    .end

    .func tick 3 2
      ${body}
      ret
    .end
  `;
  const bytes = assemble(source);
  const mod = decodeBytecode(bytes);
  const captured: SnapValue[] = [];
  const vm = new SnapVM(mod, {
    gasLimit: 500_000,
    session: { ...SESSION, ...opts.session },
    syscallHandler: (_i, args) => {
      captured.push(args[0] ?? snapNull());
      return snapNull();
    },
  });
  return { vm, captured, bytes, hash: bytecodeHash(bytes) };
}

describe("yield and resume (§6.2)", () => {
  it("suspends at yield and resumes at the next instruction", async () => {
    // Report 1, yield, then report 2 on resume.
    const { vm, captured } = continuousVM(`
      push_i64 1
      syscall 0x0201
      yield
      push_i64 2
      syscall 0x0201
    `);

    const first = await vm.tick(0);
    expect(first.success, first.error).toBe(true);
    expect(first.suspended).toBe(true);
    expect(captured.map((v) => (v as { value: bigint }).value)).toEqual([1n]);

    // A host tick spans yield to yield (§6.2), so advancing finishes the parked
    // continuation — reporting 2 — and then begins the next tick, reporting 1
    // again before parking on the same yield.
    const second = await vm.tick(1);
    expect(second.success, second.error).toBe(true);
    expect(second.suspended).toBe(true);
    expect(captured.map((v) => (v as { value: bigint }).value)).toEqual([1n, 2n, 1n]);
  });

  it("preserves the operand stack and locals across a yield", async () => {
    const { vm, captured } = continuousVM(`
      push_i64 41
      store 3
      yield
      load 3
      push_i64 1
      add
      syscall 0x0201
    `);
    await vm.tick(0);
    await vm.tick(1);
    expect((captured[0] as { value: bigint }).value).toBe(42n);
  });

  it("calls the entrypoint afresh once a tick completes", async () => {
    // No yield: each tick is a fresh call receiving its tick number.
    const { vm, captured } = continuousVM(`
      load 0
      syscall 0x0201
    `);
    for (let t = 0; t < 3; t++) await vm.tick(t);
    expect(captured.map((v) => (v as { value: bigint }).value)).toEqual([0n, 1n, 2n]);
  });

  it("passes the canonical fixed timestep, not a measured one", async () => {
    const { vm, captured } = continuousVM(`
      load 1
      syscall 0x0201
    `);
    await vm.tick(0);
    expect((captured[0] as { value: number }).value).toBe(1 / 60);
    expect(vm.fixedTimestep()).toBe(1 / 60);
  });

  it("reports suspension state", async () => {
    const { vm } = continuousVM(`yield`);
    expect(vm.isSuspended()).toBe(false);
    await vm.tick(0);
    expect(vm.isSuspended()).toBe(true);
  });
});

describe("per-tick gas (§6.8)", () => {
  it("resets the budget every tick rather than accumulating", async () => {
    const { vm } = continuousVM(`
      push_i64 1
      pop
    `);
    const a = await vm.tick(0);
    const b = await vm.tick(1);
    // Identical work costs identical gas: nothing was banked from tick 0.
    expect(b.gasUsed).toBe(a.gasUsed);
  });

  it("accumulates into the session budget", async () => {
    const { vm } = continuousVM(`push_i64 1\npop`);
    const a = await vm.tick(0);
    const b = await vm.tick(1);
    expect(b.sessionGasUsed).toBe(a.gasUsed + b.gasUsed);
  });

  it("traps a tick that exceeds the per-tick budget", async () => {
    // A loop that runs far past a tiny tick budget.
    const { vm } = continuousVM(
      `
      loop:
        push_i64 1
        pop
        jmp loop
      `,
      { session: { tickGasLimit: 500 } },
    );
    const result = await vm.tick(0);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Gas exhausted/);
  });

  it("refuses to advance once the session budget is spent", async () => {
    // The first tick spends more than the whole session budget allows.
    const { vm } = continuousVM(`push_i64 1\npop`, {
      session: { tickGasLimit: 1000, sessionGasLimit: 1 },
    });
    await vm.tick(0);
    const second = await vm.tick(1);
    expect(second.success).toBe(false);
    expect(second.error).toMatch(/Session gas limit exhausted/);
  });

  it("clears the continuation when a tick traps", async () => {
    const { vm } = continuousVM(`
      yield
      push_i64 1
      push_i64 0
      div
    `);
    await vm.tick(0);
    expect(vm.isSuspended()).toBe(true);
    const trapped = await vm.tick(1);
    expect(trapped.success).toBe(false);
    // §6.8: the trapping segment is discarded; the host resumes from the last
    // accepted checkpoint rather than from a half-executed continuation.
    expect(vm.isSuspended()).toBe(false);
  });
});

describe("session syscalls (§4.8)", () => {
  it("returns the session id", async () => {
    const { vm, captured } = continuousVM(`
      syscall 0x0700
      syscall 0x0201
    `);
    await vm.tick(0);
    expect((captured[0] as { value: Uint8Array }).value).toEqual(SESSION.sessionId);
  });

  it("returns the current tick", async () => {
    const { vm, captured } = continuousVM(`
      syscall 0x0701
      syscall 0x0201
    `);
    await vm.tick(41);
    expect((captured[0] as { value: bigint }).value).toBe(41n);
  });

  it("derives a deterministic tick-scoped seed", async () => {
    const build = () => continuousVM(`push_str 2\nsyscall 0x0702\nsyscall 0x0201`);

    const a = build();
    await a.vm.tick(5);
    const b = build();
    await b.vm.tick(5);
    // Same session, same tick, same domain — same bytes.
    expect(toHex((a.captured[0] as { value: Uint8Array }).value)).toBe(
      toHex((b.captured[0] as { value: Uint8Array }).value),
    );

    // A different tick gives a different stream.
    const c = build();
    await c.vm.tick(6);
    expect(toHex((c.captured[0] as { value: Uint8Array }).value)).not.toBe(
      toHex((a.captured[0] as { value: Uint8Array }).value),
    );
  });

  it("gives independent streams per domain", async () => {
    const { vm, captured } = continuousVM(`
      push_str 2
      syscall 0x0702
      syscall 0x0201
      push_str 1
      syscall 0x0702
      syscall 0x0201
    `);
    await vm.tick(0);
    expect(toHex((captured[0] as { value: Uint8Array }).value)).not.toBe(
      toHex((captured[1] as { value: Uint8Array }).value),
    );
  });

  it("records a commit request without forcing it", async () => {
    const { vm } = continuousVM(`push_str 2\nsyscall 0x0703`);
    const result = await vm.tick(0);
    expect(result.commitRequested).toBe(true);
    expect(result.reason).toBe("domain");
    expect(result.endRequested).toBe(false);
  });

  it("records an end request", async () => {
    const { vm } = continuousVM(`push_str 2\nsyscall 0x0704`);
    const result = await vm.tick(0);
    expect(result.endRequested).toBe(true);
  });
});

describe("mode gating (§4.3, §4.4, §4.5, §4.8)", () => {
  it("traps ui.render inside a continuous tick", async () => {
    const { vm } = continuousVM(`push_null\nsyscall 0x0200`);
    const result = await vm.tick(0);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/ui_render is not permitted in a tick/);
  });

  it("traps http.get inside a tick but allows it in init", async () => {
    const inTick = continuousVM(`push_null\npush_null\nsyscall 0x0500\npop`);
    const tickResult = await inTick.vm.tick(0);
    expect(tickResult.success).toBe(false);
    expect(tickResult.error).toMatch(/http_get is not permitted in a tick/);

    const inInit = continuousVM(`nop`, {
      init: `push_null\npush_null\nsyscall 0x0500\npop`,
    });
    const initResult = await inInit.vm.initSession();
    expect(initResult.success, initResult.error).toBe(true);
  });

  it("traps snap.call inside a tick", async () => {
    const { vm } = continuousVM(`
      push_null
      push_null
      push_null
      syscall 0x0300
      pop
    `);
    const result = await vm.tick(0);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/snap_call is not permitted in a tick/);
  });

  it("traps session syscalls in a finite execution", async () => {
    const mod = decodeBytecode(
      assemble(`.const "main"\n.func main 0 0\nsyscall 0x0701\npop\nret\n.end`),
    );
    const vm = new SnapVM(mod, { gasLimit: 10_000 });
    const result = await vm.execute("main", []);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/session_tick is not permitted in a finite execution/);
  });
});

describe("state overlay (§4.2)", () => {
  it("makes a write visible to a later read in the same checkpoint", async () => {
    const { vm, captured } = continuousVM(`
      push_str 2
      push_i64 99
      syscall 0x0101
      pop
      push_str 2
      syscall 0x0100
      syscall 0x0201
    `);
    const result = await vm.tick(0);
    expect(result.success, result.error).toBe(true);
    // The handler sees state.set (so a host can mirror it) but not the
    // state.get, which the overlay answers before the handler is consulted.
    // The last observation is what ui.effect received.
    const last = captured[captured.length - 1]!;
    expect((last as { value: bigint }).value).toBe(99n);
  });

  it("carries pending writes across ticks until the checkpoint closes", async () => {
    const { vm } = continuousVM(`
      push_str 2
      push_i64 1
      syscall 0x0101
      pop
    `);
    await vm.tick(0);
    expect(vm.stateOverlay().user.size).toBe(1);
    vm.clearOverlay();
    expect(vm.stateOverlay().user.size).toBe(0);
  });

  it("refuses to write a heap reference to protocol state", async () => {
    const { vm } = continuousVM(
      `
      push_str 2
      heap_alloc ${HEAP_TYPE.u8} 8
      syscall 0x0101
      pop
      `,
      { heapSize: 4096 },
    );
    const result = await vm.tick(0);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Cannot write a heap reference to protocol state/);
  });
});

describe("session state root (§6.5)", () => {
  it("is stable for identical state", async () => {
    const a = continuousVM(`push_i64 1\ngstore 0`);
    const b = continuousVM(`push_i64 1\ngstore 0`);
    await a.vm.tick(0);
    await b.vm.tick(0);
    expect(toHex(a.vm.sessionRoot())).toBe(toHex(b.vm.sessionRoot()));
  });

  it("changes when globals change", async () => {
    const { vm } = continuousVM(`push_i64 1\ngstore 0`);
    const before = toHex(vm.sessionRoot());
    await vm.tick(0);
    expect(toHex(vm.sessionRoot())).not.toBe(before);
  });

  it("changes when the heap changes", async () => {
    const { vm } = continuousVM(
      `
      heap_alloc ${HEAP_TYPE.u8} 8
      push_i64 5
      store_u8 0
      `,
      { heapSize: 4096 },
    );
    const before = toHex(vm.sessionRoot());
    await vm.tick(0);
    expect(toHex(vm.sessionRoot())).not.toBe(before);
  });

  it("changes when the overlay changes", async () => {
    const { vm } = continuousVM(`
      push_str 2
      push_i64 1
      syscall 0x0101
      pop
    `);
    const before = toHex(vm.sessionRoot());
    await vm.tick(0);
    expect(toHex(vm.sessionRoot())).not.toBe(before);
  });

  it("matches the genesis root before anything runs", () => {
    const { vm } = continuousVM(`nop`);
    expect(toHex(vm.sessionRoot())).toBe(toHex(genesisSessionRoot()));
  });

  it("computes the genesis root from zeroed state", () => {
    const manual = sessionRoot({
      heapImage: new Uint8Array(0),
      globalsImage: new Uint8Array([0, 0, 0, 0]),
      overlayImage: serializeStateOverlay(emptyOverlay()),
    });
    expect(toHex(manual)).toBe(toHex(genesisSessionRoot()));
  });
});

describe("snapshot and restore by root", () => {
  it("resolves a stored session from its root", async () => {
    const { vm, hash } = continuousVM(
      `
      heap_alloc ${HEAP_TYPE.i64} 4
      store 3
      load 3
      push_i64 1234
      store_i64 0
      push_i64 7
      gstore 0
      `,
      { heapSize: 4096 },
    );
    await vm.tick(0);

    const root = vm.sessionRoot();
    const store = new SessionStore();
    store.put(root, vm.snapshot(hash));

    // A fresh VM over the same bytecode, restored by looking the root up.
    const fresh = continuousVM(
      `
      heap_alloc ${HEAP_TYPE.i64} 4
      store 3
      load 3
      push_i64 1234
      store_i64 0
      push_i64 7
      gstore 0
      `,
      { heapSize: 4096 },
    );
    const snapshot = store.get(root);
    expect(snapshot).toBeDefined();
    fresh.vm.restore(snapshot!);

    // Restoring reproduces the exact same commitment.
    expect(toHex(fresh.vm.sessionRoot())).toBe(toHex(root));
    expect(fresh.vm.getGlobal(0)).toEqual(snapI64(7n));
    expect(fresh.vm.currentTick()).toBe(0);
  });

  it("restores a suspended continuation and continues it", async () => {
    const make = () =>
      continuousVM(`
        push_i64 41
        store 3
        yield
        load 3
        push_i64 1
        add
        syscall 0x0201
      `);

    const original = make();
    await original.vm.tick(0);
    expect(original.vm.isSuspended()).toBe(true);

    const store = new SessionStore();
    const root = original.vm.sessionRoot();
    store.put(root, original.vm.snapshot(original.hash));

    const revived = make();
    revived.vm.restore(store.get(root)!);
    expect(revived.vm.isSuspended()).toBe(true);

    // Resuming picks up after the yield, with the local intact.
    const result = await revived.vm.tick(1);
    expect(result.success, result.error).toBe(true);
    expect((revived.captured[0] as { value: bigint }).value).toBe(42n);
  });

  it("keeps snapshots addressable by root", () => {
    const store = new SessionStore();
    const root = genesisSessionRoot();
    expect(store.has(root)).toBe(false);
    store.put(root, {
      bytecodeHash: new Uint8Array(32),
      sessionId: new Uint8Array(32),
      tick: 0,
      heap: null,
      globals: [],
      overlay: emptyOverlay(),
      sessionGasUsed: 0,
      continuation: null,
    });
    expect(store.has(root)).toBe(true);
    expect(store.size).toBe(1);
    expect(store.delete(root)).toBe(true);
  });
});

describe("input events (§6.4)", () => {
  it("quantizes axes to i16 units of 1/32768", () => {
    expect(decodeAxis(encodeAxis(0))).toBe(0);
    expect(decodeAxis(encodeAxis(1))).toBeCloseTo(1, 4);
    expect(decodeAxis(encodeAxis(-1))).toBe(-1);
    expect(encodeAxis(0.5)).toEqual(encodeAxis(0.5));
    // Quantization is symmetric about the origin.
    const right = new DataView(encodeAxis(0.7).buffer).getInt16(0, true);
    const left = new DataView(encodeAxis(-0.7).buffer).getInt16(0, true);
    expect(right).toBe(-left);
  });

  it("clamps out-of-range and non-finite axis values", () => {
    expect(decodeAxis(encodeAxis(5))).toBeCloseTo(1, 4);
    expect(decodeAxis(encodeAxis(-5))).toBe(-1);
    expect(decodeAxis(encodeAxis(Number.NaN))).toBe(0);
  });

  it("makes the same physical input produce the same bytes", () => {
    // Two hosts sampling slightly different floats within one quantum agree.
    expect(encodeAxis(0.70001)).toEqual(encodeAxis(0.70002));
  });

  it("encodes buttons as a single byte", () => {
    expect(encodeButton(true)).toEqual(Uint8Array.of(1));
    expect(encodeButton(false)).toEqual(Uint8Array.of(0));
  });

  it("orders intra-tick events by (type, value) regardless of arrival", () => {
    const arrival: SnapInputEvent[] = [
      { tick: 1, type: "jump", value: encodeButton(true) },
      { tick: 1, type: "fire", value: encodeButton(true) },
      { tick: 0, type: "fire", value: encodeButton(false) },
    ];
    const canonical = canonicalizeInputTrace(arrival);
    expect(canonical.map((e) => `${e.tick}:${e.type}`)).toEqual([
      "0:fire",
      "1:fire",
      "1:jump",
    ]);
    expect(isCanonicalInputTrace(canonical)).toBe(true);
    expect(isCanonicalInputTrace(arrival)).toBe(false);
  });

  it("produces the same order from any shuffle of the same events", () => {
    const events: SnapInputEvent[] = [
      { tick: 0, type: "a", value: Uint8Array.of(1) },
      { tick: 0, type: "a", value: Uint8Array.of(2) },
      { tick: 0, type: "b", value: Uint8Array.of(0) },
    ];
    const forward = canonicalizeInputTrace(events).map((e) => toHex(e.value));
    const reverse = canonicalizeInputTrace([...events].reverse()).map((e) =>
      toHex(e.value),
    );
    expect(forward).toEqual(reverse);
  });

  it("compares event types by UTF-8 bytes", () => {
    const bmp: SnapInputEvent = { tick: 0, type: "�", value: new Uint8Array(0) };
    const astral: SnapInputEvent = {
      tick: 0,
      type: "\u{10000}",
      value: new Uint8Array(0),
    };
    // U+FFFD precedes U+10000 in UTF-8 byte order.
    expect(compareInputEvents(bmp, astral)).toBeLessThan(0);
  });

  it("rejects a tick with too many events", () => {
    const events: SnapInputEvent[] = [];
    for (let i = 0; i <= MAX_INPUT_EVENTS_PER_TICK; i++) {
      const value = new Uint8Array(2);
      new DataView(value.buffer).setUint16(0, i, true);
      events.push({ tick: 0, type: "k", value });
    }
    expect(() => canonicalizeInputTrace(events)).toThrow(/more than 256 input events/);
  });

  it("uses the documented axis scale", () => {
    expect(AXIS_SCALE).toBe(32768);
  });
});

describe("continuous entrypoints", () => {
  it("runs init under its own gas budget", async () => {
    const { vm } = continuousVM(`nop`, { init: `push_i64 5\ngstore 0` });
    const result = await vm.initSession();
    expect(result.success, result.error).toBe(true);
    expect(vm.getGlobal(0)).toEqual(snapI64(5n));
  });

  it("carries init state into the first tick", async () => {
    const { vm, captured } = continuousVM(`gload 0\nsyscall 0x0201`, {
      init: `push_i64 5\ngstore 0`,
    });
    await vm.initSession();
    await vm.tick(0);
    expect((captured[0] as { value: bigint }).value).toBe(5n);
  });

  it("reports a missing entrypoint rather than throwing", async () => {
    const { vm } = continuousVM(`nop`);
    const result = await vm.tick(0, [], "nonexistent");
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not found/);
  });

  it("requires a session configuration", async () => {
    const mod = decodeBytecode(
      assemble(`.mode continuous\n.const "tick"\n.func tick 3 0\nret\n.end`),
    );
    const vm = new SnapVM(mod, { gasLimit: 1000 });
    await expect(vm.tick(0)).rejects.toThrow(/requires a session configuration/);
  });

  it("rejects session operations on a finite module", async () => {
    const mod = decodeBytecode(assemble(`.const "main"\n.func main 0 0\nret\n.end`));
    const vm = new SnapVM(mod, { gasLimit: 1000, session: SESSION });
    await expect(vm.tick(0)).rejects.toThrow(/require execution_mode "continuous"/);
  });
});

describe("input delivery", () => {
  it("passes tick inputs to the entrypoint", async () => {
    const { vm, captured } = continuousVM(`
      load 2
      array_len
      syscall 0x0201
    `);
    await vm.tick(0, [snapString("jump"), snapString("fire")]);
    expect((captured[0] as { value: bigint }).value).toBe(2n);
  });
});
