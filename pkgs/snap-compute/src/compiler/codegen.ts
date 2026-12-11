import { Op } from "../opcodes";
import { SYSCALL, SYSCALL_ARITY } from "../syscalls";
import {
  BYTECODE_VERSION,
  FLAG_NONDETERMINISTIC,
  encodeBytecode,
  type SnapBytecodeModule,
} from "../bytecode";
import { MAX_SESSION_GLOBALS, type ExecutionMode } from "../bytecode";
import type { Program, Expr, Stmt, FnDecl, SessionVarDecl } from "./ast";
import {
  allocationFor,
  layOutStructs,
  storageWidth,
  type StructLayout,
} from "./layout";

/** Heap size given to a program that allocates but declares no size. */
const DEFAULT_COMPILED_HEAP_SIZE = 4 * 1024 * 1024;

export interface CompileOptions {
  /** Overrides the mode inferred from the program's entrypoints. */
  executionMode?: ExecutionMode;
  tickRate?: number;
  heapSize?: number;
  /** Set false to compile without linking the standard library (§5.4). */
  stdlib?: boolean;
}

/**
 * A typed heap access resolved against a base reference.
 *
 * `offset` is folded into the instruction's immediate. `dynamic`, when present,
 * is an index expression whose value times `stride` is added at runtime through
 * `heap_offset` — the form §5.2 describes as "a heap load at
 * `index * sizeof(T)`".
 */
interface HeapAccess {
  baseName: string;
  offset: number;
  dynamic: { index: Expr; stride: number } | null;
  /** Storage type name, selecting the load/store width. */
  storage: string;
}

/** Load opcode per storage type (§3.3). */
const HEAP_LOAD_OPS: Record<string, number> = {
  i8: Op.LOAD_I8,
  i16: Op.LOAD_I16,
  i32: Op.LOAD_I32,
  i64: Op.LOAD_I64,
  u8: Op.LOAD_U8,
  u16: Op.LOAD_U16,
  u32: Op.LOAD_U32,
  u64: Op.LOAD_U64,
  f32: Op.LOAD_F32,
  f64: Op.LOAD_F64,
  // `bool` is a one-byte storage width with no dedicated opcode.
  bool: Op.LOAD_U8,
};

const HEAP_STORE_OPS: Record<string, number> = {
  i8: Op.STORE_I8,
  i16: Op.STORE_I16,
  i32: Op.STORE_I32,
  i64: Op.STORE_I64,
  u8: Op.STORE_U8,
  u16: Op.STORE_U16,
  u32: Op.STORE_U32,
  u64: Op.STORE_U64,
  f32: Op.STORE_F32,
  f64: Op.STORE_F64,
  bool: Op.STORE_U8,
};

/**
 * An array index as a compile-time constant, or null if it must be computed.
 *
 * A constant index folds into the instruction's immediate and costs nothing at
 * runtime; anything else goes through `heap_offset`.
 */
function constantIndex(index: Expr): number | null {
  if (index.kind === "number" && !index.isFloat && index.value >= 0) {
    return index.value;
  }
  return null;
}

/** True if a body already ends in an explicit `yield` (§5.5). */
function endsWithYield(body: Stmt[]): boolean {
  const last = body[body.length - 1];
  return last?.kind === "yield";
}

const SYSCALL_MAP: Record<string, number> = {
  self_fid: SYSCALL.SELF_FID,
  get_user_data: SYSCALL.GET_USER_DATA,
  get_cast: SYSCALL.GET_CAST,
  get_casts_by_fid: SYSCALL.GET_CASTS_BY_FID,
  get_followers: SYSCALL.GET_FOLLOWERS,
  get_following: SYSCALL.GET_FOLLOWING,
  get_reactions: SYSCALL.GET_REACTIONS,
  is_following: SYSCALL.IS_FOLLOWING,
  timestamp: SYSCALL.FARCASTER_TIMESTAMP,
  get_channel: SYSCALL.GET_CHANNEL,
  get_verifications: SYSCALL.GET_VERIFICATIONS,
  state_get: SYSCALL.STATE_GET,
  state_set: SYSCALL.STATE_SET,
  state_del: SYSCALL.STATE_DEL,
  state_keys: SYSCALL.STATE_KEYS,
  render: SYSCALL.UI_RENDER,
  effect: SYSCALL.UI_EFFECT,
  // Retained scene (§4.3, §5.5). Named to match the `@ui_*` spelling the FIP
  // uses in its continuous-mode examples.
  ui_scene: SYSCALL.UI_SCENE,
  ui_create: SYSCALL.UI_CREATE,
  ui_update: SYSCALL.UI_UPDATE,
  ui_destroy: SYSCALL.UI_DESTROY,
  snap_call: SYSCALL.SNAP_CALL,
  snap_exists: SYSCALL.SNAP_EXISTS,
  sha256: SYSCALL.CRYPTO_SHA256,
  keccak256: SYSCALL.CRYPTO_KECCAK256,
  verify_ed25519: SYSCALL.CRYPTO_VERIFY_ED25519,
  http_get: SYSCALL.HTTP_GET,
  http_post: SYSCALL.HTTP_POST,
  // Message emission
  emit_cast: SYSCALL.EMIT_CAST,
  emit_react: SYSCALL.EMIT_REACT,
  emit_unreact: SYSCALL.EMIT_UNREACT,
  emit_user_data: SYSCALL.EMIT_USER_DATA,
  emit_link: SYSCALL.EMIT_LINK,
  emit_unlink: SYSCALL.EMIT_UNLINK,
  shared_get: SYSCALL.SHARED_GET,
  shared_set: SYSCALL.SHARED_SET,
  shared_del: SYSCALL.SHARED_DEL,
  shared_keys: SYSCALL.SHARED_KEYS,
  shared_get_by_fid: SYSCALL.SHARED_GET_BY_FID,
  shared_get_all: SYSCALL.SHARED_GET_ALL,
  shared_count: SYSCALL.SHARED_COUNT,
  // Session control (§4.8)
  session_id: SYSCALL.SESSION_ID,
  session_tick: SYSCALL.SESSION_TICK,
  session_seed: SYSCALL.SESSION_SEED,
  session_commit: SYSCALL.SESSION_COMMIT,
  session_end: SYSCALL.SESSION_END,
};

/**
 * Follow sugar. A follow is a LinkAdd with type "follow", so these lower to
 * the generic link primitives with the type supplied by the compiler. The
 * deprecated EMIT_FOLLOW/EMIT_UNFOLLOW syscall numbers are never emitted.
 */
const SYSCALL_SUGAR: Record<string, { syscall: number; fixedArgs: string[] }> = {
  emit_follow: { syscall: SYSCALL.EMIT_LINK, fixedArgs: ["follow"] },
  emit_unfollow: { syscall: SYSCALL.EMIT_UNLINK, fixedArgs: ["follow"] },
};

/**
 * `@`-prefixed builtins that lower to an opcode rather than a syscall (§5.4).
 *
 * These are the operations the instruction set already provides directly, so
 * routing them through a syscall would cost gas and a host round-trip for
 * nothing.
 */
const SYSCALL_OPCODE_BUILTINS: Record<string, { op: number; arity: number }> = {
  to_str: { op: Op.TO_STR, arity: 1 },
  to_i64: { op: Op.TO_I64, arity: 1 },
  to_f64: { op: Op.TO_F64, arity: 1 },
  to_f32: { op: Op.TO_F32, arity: 1 },
  to_bool: { op: Op.TO_BOOL, arity: 1 },
  typeof: { op: Op.TYPEOF, arity: 1 },

  map_keys: { op: Op.MAP_KEYS, arity: 1 },
  map_get: { op: Op.MAP_GET, arity: 2 },
  map_set: { op: Op.MAP_SET, arity: 3 },
  map_has: { op: Op.MAP_HAS, arity: 2 },
  map_del: { op: Op.MAP_DEL, arity: 2 },

  array_get: { op: Op.ARRAY_GET, arity: 2 },
  array_len: { op: Op.ARRAY_LEN, arity: 1 },
  array_push: { op: Op.ARRAY_PUSH, arity: 2 },
  array_slice: { op: Op.ARRAY_SLICE, arity: 3 },

  str_len: { op: Op.STR_LEN, arity: 1 },
  str_slice: { op: Op.STR_SLICE, arity: 3 },
  str_find: { op: Op.STR_FIND, arity: 2 },
  str_upper: { op: Op.STR_UPPER, arity: 1 },
  str_lower: { op: Op.STR_LOWER, arity: 1 },
  str_split: { op: Op.STR_SPLIT, arity: 2 },
  str_join: { op: Op.STR_JOIN, arity: 2 },
  str_trim: { op: Op.STR_TRIM, arity: 1 },

  heap_len: { op: Op.HEAP_LEN, arity: 1 },
  heap_used: { op: Op.HEAP_USED, arity: 0 },
};

/**
 * Builtins callable without the `@` prefix that lower to a single opcode
 * rather than a syscall (§5.4).
 *
 * The float transforms are opcodes precisely because each is exactly specified
 * by IEEE 754 and therefore bit-identical everywhere. Transcendentals are
 * deliberately absent: they belong in the SnapScript standard library as
 * ordinary bytecode, so every implementation runs the same approximation.
 */
const UNARY_OP_BUILTINS: Record<string, number> = {
  to_str: Op.TO_STR,
  to_i64: Op.TO_I64,
  to_f64: Op.TO_F64,
  to_f32: Op.TO_F32,
  sqrt: Op.SQRT,
  abs: Op.ABS,
  floor: Op.FLOOR,
  ceil: Op.CEIL,
  round: Op.ROUND,
};

/**
 * Static type of a binding, as far as codegen needs to know.
 *
 * Field access is "resolved statically by the receiver's declared type" (§5.2),
 * so the compiler has to track which names hold heap references and to what
 * layout. Everything else is `value` — the dynamically typed operand stack.
 */
type BindingType =
  | { kind: "value" }
  /** A heap reference to one struct. */
  | { kind: "struct"; struct: string }
  /** A heap reference to `count` contiguous structs or storage cells. */
  | { kind: "array"; element: string };

interface Local {
  name: string;
  index: number;
  mutable: boolean;
  type: BindingType;
}

interface SessionGlobal {
  name: string;
  slot: number;
  type: BindingType;
}

interface FuncScope {
  name: string;
  locals: Local[];
  localCount: number;
  code: number[];
  labels: Map<string, number>;
  patchList: Array<{ offset: number; label: string }>;
  labelCounter: number;
}

export class CodeGenerator {
  private constants: Array<{ type: "string" | "bytes"; data: Uint8Array }> = [];
  private constCache = new Map<string, number>();
  private functions: Array<{
    name: string;
    arity: number;
    locals: number;
    code: Uint8Array;
  }> = [];
  private funcIndex = new Map<string, number>();
  private currentFunc: FuncScope | null = null;
  private usesHttp = false;

  private structs: Map<string, StructLayout> = new Map();
  private sessionGlobals = new Map<string, SessionGlobal>();
  private usesHeap = false;
  private options: CompileOptions = {};

  generate(program: Program, options: CompileOptions = {}): Uint8Array {
    this.options = options;
    this.structs = layOutStructs(program.structs);

    // Session globals get slots in declaration order, so a program's slot
    // assignment is a property of its source rather than of compilation order.
    program.sessionVars.forEach((decl, slot) => {
      if (slot >= MAX_SESSION_GLOBALS) {
        throw new Error(
          `More than ${MAX_SESSION_GLOBALS} session variables (§6.9)`,
        );
      }
      this.sessionGlobals.set(decl.name, {
        name: decl.name,
        slot,
        type: this.bindingTypeFor(decl.type?.name, decl.isArray),
      });
    });

    // First pass: register all function names
    for (let i = 0; i < program.functions.length; i++) {
      const fn = program.functions[i]!;
      this.funcIndex.set(fn.name, i);
      this.addConstant(fn.name);
    }

    // Session variable initializers run inside `init`, which is where §5.2 says
    // session globals are initialized. Synthesizing a separate function would
    // create an entrypoint the host does not know to call.
    const initializers = program.sessionVars.filter((v) => v.init !== null);
    if (initializers.length > 0 && !this.funcIndex.has("init")) {
      throw new Error(
        "Session variables have initializers but the program declares no init()",
      );
    }

    // Second pass: compile each function
    for (const fn of program.functions) {
      this.compileFunction(fn, fn.name === "init" ? initializers : []);
    }

    // A program declaring `tick` is continuous; one declaring only `main` is
    // finite. Inferring from the entrypoints keeps the header, the envelope,
    // and the source in agreement without a separate declaration to forget.
    const executionMode: ExecutionMode =
      this.options.executionMode ??
      (this.funcIndex.has("tick") ? "continuous" : "finite");

    const heapSize = this.usesHeap
      ? (this.options.heapSize ?? DEFAULT_COMPILED_HEAP_SIZE)
      : (this.options.heapSize ?? 0);

    if (this.usesHeap && heapSize === 0) {
      throw new Error("Program allocates on the heap but heap_size is 0");
    }

    return encodeBytecode({
      version: BYTECODE_VERSION,
      flags: this.usesHttp ? FLAG_NONDETERMINISTIC : 0,
      executionMode,
      tickRate:
        executionMode === "continuous" ? (this.options.tickRate ?? 60) : 0,
      heapSize,
      constants: this.constants,
      functions: this.functions,
    });
  }

  /** Struct layouts, exposed so a host can report them for debugging. */
  structLayouts(): ReadonlyMap<string, StructLayout> {
    return this.structs;
  }

  /**
   * Static type of an expression, where the compiler can tell.
   *
   * Only heap allocations produce a non-`value` type: everything else lives on
   * the dynamically typed operand stack, and inferring further would mean
   * building a type system the language does not have.
   */
  private inferBindingType(expr: Expr): BindingType {
    if (expr.kind !== "heapAlloc") return { kind: "value" };
    // `heap T[n]` is an array; so is `heap f32`, since a bare storage cell has
    // no fields and is only reachable by index.
    if (expr.count !== null || !this.structs.has(expr.type.name)) {
      return { kind: "array", element: expr.type.name };
    }
    return { kind: "struct", struct: expr.type.name };
  }

  private bindingTypeFor(typeName: string | undefined, isArray: boolean): BindingType {
    if (!typeName) return { kind: "value" };
    if (isArray) return { kind: "array", element: typeName };
    if (this.structs.has(typeName)) return { kind: "struct", struct: typeName };
    return { kind: "value" };
  }

  private addConstant(value: string): number {
    const cacheKey = `s:${value}`;
    const existing = this.constCache.get(cacheKey);
    if (existing !== undefined) return existing;
    const idx = this.constants.length;
    this.constants.push({ type: "string", data: new TextEncoder().encode(value) });
    this.constCache.set(cacheKey, idx);
    return idx;
  }

  private emit(op: number) {
    this.currentFunc!.code.push(op);
  }

  private emitU8(v: number) {
    this.currentFunc!.code.push(v & 0xff);
  }

  private emitU16(v: number) {
    const buf = new ArrayBuffer(2);
    new DataView(buf).setUint16(0, v, true);
    const bytes = new Uint8Array(buf);
    this.currentFunc!.code.push(bytes[0]!, bytes[1]!);
  }

  private emitU32(v: number) {
    const buf = new ArrayBuffer(4);
    new DataView(buf).setUint32(0, v, true);
    const bytes = new Uint8Array(buf);
    for (const b of bytes) this.currentFunc!.code.push(b);
  }

  private emitI32(v: number) {
    const buf = new ArrayBuffer(4);
    new DataView(buf).setInt32(0, v, true);
    const bytes = new Uint8Array(buf);
    for (const b of bytes) this.currentFunc!.code.push(b);
  }

  private emitI64(v: bigint) {
    const buf = new ArrayBuffer(8);
    new DataView(buf).setBigInt64(0, v, true);
    const bytes = new Uint8Array(buf);
    for (const b of bytes) this.currentFunc!.code.push(b);
  }

  private emitF64(v: number) {
    const buf = new ArrayBuffer(8);
    new DataView(buf).setFloat64(0, v, true);
    const bytes = new Uint8Array(buf);
    for (const b of bytes) this.currentFunc!.code.push(b);
  }

  private codePos(): number {
    return this.currentFunc!.code.length;
  }

  private newLabel(): string {
    return `L${this.currentFunc!.labelCounter++}`;
  }

  private placeLabel(label: string) {
    this.currentFunc!.labels.set(label, this.codePos());
  }

  private emitJump(op: number, label: string) {
    this.emit(op);
    this.currentFunc!.patchList.push({ offset: this.codePos(), label });
    this.emitI32(0); // placeholder
  }

  private resolveLocal(name: string): Local | undefined {
    return this.currentFunc!.locals.find((l) => l.name === name);
  }

  private addLocal(
    name: string,
    mutable: boolean,
    type: BindingType = { kind: "value" },
  ): number {
    const idx = this.currentFunc!.localCount++;
    this.currentFunc!.locals.push({ name, index: idx, mutable, type });
    return idx;
  }

  /**
   * Static type of a name: a local first, then a session global.
   *
   * Only heap-typed names matter here. Anything else is `value`, and field
   * access on it falls through to `MAP_GET` exactly as before (§5.2).
   */
  /**
   * Resolve a field or index expression to a typed heap access, or null if it
   * is an ordinary map/array access on the operand stack.
   *
   * Handles `player.x`, `enemies[3]`, and `enemies[3].x`. The base is always a
   * name holding a heap reference; the offset is folded to a compile-time
   * constant because that is the only form the instruction set supports.
   */
  private resolveHeapAccess(expr: Expr): HeapAccess | null {
    // `<base>.<field>`
    if (expr.kind === "field") {
      const base = this.resolveHeapBase(expr.object);
      if (!base) return null;
      const layout = this.structs.get(base.struct);
      if (!layout) return null;
      const field = layout.fields.get(expr.field);
      if (!field) {
        throw new Error(
          `Struct "${base.struct}" has no field "${expr.field}"`,
        );
      }
      return {
        baseName: base.name,
        offset: base.offset + field.offset,
        dynamic: base.dynamic,
        storage: field.type,
      };
    }

    // `<base>[<index>]` where base is a typed array of a storage type.
    if (expr.kind === "index") {
      if (expr.object.kind !== "ident") return null;
      const type = this.bindingType(expr.object.name);
      if (type.kind !== "array") return null;
      if (this.structs.has(type.element)) {
        // An element access on an array of structs is only meaningful when a
        // field follows; `enemies[3]` alone would need a derived reference.
        return null;
      }
      const stride = storageWidth(type.element);
      const index = constantIndex(expr.index);
      return index !== null
        ? {
            baseName: expr.object.name,
            offset: index * stride,
            dynamic: null,
            storage: type.element,
          }
        : {
            baseName: expr.object.name,
            offset: 0,
            dynamic: { index: expr.index, stride },
            storage: type.element,
          };
    }

    return null;
  }

  /** The heap reference an access is rooted at, plus any constant element offset. */
  private resolveHeapBase(expr: Expr): {
    name: string;
    struct: string;
    offset: number;
    dynamic: { index: Expr; stride: number } | null;
  } | null {
    if (expr.kind === "ident") {
      const type = this.bindingType(expr.name);
      if (type.kind === "struct") {
        return { name: expr.name, struct: type.struct, offset: 0, dynamic: null };
      }
      return null;
    }

    // `enemies[i].x` — an element of an array of structs, at a constant or
    // runtime index.
    if (expr.kind === "index" && expr.object.kind === "ident") {
      const type = this.bindingType(expr.object.name);
      if (type.kind !== "array") return null;
      const layout = this.structs.get(type.element);
      if (!layout) return null;
      const index = constantIndex(expr.index);
      return index !== null
        ? {
            name: expr.object.name,
            struct: type.element,
            offset: index * layout.size,
            dynamic: null,
          }
        : {
            name: expr.object.name,
            struct: type.element,
            offset: 0,
            dynamic: { index: expr.index, stride: layout.size },
          };
    }

    return null;
  }

  private bindingType(name: string): BindingType {
    const local = this.resolveLocal(name);
    if (local) return local.type;
    const global = this.sessionGlobals.get(name);
    if (global) return global.type;
    return { kind: "value" };
  }

  /** Push the heap reference a typed access is rooted at. */
  private emitHeapBase(name: string): void {
    const local = this.resolveLocal(name);
    if (local) {
      this.emit(Op.LOAD);
      this.emitU16(local.index);
      return;
    }
    const global = this.sessionGlobals.get(name);
    if (!global) throw new Error(`Undefined heap reference: ${name}`);
    this.emit(Op.GLOAD);
    this.emitU16(global.slot);
  }

  /**
   * Push the base reference, deriving it at a runtime offset when the access
   * is through a dynamic index.
   */
  private emitAccessBase(access: HeapAccess): void {
    this.emitHeapBase(access.baseName);
    if (!access.dynamic) return;
    this.compileExpr(access.dynamic.index);
    this.emit(Op.PUSH_I64);
    this.emitI64(BigInt(access.dynamic.stride));
    this.emit(Op.MUL);
    // The index may have been written as a float; heap_offset wants an i64.
    this.emit(Op.TO_I64);
    this.emit(Op.HEAP_OFFSET);
  }

  private compileHeapLoad(access: HeapAccess): void {
    this.emitAccessBase(access);
    this.emit(HEAP_LOAD_OPS[access.storage]!);
    this.emitU32(access.offset);
  }

  /** Stores pop the value first, then the base reference (§3.3). */
  private compileHeapStore(access: HeapAccess, value: Expr): void {
    this.emitAccessBase(access);
    this.compileExpr(value);
    this.emit(HEAP_STORE_OPS[access.storage]!);
    this.emitU32(access.offset);
  }

  private compileFunction(fn: FnDecl, sessionInitializers: SessionVarDecl[] = []) {
    this.currentFunc = {
      name: fn.name,
      locals: [],
      localCount: 0,
      code: [],
      labels: new Map(),
      patchList: [],
      labelCounter: 0,
    };

    // Register parameters as locals. A parameter annotated with a declared
    // struct name carries that type, so `fn step(e: Entity, ...)` can resolve
    // `e.vy` to a typed heap access (§5.3).
    for (const param of fn.params) {
      this.addLocal(param.name, false, this.bindingTypeFor(param.type, false));
    }

    // Session variable initializers run at the top of `init` (§5.2).
    for (const decl of sessionInitializers) {
      const global = this.sessionGlobals.get(decl.name)!;
      this.compileExpr(decl.init!);
      this.emit(Op.GSTORE);
      this.emitU16(global.slot);
    }

    // Compile body. A trailing expression statement is the function's value
    // (§5.1: `fn greet(name) { "Hello, " + name }`), so it is returned rather
    // than discarded.
    const last = fn.body.length - 1;
    for (let i = 0; i < fn.body.length; i++) {
      const stmt = fn.body[i]!;
      if (i === last && stmt.kind === "expr") {
        this.compileExpr(stmt.expr);
        this.emit(Op.RET);
        break;
      }
      this.compileStmt(stmt);
    }

    // "The compiler inserts `yield` at the end of `tick` if the author omits
    // it, so authors do not normally manage VM continuations by hand" (§5.5).
    if (fn.name === "tick" && !endsWithYield(fn.body)) {
      this.emit(Op.YIELD);
    }

    // Implicit return null
    this.emit(Op.PUSH_NULL);
    this.emit(Op.RET);

    // Patch jumps
    for (const patch of this.currentFunc.patchList) {
      const target = this.currentFunc.labels.get(patch.label);
      if (target === undefined) {
        throw new Error(`Unresolved label ${patch.label} in function ${fn.name}`);
      }
      // Offset is relative to the position after the i32 operand
      const relative = target - (patch.offset + 4);
      const buf = new ArrayBuffer(4);
      new DataView(buf).setInt32(0, relative, true);
      const bytes = new Uint8Array(buf);
      for (let i = 0; i < 4; i++) {
        this.currentFunc.code[patch.offset + i] = bytes[i]!;
      }
    }

    const code = new Uint8Array(this.currentFunc.code);
    this.functions.push({
      name: fn.name,
      arity: fn.params.length,
      locals: this.currentFunc.localCount - fn.params.length,
      code,
    });
  }

  private compileStmt(stmt: Stmt) {
    switch (stmt.kind) {
      case "let": {
        this.compileExpr(stmt.value);
        // A binding initialized from `heap T` carries T's type, so field access
        // on it resolves statically the same way a declared session variable
        // does (§5.2).
        const idx = this.addLocal(
          stmt.name,
          stmt.mutable,
          this.inferBindingType(stmt.value),
        );
        this.emit(Op.STORE);
        this.emitU16(idx);
        break;
      }
      case "assign": {
        // A typed heap store needs the base reference beneath the value, so it
        // is compiled before the value rather than after (§3.3).
        const heapAccess =
          stmt.target.kind === "field" || stmt.target.kind === "index"
            ? this.resolveHeapAccess(stmt.target)
            : null;
        if (heapAccess) {
          this.compileHeapStore(heapAccess, stmt.value);
          break;
        }

        this.compileExpr(stmt.value);
        if (stmt.target.kind === "ident") {
          const local = this.resolveLocal(stmt.target.name);
          if (local) {
            if (!local.mutable) {
              throw new Error(
                `Cannot assign to immutable variable: ${stmt.target.name}`,
              );
            }
            this.emit(Op.STORE);
            this.emitU16(local.index);
            break;
          }
          const global = this.sessionGlobals.get(stmt.target.name);
          if (!global) throw new Error(`Undefined variable: ${stmt.target.name}`);
          this.emit(Op.GSTORE);
          this.emitU16(global.slot);
        } else if (stmt.target.kind === "index") {
          // map[key] = value -> map_set
          // Stack has: value. We need: map, key, value -> map_set -> store back
          // This is complex for mutable containers. For now, support map[key] = val via MAP_SET.
          const valueLocal = this.addLocal("__tmp_val", false);
          this.emit(Op.STORE);
          this.emitU16(valueLocal);
          this.compileExpr(stmt.target.object);
          this.compileExpr(stmt.target.index);
          this.emit(Op.LOAD);
          this.emitU16(valueLocal);
          this.emit(Op.MAP_SET);
          // Now store back if the object is a local
          if (stmt.target.object.kind === "ident") {
            const objLocal = this.resolveLocal(stmt.target.object.name);
            if (objLocal) {
              this.emit(Op.STORE);
              this.emitU16(objLocal.index);
            } else {
              this.emit(Op.POP);
            }
          } else {
            this.emit(Op.POP);
          }
        } else {
          throw new Error("Cannot assign to this expression");
        }
        break;
      }
      case "expr":
        this.compileExpr(stmt.expr);
        this.emit(Op.POP); // discard result
        break;
      case "free":
        this.usesHeap = true;
        this.compileExpr(stmt.target);
        this.emit(Op.HEAP_FREE);
        break;
      case "yield":
        this.emit(Op.YIELD);
        break;
      case "return":
        if (stmt.value) {
          this.compileExpr(stmt.value);
        } else {
          this.emit(Op.PUSH_NULL);
        }
        this.emit(Op.RET);
        break;
      case "if": {
        const endLabel = this.newLabel();
        const elseLabel = this.newLabel();

        this.compileExpr(stmt.cond);
        this.emitJump(Op.JMP_UNLESS, stmt.elseIfs.length > 0 || stmt.else_ ? elseLabel : endLabel);

        for (const s of stmt.then) this.compileStmt(s);
        this.emitJump(Op.JMP, endLabel);

        // else-if chains
        for (let i = 0; i < stmt.elseIfs.length; i++) {
          this.placeLabel(i === 0 ? elseLabel : `elif_${i}`);
          const nextLabel = i < stmt.elseIfs.length - 1 ? `elif_${i + 1}` : (stmt.else_ ? this.newLabel() : endLabel);
          const eif = stmt.elseIfs[i]!;
          this.compileExpr(eif.cond);
          this.emitJump(Op.JMP_UNLESS, nextLabel);
          for (const s of eif.body) this.compileStmt(s);
          this.emitJump(Op.JMP, endLabel);
          if (i === stmt.elseIfs.length - 1 && stmt.else_) {
            this.placeLabel(nextLabel);
          }
        }

        if (stmt.else_) {
          if (stmt.elseIfs.length === 0) this.placeLabel(elseLabel);
          for (const s of stmt.else_) this.compileStmt(s);
        }

        this.placeLabel(endLabel);
        break;
      }
      case "while": {
        const loopStart = this.newLabel();
        const loopEnd = this.newLabel();
        this.placeLabel(loopStart);
        this.compileExpr(stmt.cond);
        this.emitJump(Op.JMP_UNLESS, loopEnd);
        for (const s of stmt.body) this.compileStmt(s);
        this.emitJump(Op.JMP, loopStart);
        this.placeLabel(loopEnd);
        break;
      }
      case "for": {
        // for x in iterable { body }
        // Compile as: let __arr = iterable; let __i = 0; while __i < len(__arr) { let x = __arr[__i]; body; __i = __i + 1 }
        this.compileExpr(stmt.iterable);
        const arrLocal = this.addLocal("__for_arr", false);
        this.emit(Op.STORE);
        this.emitU16(arrLocal);

        this.emit(Op.PUSH_I64);
        this.emitI64(0n);
        const iLocal = this.addLocal("__for_i", true);
        this.emit(Op.STORE);
        this.emitU16(iLocal);

        const loopStart = this.newLabel();
        const loopEnd = this.newLabel();

        this.placeLabel(loopStart);
        // __i < len(__arr)
        this.emit(Op.LOAD);
        this.emitU16(iLocal);
        this.emit(Op.LOAD);
        this.emitU16(arrLocal);
        this.emit(Op.ARRAY_LEN);
        this.emit(Op.LT);
        this.emitJump(Op.JMP_UNLESS, loopEnd);

        // let x = __arr[__i]
        this.emit(Op.LOAD);
        this.emitU16(arrLocal);
        this.emit(Op.LOAD);
        this.emitU16(iLocal);
        this.emit(Op.ARRAY_GET);
        const elemLocal = this.addLocal(stmt.variable, false);
        this.emit(Op.STORE);
        this.emitU16(elemLocal);

        for (const s of stmt.body) this.compileStmt(s);

        // __i = __i + 1
        this.emit(Op.LOAD);
        this.emitU16(iLocal);
        this.emit(Op.PUSH_I64);
        this.emitI64(1n);
        this.emit(Op.ADD);
        this.emit(Op.STORE);
        this.emitU16(iLocal);

        this.emitJump(Op.JMP, loopStart);
        this.placeLabel(loopEnd);
        break;
      }
      case "match": {
        const endLabel = this.newLabel();
        this.compileExpr(stmt.expr);
        const matchLocal = this.addLocal("__match_val", false);
        this.emit(Op.STORE);
        this.emitU16(matchLocal);

        for (let i = 0; i < stmt.arms.length; i++) {
          const arm = stmt.arms[i]!;
          const nextArm = this.newLabel();

          if (arm.pattern.kind === "wildcard") {
            // Always matches
            for (const s of arm.body) this.compileStmt(s);
            this.emitJump(Op.JMP, endLabel);
          } else {
            this.emit(Op.LOAD);
            this.emitU16(matchLocal);
            this.compileExpr(arm.pattern.value);
            this.emit(Op.EQ);
            this.emitJump(Op.JMP_UNLESS, nextArm);
            for (const s of arm.body) this.compileStmt(s);
            this.emitJump(Op.JMP, endLabel);
          }
          this.placeLabel(nextArm);
        }

        this.placeLabel(endLabel);
        break;
      }
      case "block":
        for (const s of stmt.stmts) this.compileStmt(s);
        break;
    }
  }

  private compileExpr(expr: Expr) {
    switch (expr.kind) {
      case "number":
        if (expr.isFloat) {
          this.emit(Op.PUSH_F64);
          this.emitF64(expr.value);
        } else {
          this.emit(Op.PUSH_I64);
          this.emitI64(BigInt(expr.value));
        }
        break;
      case "string": {
        const idx = this.addConstant(expr.value);
        this.emit(Op.PUSH_STR);
        this.emitU32(idx);
        break;
      }
      case "bool":
        this.emit(expr.value ? Op.PUSH_TRUE : Op.PUSH_FALSE);
        break;
      case "null":
        this.emit(Op.PUSH_NULL);
        break;
      case "ident": {
        const local = this.resolveLocal(expr.name);
        if (local) {
          this.emit(Op.LOAD);
          this.emitU16(local.index);
          break;
        }
        // Session globals shadow nothing and are visible in every function, so
        // a name that is not a local may still be one (§5.2).
        const global = this.sessionGlobals.get(expr.name);
        if (global) {
          this.emit(Op.GLOAD);
          this.emitU16(global.slot);
          break;
        }
        throw new Error(`Undefined variable: ${expr.name}`);
      }
      case "binary": {
        // Handle ?? separately
        if (expr.op === "??") {
          this.compileExpr(expr.left);
          this.emit(Op.DUP);
          this.emit(Op.PUSH_NULL);
          this.emit(Op.NEQ);
          const endLabel = this.newLabel();
          this.emitJump(Op.JMP_IF, endLabel);
          this.emit(Op.POP);
          this.compileExpr(expr.right);
          this.placeLabel(endLabel);
          break;
        }

        // Short-circuit && and || using jumps
        if (expr.op === "&&") {
          this.compileExpr(expr.left);
          this.emit(Op.DUP);
          const skipLabel = this.newLabel();
          this.emitJump(Op.JMP_UNLESS, skipLabel); // if falsy, skip right side
          this.emit(Op.POP); // discard left (it was truthy)
          this.compileExpr(expr.right);
          this.placeLabel(skipLabel);
          break;
        }
        if (expr.op === "||") {
          this.compileExpr(expr.left);
          this.emit(Op.DUP);
          const skipLabel = this.newLabel();
          this.emitJump(Op.JMP_IF, skipLabel); // if truthy, skip right side
          this.emit(Op.POP); // discard left (it was falsy)
          this.compileExpr(expr.right);
          this.placeLabel(skipLabel);
          break;
        }

        this.compileExpr(expr.left);
        this.compileExpr(expr.right);
        switch (expr.op) {
          case "+": this.emit(Op.ADD); break;
          case "-": this.emit(Op.SUB); break;
          case "*": this.emit(Op.MUL); break;
          case "/": this.emit(Op.DIV); break;
          case "%": this.emit(Op.MOD); break;
          case "==": this.emit(Op.EQ); break;
          case "!=": this.emit(Op.NEQ); break;
          case "<": this.emit(Op.LT); break;
          case ">": this.emit(Op.GT); break;
          case "<=": this.emit(Op.LE); break;
          case ">=": this.emit(Op.GE); break;
          default: throw new Error(`Unknown binary op: ${expr.op}`);
        }
        break;
      }
      case "unary":
        this.compileExpr(expr.operand);
        if (expr.op === "!") this.emit(Op.NOT);
        else if (expr.op === "-") this.emit(Op.NEG);
        else throw new Error(`Unknown unary op: ${expr.op}`);
        break;
      case "call": {
        if (expr.callee.kind === "ident") {
          const name = expr.callee.name;
          // Builtins that lower to a single opcode (§5.4). A user-defined
          // function of the same name would be shadowed, so these are checked
          // before the function table — matching how `to_str` already behaved.
          const opBuiltin = UNARY_OP_BUILTINS[name];
          if (opBuiltin !== undefined) {
            if (expr.args.length !== 1) {
              throw new Error(`${name}() takes exactly one argument`);
            }
            this.compileExpr(expr.args[0]!);
            this.emit(opBuiltin);
            break;
          }
          // Function call
          const funcIdx = this.funcIndex.get(name);
          if (funcIdx !== undefined) {
            for (const arg of expr.args) this.compileExpr(arg);
            this.emit(Op.CALL);
            this.emitU32(funcIdx);
            break;
          }
          throw new Error(`Undefined function: ${name}`);
        }
        throw new Error("Cannot call non-identifier expressions");
      }
      case "syscall": {
        const opBuiltin = SYSCALL_OPCODE_BUILTINS[expr.name];
        if (opBuiltin) {
          if (expr.args.length !== opBuiltin.arity) {
            throw new Error(
              `@${expr.name} takes ${opBuiltin.arity} argument(s), got ${expr.args.length}`,
            );
          }
          for (const arg of expr.args) this.compileExpr(arg);
          this.emit(opBuiltin.op);
          break;
        }

        const sugar = SYSCALL_SUGAR[expr.name];
        const syscallIdx = sugar?.syscall ?? SYSCALL_MAP[expr.name];
        if (syscallIdx === undefined) {
          throw new Error(`Unknown syscall: @${expr.name}`);
        }
        // Arity is checked here rather than left to the VM. A syscall invoked
        // with too few arguments pops operands that belong to whatever was on
        // the stack before it, so the failure surfaces as a stack underflow at
        // some unrelated instruction — a compile error naming the call is the
        // difference between a one-line fix and a bytecode hunt.
        const arity =
          SYSCALL_ARITY[syscallIdx] === undefined
            ? undefined
            : SYSCALL_ARITY[syscallIdx]! - (sugar?.fixedArgs.length ?? 0);
        if (arity !== undefined && expr.args.length !== arity) {
          throw new Error(
            `@${expr.name} takes ${arity} argument(s), got ${expr.args.length}`,
          );
        }
        // A module that can reach the network is nondeterministic and must say
        // so in its header, so clients can badge it and nodes can refuse its
        // state writes (§4.5).
        if (syscallIdx === SYSCALL.HTTP_GET || syscallIdx === SYSCALL.HTTP_POST) {
          this.usesHttp = true;
        }
        for (const arg of expr.args) this.compileExpr(arg);
        for (const fixedArg of sugar?.fixedArgs ?? []) {
          const idx = this.addConstant(fixedArg);
          this.emit(Op.PUSH_STR);
          this.emitU32(idx);
        }
        this.emit(Op.SYSCALL);
        this.emitU16(syscallIdx);
        break;
      }
      case "index": {
        // Indexing a typed heap `array<T>` compiles to a heap access at
        // `index * sizeof(T)` (§5.2); everything else dispatches at runtime.
        const heapAccess = this.resolveHeapAccess(expr);
        if (heapAccess) {
          this.compileHeapLoad(heapAccess);
          break;
        }
        this.compileExpr(expr.object);
        this.compileExpr(expr.index);
        // One opcode for every receiver. Choosing between ARRAY_GET and MAP_GET
        // from the *syntax* of the index — literal versus computed — is what
        // made `arr[i]` compile and then trap.
        this.emit(Op.INDEX);
        break;
      }
      case "field": {
        // "On a heap reference with a known struct type, `player.x` desugars to
        // a typed heap load or store at the field's static offset" (§5.2).
        const heapAccess = this.resolveHeapAccess(expr);
        if (heapAccess) {
          this.compileHeapLoad(heapAccess);
          break;
        }
        this.compileExpr(expr.object);
        this.emit(Op.PUSH_STR);
        this.emitU32(this.addConstant(expr.field));
        this.emit(Op.MAP_GET);
        break;
      }
      case "heapAlloc": {
        this.usesHeap = true;
        let count = 1;
        if (expr.count) {
          if (expr.count.kind !== "number" || expr.count.isFloat) {
            // The count is a `heap_alloc` immediate, so it has to be known at
            // compile time (§3.3).
            throw new Error("heap allocation count must be an integer literal");
          }
          count = expr.count.value;
        }
        const allocation = allocationFor(expr.type, count, this.structs);
        this.emit(Op.HEAP_ALLOC);
        this.emitU8(allocation.typeCode);
        this.emitU32(allocation.count);
        break;
      }
      case "array":
        for (const elem of expr.elements) this.compileExpr(elem);
        this.emit(Op.ARRAY_NEW);
        this.emitU16(expr.elements.length);
        break;
      case "map":
        for (const entry of expr.entries) {
          this.compileExpr(entry.key);
          this.compileExpr(entry.value);
        }
        this.emit(Op.MAP_NEW);
        this.emitU16(expr.entries.length);
        break;
      case "coalesce": {
        this.compileExpr(expr.left);
        this.emit(Op.DUP);
        this.emit(Op.PUSH_NULL);
        this.emit(Op.NEQ);
        const endLabel = this.newLabel();
        this.emitJump(Op.JMP_IF, endLabel);
        this.emit(Op.POP);
        this.compileExpr(expr.right);
        this.placeLabel(endLabel);
        break;
      }
      case "ternary":
        this.compileExpr(expr.cond);
        const elseLabel = this.newLabel();
        const endLabel = this.newLabel();
        this.emitJump(Op.JMP_UNLESS, elseLabel);
        this.compileExpr(expr.then);
        this.emitJump(Op.JMP, endLabel);
        this.placeLabel(elseLabel);
        this.compileExpr(expr.else_);
        this.placeLabel(endLabel);
        break;
    }
  }
}
