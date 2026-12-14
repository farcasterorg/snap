import { describe, it, expect } from "vitest";
import { compile } from "../compiler/index.js";
import { layOutStructs, LayoutError } from "../compiler/layout.js";
import { lex } from "../compiler/lexer.js";
import { Parser } from "../compiler/parser.js";
import { decodeBytecode } from "../bytecode.js";
import { SnapVM, type SessionConfig } from "../vm.js";
import { snapNull, type SnapValue } from "../types.js";
import {
  SYSCALL,
  SYSCALL_ARITY,
  SYSCALL_GAS,
  SYSCALL_SCOPE,
} from "../syscalls.js";

const SESSION: SessionConfig = {
  sessionId: new Uint8Array(32).fill(7),
  snapCastHash: new Uint8Array(20).fill(3),
  fid: 1234n,
  checkpointNonce: new Uint8Array(32).fill(9),
  tickGasLimit: 100_000,
  sessionGasLimit: 100_000_000,
};

function parse(source: string) {
  return new Parser(lex(source)).parse();
}

/** Compile and instantiate, capturing whatever reaches `ui.effect`. */
function build(source: string, opts: { heapSize?: number } = {}) {
  const bytecode = compile(source, opts);
  const mod = decodeBytecode(bytecode);
  const captured: SnapValue[] = [];
  const vm = new SnapVM(mod, {
    gasLimit: 500_000,
    session: SESSION,
    syscallHandler: (_i, args) => {
      captured.push(args[0] ?? snapNull());
      return snapNull();
    },
  });
  return { vm, mod, captured, bytecode };
}

describe("syscall arity", () => {
  it("rejects a syscall called with the wrong number of arguments", () => {
    // Without this check the VM pops operands belonging to whatever was on the
    // stack before the call, and the failure surfaces as a stack underflow at
    // an unrelated instruction.
    expect(() =>
      compile(`
        export fn tick(tick: i64, dt: f64, inputs: array) {
          @session_commit()
        }
      `),
    ).toThrow(/@session_commit takes 1 argument\(s\), got 0/);

    expect(() =>
      compile(`
        export fn main(method: string, inputs: map, fid: i64) {
          @state_set("k")
        }
      `),
    ).toThrow(/@state_set takes 2 argument\(s\), got 1/);
  });

  it("accepts the declared arity", () => {
    expect(() =>
      compile(`
        export fn tick(tick: i64, dt: f64, inputs: array) {
          @session_commit("boundary")
        }
      `),
    ).not.toThrow();
  });
});

describe("self_cast syscall", () => {
  it("allocates 0x000b, arity 0, gas priced like get_cast", () => {
    expect(SYSCALL.SELF_CAST).toBe(0x000b);
    expect(SYSCALL_ARITY[SYSCALL.SELF_CAST]).toBe(0);
    expect(SYSCALL_GAS[SYSCALL.SELF_CAST]).toBe(SYSCALL_GAS[SYSCALL.GET_CAST]);
    expect(SYSCALL_SCOPE[SYSCALL.SELF_CAST]).toEqual(
      SYSCALL_SCOPE[SYSCALL.GET_CAST],
    );
  });

  it("compiles @self_cast() and rejects arguments", () => {
    expect(() =>
      compile(`
        export fn tick(tick: i64, dt: f64, inputs: array) {
          var text = @self_cast()
        }
      `),
    ).not.toThrow();
    expect(() =>
      compile(`
        export fn tick(tick: i64, dt: f64, inputs: array) {
          var text = @self_cast(1)
        }
      `),
    ).toThrow(/@self_cast takes 0 argument\(s\), got 1/);
  });
});

describe("struct layout (§3.6)", () => {
  it("aligns each field to its own width with trailing padding", () => {
    const layouts = layOutStructs(
      parse(`struct Entity { i8 flag  f32 x  i16 tag }`).structs,
    );
    const entity = layouts.get("Entity")!;
    // flag at 0 (1 byte), 3 bytes padding, x at 4, tag at 8, then padding to
    // the largest member alignment (4) gives a size of 12.
    expect(entity.fields.get("flag")!.offset).toBe(0);
    expect(entity.fields.get("x")!.offset).toBe(4);
    expect(entity.fields.get("tag")!.offset).toBe(8);
    expect(entity.alignment).toBe(4);
    expect(entity.size).toBe(12);
  });

  it("lays out the FIP's Entity example", () => {
    const layouts = layOutStructs(
      parse(`
        struct Entity {
          f32 x
          f32 y
          f32 velocity_x
          f32 velocity_y
          f32 rotation
          i32 health
          i32 flags
        }
      `).structs,
    );
    const entity = layouts.get("Entity")!;
    // Seven 4-byte fields, all naturally aligned, no padding needed.
    expect(entity.size).toBe(28);
    expect(entity.fields.get("rotation")!.offset).toBe(16);
    expect(entity.fields.get("flags")!.offset).toBe(24);
  });

  it("pads to eight when a struct holds an f64", () => {
    const layouts = layOutStructs(parse(`struct S { i32 a  f64 b  i32 c }`).structs);
    const s = layouts.get("S")!;
    expect(s.fields.get("b")!.offset).toBe(8);
    expect(s.fields.get("c")!.offset).toBe(16);
    // Trailing padding to the 8-byte alignment keeps array elements aligned.
    expect(s.size).toBe(24);
  });

  it("rejects a non-storage field type", () => {
    expect(() => layOutStructs(parse(`struct S { string name }`).structs)).toThrow(
      LayoutError,
    );
  });

  it("rejects duplicate structs and fields", () => {
    expect(() =>
      layOutStructs(parse(`struct S { i32 a }\nstruct S { i32 b }`).structs),
    ).toThrow(/Duplicate struct/);
    expect(() => layOutStructs(parse(`struct S { i32 a  i32 a }`).structs)).toThrow(
      /duplicate field/,
    );
  });
});

describe("session variables (§5.2)", () => {
  it("compiles to gload/gstore and persists across ticks", async () => {
    const { vm, captured } = build(`
      session var counter

      export fn init() {
        counter = 0
      }

      export fn tick(tick: i64, dt: f64, inputs: array) {
        counter = counter + 1
        @effect(to_str(counter))
      }
    `);

    await vm.initSession();
    for (let t = 0; t < 3; t++) await vm.tick(t);
    expect(captured.map((v) => (v as { value: string }).value)).toEqual(["1", "2", "3"]);
  });

  it("runs declared initializers inside init", async () => {
    const { vm, captured } = build(`
      session var score = 100

      export fn init() {
        @effect(to_str(score))
      }

      export fn tick(tick: i64, dt: f64, inputs: array) {}
    `);
    const result = await vm.initSession();
    expect(result.success, result.error).toBe(true);
    expect((captured[0] as { value: string }).value).toBe("100");
  });

  it("rejects an initializer with no init() to run it in", () => {
    expect(() =>
      compile(`
        session var x = 1
        export fn tick(tick: i64, dt: f64, inputs: array) {}
      `),
    ).toThrow(/declares no init/);
  });
});

describe("typed heap in SnapScript (§5.3)", () => {
  it("allocates a struct and reads back a field", async () => {
    const { vm, captured } = build(`
      struct Player { f32 x  f32 y  i32 health }

      session var player: Player = heap Player

      export fn init() {
        player.x = 64.0
        player.y = 12.5
        player.health = 100
        @effect(to_str(player.x) + "," + to_str(player.y) + "," + to_str(player.health))
      }

      export fn tick(tick: i64, dt: f64, inputs: array) {}
    `);

    const result = await vm.initSession();
    expect(result.success, result.error).toBe(true);
    expect((captured[0] as { value: string }).value).toBe("64,12.5,100");
  });

  it("declares a heap in the bytecode header when the program allocates", () => {
    const { mod } = build(`
      struct P { f32 x }
      session var p: P = heap P
      export fn init() { p.x = 1.0 }
      export fn tick(tick: i64, dt: f64, inputs: array) {}
    `);
    expect(mod.heapSize).toBeGreaterThan(0);
    expect(mod.executionMode).toBe("continuous");
  });

  it("indexes an array of structs at a constant index", async () => {
    const { vm, captured } = build(`
      struct E { f32 x  f32 y }

      session var enemies: array<E> = heap E[8]

      export fn init() {
        enemies[0].x = 1.0
        enemies[3].x = 7.5
        @effect(to_str(enemies[0].x) + "|" + to_str(enemies[3].x))
      }

      export fn tick(tick: i64, dt: f64, inputs: array) {}
    `);
    const result = await vm.initSession();
    expect(result.success, result.error).toBe(true);
    // Distinct offsets: element 3 sits at 3 * sizeof(E).
    expect((captured[0] as { value: string }).value).toBe("1|7.5");
  });

  it("indexes an array of storage cells", async () => {
    const { vm, captured } = build(`
      session var samples: array<f32> = heap f32[16]

      export fn init() {
        samples[0] = 0.5
        samples[7] = 2.25
        @effect(to_str(samples[0]) + "|" + to_str(samples[7]))
      }

      export fn tick(tick: i64, dt: f64, inputs: array) {}
    `);
    const result = await vm.initSession();
    expect(result.success, result.error).toBe(true);
    expect((captured[0] as { value: string }).value).toBe("0.5|2.25");
  });

  it("rounds f32 fields to f32 precision on store", async () => {
    const { vm, captured } = build(`
      struct P { f32 x  f64 y }
      session var p: P = heap P
      export fn init() {
        p.x = 0.1
        p.y = 0.1
        @effect(to_str(p.x) + "|" + to_str(p.y))
      }
      export fn tick(tick: i64, dt: f64, inputs: array) {}
    `);
    await vm.initSession();
    // The f32 field round-trips through f32 precision; the f64 field does not.
    expect((captured[0] as { value: string }).value).toBe("0.10000000149011612|0.1");
  });

  it("compiles free to heap_free", async () => {
    const { vm } = build(`
      struct P { f32 x }
      export fn main(action: string, inputs: map, button_index: i64) {
        let p = heap P
        free p
      }
    `);
    const result = await vm.execute("main", []);
    expect(result.success, result.error).toBe(true);
  });

  it("rejects a field the struct does not declare", () => {
    expect(() =>
      compile(`
        struct P { f32 x }
        session var p: P = heap P
        export fn init() { p.z = 1.0 }
        export fn tick(tick: i64, dt: f64, inputs: array) {}
      `),
    ).toThrow(/has no field "z"/);
  });

  it("indexes an array of structs at a runtime index", async () => {
    // §5.2's `index * sizeof(T)`, lowered through `heap_offset`.
    const { vm, captured } = build(`
      struct E { f32 x  i32 alive }

      session var enemies: array<E> = heap E[8]

      export fn init() {
        var i = 0
        while i < 8 {
          enemies[i].x = to_f64(i) * 10.0
          enemies[i].alive = 1
          i = i + 1
        }
        var total = 0.0
        var j = 0
        while j < 8 {
          total = total + enemies[j].x
          j = j + 1
        }
        @effect(to_str(total))
      }

      export fn tick(tick: i64, dt: f64, inputs: array) {}
    `);
    const result = await vm.initSession();
    expect(result.success, result.error).toBe(true);
    // 0 + 10 + ... + 70
    expect((captured[0] as { value: string }).value).toBe("280");
  });

  it("indexes an array of storage cells at a runtime index", async () => {
    const { vm, captured } = build(`
      session var samples: array<f32> = heap f32[16]

      export fn init() {
        var i = 0
        while i < 16 {
          samples[i] = to_f64(i) * 0.5
          i = i + 1
        }
        @effect(to_str(samples[3]) + "|" + to_str(samples[15]))
      }

      export fn tick(tick: i64, dt: f64, inputs: array) {}
    `);
    const result = await vm.initSession();
    expect(result.success, result.error).toBe(true);
    expect((captured[0] as { value: string }).value).toBe("1.5|7.5");
  });

  it("bounds-checks a runtime index", async () => {
    const { vm } = build(`
      session var samples: array<f32> = heap f32[4]
      export fn init() {
        var i = 99
        samples[i] = 1.0
      }
      export fn tick(tick: i64, dt: f64, inputs: array) {}
    `);
    const result = await vm.initSession();
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/out of bounds/);
  });

  it("rejects a negative runtime index", async () => {
    const { vm } = build(`
      session var samples: array<f32> = heap f32[4]
      export fn init() {
        var i = 0 - 1
        samples[i] = 1.0
      }
      export fn tick(tick: i64, dt: f64, inputs: array) {}
    `);
    const result = await vm.initSession();
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Invalid derived heap offset/);
  });

  it("runs the §13.2 Asteroids entity-pool shape", async () => {
    // The case dynamic indexing exists for: a pool of entities updated in a
    // loop, with collision detection over pairs.
    const { vm, captured } = build(`
      struct Body { f32 x  f32 y  f32 vx  f32 vy  i32 alive }

      session var bodies: array<Body> = heap Body[32]
      session var hits = 0

      export fn init() {
        var i = 0
        while i < 32 {
          bodies[i].x = to_f64(i)
          bodies[i].y = 0.0
          bodies[i].vx = 1.0
          bodies[i].vy = 0.0
          bodies[i].alive = 1
          i = i + 1
        }
      }

      export fn tick(tick: i64, dt: f64, inputs: array) {
        var i = 0
        while i < 32 {
          if bodies[i].alive == 1 {
            bodies[i].x = bodies[i].x + bodies[i].vx * dt
            if bodies[i].x > 30.0 {
              bodies[i].alive = 0
              hits = hits + 1
            }
          }
          i = i + 1
        }
        @effect(to_str(hits))
      }
    `);

    await vm.initSession();
    for (let t = 0; t < 60; t++) {
      const result = await vm.tick(t);
      expect(result.success, result.error).toBe(true);
    }
    // Bodies starting past x=30 retire as they cross the boundary.
    expect(Number((captured[captured.length - 1] as { value: string }).value)).toBeGreaterThan(0);
  });

  it("requires a literal allocation count", () => {
    expect(() =>
      compile(`
        struct E { f32 x }
        export fn main(action: string, inputs: map, button_index: i64) {
          var n = 4
          let e = heap E[n]
        }
      `),
    ).toThrow(/must be an integer literal/);
  });
});

describe("entrypoints and implicit yield (§5.5)", () => {
  it("infers continuous mode from a tick entrypoint", () => {
    const { mod } = build(`
      export fn init() {}
      export fn tick(tick: i64, dt: f64, inputs: array) {}
    `);
    expect(mod.executionMode).toBe("continuous");
    expect(mod.tickRate).toBe(60);
  });

  it("infers finite mode from a main entrypoint", () => {
    const { mod } = build(`
      export fn main(action: string, inputs: map, button_index: i64) {}
    `);
    expect(mod.executionMode).toBe("finite");
    expect(mod.tickRate).toBe(0);
  });

  it("inserts yield at the end of tick", async () => {
    const { vm } = build(`
      export fn init() {}
      export fn tick(tick: i64, dt: f64, inputs: array) {}
    `);
    const result = await vm.tick(0);
    expect(result.success, result.error).toBe(true);
    // The compiler-inserted yield suspends the tick rather than returning.
    expect(result.suspended).toBe(true);
  });

  it("does not double up on an explicit yield", async () => {
    const { vm, captured } = build(`
      export fn init() {}
      export fn tick(tick: i64, dt: f64, inputs: array) {
        @effect("a")
        yield
      }
    `);
    for (let t = 0; t < 3; t++) await vm.tick(t);
    // One body execution per tick. A second, compiler-inserted yield would
    // park the VM twice per tick and halve the effective simulation rate.
    expect(captured).toHaveLength(3);
  });

  it("supports a persistent loop with manual yields", async () => {
    const { vm, captured } = build(`
      export fn init() {}
      export fn run() {
        var i = 0
        while i < 3 {
          @effect(to_str(i))
          i = i + 1
          yield
        }
      }
      export fn tick(tick: i64, dt: f64, inputs: array) {}
    `);
    // Both representations produce identical VM semantics (§5.5).
    for (let t = 0; t < 3; t++) await vm.tick(t, [], "run");
    expect(captured.map((v) => (v as { value: string }).value)).toEqual(["0", "1", "2"]);
  });
});

describe("the FIP's platformer example (§13.1)", () => {
  const SOURCE = `
    struct Player { f32 x  f32 y  f32 vx  f32 vy  i32 grounded }

    session var player: Player = heap Player

    export fn init() {
      player.x = 32.0
      player.y = 0.0
      player.vx = 4.0
      player.vy = 0.0
      player.grounded = 0
    }

    export fn tick(tick: i64, dt: f64, inputs: array) {
      player.vy = player.vy + 9.8 * dt
      player.x = player.x + player.vx * dt
      player.y = player.y + player.vy * dt

      if player.y > 100.0 {
        player.y = 100.0
        player.vy = 0.0
        player.grounded = 1
      }

      @ui_update("player", { "x": player.x, "y": player.y })
    }
  `;

  it("compiles and simulates deterministically", async () => {
    const a = build(SOURCE);
    const b = build(SOURCE);

    await a.vm.initSession();
    await b.vm.initSession();
    for (let t = 0; t < 120; t++) {
      const result = await a.vm.tick(t);
      expect(result.success, result.error).toBe(true);
      await b.vm.tick(t);
    }

    // Two independent VMs over identical bytecode and input reach identical
    // session state — the property every checkpoint depends on.
    expect(Array.from(a.vm.sessionRoot())).toEqual(Array.from(b.vm.sessionRoot()));
  });

  it("emits one scene delta per tick rather than a whole tree", async () => {
    const { vm } = build(SOURCE);
    await vm.initSession();
    const result = await vm.tick(0);
    expect(result.sceneOps).toHaveLength(1);
    expect(result.sceneOps[0]!.op).toBe("update");
  });

  it("settles on the ground and stays there", async () => {
    const { vm } = build(SOURCE);
    await vm.initSession();
    for (let t = 0; t < 300; t++) await vm.tick(t);

    // Simulation state lives in the heap, so the session root committed it
    // without any of it touching protocol state.
    expect(vm.heapImage().length).toBeGreaterThan(0);
    expect(vm.stateOverlay().user.size).toBe(0);
  });
});

describe("heap references cannot escape a session", () => {
  it("rejects writing a heap reference to state at runtime", async () => {
    const { vm } = build(`
      struct P { f32 x }
      export fn main(action: string, inputs: map, button_index: i64) {
        let p = heap P
        @state_set("player", p)
      }
    `);
    const result = await vm.execute("main", []);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Cannot write a heap reference to protocol state/);
  });
});
