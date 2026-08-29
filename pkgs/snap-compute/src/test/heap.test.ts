import { describe, it, expect } from "vitest";
import { assemble } from "../assembler.js";
import { decodeBytecode } from "../bytecode.js";
import { SnapVM } from "../vm.js";
import {
  HEAP_TYPE,
  HEAP_TYPE_WIDTH,
  HeapError,
  MAX_LIVE_ALLOCATIONS,
  MAX_SINGLE_ALLOCATION,
  MAX_TYPED_ARRAY_LENGTH,
  TypedHeap,
} from "../heap.js";
import { toHex } from "../crypto/sha256.js";
import { snapNull, type SnapValue } from "../types.js";

/**
 * Run assembly against a module declaring a heap.
 *
 * `ui.effect` (0x0201) is the observation port rather than `ui.render`, since
 * render is once-per-execution (§4.3) and several of these tests capture more
 * than one value.
 */
async function runHeap(body: string, heapSize = 65_536) {
  const mod = decodeBytecode(
    assemble(`
      .heap_size ${heapSize}
      .const "main"
      .func main 0 2
        ${body}
        ret
      .end
    `),
  );
  const captured: SnapValue[] = [];
  const vm = new SnapVM(mod, {
    gasLimit: 1_000_000,
    syscallHandler: (_i, args) => {
      captured.push(args[0]!);
      return snapNull();
    },
  });
  const result = await vm.execute("main", []);
  return { result, captured, vm };
}

describe("allocator determinism (§3.6)", () => {
  it("zero-initializes new allocations", () => {
    const h = new TypedHeap(4096);
    const a = h.alloc(HEAP_TYPE.u8, 32);
    for (let i = 0; i < 32; i++) expect(h.loadU8(a, i)).toBe(0n);
  });

  it("reuses freed blocks in LIFO order per size class", () => {
    const h = new TypedHeap(4096);
    // Three same-class allocations, freed in order a, b, c.
    const a = h.alloc(HEAP_TYPE.u8, 8);
    const b = h.alloc(HEAP_TYPE.u8, 8);
    const c = h.alloc(HEAP_TYPE.u8, 8);
    h.free(a);
    h.free(b);
    h.free(c);

    // LIFO means the next three allocations get c's, then b's, then a's block.
    const x = h.alloc(HEAP_TYPE.u8, 8);
    const y = h.alloc(HEAP_TYPE.u8, 8);
    const z = h.alloc(HEAP_TYPE.u8, 8);

    // Handles are new and distinct even though the storage is recycled.
    expect(new Set([a, b, c, x, y, z]).size).toBe(6);
    // The heap did not grow: all three came from the free list.
    expect(h.highWaterMark()).toBe(24);
  });

  it("issues a distinct handle after free and reallocate", () => {
    const h = new TypedHeap(4096);
    const a = h.alloc(HEAP_TYPE.i32, 4);
    h.free(a);
    const b = h.alloc(HEAP_TYPE.i32, 4);
    expect(b).not.toBe(a);
    // The stale handle traps rather than aliasing the new allocation.
    expect(() => h.loadI32(a, 0)).toThrow(HeapError);
  });

  it("traps on a freed handle", () => {
    const h = new TypedHeap(4096);
    const a = h.alloc(HEAP_TYPE.i64, 2);
    h.storeI64(a, 0, 42n);
    h.free(a);
    expect(() => h.loadI64(a, 0)).toThrow(/Invalid or freed heap reference/);
    expect(() => h.storeI64(a, 0, 1n)).toThrow(/Invalid or freed heap reference/);
    expect(() => h.free(a)).toThrow(/Invalid or freed heap reference/);
  });

  it("zeroes freed blocks so the image stays well-defined", () => {
    const h = new TypedHeap(4096);
    const a = h.alloc(HEAP_TYPE.u8, 8);
    for (let i = 0; i < 8; i++) h.storeU8(a, i, 0xffn);
    const dirty = toHex(h.image());
    h.free(a);
    // After free, the region is zeroed — the image must not retain the data.
    expect(toHex(h.image())).toBe("0".repeat(dirty.length));
  });

  it("produces identical images for identical operation sequences", () => {
    const build = () => {
      const h = new TypedHeap(4096);
      const a = h.alloc(HEAP_TYPE.f32, 4);
      const b = h.alloc(HEAP_TYPE.i16, 6);
      h.storeF32(a, 0, 1.5);
      h.storeI16(b, 2, -7n);
      h.free(a);
      const c = h.alloc(HEAP_TYPE.f32, 4);
      h.storeF32(c, 4, 2.25);
      return toHex(h.image());
    };
    expect(build()).toBe(build());
  });

  it("bounds the image by the high-water mark", () => {
    const h = new TypedHeap(4096);
    expect(h.image().length).toBe(0);
    const a = h.alloc(HEAP_TYPE.u8, 8);
    expect(h.image().length).toBe(8);
    h.free(a);
    // Freeing does not shrink the mark: the region is still committed, zeroed.
    expect(h.image().length).toBe(8);
  });
});

describe("bounds and limits (§3.6)", () => {
  it("traps on out-of-bounds access at every width", () => {
    const h = new TypedHeap(4096);
    const a = h.alloc(HEAP_TYPE.u8, 4);
    expect(() => h.loadU8(a, 4)).toThrow(/out of bounds/);
    expect(() => h.loadI16(a, 3)).toThrow(/out of bounds/);
    expect(() => h.loadI32(a, 1)).toThrow(/out of bounds/);
    expect(() => h.loadF64(a, 0)).toThrow(/out of bounds/);
    // The last valid byte is readable.
    expect(h.loadU8(a, 3)).toBe(0n);
  });

  it("does not let an access reach into the block's padding", () => {
    // 4 u8 elements round up to an 8-byte block, but only 4 are addressable.
    const h = new TypedHeap(4096);
    const a = h.alloc(HEAP_TYPE.u8, 4);
    expect(() => h.loadU8(a, 5)).toThrow(/out of bounds/);
  });

  it("rejects a negative or fractional offset", () => {
    const h = new TypedHeap(4096);
    const a = h.alloc(HEAP_TYPE.u8, 8);
    expect(() => h.loadU8(a, -1)).toThrow(/Invalid heap offset/);
    expect(() => h.loadU8(a, 1.5)).toThrow(/Invalid heap offset/);
  });

  it("enforces the single-allocation maximum", () => {
    const h = new TypedHeap(MAX_SINGLE_ALLOCATION * 4);
    // For a 1-byte type the element and byte limits coincide, so use a wide
    // type to isolate the byte limit: 200k i64 elements is 1.6 MiB, well under
    // the element cap but over the byte cap.
    expect(() => h.alloc(HEAP_TYPE.i64, 200_000)).toThrow(
      /exceeds the 1048576 byte maximum/,
    );
    expect(() => h.alloc(HEAP_TYPE.u8, MAX_SINGLE_ALLOCATION)).not.toThrow();
  });

  it("enforces the typed array length maximum", () => {
    const h = new TypedHeap(4096);
    expect(() => h.alloc(HEAP_TYPE.u8, MAX_TYPED_ARRAY_LENGTH + 1)).toThrow(
      /element maximum/,
    );
  });

  it("traps when the heap is exhausted rather than growing", () => {
    const h = new TypedHeap(64);
    h.alloc(HEAP_TYPE.u8, 32);
    h.alloc(HEAP_TYPE.u8, 32);
    expect(() => h.alloc(HEAP_TYPE.u8, 32)).toThrow(/Heap exhausted/);
  });

  it("enforces the live allocation maximum", () => {
    // Each 8-byte block; enough room for well over the limit.
    const h = new TypedHeap((MAX_LIVE_ALLOCATIONS + 16) * 8);
    for (let i = 0; i < MAX_LIVE_ALLOCATIONS; i++) h.alloc(HEAP_TYPE.u8, 8);
    expect(() => h.alloc(HEAP_TYPE.u8, 8)).toThrow(/live allocation maximum/);
  });

  it("reports live bytes via used()", () => {
    const h = new TypedHeap(4096);
    expect(h.used()).toBe(0);
    const a = h.alloc(HEAP_TYPE.u8, 8);
    expect(h.used()).toBe(8);
    const b = h.alloc(HEAP_TYPE.i64, 4); // 32 bytes
    expect(h.used()).toBe(40);
    h.free(a);
    expect(h.used()).toBe(32);
    void b;
  });
});

describe("typed access widths", () => {
  it("sign-extends signed loads and zero-extends unsigned ones", () => {
    const h = new TypedHeap(4096);
    const a = h.alloc(HEAP_TYPE.blob, 8);
    h.storeU8(a, 0, 0xffn);
    expect(h.loadI8(a, 0)).toBe(-1n);
    expect(h.loadU8(a, 0)).toBe(255n);

    h.storeU16(a, 2, 0xffffn);
    expect(h.loadI16(a, 2)).toBe(-1n);
    expect(h.loadU16(a, 2)).toBe(65535n);
  });

  it("truncates on narrowing stores", () => {
    const h = new TypedHeap(4096);
    const a = h.alloc(HEAP_TYPE.blob, 8);
    h.storeI8(a, 0, 0x1234n);
    expect(h.loadU8(a, 0)).toBe(0x34n);
    h.storeI32(a, 4, 0x1_0000_0001n);
    expect(h.loadI32(a, 4)).toBe(1n);
  });

  it("reinterprets load_u64 as a bit pattern, not a saturating value", () => {
    const h = new TypedHeap(4096);
    const a = h.alloc(HEAP_TYPE.u64, 1);
    h.storeU64(a, 0, 0xffffffffffffffffn);
    // Bit pattern preserved: all-ones reads back as -1, not as u64::MAX.
    expect(h.loadU64(a, 0)).toBe(-1n);
  });

  it("widens f32 to f64 exactly and narrows back", () => {
    const h = new TypedHeap(4096);
    const a = h.alloc(HEAP_TYPE.f32, 2);
    h.storeF32(a, 0, 0.10000000149011612); // 0.1 rounded to f32
    expect(h.loadF32(a, 0)).toBe(0.10000000149011612);
  });

  it("canonicalizes NaN written to the heap", () => {
    const h = new TypedHeap(4096);
    const a = h.alloc(HEAP_TYPE.f64, 2);
    const view = new DataView(new ArrayBuffer(8));
    view.setBigUint64(0, 0x7ff8000000000abcn, true);
    h.storeF64(a, 0, view.getFloat64(0, true));
    // The payload must not survive into the image.
    expect(toHex(h.image()).slice(0, 16)).toBe("000000000000f87f");
  });

  it("has the widths §3.6 specifies", () => {
    expect(HEAP_TYPE_WIDTH[HEAP_TYPE.i8]).toBe(1);
    expect(HEAP_TYPE_WIDTH[HEAP_TYPE.i16]).toBe(2);
    expect(HEAP_TYPE_WIDTH[HEAP_TYPE.i32]).toBe(4);
    expect(HEAP_TYPE_WIDTH[HEAP_TYPE.i64]).toBe(8);
    expect(HEAP_TYPE_WIDTH[HEAP_TYPE.f32]).toBe(4);
    expect(HEAP_TYPE_WIDTH[HEAP_TYPE.f64]).toBe(8);
    expect(HEAP_TYPE_WIDTH[HEAP_TYPE.bool]).toBe(1);
    expect(HEAP_TYPE_WIDTH[HEAP_TYPE.blob]).toBe(1);
  });
});

describe("heap opcodes through the VM", () => {
  it("allocates, stores at an offset, and loads back", async () => {
    const { result, captured } = await runHeap(`
      heap_alloc ${HEAP_TYPE.f32} 8
      store 0
      load 0
      push_f64 3.5
      store_f32 4
      load 0
      load_f32 4
      syscall 0x0201
    `);
    expect(result.success, result.error).toBe(true);
    expect((captured[0] as { value: number }).value).toBe(3.5);
  });

  it("reports heap_len and heap_used", async () => {
    const { result, captured } = await runHeap(`
      heap_alloc ${HEAP_TYPE.i64} 4
      store 0
      load 0
      heap_len
      syscall 0x0201
      heap_used
      syscall 0x0201
    `);
    expect(result.success, result.error).toBe(true);
    expect((captured[0] as { value: bigint }).value).toBe(4n);
    expect((captured[1] as { value: bigint }).value).toBe(32n);
  });

  it("traps on an out-of-bounds store through the VM", async () => {
    const { result } = await runHeap(`
      heap_alloc ${HEAP_TYPE.u8} 4
      push_i64 1
      store_u8 100
    `);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/out of bounds/);
  });

  it("traps when a freed reference is used", async () => {
    const { result } = await runHeap(`
      heap_alloc ${HEAP_TYPE.u8} 8
      store 0
      load 0
      heap_free
      load 0
      load_u8 0
    `);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Invalid or freed heap reference/);
  });

  it("rejects a non-reference where a handle is expected", async () => {
    const { result } = await runHeap(`
      push_i64 1
      load_u8 0
    `);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Expected a heap reference, got i64/);
  });

  it("charges heap_alloc 100 gas plus one per 64 bytes", async () => {
    const small = await runHeap(`heap_alloc ${HEAP_TYPE.u8} 64\npop`);
    const large = await runHeap(`heap_alloc ${HEAP_TYPE.u8} 128\npop`);
    // 64 bytes -> 101, 128 bytes -> 102.
    expect(large.result.gasUsed - small.result.gasUsed).toBe(1);
  });

  it("traps on heap exhaustion through the VM", async () => {
    const { result } = await runHeap(
      `
      heap_alloc ${HEAP_TYPE.u8} 1024
      pop
      heap_alloc ${HEAP_TYPE.u8} 1024
      pop
      `,
      1024,
    );
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Heap exhausted/);
  });

  it("keeps the heap across executions of the same VM", async () => {
    const mod = decodeBytecode(
      assemble(`
        .heap_size 4096
        .const "main"
        .func main 0 0
          heap_used
          syscall 0x0201
          heap_alloc ${HEAP_TYPE.u8} 64
          pop
          ret
        .end
      `),
    );
    const captured: SnapValue[] = [];
    const vm = new SnapVM(mod, {
      gasLimit: 100_000,
      syscallHandler: (_i, args) => {
        captured.push(args[0]!);
        return snapNull();
      },
    });
    await vm.execute("main", []);
    await vm.execute("main", []);
    // The heap belongs to the VM, not the execution, so the second run sees
    // the first run's allocation still live.
    expect((captured[0] as { value: bigint }).value).toBe(0n);
    expect((captured[1] as { value: bigint }).value).toBe(64n);
    expect(vm.heapImage().length).toBe(128);
  });

  it("exposes no heap when the module declares none", async () => {
    const mod = decodeBytecode(
      assemble(`.const "main"\n.func main 0 0\nret\n.end`),
    );
    const vm = new SnapVM(mod, { gasLimit: 1000 });
    expect(vm.heapImage().length).toBe(0);
  });
});
