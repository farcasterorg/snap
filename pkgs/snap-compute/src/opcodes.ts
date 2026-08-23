/**
 * SnapVM instruction set — FIP: Snap Compute §3.3.
 *
 * Every opcode the spec defines is listed here, including ones the VM does not
 * execute yet. Bytecode validation (§3.5) has to recognize `YIELD` and the heap
 * opcodes in order to reject them in the wrong execution mode, so the numbering
 * cannot wait for the interpreter to catch up.
 */
export const Op = {
  // Stack operations
  NOP: 0x00,
  PUSH_NULL: 0x01,
  PUSH_TRUE: 0x02,
  PUSH_FALSE: 0x03,
  PUSH_I64: 0x04,
  PUSH_F64: 0x05,
  PUSH_STR: 0x06,
  PUSH_BYTES: 0x07,
  POP: 0x08,
  DUP: 0x09,
  SWAP: 0x0a,

  // Arithmetic
  ADD: 0x10,
  SUB: 0x11,
  MUL: 0x12,
  DIV: 0x13,
  MOD: 0x14,
  NEG: 0x15,
  SHL: 0x16,
  SHR: 0x17,
  BAND: 0x18,
  BOR: 0x19,
  BXOR: 0x1a,
  ABS: 0x1b,
  SQRT: 0x1c,
  FLOOR: 0x1d,
  CEIL: 0x1e,
  ROUND: 0x1f,

  // Comparison
  EQ: 0x20,
  NEQ: 0x21,
  LT: 0x22,
  GT: 0x23,
  LE: 0x24,
  GE: 0x25,
  NOT: 0x26,
  AND: 0x27,
  OR: 0x28,

  // Control flow
  JMP: 0x30,
  JMP_IF: 0x31,
  JMP_UNLESS: 0x32,
  CALL: 0x33,
  RET: 0x34,
  TRAP: 0x35,
  YIELD: 0x36,

  // Variables
  LOAD: 0x40,
  STORE: 0x41,
  GLOAD: 0x42,
  GSTORE: 0x43,

  // Collections
  ARRAY_NEW: 0x50,
  ARRAY_GET: 0x51,
  ARRAY_LEN: 0x52,
  ARRAY_PUSH: 0x53,
  ARRAY_SLICE: 0x54,
  MAP_NEW: 0x55,
  MAP_GET: 0x56,
  MAP_SET: 0x57,
  MAP_HAS: 0x58,
  MAP_KEYS: 0x59,
  MAP_DEL: 0x5a,
  INDEX: 0x5b,

  // Type conversion
  TO_I64: 0x60,
  TO_F64: 0x61,
  TO_STR: 0x62,
  TO_BOOL: 0x63,
  TYPEOF: 0x64,
  TO_F32: 0x65,

  // String operations
  STR_LEN: 0x70,
  STR_SLICE: 0x71,
  STR_FIND: 0x72,
  STR_UPPER: 0x73,
  STR_LOWER: 0x74,
  STR_SPLIT: 0x75,
  STR_JOIN: 0x76,
  STR_TRIM: 0x77,

  // Syscalls
  SYSCALL: 0x80,

  // Typed heap (§3.6)
  HEAP_ALLOC: 0x90,
  HEAP_FREE: 0x91,
  LOAD_I8: 0x92,
  LOAD_I16: 0x93,
  LOAD_I32: 0x94,
  LOAD_I64: 0x95,
  LOAD_U8: 0x96,
  LOAD_U16: 0x97,
  LOAD_U32: 0x98,
  LOAD_U64: 0x99,
  LOAD_F32: 0x9a,
  LOAD_F64: 0x9b,
  STORE_I8: 0x9c,
  STORE_I16: 0x9d,
  STORE_I32: 0x9e,
  STORE_I64: 0x9f,
  STORE_U8: 0xa0,
  STORE_U16: 0xa1,
  STORE_U32: 0xa2,
  STORE_U64: 0xa3,
  STORE_F32: 0xa4,
  STORE_F64: 0xa5,
  HEAP_LEN: 0xa6,
  HEAP_USED: 0xa7,
  HEAP_OFFSET: 0xa8,
} as const;

export type Opcode = (typeof Op)[keyof typeof Op];

/** Map opcode byte to mnemonic name. */
export const OP_NAME: Record<number, string> = {};
for (const [name, code] of Object.entries(Op)) {
  OP_NAME[code] = name.toLowerCase();
}

/** Every opcode byte the instruction set defines. */
export const KNOWN_OPCODES: ReadonlySet<number> = new Set(Object.values(Op));

/**
 * Opcodes that read or write the typed heap. Validation rejects these when the
 * module declares no heap (§3.5 rule 9).
 */
export const HEAP_OPCODES: ReadonlySet<number> = new Set([
  Op.HEAP_ALLOC,
  Op.HEAP_FREE,
  Op.LOAD_I8,
  Op.LOAD_I16,
  Op.LOAD_I32,
  Op.LOAD_I64,
  Op.LOAD_U8,
  Op.LOAD_U16,
  Op.LOAD_U32,
  Op.LOAD_U64,
  Op.LOAD_F32,
  Op.LOAD_F64,
  Op.STORE_I8,
  Op.STORE_I16,
  Op.STORE_I32,
  Op.STORE_I64,
  Op.STORE_U8,
  Op.STORE_U16,
  Op.STORE_U32,
  Op.STORE_U64,
  Op.STORE_F32,
  Op.STORE_F64,
  Op.HEAP_LEN,
  Op.HEAP_USED,
  Op.HEAP_OFFSET,
]);
