export type Expr =
  | { kind: "number"; value: number; isFloat: boolean }
  | { kind: "string"; value: string }
  | { kind: "bool"; value: boolean }
  | { kind: "null" }
  | { kind: "ident"; name: string }
  | { kind: "binary"; op: string; left: Expr; right: Expr }
  | { kind: "unary"; op: string; operand: Expr }
  | { kind: "call"; callee: Expr; args: Expr[] }
  | { kind: "syscall"; name: string; args: Expr[] }
  | { kind: "index"; object: Expr; index: Expr }
  | { kind: "field"; object: Expr; field: string }
  | { kind: "array"; elements: Expr[] }
  | { kind: "map"; entries: Array<{ key: Expr; value: Expr }> }
  | { kind: "coalesce"; left: Expr; right: Expr } // ??
  | { kind: "ternary"; cond: Expr; then: Expr; else_: Expr }
  /** `heap Entity` or `heap Entity[256]` — compiles to `heap_alloc` (§5.3). */
  | { kind: "heapAlloc"; type: HeapTypeRef; count: Expr | null };

export type Stmt =
  | { kind: "let"; name: string; mutable: boolean; value: Expr }
  | { kind: "assign"; target: Expr; value: Expr }
  | { kind: "expr"; expr: Expr }
  | { kind: "return"; value: Expr | null }
  | { kind: "if"; cond: Expr; then: Stmt[]; elseIfs: Array<{ cond: Expr; body: Stmt[] }>; else_: Stmt[] | null }
  | { kind: "while"; cond: Expr; body: Stmt[] }
  | { kind: "for"; variable: string; iterable: Expr; body: Stmt[] }
  | { kind: "match"; expr: Expr; arms: Array<{ pattern: MatchPattern; body: Stmt[] }> }
  | { kind: "block"; stmts: Stmt[] }
  /** `free e` — releases a heap allocation (§5.3). */
  | { kind: "free"; target: Expr }
  /** Explicit `yield`, for hand-written persistent loops (§5.5). */
  | { kind: "yield" };

export type MatchPattern =
  | { kind: "literal"; value: Expr }
  | { kind: "wildcard" };

export interface FnParam {
  name: string;
  type?: string;
  /** True when the annotation names a declared struct rather than a value type. */
  isStruct?: boolean;
}

export interface FnDecl {
  name: string;
  exported: boolean;
  params: FnParam[];
  returnType?: string;
  body: Stmt[];
}

/**
 * A reference to a heap-storable type: a storage width, or a declared struct.
 *
 * `array<T>` is expressed as a `HeapTypeRef` plus a count on the allocation,
 * since §3.6 builds compound data on `blob` allocations with compiler-assigned
 * static offsets rather than giving arrays their own runtime representation.
 */
export interface HeapTypeRef {
  /** `"i8"`, `"f32"`, … for storage widths; a struct name otherwise. */
  name: string;
}

export interface StructField {
  name: string;
  type: HeapTypeRef;
}

export interface StructDecl {
  name: string;
  fields: StructField[];
}

/**
 * `session var x: Entity = heap Entity` — a value that persists across ticks
 * for the lifetime of a VM session and is committed into the session state
 * root (§5.2). Compiles to `gload`/`gstore`.
 */
export interface SessionVarDecl {
  name: string;
  /** Declared type, when written; drives static field resolution. */
  type: HeapTypeRef | null;
  /** Whether the declared type is an `array<T>`. */
  isArray: boolean;
  init: Expr | null;
}

export interface Program {
  functions: FnDecl[];
  structs: StructDecl[];
  sessionVars: SessionVarDecl[];
}
