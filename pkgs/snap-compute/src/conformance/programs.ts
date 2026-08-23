import { HEAP_TYPE } from "../heap";
import type { ProgramVector } from "./types";

/**
 * Structural conformance vectors (FIP §9.4).
 *
 * "Structural for the non-arithmetic surface that no reference implementation
 * covers, where hand-authored vectors remain necessary." The *inputs* here are
 * hand-authored — the expected outputs are not: they are filled in by running
 * the reference implementation, so no expectation is ever a transcription of
 * what someone believed the answer should be.
 *
 * Each entry names the specific §9.4 requirement it discharges, because a
 * vector whose purpose is unclear is a vector nobody dares change.
 */

const blank = {
  finalSessionRoot: "",
  outputLog: [],
  gasConsumed: 0,
  trapped: false,
  trap: null,
};

function asm(
  id: string,
  category: ProgramVector["category"],
  source: string,
  extra: Partial<ProgramVector> = {},
): ProgramVector {
  return { id, category, source, kind: "asm", expected: { ...blank }, ...extra };
}

function script(
  id: string,
  category: ProgramVector["category"],
  source: string,
  extra: Partial<ProgramVector> = {},
): ProgramVector {
  return {
    id,
    category,
    source,
    kind: "snapscript",
    expected: { ...blank },
    ...extra,
  };
}

/** Wrap a finite assembly body in a module with the given constants. */
function finiteAsm(body: string, constants: string[] = []): string {
  return `
    .const "main"
    ${constants.map((c) => `.const ${JSON.stringify(c)}`).join("\n    ")}
    .func main 0 4
      ${body}
      ret
    .end
  `;
}

function heapAsm(body: string, heapSize = 4096, constants: string[] = []): string {
  return `
    .heap_size ${heapSize}
    .const "main"
    ${constants.map((c) => `.const ${JSON.stringify(c)}`).join("\n    ")}
    .func main 0 4
      ${body}
      ret
    .end
  `;
}

export function structuralVectors(): ProgramVector[] {
  return [
    // ─── Integer edges (§9.4) ────────────────────────────
    asm(
      "integer/div-by-zero-traps",
      "integer",
      finiteAsm(`push_i64 1\npush_i64 0\ndiv`),
    ),
    asm(
      "integer/mod-by-zero-traps",
      "integer",
      finiteAsm(`push_i64 1\npush_i64 0\nmod`),
    ),
    asm(
      "integer/min-div-negative-one",
      "integer",
      finiteAsm(
        `push_i64 -9223372036854775808\npush_i64 -1\ndiv\nsyscall 0x0201`,
      ),
    ),
    asm(
      "integer/min-mod-negative-one",
      "integer",
      finiteAsm(
        `push_i64 -9223372036854775808\npush_i64 -1\nmod\nsyscall 0x0201`,
      ),
    ),
    asm(
      "integer/shift-count-at-width",
      "integer",
      finiteAsm(`push_i64 1\npush_i64 64\nshl\nsyscall 0x0201`),
    ),
    asm(
      "integer/shift-count-beyond-width",
      "integer",
      finiteAsm(`push_i64 1\npush_i64 10000000000\nshl\nsyscall 0x0201`),
    ),
    asm(
      "integer/add-wraps-at-boundary",
      "integer",
      finiteAsm(
        `push_i64 9223372036854775807\npush_i64 1\nadd\nsyscall 0x0201`,
      ),
    ),
    asm(
      "integer/narrowing-heap-store-wraps",
      "integer",
      // §9.4: "wrapping on narrowing heap stores".
      heapAsm(`
        heap_alloc ${HEAP_TYPE.blob} 8
        store 0
        load 0
        push_i64 4660
        store_i8 0
        load 0
        load_u8 0
        syscall 0x0201
      `),
    ),
    asm(
      "integer/load-u64-bit-pattern",
      "integer",
      // §9.4: "load_u64 bit-pattern reinterpretation" — all-ones reads as -1.
      heapAsm(`
        heap_alloc ${HEAP_TYPE.u64} 1
        store 0
        load 0
        push_i64 -1
        store_u64 0
        load 0
        load_u64 0
        syscall 0x0201
      `),
    ),

    // ─── Heap determinism (§9.4) ─────────────────────────
    asm(
      "heap/allocation-order",
      "heap",
      heapAsm(`
        heap_alloc ${HEAP_TYPE.u8} 8
        pop
        heap_alloc ${HEAP_TYPE.u8} 16
        pop
        heap_alloc ${HEAP_TYPE.u8} 8
        pop
        heap_used
        syscall 0x0201
      `),
    ),
    asm(
      "heap/free-list-reuse-order",
      "heap",
      // Interleaved alloc/free: reuse must follow LIFO order per size class,
      // which the resulting heap image commits to.
      heapAsm(`
        heap_alloc ${HEAP_TYPE.u8} 8
        store 0
        heap_alloc ${HEAP_TYPE.u8} 8
        store 1
        heap_alloc ${HEAP_TYPE.u8} 8
        store 2
        load 0
        heap_free
        load 1
        heap_free
        load 2
        heap_free
        heap_alloc ${HEAP_TYPE.u8} 8
        store 3
        load 3
        push_i64 170
        store_u8 0
        heap_used
        syscall 0x0201
      `),
    ),
    asm(
      "heap/zero-initialization",
      "heap",
      heapAsm(`
        heap_alloc ${HEAP_TYPE.u8} 8
        store 0
        load 0
        push_i64 255
        store_u8 0
        load 0
        heap_free
        heap_alloc ${HEAP_TYPE.u8} 8
        store 1
        load 1
        load_u8 0
        syscall 0x0201
      `),
    ),
    script(
      "heap/struct-padding-is-zero",
      "heap",
      // §9.4: "zero-initialization including struct padding". The i8 field
      // leaves three padding bytes before the f32; the heap image commits to
      // them, so they must be zero.
      `
        struct Padded { i8 flag  f32 value  i16 tag }
        export fn main(action: string, inputs: map, button_index: i64) {
          let p = heap Padded
          p.flag = 1
          p.value = 2.5
          p.tag = 3
          @effect(to_str(p.flag) + "," + to_str(p.value) + "," + to_str(p.tag))
        }
      `,
    ),
    asm(
      "heap/stale-handle-traps",
      "heap",
      heapAsm(`
        heap_alloc ${HEAP_TYPE.u8} 8
        store 0
        load 0
        heap_free
        load 0
        load_u8 0
      `),
    ),
    ...(
      [
        ["i8", "load_i8", 1],
        ["i16", "load_i16", 2],
        ["i32", "load_i32", 4],
        ["i64", "load_i64", 8],
        ["u8", "load_u8", 1],
        ["u16", "load_u16", 2],
        ["u32", "load_u32", 4],
        ["u64", "load_u64", 8],
        ["f32", "load_f32", 4],
        ["f64", "load_f64", 8],
      ] as const
    ).map(([name, op]) =>
      // §9.4: "bounds-check traps at every element width".
      asm(
        `heap/bounds-trap-${name}`,
        "heap",
        heapAsm(`
          heap_alloc ${HEAP_TYPE.blob} 8
          ${op} 8
        `),
      ),
    ),
    asm(
      "heap/derived-reference-offset",
      "heap",
      // `heap_offset` derives a reference at a runtime offset; bounds are still
      // checked against the underlying allocation.
      heapAsm(`
        heap_alloc ${HEAP_TYPE.i32} 8
        store 0
        load 0
        push_i64 12
        heap_offset
        push_i64 777
        store_i32 0
        load 0
        load_i32 12
        syscall 0x0201
      `),
    ),
    asm(
      "heap/derived-reference-bounds-trap",
      "heap",
      heapAsm(`
        heap_alloc ${HEAP_TYPE.i32} 4
        push_i64 64
        heap_offset
        load_i32 0
      `),
    ),
    asm(
      "heap/derived-reference-negative-traps",
      "heap",
      heapAsm(`
        heap_alloc ${HEAP_TYPE.i32} 4
        push_i64 -8
        heap_offset
        load_i32 0
      `),
    ),
    asm(
      "heap/cannot-free-derived-reference",
      "heap",
      heapAsm(`
        heap_alloc ${HEAP_TYPE.i32} 4
        push_i64 4
        heap_offset
        heap_free
      `),
    ),
    asm(
      "heap/image-serialization",
      "heap",
      // §9.4: "heap image serialization" — the root commits to the region up to
      // the high-water mark, padding and freed blocks included.
      heapAsm(`
        heap_alloc ${HEAP_TYPE.f64} 4
        store 0
        load 0
        push_f64 1.5
        store_f64 0
        load 0
        push_f64 -0.0
        store_f64 8
        load 0
        push_f64 0.0
        store_f64 16
        heap_used
        syscall 0x0201
      `),
    ),

    // ─── Gas accounting (§9.4) ───────────────────────────
    asm("gas/stack-ops", "gas", finiteAsm(`push_i64 1\ndup\npop\npop`)),
    asm(
      "gas/arithmetic-ops",
      "gas",
      finiteAsm(`push_f64 4\nsqrt\npush_f64 4\nfloor\nadd\npop`),
    ),
    asm(
      "gas/collection-ops",
      "gas",
      finiteAsm(`push_i64 1\npush_i64 2\narray_new 2\narray_len\npop`),
    ),
    asm(
      "gas/string-ops",
      "gas",
      finiteAsm(`push_str 1\nstr_upper\nstr_len\npop`, ["hello"]),
    ),
    asm(
      "gas/syscall-costs",
      "gas",
      finiteAsm(`syscall 0x0000\npop`),
    ),
    asm(
      "gas/heap-alloc-cost",
      "gas",
      heapAsm(`heap_alloc ${HEAP_TYPE.u8} 128\npop`),
    ),
    asm(
      "gas/trap-on-exhaustion",
      "gas",
      // §9.4: "trap-on-exhaustion at the correct instruction". The loop must
      // halt at the same instruction on every implementation.
      finiteAsm(`
        loop:
          push_i64 1
          pop
          jmp loop
      `),
      { entrypoint: "main" },
    ),

    // ─── Canonical encodings (§9.4) ──────────────────────
    asm(
      "encoding/session-globals",
      "encoding",
      // §9.4: "session global serialization" — slot order with a type tag per
      // value, bounded by slots used.
      `
        .mode continuous
        .const "tick"
        .func tick 3 0
          push_i64 42
          gstore 0
          push_str 0
          gstore 2
          push_f64 -0.0
          gstore 1
          ret
        .end
      `,
      { ticks: 1 },
    ),
    script(
      "encoding/state-overlay-key-order",
      "encoding",
      // §9.4: "state overlay key ordering" — the overlay is key-sorted, so the
      // root cannot depend on the order writes happened to occur.
      `
        export fn init() {}
        export fn tick(tick: i64, dt: f64, inputs: array) {
          @state_set("zebra", 1)
          @state_set("alpha", 2)
          @state_set("middle", 3)
        }
      `,
      { ticks: 1 },
    ),
    script(
      "encoding/index-dispatch",
      "encoding",
      // `index` dispatches on the receiver, so the same syntax reaches an
      // array, a map, and a bytes value (§5.2).
      `
        export fn main(action: string, inputs: map, button_index: i64) {
          let items = [10, 20, 30]
          let m = { "a": 1, "b": 2 }
          var i = 0
          var total = 0
          while i < 3 {
            total = total + items[i]
            i = i + 1
          }
          for k in @map_keys(m) {
            total = total + m[k]
          }
          @effect(to_str(total))
        }
      `,
    ),
    script(
      "encoding/value-type-tags",
      "encoding",
      `
        export fn init() {}
        export fn tick(tick: i64, dt: f64, inputs: array) {
          @state_set("i", 1)
          @state_set("f", 1.5)
          @state_set("s", "text")
          @state_set("b", true)
          @state_set("n", null)
          @state_set("a", [1, 2, 3])
        }
      `,
      { ticks: 1 },
    ),

    // ─── Continuous replay (§9.4) ────────────────────────
    script(
      "continuous/multi-tick-segment",
      "continuous",
      `
        session var total = 0
        export fn init() { total = 0 }
        export fn tick(tick: i64, dt: f64, inputs: array) {
          total = total + tick
          @state_set("total", total)
        }
      `,
      { ticks: 10 },
    ),
    script(
      "continuous/init-inside-first-segment",
      "continuous",
      // §9.4: "init-inside-first-segment" — state established by init must be
      // committed by the first checkpoint's root, not assumed as a prologue.
      `
        session var seeded = 0
        export fn init() { seeded = 7 }
        export fn tick(tick: i64, dt: f64, inputs: array) {
          seeded = seeded + 1
        }
      `,
      { ticks: 3 },
    ),
    script(
      "continuous/heap-across-ticks",
      "continuous",
      `
        struct P { f32 x  f32 v }
        session var p: P = heap P
        export fn init() {
          p.x = 0.0
          p.v = 1.5
        }
        export fn tick(tick: i64, dt: f64, inputs: array) {
          p.x = p.x + p.v * dt
        }
      `,
      { ticks: 20 },
    ),
    script(
      "continuous/mid-segment-trap",
      "continuous",
      // §9.4: "mid-segment traps" — where a segment traps is part of the
      // observable outcome.
      `
        session var n = 0
        export fn init() {}
        export fn tick(tick: i64, dt: f64, inputs: array) {
          n = n + 1
          if n == 4 {
            let boom = 1 / 0
          }
        }
      `,
      { ticks: 6 },
    ),
    script(
      "continuous/session-seed-determinism",
      "continuous",
      `
        export fn init() {}
        export fn tick(tick: i64, dt: f64, inputs: array) {
          @state_set("seed", @session_seed("loot"))
        }
      `,
      { ticks: 3 },
    ),

    // ─── Stdlib (§9.4) ───────────────────────────────────
    // "Every function in the SnapScript math library across its domain, pinned
    // to the stdlib digest in use."
    script(
      "stdlib/exp-log",
      "stdlib",
      `
        export fn main(action: string, inputs: map, button_index: i64) {
          @effect(to_str(exp(1.0)) + "|" + to_str(log(10.0)) + "|" +
                  to_str(exp(-5.5)) + "|" + to_str(log(0.001)) + "|" +
                  to_str(log2(1024.0)) + "|" + to_str(log10(1000.0)))
        }
      `,
    ),
    script(
      "stdlib/trigonometry",
      "stdlib",
      `
        export fn main(action: string, inputs: map, button_index: i64) {
          @effect(to_str(sin(1.0)) + "|" + to_str(cos(1.0)) + "|" +
                  to_str(tan(0.5)) + "|" + to_str(sin(100.0)) + "|" +
                  to_str(cos(-42.5)))
        }
      `,
    ),
    script(
      "stdlib/inverse-trigonometry",
      "stdlib",
      `
        export fn main(action: string, inputs: map, button_index: i64) {
          @effect(to_str(atan(0.5)) + "|" + to_str(atan(100.0)) + "|" +
                  to_str(atan2(1.0, -1.0)) + "|" + to_str(asin(0.25)) + "|" +
                  to_str(acos(-0.75)))
        }
      `,
    ),
    script(
      "stdlib/pow-and-hypot",
      "stdlib",
      `
        export fn main(action: string, inputs: map, button_index: i64) {
          @effect(to_str(pow(2.0, 10.0)) + "|" + to_str(pow(1.5, -3.0)) + "|" +
                  to_str(pow(-2.0, 3.0)) + "|" + to_str(hypot(3.0, 4.0)) + "|" +
                  to_str(hypot(1.0e20, 1.0e20)))
        }
      `,
    ),
    script(
      "stdlib/utilities",
      "stdlib",
      `
        export fn main(action: string, inputs: map, button_index: i64) {
          @effect(to_str(min(1.0, 2.0)) + "|" + to_str(max(1.0, 2.0)) + "|" +
                  to_str(sign(-3.0)) + "|" + to_str(clamp(9.0, 0.0, 5.0)) + "|" +
                  to_str(lerp(0.0, 10.0, 0.3)) + "|" + to_str(PI()))
        }
      `,
    ),
  ];
}
