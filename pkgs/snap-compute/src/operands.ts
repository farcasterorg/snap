import { Op } from "./opcodes";

/**
 * Immediate-operand layout per opcode.
 *
 * The assembler, the bytecode validator, and the interpreter all need to agree
 * on how many bytes follow an opcode. Keeping that in one table means a new
 * instruction cannot be added to two of the three and silently desync the
 * decode of everything after it.
 */
export type ImmediateKind =
  | "u8"
  | "u16"
  | "u32"
  | "i32"
  | "i64"
  | "f64";

export const IMMEDIATE_WIDTH: Record<ImmediateKind, number> = {
  u8: 1,
  u16: 2,
  u32: 4,
  i32: 4,
  i64: 8,
  f64: 8,
};

/** Opcodes with no entry take no immediates. */
export const OP_IMMEDIATES: Record<number, readonly ImmediateKind[]> = {
  [Op.PUSH_I64]: ["i64"],
  [Op.PUSH_F64]: ["f64"],
  [Op.PUSH_STR]: ["u32"],
  [Op.PUSH_BYTES]: ["u32"],

  [Op.JMP]: ["i32"],
  [Op.JMP_IF]: ["i32"],
  [Op.JMP_UNLESS]: ["i32"],
  [Op.CALL]: ["u32"],

  [Op.LOAD]: ["u16"],
  [Op.STORE]: ["u16"],
  [Op.GLOAD]: ["u16"],
  [Op.GSTORE]: ["u16"],

  [Op.ARRAY_NEW]: ["u16"],
  [Op.MAP_NEW]: ["u16"],

  [Op.SYSCALL]: ["u16"],

  // heap_alloc <u8 type> <u32 count>
  [Op.HEAP_ALLOC]: ["u8", "u32"],

  // Typed loads and stores carry a static byte offset added to the HEAP_REF
  // base, so a struct field access is one instruction (§3.6).
  [Op.LOAD_I8]: ["u32"],
  [Op.LOAD_I16]: ["u32"],
  [Op.LOAD_I32]: ["u32"],
  [Op.LOAD_I64]: ["u32"],
  [Op.LOAD_U8]: ["u32"],
  [Op.LOAD_U16]: ["u32"],
  [Op.LOAD_U32]: ["u32"],
  [Op.LOAD_U64]: ["u32"],
  [Op.LOAD_F32]: ["u32"],
  [Op.LOAD_F64]: ["u32"],
  [Op.STORE_I8]: ["u32"],
  [Op.STORE_I16]: ["u32"],
  [Op.STORE_I32]: ["u32"],
  [Op.STORE_I64]: ["u32"],
  [Op.STORE_U8]: ["u32"],
  [Op.STORE_U16]: ["u32"],
  [Op.STORE_U32]: ["u32"],
  [Op.STORE_U64]: ["u32"],
  [Op.STORE_F32]: ["u32"],
  [Op.STORE_F64]: ["u32"],
};

const EMPTY: readonly ImmediateKind[] = [];

export function immediatesFor(op: number): readonly ImmediateKind[] {
  return OP_IMMEDIATES[op] ?? EMPTY;
}

/** Total encoded size of an instruction: opcode byte plus its immediates. */
export function instructionSize(op: number): number {
  let size = 1;
  for (const kind of immediatesFor(op)) size += IMMEDIATE_WIDTH[kind];
  return size;
}
