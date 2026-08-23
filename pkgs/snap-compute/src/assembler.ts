import { Op, OP_NAME } from "./opcodes";
import { immediatesFor, instructionSize } from "./operands";
import {
  BYTECODE_VERSION,
  FLAG_NONDETERMINISTIC,
  encodeBytecode,
  type ExecutionMode,
  type SnapBytecodeModule,
} from "./bytecode";

const MNEMONIC_TO_OP: Record<string, number> = {};
for (const [name, code] of Object.entries(Op)) {
  MNEMONIC_TO_OP[name.toLowerCase()] = code;
}

type Operand = number | bigint;

interface ParsedFunc {
  name: string;
  arity: number;
  locals: number;
  instructions: Array<{ op: number; operands: Operand[] }>;
  labels: Map<string, number>; // label -> instruction index
  /** Unresolved jump targets: which instruction, and which label it names. */
  labelRefs: Array<{ instrIndex: number; label: string }>;
}

export function assemble(source: string): Uint8Array {
  const lines = source.split("\n");
  const constants: Array<{ type: "string" | "bytes"; data: Uint8Array }> = [];
  const functions: ParsedFunc[] = [];
  let currentFunc: ParsedFunc | null = null;

  // Header state, settable by directives. Defaults describe a plain finite,
  // heapless module (§3.4).
  let executionMode: ExecutionMode = "finite";
  let tickRate = 0;
  let heapSize = 0;
  let flags = 0;

  for (let lineNo = 0; lineNo < lines.length; lineNo++) {
    let line = lines[lineNo]!.trim();
    const fail = (msg: string) => new Error(`Line ${lineNo + 1}: ${msg}`);

    // Strip comments
    const commentIdx = line.indexOf(";");
    if (commentIdx >= 0) line = line.substring(0, commentIdx).trim();
    if (line === "") continue;

    // ─── Header directives ───────────────────────────────
    if (line.startsWith(".mode ")) {
      const mode = line.substring(6).trim();
      if (mode !== "finite" && mode !== "continuous") {
        throw fail(`.mode must be "finite" or "continuous", got "${mode}"`);
      }
      executionMode = mode;
      if (mode === "continuous" && tickRate === 0) tickRate = 60;
      continue;
    }

    if (line.startsWith(".tick_rate ")) {
      tickRate = parseInt(line.substring(11).trim(), 10);
      if (!Number.isFinite(tickRate)) throw fail("invalid .tick_rate");
      continue;
    }

    if (line.startsWith(".heap_size ")) {
      heapSize = parseInt(line.substring(11).trim(), 10);
      if (!Number.isFinite(heapSize)) throw fail("invalid .heap_size");
      continue;
    }

    if (line === ".nondeterministic") {
      flags |= FLAG_NONDETERMINISTIC;
      continue;
    }

    if (line.startsWith(".const ")) {
      const rest = line.substring(7).trim();
      if (rest.startsWith('"') && rest.endsWith('"')) {
        const str = rest
          .slice(1, -1)
          .replace(/\\n/g, "\n")
          .replace(/\\t/g, "\t")
          .replace(/\\\\/g, "\\");
        constants.push({ type: "string", data: new TextEncoder().encode(str) });
      } else if (rest.startsWith("0x")) {
        const hex = rest.substring(2);
        const bytes = new Uint8Array(hex.length / 2);
        for (let i = 0; i < bytes.length; i++) {
          bytes[i] = parseInt(hex.substring(i * 2, i * 2 + 2), 16);
        }
        constants.push({ type: "bytes", data: bytes });
      } else {
        throw fail(`invalid .const value: ${rest}`);
      }
      continue;
    }

    if (line.startsWith(".func ")) {
      const parts = line.substring(6).trim().split(/\s+/);
      if (parts.length < 3) throw fail(".func requires name arity locals");
      const name = parts[0]!;
      // Ensure the function name is in the constant pool
      const nameBytes = new TextEncoder().encode(name);
      let nameIdx = constants.findIndex(
        (c) =>
          c.type === "string" &&
          c.data.length === nameBytes.length &&
          c.data.every((b, i) => b === nameBytes[i]),
      );
      if (nameIdx < 0) {
        nameIdx = constants.length;
        constants.push({ type: "string", data: nameBytes });
      }
      currentFunc = {
        name,
        arity: parseInt(parts[1]!, 10),
        locals: parseInt(parts[2]!, 10),
        instructions: [],
        labels: new Map(),
        labelRefs: [],
      };
      functions.push(currentFunc);
      continue;
    }

    if (line === ".end") {
      currentFunc = null;
      continue;
    }

    // Labels
    if (line.endsWith(":")) {
      if (!currentFunc) throw fail("label outside function");
      const label = line.slice(0, -1).trim();
      currentFunc.labels.set(label, currentFunc.instructions.length);
      continue;
    }

    // ─── Instructions ────────────────────────────────────
    if (!currentFunc) throw fail(`instruction outside function: ${line}`);

    const parts = line.split(/\s+/);
    const mnemonic = parts[0]!.toLowerCase();
    const opcode = MNEMONIC_TO_OP[mnemonic];
    if (opcode === undefined) throw fail(`unknown mnemonic: ${mnemonic}`);

    const kinds = immediatesFor(opcode);
    const args = parts.slice(1);
    if (args.length !== kinds.length) {
      throw fail(
        `${mnemonic} takes ${kinds.length} operand(s), got ${args.length}`,
      );
    }

    const isJump =
      opcode === Op.JMP || opcode === Op.JMP_IF || opcode === Op.JMP_UNLESS;

    const operands: Operand[] = [];
    for (let i = 0; i < kinds.length; i++) {
      const kind = kinds[i]!;
      const arg = args[i]!;

      if (isJump && !/^-?\d+$/.test(arg)) {
        // Label reference — resolved once every instruction offset is known.
        currentFunc.labelRefs.push({
          instrIndex: currentFunc.instructions.length,
          label: arg,
        });
        operands.push(0); // placeholder
        continue;
      }

      if (kind === "i64") {
        operands.push(BigInt(arg));
      } else if (kind === "f64") {
        operands.push(parseFloat(arg));
      } else if (arg.startsWith("0x")) {
        operands.push(parseInt(arg, 16));
      } else {
        operands.push(parseInt(arg, 10));
      }
    }

    currentFunc.instructions.push({ op: opcode, operands });
  }

  // Build bytecode for each function
  const moduleFunctions: SnapBytecodeModule["functions"] = [];

  for (const func of functions) {
    // First pass: byte offset of each instruction
    const instrOffsets: number[] = [];
    let offset = 0;
    for (const instr of func.instructions) {
      instrOffsets.push(offset);
      offset += instructionSize(instr.op);
    }
    const totalSize = offset;

    // Resolve label references
    for (const ref of func.labelRefs) {
      const targetInstrIdx = func.labels.get(ref.label);
      if (targetInstrIdx === undefined) {
        throw new Error(`Unresolved label: ${ref.label} in function ${func.name}`);
      }
      const refOffset = instrOffsets[ref.instrIndex]!;
      const targetOffset = instrOffsets[targetInstrIdx] ?? totalSize;
      // Jump operands are relative to the position AFTER the full instruction.
      const instrSize = instructionSize(func.instructions[ref.instrIndex]!.op);
      func.instructions[ref.instrIndex]!.operands[0] =
        targetOffset - (refOffset + instrSize);
    }

    // Second pass: emit bytes
    const code = new Uint8Array(totalSize);
    const view = new DataView(code.buffer);
    let pos = 0;

    for (const instr of func.instructions) {
      code[pos++] = instr.op;
      const kinds = immediatesFor(instr.op);
      for (let i = 0; i < kinds.length; i++) {
        const value = instr.operands[i] ?? 0;
        switch (kinds[i]!) {
          case "u8":
            view.setUint8(pos, Number(value));
            pos += 1;
            break;
          case "u16":
            view.setUint16(pos, Number(value), true);
            pos += 2;
            break;
          case "u32":
            view.setUint32(pos, Number(value), true);
            pos += 4;
            break;
          case "i32":
            view.setInt32(pos, Number(value), true);
            pos += 4;
            break;
          case "i64":
            view.setBigInt64(pos, BigInt(value), true);
            pos += 8;
            break;
          case "f64":
            view.setFloat64(pos, Number(value), true);
            pos += 8;
            break;
        }
      }
    }

    moduleFunctions.push({
      name: func.name,
      arity: func.arity,
      locals: func.locals,
      code,
    });
  }

  if (executionMode === "finite" && tickRate !== 0) {
    throw new Error(".tick_rate requires .mode continuous");
  }

  return encodeBytecode({
    version: BYTECODE_VERSION,
    flags,
    executionMode,
    tickRate,
    heapSize,
    constants,
    functions: moduleFunctions,
  });
}

export { OP_NAME };
