import { HEAP_OPCODES, KNOWN_OPCODES, Op, OP_NAME } from "./opcodes";
import { immediatesFor, instructionSize } from "./operands";
import { sha256 } from "./crypto/sha256";

const MAGIC = [0x53, 0x4e, 0x41, 0x50]; // "SNAP"

/** Header is fixed-width; §3.4. */
export const HEADER_SIZE = 24;

export const BYTECODE_VERSION = 1;

export const MAX_BYTECODE_SIZE = 256 * 1024;
export const MAX_CONST_POOL_SIZE = 64 * 1024;
export const MAX_SESSION_GLOBALS = 256;
export const MAX_HEAP_SIZE = 16 * 1024 * 1024;
export const MAX_TICK_RATE = 120;

/** Header `flags` bit 0 — the module uses HTTP syscalls and is nondeterministic. */
export const FLAG_NONDETERMINISTIC = 1 << 0;

export type ExecutionMode = "finite" | "continuous";

const MODE_CODE: Record<ExecutionMode, number> = { finite: 0, continuous: 1 };
const MODE_NAME: Record<number, ExecutionMode> = { 0: "finite", 1: "continuous" };

export interface SnapBytecodeModule {
  version: number;
  flags: number;
  executionMode: ExecutionMode;
  /** Simulation ticks per second; 0 in finite mode (§3.4). */
  tickRate: number;
  /** Typed heap size in bytes; 0 requests no heap. */
  heapSize: number;
  constants: Array<{ type: "string" | "bytes"; data: Uint8Array }>;
  functions: Array<{
    name: string;
    arity: number;
    locals: number;
    code: Uint8Array;
  }>;
}

class Reader {
  private view: DataView;
  public pos: number;
  constructor(private buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.pos = 0;
  }
  private need(n: number) {
    if (this.pos + n > this.buf.length) {
      throw new Error("Truncated bytecode: read past end of buffer");
    }
  }
  u8(): number {
    this.need(1);
    return this.buf[this.pos++]!;
  }
  u16(): number {
    this.need(2);
    const v = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }
  u32(): number {
    this.need(4);
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }
  bytes(n: number): Uint8Array {
    this.need(n);
    const slice = this.buf.slice(this.pos, this.pos + n);
    this.pos += n;
    return slice;
  }
}

class Writer {
  private chunks: Uint8Array[] = [];
  private len = 0;
  u8(v: number) {
    this.chunks.push(new Uint8Array([v & 0xff]));
    this.len += 1;
  }
  u16(v: number) {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, v, true);
    this.chunks.push(b);
    this.len += 2;
  }
  u32(v: number) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v, true);
    this.chunks.push(b);
    this.len += 4;
  }
  bytes(data: Uint8Array) {
    this.chunks.push(data);
    this.len += data.length;
  }
  size(): number {
    return this.len;
  }
  build(): Uint8Array {
    const out = new Uint8Array(this.len);
    let off = 0;
    for (const c of this.chunks) {
      out.set(c, off);
      off += c.length;
    }
    return out;
  }
}

export function decodeBytecode(data: Uint8Array): SnapBytecodeModule {
  if (data.length > MAX_BYTECODE_SIZE) {
    throw new Error(
      `Bytecode exceeds max size (${data.length} > ${MAX_BYTECODE_SIZE})`,
    );
  }
  if (data.length < HEADER_SIZE) {
    throw new Error("Bytecode shorter than header");
  }

  const r = new Reader(data);

  for (let i = 0; i < 4; i++) {
    if (r.u8() !== MAGIC[i]) throw new Error("Invalid magic bytes");
  }
  const version = r.u16();
  if (version !== BYTECODE_VERSION) {
    throw new Error(`Unsupported bytecode version: ${version}`);
  }
  const flags = r.u16();
  if ((flags & ~FLAG_NONDETERMINISTIC) !== 0) {
    throw new Error("Reserved header flag bits must be zero");
  }
  const modeCode = r.u8();
  const executionMode = MODE_NAME[modeCode];
  if (executionMode === undefined) {
    throw new Error(`Unknown execution_mode in header: ${modeCode}`);
  }
  const reserved = r.u8();
  if (reserved !== 0) throw new Error("Reserved header byte must be zero");
  const tickRate = r.u16();
  const heapSize = r.u32();
  const constOffset = r.u32();
  const funcOffset = r.u32();

  if (executionMode === "finite" && tickRate !== 0) {
    throw new Error("tick_rate must be 0 in finite mode");
  }
  if (executionMode === "continuous" && (tickRate === 0 || tickRate > MAX_TICK_RATE)) {
    throw new Error(`tick_rate out of range: ${tickRate}`);
  }
  if (heapSize > MAX_HEAP_SIZE) {
    throw new Error(`heap_size exceeds maximum (${heapSize} > ${MAX_HEAP_SIZE})`);
  }
  if (constOffset > data.length || funcOffset > data.length) {
    throw new Error("Invalid section offsets");
  }
  if (constOffset < HEADER_SIZE || funcOffset < HEADER_SIZE) {
    throw new Error("Section offsets overlap the header");
  }

  // Constant pool
  r.pos = constOffset;
  const constCount = r.u32();
  const constants: SnapBytecodeModule["constants"] = [];
  for (let i = 0; i < constCount; i++) {
    const tag = r.u8();
    if (tag !== 0 && tag !== 1) {
      throw new Error(`Constant ${i} has unknown type tag ${tag}`);
    }
    const type = tag === 0 ? ("string" as const) : ("bytes" as const);
    const len = r.u32();
    const d = r.bytes(len);
    constants.push({ type, data: d });
  }

  const constPoolSize = r.pos - constOffset;
  if (constPoolSize > MAX_CONST_POOL_SIZE) {
    throw new Error(
      `Constant pool exceeds max size (${constPoolSize} > ${MAX_CONST_POOL_SIZE})`,
    );
  }

  // Function table
  r.pos = funcOffset;
  const funcCount = r.u32();
  const functions: SnapBytecodeModule["functions"] = [];
  for (let i = 0; i < funcCount; i++) {
    const nameIdx = r.u32();
    if (nameIdx >= constants.length) {
      throw new Error(`Function ${i} references out-of-bounds constant ${nameIdx}`);
    }
    const arity = r.u16();
    const locals = r.u16();
    const codeLen = r.u32();
    const code = r.bytes(codeLen);
    const nameConst = constants[nameIdx];
    if (!nameConst || nameConst.type !== "string") {
      throw new Error(`Function ${i} references invalid constant ${nameIdx}`);
    }
    const name = new TextDecoder().decode(nameConst.data);
    functions.push({ name, arity, locals, code });
  }

  const mod: SnapBytecodeModule = {
    version,
    flags,
    executionMode,
    tickRate,
    heapSize,
    constants,
    functions,
  };

  validateModule(mod);
  return mod;
}

export function encodeBytecode(mod: SnapBytecodeModule): Uint8Array {
  const constWriter = new Writer();
  constWriter.u32(mod.constants.length);
  for (const c of mod.constants) {
    constWriter.u8(c.type === "string" ? 0 : 1);
    constWriter.u32(c.data.length);
    constWriter.bytes(c.data);
  }
  const constBytes = constWriter.build();

  const funcWriter = new Writer();
  funcWriter.u32(mod.functions.length);
  for (const f of mod.functions) {
    const nameIdx = mod.constants.findIndex(
      (c) => c.type === "string" && new TextDecoder().decode(c.data) === f.name,
    );
    if (nameIdx < 0) {
      throw new Error(`Function name "${f.name}" not in constant pool`);
    }
    funcWriter.u32(nameIdx);
    funcWriter.u16(f.arity);
    funcWriter.u16(f.locals);
    funcWriter.u32(f.code.length);
    funcWriter.bytes(f.code);
  }
  const funcBytes = funcWriter.build();

  const constOffset = HEADER_SIZE;
  const funcOffset = constOffset + constBytes.length;

  const header = new Writer();
  for (const b of MAGIC) header.u8(b);
  header.u16(mod.version);
  header.u16(mod.flags);
  header.u8(MODE_CODE[mod.executionMode]);
  header.u8(0); // reserved
  header.u16(mod.tickRate);
  header.u32(mod.heapSize);
  header.u32(constOffset);
  header.u32(funcOffset);

  const out = new Uint8Array(HEADER_SIZE + constBytes.length + funcBytes.length);
  out.set(header.build(), 0);
  out.set(constBytes, constOffset);
  out.set(funcBytes, funcOffset);
  return out;
}

/**
 * Content address of a module: SHA-256 over the full byte sequence including
 * the header (§3.4).
 */
export function bytecodeHash(data: Uint8Array): Uint8Array {
  return sha256(data);
}

/**
 * Structural validation — §3.5 rules 4, 5, 6, 7, 8, 9.
 *
 * Rules 1, 2, 3 and 10 (magic, version, header parameters, size) are enforced
 * during decode, where the raw bytes are still in hand.
 */
export function validateModule(mod: SnapBytecodeModule): void {
  const funcCount = mod.functions.length;

  for (let fi = 0; fi < funcCount; fi++) {
    const func = mod.functions[fi]!;
    const code = func.code;
    const where = `function "${func.name}"`;
    const localSlots = func.arity + func.locals;

    // Walk the instruction stream. A decode that lands mid-instruction means
    // the stream is malformed, which the boundary set below also catches for
    // jump targets.
    const boundaries = new Set<number>([0]);
    let ip = 0;
    while (ip < code.length) {
      const op = code[ip]!;
      if (!KNOWN_OPCODES.has(op)) {
        throw new Error(
          `${where}: unknown opcode 0x${op.toString(16).padStart(2, "0")} at ${ip}`,
        );
      }

      const size = instructionSize(op);
      if (ip + size > code.length) {
        throw new Error(`${where}: truncated instruction ${OP_NAME[op]} at ${ip}`);
      }

      // Rule 8 — `yield` only in continuous mode.
      if (op === Op.YIELD && mod.executionMode !== "continuous") {
        throw new Error(`${where}: yield requires execution_mode "continuous"`);
      }
      // Rule 9 — heap opcodes only when a heap is declared.
      if (HEAP_OPCODES.has(op) && mod.heapSize === 0) {
        throw new Error(`${where}: ${OP_NAME[op]} requires heap_size > 0`);
      }

      const view = new DataView(code.buffer, code.byteOffset, code.byteLength);
      let operandAt = ip + 1;
      for (const kind of immediatesFor(op)) {
        switch (kind) {
          case "u32": {
            const v = view.getUint32(operandAt, true);
            // Rule 6 — constant pool indices in bounds.
            if (op === Op.PUSH_STR || op === Op.PUSH_BYTES) {
              const c = mod.constants[v];
              if (!c) {
                throw new Error(`${where}: constant index ${v} out of bounds at ${ip}`);
              }
              const wantType = op === Op.PUSH_STR ? "string" : "bytes";
              if (c.type !== wantType) {
                throw new Error(
                  `${where}: ${OP_NAME[op]} at ${ip} references a ${c.type} constant`,
                );
              }
            }
            if (op === Op.CALL && v >= funcCount) {
              throw new Error(`${where}: call to unknown function ${v} at ${ip}`);
            }
            operandAt += 4;
            break;
          }
          case "u16": {
            const v = view.getUint16(operandAt, true);
            // Rule 7 — local and global slot indices within declared counts.
            if (op === Op.LOAD || op === Op.STORE) {
              if (v >= localSlots) {
                throw new Error(
                  `${where}: local slot ${v} at ${ip} exceeds declared ${localSlots}`,
                );
              }
            }
            // §3.4's header has no session-global count, so there is no
            // per-module declaration to check against. Bound by the protocol
            // maximum from §6.9 instead.
            if (op === Op.GLOAD || op === Op.GSTORE) {
              if (v >= MAX_SESSION_GLOBALS) {
                throw new Error(
                  `${where}: global slot ${v} at ${ip} exceeds the ${MAX_SESSION_GLOBALS}-slot maximum`,
                );
              }
            }
            operandAt += 2;
            break;
          }
          case "i32":
          case "i64":
          case "f64":
          case "u8":
            operandAt += kind === "u8" ? 1 : kind === "i32" ? 4 : 8;
            break;
        }
      }

      ip += size;
      boundaries.add(ip);
    }

    if (ip !== code.length) {
      throw new Error(`${where}: instruction stream overruns code length`);
    }

    // Rule 4 — jump targets land inside this function, on an instruction
    // boundary. A jump into the middle of an immediate would decode operand
    // bytes as opcodes.
    const view = new DataView(code.buffer, code.byteOffset, code.byteLength);
    ip = 0;
    while (ip < code.length) {
      const op = code[ip]!;
      const size = instructionSize(op);
      if (op === Op.JMP || op === Op.JMP_IF || op === Op.JMP_UNLESS) {
        const offset = view.getInt32(ip + 1, true);
        const target = ip + size + offset;
        if (target < 0 || target > code.length) {
          throw new Error(`${where}: jump at ${ip} targets ${target}, outside function`);
        }
        if (!boundaries.has(target)) {
          throw new Error(
            `${where}: jump at ${ip} targets ${target}, not an instruction boundary`,
          );
        }
      }
      ip += size;
    }
  }

  // Rule 5 — no two functions share a code range. Function code is stored as
  // its own byte slice, so the check is that no two entries alias the same
  // backing region.
  for (let i = 0; i < funcCount; i++) {
    for (let j = i + 1; j < funcCount; j++) {
      const a = mod.functions[i]!.code;
      const b = mod.functions[j]!.code;
      if (a.buffer !== b.buffer) continue;
      const aStart = a.byteOffset;
      const aEnd = aStart + a.byteLength;
      const bStart = b.byteOffset;
      const bEnd = bStart + b.byteLength;
      if (aStart < bEnd && bStart < aEnd) {
        throw new Error(
          `Functions "${mod.functions[i]!.name}" and "${mod.functions[j]!.name}" have overlapping code ranges`,
        );
      }
    }
  }

  const seen = new Set<string>();
  for (const f of mod.functions) {
    if (seen.has(f.name)) throw new Error(`Duplicate function name "${f.name}"`);
    seen.add(f.name);
  }
}

/**
 * Cross-check a decoded module against the `compute` envelope that shipped it.
 *
 * §3.4 makes the header authoritative and requires the client to reject the
 * snap on disagreement, so a response cannot claim finite, heapless execution
 * while shipping bytecode that needs otherwise.
 */
export interface ComputeEnvelopeFacts {
  execution_mode?: ExecutionMode;
  tick_rate?: number;
  heap_size?: number;
}

export function assertEnvelopeMatchesHeader(
  mod: SnapBytecodeModule,
  envelope: ComputeEnvelopeFacts,
): void {
  const mode = envelope.execution_mode ?? "finite";
  if (mod.executionMode !== mode) {
    throw new Error(
      `execution_mode mismatch: envelope "${mode}", bytecode header "${mod.executionMode}"`,
    );
  }

  const tickRate = mode === "continuous" ? (envelope.tick_rate ?? 60) : 0;
  if (mod.tickRate !== tickRate) {
    throw new Error(
      `tick_rate mismatch: envelope ${tickRate}, bytecode header ${mod.tickRate}`,
    );
  }

  const heapSize = envelope.heap_size ?? (mode === "continuous" ? 4 * 1024 * 1024 : 0);
  if (mod.heapSize !== heapSize) {
    throw new Error(
      `heap_size mismatch: envelope ${heapSize}, bytecode header ${mod.heapSize}`,
    );
  }
}
