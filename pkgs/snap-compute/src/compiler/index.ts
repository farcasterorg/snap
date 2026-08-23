export { lex, type Token, TokenType } from "./lexer";
export { Parser } from "./parser";
export { CodeGenerator, type CompileOptions } from "./codegen";
export {
  STDLIB_SOURCE,
  STDLIB_VERSION,
  STDLIB_EXPORTS,
  stdlibDigest,
  stdlibDigestHex,
} from "./stdlib";
export {
  layOutStructs,
  LayoutError,
  sizeOf,
  isStorageType,
  type StructLayout,
  type FieldLayout,
} from "./layout";
export type {
  Program,
  Expr,
  Stmt,
  FnDecl,
  StructDecl,
  SessionVarDecl,
  HeapTypeRef,
} from "./ast";

import { lex } from "./lexer";
import { Parser } from "./parser";
import { CodeGenerator, type CompileOptions } from "./codegen";
import { STDLIB_SOURCE } from "./stdlib";
import type { Program, FnDecl, Stmt, Expr } from "./ast";

/**
 * Compile SnapScript source code to SnapVM bytecode.
 *
 * @param source - SnapScript source code
 * @returns Compiled bytecode as Uint8Array
 *
 * @example
 * ```typescript
 * const bytecode = compile(`
 *   export fn main(action: string, inputs: map, button_index: i64) {
 *     @render({
 *       "root": "r",
 *       "elements": {
 *         "r": { "type": "text", "props": { "content": "Hello!" } }
 *       }
 *     })
 *   }
 * `);
 * ```
 */
export function compile(source: string, options: CompileOptions = {}): Uint8Array {
  const tokens = lex(source);
  const parser = new Parser(tokens);
  const ast = parser.parse();

  if (options.stdlib !== false) {
    linkStdlib(ast);
  }

  const codegen = new CodeGenerator();
  return codegen.generate(ast, options);
}

/**
 * Link the standard library into a program (§5.4).
 *
 * Only functions the program actually reaches are included, transitively: the
 * whole library would otherwise be dead weight against the 256 KiB bytecode
 * limit for a snap that only calls `sin`. A user-defined function shadows the
 * stdlib name entirely, so a program can override any of it.
 */
export function linkStdlib(program: Program): void {
  const stdlib = new Parser(lex(STDLIB_SOURCE)).parse();
  const available = new Map(stdlib.functions.map((fn) => [fn.name, fn]));

  // Anything the program defines itself wins.
  for (const fn of program.functions) available.delete(fn.name);

  const needed = new Map<string, FnDecl>();
  const queue: string[] = [];

  for (const fn of program.functions) {
    for (const name of calledNames(fn.body)) {
      if (available.has(name)) queue.push(name);
    }
  }

  while (queue.length > 0) {
    const name = queue.pop()!;
    if (needed.has(name)) continue;
    const fn = available.get(name);
    if (!fn) continue;
    needed.set(name, fn);
    for (const dep of calledNames(fn.body)) {
      if (available.has(dep) && !needed.has(dep)) queue.push(dep);
    }
  }

  // Prepended so stdlib helpers are registered before the code that calls them.
  program.functions.unshift(...needed.values());
}

/** Every identifier used in call position within a statement list. */
function calledNames(body: Stmt[]): Set<string> {
  const names = new Set<string>();

  const visitExpr = (expr: Expr): void => {
    switch (expr.kind) {
      case "call":
        if (expr.callee.kind === "ident") names.add(expr.callee.name);
        else visitExpr(expr.callee);
        expr.args.forEach(visitExpr);
        break;
      case "binary":
        visitExpr(expr.left);
        visitExpr(expr.right);
        break;
      case "unary":
        visitExpr(expr.operand);
        break;
      case "syscall":
        expr.args.forEach(visitExpr);
        break;
      case "index":
        visitExpr(expr.object);
        visitExpr(expr.index);
        break;
      case "field":
        visitExpr(expr.object);
        break;
      case "array":
        expr.elements.forEach(visitExpr);
        break;
      case "map":
        expr.entries.forEach((e) => {
          visitExpr(e.key);
          visitExpr(e.value);
        });
        break;
      case "coalesce":
        visitExpr(expr.left);
        visitExpr(expr.right);
        break;
      case "ternary":
        visitExpr(expr.cond);
        visitExpr(expr.then);
        visitExpr(expr.else_);
        break;
      case "heapAlloc":
        if (expr.count) visitExpr(expr.count);
        break;
      default:
        break;
    }
  };

  const visitStmt = (stmt: Stmt): void => {
    switch (stmt.kind) {
      case "let":
        visitExpr(stmt.value);
        break;
      case "assign":
        visitExpr(stmt.target);
        visitExpr(stmt.value);
        break;
      case "expr":
        visitExpr(stmt.expr);
        break;
      case "return":
        if (stmt.value) visitExpr(stmt.value);
        break;
      case "if":
        visitExpr(stmt.cond);
        stmt.then.forEach(visitStmt);
        stmt.elseIfs.forEach((branch) => {
          visitExpr(branch.cond);
          branch.body.forEach(visitStmt);
        });
        stmt.else_?.forEach(visitStmt);
        break;
      case "while":
        visitExpr(stmt.cond);
        stmt.body.forEach(visitStmt);
        break;
      case "for":
        visitExpr(stmt.iterable);
        stmt.body.forEach(visitStmt);
        break;
      case "match":
        visitExpr(stmt.expr);
        stmt.arms.forEach((arm) => {
          if (arm.pattern.kind === "literal") visitExpr(arm.pattern.value);
          arm.body.forEach(visitStmt);
        });
        break;
      case "block":
        stmt.stmts.forEach(visitStmt);
        break;
      case "free":
        visitExpr(stmt.target);
        break;
      default:
        break;
    }
  };

  body.forEach(visitStmt);
  return names;
}
