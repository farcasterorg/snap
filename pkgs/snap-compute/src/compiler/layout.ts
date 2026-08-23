import { HEAP_TYPE, HEAP_TYPE_WIDTH } from "../heap";
import type { HeapTypeRef, StructDecl } from "./ast";

/**
 * Struct layout (FIP §3.6).
 *
 * "Struct fields are laid out in declaration order, each field aligned to its
 * own width, with trailing padding to the largest member alignment. Padding
 * bytes are always zero and are included in the state root hash, so layout is
 * part of the verified surface and cannot be used as a covert channel."
 *
 * That last clause is why this is compiler code rather than a convenience: two
 * implementations that lay out the same struct differently produce different
 * heap images, and therefore different session state roots, for identical
 * programs. Layout is consensus.
 */

/** Storage-width type names usable as struct fields (§3.6). */
export const STORAGE_TYPES: Record<string, { code: number; width: number }> = {
  i8: { code: HEAP_TYPE.i8, width: 1 },
  i16: { code: HEAP_TYPE.i16, width: 2 },
  i32: { code: HEAP_TYPE.i32, width: 4 },
  i64: { code: HEAP_TYPE.i64, width: 8 },
  u8: { code: HEAP_TYPE.u8, width: 1 },
  u16: { code: HEAP_TYPE.u16, width: 2 },
  u32: { code: HEAP_TYPE.u32, width: 4 },
  u64: { code: HEAP_TYPE.u64, width: 8 },
  f32: { code: HEAP_TYPE.f32, width: 4 },
  f64: { code: HEAP_TYPE.f64, width: 8 },
  bool: { code: HEAP_TYPE.bool, width: 1 },
};

export function isStorageType(name: string): boolean {
  return name in STORAGE_TYPES;
}

export interface FieldLayout {
  name: string;
  /** Byte offset from the start of the struct. */
  offset: number;
  /** Storage type name, e.g. `"f32"`. */
  type: string;
  width: number;
}

export interface StructLayout {
  name: string;
  fields: Map<string, FieldLayout>;
  /** Total size including trailing padding — the stride of an array of these. */
  size: number;
  /** Largest member alignment. */
  alignment: number;
}

export class LayoutError extends Error {}

/**
 * Compute layouts for every declared struct.
 *
 * Nested structs are not supported: §3.6 describes compound data as built on
 * `blob` allocations with storage-typed fields, and every example uses flat
 * structs. Allowing nesting would require deciding whether an inner struct is
 * inlined or referenced, which the spec does not say.
 */
export function layOutStructs(structs: readonly StructDecl[]): Map<string, StructLayout> {
  const layouts = new Map<string, StructLayout>();

  for (const decl of structs) {
    if (layouts.has(decl.name)) {
      throw new LayoutError(`Duplicate struct "${decl.name}"`);
    }
    if (decl.fields.length === 0) {
      throw new LayoutError(`Struct "${decl.name}" has no fields`);
    }

    const fields = new Map<string, FieldLayout>();
    let offset = 0;
    let alignment = 1;

    for (const field of decl.fields) {
      const storage = STORAGE_TYPES[field.type.name];
      if (!storage) {
        throw new LayoutError(
          `Struct "${decl.name}" field "${field.name}": "${field.type.name}" is not a storage type`,
        );
      }
      if (fields.has(field.name)) {
        throw new LayoutError(
          `Struct "${decl.name}" has duplicate field "${field.name}"`,
        );
      }

      // Align to the field's own width.
      const padding = (storage.width - (offset % storage.width)) % storage.width;
      offset += padding;

      fields.set(field.name, {
        name: field.name,
        offset,
        type: field.type.name,
        width: storage.width,
      });

      offset += storage.width;
      if (storage.width > alignment) alignment = storage.width;
    }

    // Trailing padding to the largest member alignment, so that an array of
    // these keeps every element aligned.
    const tail = (alignment - (offset % alignment)) % alignment;
    layouts.set(decl.name, {
      name: decl.name,
      fields,
      size: offset + tail,
      alignment,
    });
  }

  return layouts;
}

/** Size in bytes of a heap type reference: a storage width or a struct. */
export function sizeOf(
  type: HeapTypeRef,
  layouts: ReadonlyMap<string, StructLayout>,
): number {
  const storage = STORAGE_TYPES[type.name];
  if (storage) return storage.width;
  const layout = layouts.get(type.name);
  if (layout) return layout.size;
  throw new LayoutError(`Unknown type "${type.name}"`);
}

/**
 * The `heap_alloc` type code and element count for allocating `count` of a type.
 *
 * A struct allocates as a `blob` of the right byte length, per §3.6: "Compound
 * data — `struct` and `array<T>` — is built on `blob` allocations with
 * compiler-assigned static offsets."
 */
export function allocationFor(
  type: HeapTypeRef,
  count: number,
  layouts: ReadonlyMap<string, StructLayout>,
): { typeCode: number; count: number } {
  const storage = STORAGE_TYPES[type.name];
  if (storage) return { typeCode: storage.code, count };

  const layout = layouts.get(type.name);
  if (!layout) throw new LayoutError(`Unknown type "${type.name}"`);
  return { typeCode: HEAP_TYPE.blob, count: layout.size * count };
}

/** Width in bytes of a storage type, for load/store selection. */
export function storageWidth(name: string): number {
  const storage = STORAGE_TYPES[name];
  if (!storage) throw new LayoutError(`"${name}" is not a storage type`);
  return storage.width;
}

export { HEAP_TYPE_WIDTH };
