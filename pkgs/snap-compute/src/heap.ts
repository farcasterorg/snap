import { bitsToF32, f32ToBits, f64ToBits, bitsToF64 } from "./softfloat";

/**
 * The typed heap (FIP §3.6).
 *
 * A fixed-size sandboxed byte region with a VM-managed allocator. It exists so
 * mutation-heavy workloads — particles, entity pools, physics — do not allocate
 * a fresh immutable array or map on every update.
 *
 * Every rule here is a determinism rule. The heap contributes to the session
 * state root, so an allocator that reused a block in a different order, or left
 * a freed block unzeroed, would produce a different root for the same program
 * and get its checkpoints rejected. Nothing about this allocator may depend on
 * the host allocator, on iteration order, or on wall-clock behavior.
 */

export const HEAP_TYPE = {
  i8: 0,
  i16: 1,
  i32: 2,
  i64: 3,
  u8: 4,
  u16: 5,
  u32: 6,
  u64: 7,
  f32: 8,
  f64: 9,
  bool: 10,
  blob: 11,
} as const;

export type HeapTypeCode = (typeof HEAP_TYPE)[keyof typeof HEAP_TYPE];

/** Element widths in bytes, indexed by type code. */
export const HEAP_TYPE_WIDTH: readonly number[] = [
  1, // i8
  2, // i16
  4, // i32
  8, // i64
  1, // u8
  2, // u16
  4, // u32
  8, // u64
  4, // f32
  8, // f64
  1, // bool
  1, // blob
];

export const HEAP_TYPE_NAME: readonly string[] = [
  "i8", "i16", "i32", "i64", "u8", "u16", "u32", "u64", "f32", "f64", "bool", "blob",
];

// §3.6 limits.
export const MAX_SINGLE_ALLOCATION = 1024 * 1024;
export const MAX_LIVE_ALLOCATIONS = 65_536;
export const MAX_TYPED_ARRAY_LENGTH = 1_048_576;

/**
 * Smallest block, and the alignment every allocation gets.
 *
 * Eight bytes means an i64 or f64 at offset 0 of any allocation is naturally
 * aligned, and since size classes are powers of two every subsequent block
 * stays 8-aligned too.
 */
const MIN_BLOCK = 8;

interface Allocation {
  offset: number;
  /** Bytes the program may address — `count * width`. */
  byteLength: number;
  /** Bytes actually reserved, rounded up to the size class. */
  blockSize: number;
  typeCode: number;
  count: number;
}

export class HeapError extends Error {}

export class TypedHeap {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;

  /** Bump pointer: the first byte never yet handed out. */
  private top = 0;
  /** Highest `top` ever reached; bounds the canonical image. */
  private highWater = 0;

  /**
   * Free lists keyed by size class, each a LIFO stack of block offsets.
   *
   * §3.6 requires "size-classed free lists" with reuse in "deterministic LIFO
   * order". Classes are powers of two from 8 bytes to the 1 MiB single-alloc
   * maximum. Power-of-two classes waste up to half a block on awkward sizes;
   * that is the price of an allocator whose reuse order is trivially specified
   * and identical everywhere, which matters more here than occupancy.
   */
  private readonly freeLists: number[][];

  private readonly allocations = new Map<number, Allocation>();

  /**
   * Monotonically increasing handle counter.
   *
   * Handles are never reused. §3.6 requires that a freed handle traps "until it
   * is deterministically reallocated, at which point a new distinct handle is
   * issued" — so a program cannot resurrect a stale reference by freeing and
   * reallocating, even though the underlying bytes may well be the same block.
   */
  private nextHandle = 1;

  private liveBytes = 0;

  constructor(public readonly size: number) {
    if (size < 0) throw new HeapError("Heap size must be non-negative");
    this.bytes = new Uint8Array(size);
    this.view = new DataView(this.bytes.buffer);
    this.freeLists = Array.from({ length: SIZE_CLASS_COUNT }, () => []);
  }

  // ─── Allocation ──────────────────────────────────────

  alloc(typeCode: number, count: number): number {
    const width = HEAP_TYPE_WIDTH[typeCode];
    if (width === undefined) {
      throw new HeapError(`Unknown heap element type ${typeCode}`);
    }
    if (count < 0 || !Number.isInteger(count)) {
      throw new HeapError(`Invalid allocation count ${count}`);
    }
    if (count > MAX_TYPED_ARRAY_LENGTH) {
      throw new HeapError(
        `Allocation of ${count} elements exceeds the ${MAX_TYPED_ARRAY_LENGTH} element maximum`,
      );
    }

    const byteLength = count * width;
    if (byteLength > MAX_SINGLE_ALLOCATION) {
      throw new HeapError(
        `Allocation of ${byteLength} bytes exceeds the ${MAX_SINGLE_ALLOCATION} byte maximum`,
      );
    }
    if (this.allocations.size >= MAX_LIVE_ALLOCATIONS) {
      throw new HeapError(
        `Exceeded the ${MAX_LIVE_ALLOCATIONS} live allocation maximum`,
      );
    }

    const blockSize = Math.max(MIN_BLOCK, nextPowerOfTwo(byteLength || 1));
    const classIndex = sizeClassIndex(blockSize);

    let offset: number;
    const reusable = this.freeLists[classIndex]!;
    if (reusable.length > 0) {
      // LIFO: the most recently freed block of this class.
      offset = reusable.pop()!;
    } else {
      if (this.top + blockSize > this.size) {
        throw new HeapError(
          `Heap exhausted: ${blockSize} bytes requested, ${this.size - this.top} available`,
        );
      }
      offset = this.top;
      this.top += blockSize;
      if (this.top > this.highWater) this.highWater = this.top;
    }

    // Blocks are zeroed when freed and the bump region starts zeroed, so a
    // block handed out here is already all zeroes — including the padding
    // between `byteLength` and `blockSize`, which the state root commits to.

    const handle = this.nextHandle;
    if (handle > 0xffffffff) {
      throw new HeapError("Heap handle space exhausted");
    }
    this.nextHandle += 1;

    this.allocations.set(handle, { offset, byteLength, blockSize, typeCode, count });
    this.liveBytes += blockSize;
    return handle;
  }

  free(handle: number): void {
    const a = this.take(handle);
    // Zeroing on free is what makes the canonical image well-defined: §6.5
    // hashes the region up to the high-water mark "including zeroed padding and
    // zeroed free blocks", so a freed block must not retain its old contents.
    this.bytes.fill(0, a.offset, a.offset + a.blockSize);
    this.freeLists[sizeClassIndex(a.blockSize)]!.push(a.offset);
    this.allocations.delete(handle);
    this.liveBytes -= a.blockSize;
  }

  /** Element count of an allocation — `heap_len`. */
  lengthOf(handle: number): number {
    return this.take(handle).count;
  }

  /** Bytes currently held by live allocations — `heap_used`. */
  used(): number {
    return this.liveBytes;
  }

  typeOf(handle: number): number {
    return this.take(handle).typeCode;
  }

  // ─── Access ──────────────────────────────────────────

  private take(handle: number): Allocation {
    const a = this.allocations.get(handle);
    if (!a) {
      // Covers never-allocated, already-freed, and stale handles alike. A
      // freed handle is simply absent, and its block may already belong to a
      // different allocation under a different handle.
      throw new HeapError(`Invalid or freed heap reference ${handle}`);
    }
    return a;
  }

  /** Resolve a handle and byte offset to an absolute index, bounds-checked. */
  private at(handle: number, offset: number, width: number): number {
    const a = this.take(handle);
    if (!Number.isInteger(offset) || offset < 0) {
      throw new HeapError(`Invalid heap offset ${offset}`);
    }
    if (offset + width > a.byteLength) {
      throw new HeapError(
        `Heap access out of bounds: offset ${offset}+${width} exceeds ${a.byteLength}`,
      );
    }
    return a.offset + offset;
  }

  loadI8(h: number, o: number): bigint { return BigInt(this.view.getInt8(this.at(h, o, 1))); }
  loadI16(h: number, o: number): bigint { return BigInt(this.view.getInt16(this.at(h, o, 2), true)); }
  loadI32(h: number, o: number): bigint { return BigInt(this.view.getInt32(this.at(h, o, 4), true)); }
  loadI64(h: number, o: number): bigint { return this.view.getBigInt64(this.at(h, o, 8), true); }

  loadU8(h: number, o: number): bigint { return BigInt(this.view.getUint8(this.at(h, o, 1))); }
  loadU16(h: number, o: number): bigint { return BigInt(this.view.getUint16(this.at(h, o, 2), true)); }
  loadU32(h: number, o: number): bigint { return BigInt(this.view.getUint32(this.at(h, o, 4), true)); }

  /**
   * `load_u64` pushes "u64 reinterpreted as i64 (bit pattern preserved)" —
   * values above 2^63-1 come back negative rather than saturating.
   */
  loadU64(h: number, o: number): bigint {
    return BigInt.asIntN(64, this.view.getBigUint64(this.at(h, o, 8), true));
  }

  /**
   * Widening f32 to f64 is exact: every f32 is representable as an f64, so the
   * conversion rounds nothing and admits no implementation freedom (§3.3). Only
   * NaN needs normalizing.
   */
  loadF32(h: number, o: number): number {
    return bitsToF32(this.view.getUint32(this.at(h, o, 4), true));
  }

  loadF64(h: number, o: number): number {
    return bitsToF64(this.view.getBigUint64(this.at(h, o, 8), true));
  }

  storeI8(h: number, o: number, v: bigint): void { this.view.setInt8(this.at(h, o, 1), Number(BigInt.asIntN(8, v))); }
  storeI16(h: number, o: number, v: bigint): void { this.view.setInt16(this.at(h, o, 2), Number(BigInt.asIntN(16, v)), true); }
  storeI32(h: number, o: number, v: bigint): void { this.view.setInt32(this.at(h, o, 4), Number(BigInt.asIntN(32, v)), true); }
  storeI64(h: number, o: number, v: bigint): void { this.view.setBigInt64(this.at(h, o, 8), BigInt.asIntN(64, v), true); }

  storeU8(h: number, o: number, v: bigint): void { this.view.setUint8(this.at(h, o, 1), Number(BigInt.asUintN(8, v))); }
  storeU16(h: number, o: number, v: bigint): void { this.view.setUint16(this.at(h, o, 2), Number(BigInt.asUintN(16, v)), true); }
  storeU32(h: number, o: number, v: bigint): void { this.view.setUint32(this.at(h, o, 4), Number(BigInt.asUintN(32, v)), true); }
  storeU64(h: number, o: number, v: bigint): void { this.view.setBigUint64(this.at(h, o, 8), BigInt.asUintN(64, v), true); }

  /**
   * Narrowing to f32 is where divergence would otherwise be possible, so the
   * rounding is done by the pinned reference (§3.3, §9.1) rather than by the
   * host's float-to-float conversion. NaN is canonicalized on the way out.
   *
   * The caller must have already applied the reference's `roundF32`; this
   * writes the resulting value's f32 bit pattern.
   */
  storeF32(h: number, o: number, v: number): void {
    this.view.setUint32(this.at(h, o, 4), f32ToBits(v), true);
  }

  storeF64(h: number, o: number, v: number): void {
    this.view.setBigUint64(this.at(h, o, 8), f64ToBits(v), true);
  }

  // ─── Canonical image ─────────────────────────────────

  /**
   * The heap image hashed into the session state root (§6.5): "the heap byte
   * region from offset 0 to the current allocation high-water mark, including
   * zeroed padding and zeroed free blocks".
   *
   * Allocator bookkeeping — free lists, the handle table, the handle counter —
   * is deliberately not included, matching the spec. It does not need to be:
   * two implementations replaying the same instruction sequence from the same
   * starting state perform the same allocations in the same order and so hold
   * identical bookkeeping anyway.
   */
  image(): Uint8Array {
    return this.bytes.slice(0, this.highWater);
  }

  /** High-water mark, in bytes. Exposed for diagnostics and tests. */
  highWaterMark(): number {
    return this.highWater;
  }

  /** Number of live allocations. */
  liveCount(): number {
    return this.allocations.size;
  }

  // ─── Snapshot and restore ────────────────────────────

  /**
   * Full restorable state, including the allocator bookkeeping the canonical
   * image deliberately omits.
   *
   * The distinction matters. `image()` is consensus data: it is what the
   * session state root commits to, and §6.5 defines it as raw bytes only. This
   * snapshot is *local* data, stored by a client or node and looked up by that
   * root, so that "initialize SnapVM at `initial_session_root`" (§6.5 step 8)
   * means associating an already-stored session with its hash rather than
   * reconstructing one from it. A hash cannot be inverted; a content address
   * can be resolved.
   *
   * Because it never enters a hash, this encoding is free to carry free lists
   * and the handle table, which a replaying implementation would otherwise have
   * to rebuild by re-running the whole session from genesis.
   */
  snapshot(): HeapSnapshot {
    return {
      size: this.size,
      top: this.top,
      highWater: this.highWater,
      nextHandle: this.nextHandle,
      bytes: this.bytes.slice(0, this.highWater),
      freeLists: this.freeLists.map((list) => [...list]),
      allocations: Array.from(this.allocations.entries()).map(([handle, a]) => ({
        handle,
        ...a,
      })),
    };
  }

  static restore(snapshot: HeapSnapshot): TypedHeap {
    const heap = new TypedHeap(snapshot.size);
    heap.restoreFrom(snapshot);
    return heap;
  }

  /** Restore in place, for a heap already owned by a VM. */
  restoreFrom(snapshot: HeapSnapshot): void {
    if (snapshot.size !== this.size) {
      throw new HeapError(
        `Snapshot heap size ${snapshot.size} does not match ${this.size}`,
      );
    }
    this.bytes.fill(0);
    this.bytes.set(snapshot.bytes, 0);
    this.top = snapshot.top;
    this.highWater = snapshot.highWater;
    this.nextHandle = snapshot.nextHandle;
    for (let i = 0; i < this.freeLists.length; i++) {
      this.freeLists[i] = [...(snapshot.freeLists[i] ?? [])];
    }
    this.allocations.clear();
    let live = 0;
    for (const entry of snapshot.allocations) {
      const { handle, ...allocation } = entry;
      this.allocations.set(handle, allocation);
      live += allocation.blockSize;
    }
    this.liveBytes = live;
  }
}

export interface HeapSnapshot {
  size: number;
  top: number;
  highWater: number;
  nextHandle: number;
  /** Bytes up to the high-water mark; the rest of the region is zero. */
  bytes: Uint8Array;
  freeLists: number[][];
  allocations: Array<{ handle: number } & Allocation>;
}

// ─── Size classes ──────────────────────────────────────

function nextPowerOfTwo(n: number): number {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

/** log2(MAX_SINGLE_ALLOCATION) - log2(MIN_BLOCK) + 1 */
const SIZE_CLASS_COUNT = 18;

function sizeClassIndex(blockSize: number): number {
  let index = 0;
  let size = MIN_BLOCK;
  while (size < blockSize) {
    size *= 2;
    index += 1;
  }
  if (index >= SIZE_CLASS_COUNT) {
    throw new HeapError(`Block size ${blockSize} exceeds the largest size class`);
  }
  return index;
}
