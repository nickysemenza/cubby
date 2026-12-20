import { globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vite-plus/test";

const WEB_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../..",
);

const OWNING_TRANSACTION_IMPORT_RECORD_WRITER =
  "src/domains/transaction-import/server/repo/transaction-import-record-writer.ts";

const TABLE_MUTATING_HELPER_NAMES = new Set([
  "moneyPatchSql",
  "insertAndReturn",
  "updateAndReturn",
  "touchUpdatedAt",
  "insertPayloadWithIdentity",
  "insertPayloadsWithIdentities",
  "removeRows",
]);

const QUOTED_SQL_IDENT = '"(?:[^"]|"")+"';
const UNQUOTED_SQL_IDENT = "[A-Za-z_][\\w$]*";
const SQL_SCHEMA_PREFIX = `(?:(?:${QUOTED_SQL_IDENT}|${UNQUOTED_SQL_IDENT})\\s*\\.\\s*)?`;
const TRANSACTION_IMPORT_RECORD_TABLE_TARGET = `(?:${SQL_SCHEMA_PREFIX}(?:"TransactionImportRecord"|TransactionImportRecord(?![A-Za-z0-9_$])))`;
const SQL_ALIAS = `(?:${QUOTED_SQL_IDENT}|${UNQUOTED_SQL_IDENT})`;

const RAW_SQL_MUTATION_RE = new RegExp(
  `\\b(?:(?:INSERT\\s+INTO|DELETE\\s+FROM(?:\\s+ONLY)?|MERGE\\s+INTO|TRUNCATE(?:\\s+TABLE)?(?:\\s+ONLY)?)\\s+${TRANSACTION_IMPORT_RECORD_TABLE_TARGET}(?=\\s|\\(|$|;)|UPDATE(?:\\s+ONLY)?\\s+${TRANSACTION_IMPORT_RECORD_TABLE_TARGET}(?:\\s+(?:AS\\s+)?${SQL_ALIAS})?\\s+SET\\b)`,
  "iu",
);

const DRIZZLE_MUTATION_METHODS = new Set(["insert", "update", "delete"]);
const MAX_ALIAS_DEPTH = 12;
const MAX_STRING_VALUES = 16;
const MAX_SQL_CANDIDATES = 16;

const BLOCK_SCOPE_TYPES = new Set([
  "Program",
  "BlockStatement",
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "CatchClause",
  "SwitchStatement",
]);

const FUNCTION_SCOPE_TYPES = new Set([
  "Program",
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

type AstNode = Record<string, unknown> & {
  type?: string;
  start?: number;
  end?: number;
};

type BoundaryViolation = {
  file: string;
  line: number;
  kind: "drizzle_mutation" | "table_helper_mutation" | "raw_sql_mutation";
  excerpt: string;
};

type AliasValue = {
  isTable: boolean;
  isHelper: boolean;
  isSqlToken: boolean;
  stringValues: Set<string>;
  props: Map<string, AliasValue>;
};

const EMPTY_ALIAS_VALUE: AliasValue = {
  isTable: false,
  isHelper: false,
  isSqlToken: false,
  stringValues: new Set<string>(),
  props: new Map<string, AliasValue>(),
};

function isNonEmptyAliasValue(value: AliasValue): boolean {
  return (
    value.isTable ||
    value.isHelper ||
    value.isSqlToken ||
    value.stringValues.size > 0 ||
    value.props.size > 0
  );
}

function createAliasValue(init?: {
  isTable?: boolean;
  isHelper?: boolean;
  isSqlToken?: boolean;
  stringValues?: Iterable<string>;
}): AliasValue {
  const stringValues = new Set<string>();
  if (init?.stringValues) {
    for (const s of init.stringValues) {
      if (stringValues.size >= MAX_STRING_VALUES) break;
      stringValues.add(s);
    }
  }
  return {
    isTable: init?.isTable ?? false,
    isHelper: init?.isHelper ?? false,
    isSqlToken: init?.isSqlToken ?? false,
    stringValues,
    props: new Map<string, AliasValue>(),
  };
}

function mergeAliasValue(
  target: AliasValue,
  incoming: AliasValue,
  depth = 0,
): boolean {
  if (depth > MAX_ALIAS_DEPTH || !isNonEmptyAliasValue(incoming)) return false;
  let updated = false;
  if (incoming.isTable && !target.isTable) {
    target.isTable = true;
    updated = true;
  }
  if (incoming.isHelper && !target.isHelper) {
    target.isHelper = true;
    updated = true;
  }
  if (incoming.isSqlToken && !target.isSqlToken) {
    target.isSqlToken = true;
    updated = true;
  }
  for (const s of incoming.stringValues) {
    if (target.stringValues.size >= MAX_STRING_VALUES) break;
    if (!target.stringValues.has(s)) {
      target.stringValues.add(s);
      updated = true;
    }
  }
  for (const [key, propVal] of incoming.props) {
    if (!isNonEmptyAliasValue(propVal)) continue;
    let existing = target.props.get(key);
    if (!existing) {
      existing = createAliasValue();
      target.props.set(key, existing);
      updated = true;
    }
    if (mergeAliasValue(existing, propVal, depth + 1)) {
      updated = true;
    }
  }
  return updated;
}

function lineNumberAt(source: string, index: number): number {
  return source.slice(0, index).split("\n").length;
}

function isAstNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AstNode).type === "string"
  );
}

function walkAst(
  root: unknown,
  visit: (node: AstNode, parent: AstNode | null) => void,
): void {
  const stack: Array<{ value: unknown; parent: AstNode | null }> = [
    { value: root, parent: null },
  ];
  while (stack.length > 0) {
    const entry = stack.pop()!;
    const current = entry.value;
    if (!current || typeof current !== "object") continue;
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i -= 1) {
        stack.push({ value: current[i], parent: entry.parent });
      }
      continue;
    }
    if (isAstNode(current)) {
      visit(current, entry.parent);
      const keys = Object.keys(current);
      for (let i = keys.length - 1; i >= 0; i -= 1) {
        const key = keys[i]!;
        if (key === "type" || key === "start" || key === "end") continue;
        const child = current[key];
        if (child && typeof child === "object") {
          stack.push({ value: child, parent: current });
        }
      }
    }
  }
}

function unwrapExpression(node: unknown): AstNode | null {
  let current = isAstNode(node) ? node : null;
  while (current) {
    if (
      current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "ParenthesizedExpression" ||
      current.type === "ChainExpression"
    ) {
      current = isAstNode(current.expression) ? current.expression : null;
      continue;
    }
    break;
  }
  return current;
}

function stripSqlComments(sqlText: string): string {
  return sqlText
    .replaceAll(/\/\*[\s\S]*?\*\//gu, " ")
    .replaceAll(/--[^\n\r]*/gu, " ");
}

function isTransactionImportRecordSqlIdentifierText(text: string): boolean {
  const trimmed = stripSqlComments(text).trim();
  return new RegExp(
    `^${SQL_SCHEMA_PREFIX}"?TransactionImportRecord"?$`,
    "u",
  ).test(trimmed);
}

function isStringConcatBinary(node: AstNode | null): boolean {
  return node?.type === "BinaryExpression" && node.operator === "+";
}

function flattenConcatParts(node: AstNode): AstNode[] {
  const parts: AstNode[] = [];
  const visit = (raw: unknown): void => {
    const expr = unwrapExpression(raw);
    if (!expr) return;
    if (isStringConcatBinary(expr)) {
      visit(expr.left);
      visit(expr.right);
      return;
    }
    parts.push(expr);
  };
  visit(node);
  return parts;
}

function collectPatternNames(pattern: AstNode | null, out: Set<string>): void {
  if (!pattern) return;
  if (pattern.type === "Identifier" && typeof pattern.name === "string") {
    out.add(pattern.name);
    return;
  }
  if (pattern.type === "AssignmentPattern") {
    collectPatternNames(isAstNode(pattern.left) ? pattern.left : null, out);
    return;
  }
  if (pattern.type === "RestElement") {
    collectPatternNames(
      isAstNode(pattern.argument) ? pattern.argument : null,
      out,
    );
    return;
  }
  if (pattern.type === "ObjectPattern" && Array.isArray(pattern.properties)) {
    for (const prop of pattern.properties) {
      if (!isAstNode(prop)) continue;
      if (prop.type === "RestElement") {
        collectPatternNames(
          isAstNode(prop.argument) ? prop.argument : null,
          out,
        );
      } else if (prop.type === "Property") {
        collectPatternNames(isAstNode(prop.value) ? prop.value : null, out);
      }
    }
    return;
  }
  if (pattern.type === "ArrayPattern" && Array.isArray(pattern.elements)) {
    for (const el of pattern.elements) {
      if (isAstNode(el)) collectPatternNames(el, out);
    }
  }
}

function combineStringSets(
  left: readonly string[],
  right: readonly string[],
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const a of left) {
    for (const b of right) {
      const joined = a + b;
      if (!seen.has(joined)) {
        seen.add(joined);
        result.push(joined);
        if (result.length >= MAX_SQL_CANDIDATES) return result;
      }
    }
  }
  return result;
}

function findDirectTransactionImportRecordMutationViolations(
  relPath: string,
  source: string,
): BoundaryViolation[] {
  // Every detectable TransactionImportRecord table/SQL write references either
  // the Drizzle table symbol or a SQL DML keyword; skipping unrelated UI files
  // avoids parsing thousands of files with zero loss of coverage.
  if (
    !/\btransactionImportRecord\b|\b(?:INSERT|UPDATE|DELETE|MERGE|TRUNCATE)\b/iu.test(
      source,
    )
  ) {
    return [];
  }

  const { program } = parseSync(relPath, source);
  const programNode = program as unknown as AstNode;
  const parentMap = new WeakMap<AstNode, AstNode | null>();

  const enclosingScope = (
    node: AstNode | null,
    kind: "block" | "function" = "block",
  ): AstNode => {
    const scopeTypes =
      kind === "function" ? FUNCTION_SCOPE_TYPES : BLOCK_SCOPE_TYPES;
    let current = node;
    while (current) {
      if (current.type && scopeTypes.has(current.type)) return current;
      current = parentMap.get(current) ?? null;
    }
    return programNode;
  };

  const scopes = new WeakMap<AstNode, Map<string, AliasValue>>();
  const declaredNames = new WeakMap<AstNode, Set<string>>();
  const getScopeMap = (scope: AstNode): Map<string, AliasValue> => {
    let map = scopes.get(scope);
    if (!map) {
      map = new Map<string, AliasValue>();
      scopes.set(scope, map);
    }
    return map;
  };
  const markDeclared = (scope: AstNode, name: string): void => {
    let names = declaredNames.get(scope);
    if (!names) {
      names = new Set<string>();
      declaredNames.set(scope, names);
    }
    names.add(name);
  };

  const ensureLocal = (scope: AstNode, name: string): AliasValue => {
    markDeclared(scope, name);
    const map = getScopeMap(scope);
    let value = map.get(name);
    if (!value) {
      value = createAliasValue();
      map.set(name, value);
    }
    return value;
  };

  const lookupEnv = (scope: AstNode, name: string): AliasValue | undefined => {
    let current: AstNode | null = scope;
    while (current) {
      if (current.type && BLOCK_SCOPE_TYPES.has(current.type)) {
        const hit = scopes.get(current)?.get(name);
        if (hit) return hit;
        if (declaredNames.get(current)?.has(name)) return undefined;
      }
      current = parentMap.get(current) ?? null;
    }
    return undefined;
  };

  const resolveAssignmentScope = (scope: AstNode, name: string): AstNode => {
    let current: AstNode | null = scope;
    while (current) {
      if (
        current.type &&
        BLOCK_SCOPE_TYPES.has(current.type) &&
        declaredNames.get(current)?.has(name)
      ) {
        return current;
      }
      current = parentMap.get(current) ?? null;
    }
    return programNode;
  };

  // Seed program scope with canonical table symbol & table-mutating helpers.
  mergeAliasValue(
    ensureLocal(programNode, "transactionImportRecord"),
    createAliasValue({ isTable: true, isSqlToken: true }),
  );
  for (const helper of TABLE_MUTATING_HELPER_NAMES) {
    mergeAliasValue(
      ensureLocal(programNode, helper),
      createAliasValue({ isHelper: true }),
    );
  }

  // Pass 1: collect import aliases and pre-declare lexical bindings in their own
  // scopes so unrelated bindings in sibling scopes never shadow or cross-taint.
  // Retain only potential mutation sites while collecting bindings. Resolving
  // them after alias propagation avoids a second full traversal of every file.
  const candidates: AstNode[] = [];
  const bindNodes: Array<{ node: AstNode; parent: AstNode | null }> = [];
  walkAst(programNode, (node, parent) => {
    parentMap.set(node, parent);
    if (
      node.type === "CallExpression" ||
      (!isStringConcatBinary(parent) &&
        (isStringConcatBinary(node) ||
          node.type === "TemplateLiteral" ||
          (node.type === "Literal" && typeof node.value === "string")))
    )
      candidates.push(node);
    if (node.type === "ImportDeclaration") {
      const specifiers = Array.isArray(node.specifiers) ? node.specifiers : [];
      for (const spec of specifiers) {
        if (!isAstNode(spec) || spec.type !== "ImportSpecifier") continue;
        const imported = isAstNode(spec.imported)
          ? typeof spec.imported.name === "string"
            ? spec.imported.name
            : typeof spec.imported.value === "string"
              ? spec.imported.value
              : null
          : null;
        const local =
          isAstNode(spec.local) && typeof spec.local.name === "string"
            ? spec.local.name
            : null;
        if (!imported || !local) continue;
        if (imported === "transactionImportRecord") {
          mergeAliasValue(
            ensureLocal(programNode, local),
            createAliasValue({ isTable: true, isSqlToken: true }),
          );
        }
        if (TABLE_MUTATING_HELPER_NAMES.has(imported)) {
          mergeAliasValue(
            ensureLocal(programNode, local),
            createAliasValue({ isHelper: true }),
          );
        }
      }
      return;
    }

    if (node.type === "VariableDeclarator") {
      const declScope =
        parent?.type === "VariableDeclaration" && parent.kind === "var"
          ? enclosingScope(parent, "function")
          : enclosingScope(parent ?? node, "block");
      const names = new Set<string>();
      collectPatternNames(isAstNode(node.id) ? node.id : null, names);
      for (const name of names) {
        markDeclared(declScope, name);
      }
      if (node.init) bindNodes.push({ node, parent });
      return;
    }

    if (node.type === "AssignmentExpression") {
      bindNodes.push({ node, parent });
      return;
    }

    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    ) {
      const params = Array.isArray(node.params) ? node.params : [];
      const names = new Set<string>();
      for (const param of params) {
        if (isAstNode(param)) collectPatternNames(param, names);
      }
      for (const name of names) {
        markDeclared(node, name);
      }
    }
  });

  const staticStringValues = (
    raw: unknown,
    scope: AstNode,
    depth = 0,
  ): string[] => {
    if (depth > MAX_ALIAS_DEPTH) return [];
    const expr = unwrapExpression(raw);
    if (!expr) return [];
    if (expr.type === "Literal" && typeof expr.value === "string") {
      return [expr.value];
    }
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return [...(lookupEnv(scope, expr.name)?.stringValues ?? [])];
    }
    if (expr.type === "TemplateLiteral") {
      const quasis = Array.isArray(expr.quasis) ? expr.quasis : [];
      const expressions = Array.isArray(expr.expressions)
        ? expr.expressions
        : [];
      let combined = [""];
      for (let i = 0; i < quasis.length; i += 1) {
        const quasi = quasis[i] as AstNode | undefined;
        const val = quasi?.value as
          | { cooked?: string; raw?: string }
          | undefined;
        const part = val?.cooked ?? val?.raw ?? "";
        combined = combined.map((s) => s + part);
        if (i < expressions.length) {
          const exprVals = staticStringValues(expressions[i], scope, depth + 1);
          if (exprVals.length === 0) return [];
          combined = combineStringSets(combined, exprVals);
        }
      }
      return combined;
    }
    if (isStringConcatBinary(expr)) {
      const left = staticStringValues(expr.left, scope, depth + 1);
      const right = staticStringValues(expr.right, scope, depth + 1);
      if (left.length === 0 || right.length === 0) return [];
      return combineStringSets(left, right);
    }
    return [];
  };

  const staticPropertyNames = (
    node: unknown,
    computed: boolean,
    scope: AstNode,
  ): string[] => {
    const expr = unwrapExpression(node);
    if (!expr) return [];
    if (
      !computed &&
      expr.type === "Identifier" &&
      typeof expr.name === "string"
    ) {
      return [expr.name];
    }
    return staticStringValues(expr, scope);
  };

  const evalExpr = (raw: unknown, scope: AstNode, depth = 0): AliasValue => {
    if (depth > MAX_ALIAS_DEPTH) return EMPTY_ALIAS_VALUE;
    const expr = unwrapExpression(raw);
    if (!expr) return EMPTY_ALIAS_VALUE;

    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return lookupEnv(scope, expr.name) ?? EMPTY_ALIAS_VALUE;
    }

    if (expr.type === "MemberExpression") {
      const propNames = staticPropertyNames(
        expr.property,
        Boolean(expr.computed),
        scope,
      );
      if (propNames.length === 0) return EMPTY_ALIAS_VALUE;
      let result: AliasValue | null = null;
      const objVal = evalExpr(expr.object, scope, depth + 1);
      for (const prop of propNames) {
        if (prop === "transactionImportRecord") {
          result ??= createAliasValue();
          mergeAliasValue(
            result,
            createAliasValue({ isTable: true, isSqlToken: true }),
            depth + 1,
          );
        }
        const nested = objVal.props.get(prop);
        if (nested && isNonEmptyAliasValue(nested)) {
          result ??= createAliasValue();
          mergeAliasValue(result, nested, depth + 1);
        }
        if (TABLE_MUTATING_HELPER_NAMES.has(prop)) {
          result ??= createAliasValue();
          mergeAliasValue(
            result,
            createAliasValue({ isHelper: true }),
            depth + 1,
          );
        }
      }
      return result ?? EMPTY_ALIAS_VALUE;
    }

    if (expr.type === "ObjectExpression" && Array.isArray(expr.properties)) {
      let objVal: AliasValue | null = null;
      for (const prop of expr.properties) {
        if (!isAstNode(prop)) continue;
        if (prop.type === "SpreadElement") {
          const spreadVal = evalExpr(prop.argument, scope, depth + 1);
          for (const [key, val] of spreadVal.props) {
            if (!isNonEmptyAliasValue(val)) continue;
            objVal ??= createAliasValue();
            const target = objVal.props.get(key) ?? createAliasValue();
            mergeAliasValue(target, val, depth + 1);
            objVal.props.set(key, target);
          }
          continue;
        }
        if (prop.type !== "Property") continue;
        const propVal = evalExpr(prop.value, scope, depth + 1);
        if (!isNonEmptyAliasValue(propVal)) continue;
        const propNames = staticPropertyNames(
          prop.key,
          Boolean(prop.computed),
          scope,
        );
        if (propNames.length === 0) continue;
        objVal ??= createAliasValue();
        for (const propName of propNames) {
          const existing = objVal.props.get(propName) ?? createAliasValue();
          mergeAliasValue(existing, propVal, depth + 1);
          objVal.props.set(propName, existing);
        }
      }
      return objVal ?? EMPTY_ALIAS_VALUE;
    }

    const strVals = staticStringValues(expr, scope, depth + 1);
    if (strVals.length > 0) {
      return createAliasValue({
        stringValues: strVals,
        isSqlToken: strVals.some((s) =>
          isTransactionImportRecordSqlIdentifierText(s),
        ),
      });
    }

    if (expr.type === "CallExpression") {
      const args = Array.isArray(expr.arguments) ? expr.arguments : [];
      if (args.some((arg) => evalExpr(arg, scope, depth + 1).isSqlToken)) {
        return createAliasValue({ isSqlToken: true });
      }
      return EMPTY_ALIAS_VALUE;
    }

    if (expr.type === "TaggedTemplateExpression") {
      return evalExpr(expr.quasi, scope, depth + 1);
    }

    if (expr.type === "TemplateLiteral") {
      const quasis = Array.isArray(expr.quasis) ? expr.quasis : [];
      const expressions = Array.isArray(expr.expressions)
        ? expr.expressions
        : [];
      const hasRawName = quasis.some((quasi) => {
        const val = (quasi as AstNode | undefined)?.value as
          | { cooked?: string; raw?: string }
          | undefined;
        const part = val?.cooked ?? val?.raw ?? "";
        return isTransactionImportRecordSqlIdentifierText(part);
      });
      if (
        hasRawName ||
        expressions.some(
          (subExpr) => evalExpr(subExpr, scope, depth + 1).isSqlToken,
        )
      ) {
        return createAliasValue({ isSqlToken: true });
      }
      return EMPTY_ALIAS_VALUE;
    }

    if (isStringConcatBinary(expr)) {
      const parts = flattenConcatParts(expr);
      if (parts.some((part) => evalExpr(part, scope, depth + 1).isSqlToken)) {
        return createAliasValue({ isSqlToken: true });
      }
      return EMPTY_ALIAS_VALUE;
    }

    return EMPTY_ALIAS_VALUE;
  };

  const isTransactionImportRecordTableExpr = (
    raw: unknown,
    scope: AstNode,
  ): boolean => evalExpr(raw, scope).isTable;

  const isTableMutatingHelperExpr = (raw: unknown, scope: AstNode): boolean =>
    evalExpr(raw, scope).isHelper;

  const containsTransactionImportRecordTableArg = (
    raw: unknown,
    scope: AstNode,
  ): boolean => {
    const evaluated = evalExpr(raw, scope);
    if (evaluated.isTable) return true;
    return evaluated.props.get("table")?.isTable ?? false;
  };

  const renderSqlCandidates = (
    raw: unknown,
    scope: AstNode,
    depth = 0,
  ): string[] => {
    if (depth > MAX_ALIAS_DEPTH) return ["__EXPR__"];
    const expr = unwrapExpression(raw);
    if (!expr) return ["__EXPR__"];

    if (expr.type === "Literal" && typeof expr.value === "string") {
      return [expr.value];
    }

    if (expr.type === "TemplateLiteral") {
      const quasis = Array.isArray(expr.quasis) ? expr.quasis : [];
      const expressions = Array.isArray(expr.expressions)
        ? expr.expressions
        : [];
      let rendered = [""];
      for (let i = 0; i < quasis.length; i += 1) {
        const quasi = quasis[i] as AstNode | undefined;
        const val = quasi?.value as
          | { cooked?: string; raw?: string }
          | undefined;
        const quasiPart = val?.cooked ?? val?.raw ?? "";
        rendered = rendered.map((s) => s + quasiPart);
        if (i < expressions.length) {
          const subExpr = expressions[i];
          const nextQuasi = quasis[i + 1] as AstNode | undefined;
          const nextVal = nextQuasi?.value as
            | { cooked?: string; raw?: string }
            | undefined;
          const nextPart = nextVal?.cooked ?? nextVal?.raw ?? "";
          const subVal = evalExpr(subExpr, scope);
          if (subVal.isSqlToken) {
            // Never allow an unrelated string binding to shadow a recognized
            // TransactionImportRecord SQL token.
            rendered = rendered.map((s) => {
              const alreadyQuoted = s.endsWith('"') && nextPart.startsWith('"');
              return (
                s +
                (alreadyQuoted
                  ? "TransactionImportRecord"
                  : '"TransactionImportRecord"')
              );
            });
          } else if (subVal.stringValues.size > 0) {
            rendered = combineStringSets(rendered, [...subVal.stringValues]);
          } else {
            rendered = combineStringSets(
              rendered,
              renderSqlCandidates(subExpr, scope, depth + 1),
            );
          }
        }
      }
      return rendered;
    }

    if (expr.type === "TaggedTemplateExpression") {
      return renderSqlCandidates(expr.quasi, scope, depth + 1);
    }

    if (isStringConcatBinary(expr)) {
      const parts = flattenConcatParts(expr);
      const renderedParts = parts.map((part) => {
        const val = evalExpr(part, scope);
        if (val.isSqlToken) {
          return { texts: null as string[] | null, isToken: true };
        }
        if (val.stringValues.size > 0) {
          return { texts: [...val.stringValues], isToken: false };
        }
        return {
          texts: renderSqlCandidates(part, scope, depth + 1),
          isToken: false,
        };
      });
      let rendered = [""];
      for (let i = 0; i < renderedParts.length; i += 1) {
        const current = renderedParts[i]!;
        if (current.isToken) {
          const nextTexts = renderedParts[i + 1]?.texts ?? [""];
          const nextStartsQuote = nextTexts.some((t) => t.startsWith('"'));
          rendered = rendered.map((s) => {
            const alreadyQuoted = s.endsWith('"') && nextStartsQuote;
            return (
              s +
              (alreadyQuoted
                ? "TransactionImportRecord"
                : '"TransactionImportRecord"')
            );
          });
        } else {
          rendered = combineStringSets(rendered, current.texts ?? ["__EXPR__"]);
        }
      }
      return rendered;
    }

    const val = evalExpr(expr, scope);
    if (val.isSqlToken) return ['"TransactionImportRecord"'];
    if (val.stringValues.size > 0) return [...val.stringValues];
    return ["__EXPR__"];
  };

  const bindPattern = (
    pattern: AstNode | null,
    value: AliasValue,
    scope: AstNode,
    mode: "declare" | "assign",
    depth = 0,
  ): boolean => {
    if (!pattern || depth > MAX_ALIAS_DEPTH) return false;
    if (pattern.type === "Identifier" && typeof pattern.name === "string") {
      if (!isNonEmptyAliasValue(value)) return false;
      const targetScope =
        mode === "declare"
          ? scope
          : resolveAssignmentScope(scope, pattern.name);
      return mergeAliasValue(ensureLocal(targetScope, pattern.name), value);
    }
    if (pattern.type === "AssignmentPattern") {
      const left = isAstNode(pattern.left) ? pattern.left : null;
      let updated = bindPattern(left, value, scope, mode, depth + 1);
      if (pattern.right) {
        updated ||= bindPattern(
          left,
          evalExpr(pattern.right, scope),
          scope,
          mode,
          depth + 1,
        );
      }
      return updated;
    }
    if (pattern.type === "ObjectPattern" && Array.isArray(pattern.properties)) {
      let updated = false;
      for (const prop of pattern.properties) {
        if (!isAstNode(prop) || prop.type !== "Property") continue;
        const keyNames = staticPropertyNames(
          prop.key,
          Boolean(prop.computed),
          scope,
        );
        const targetPattern = isAstNode(prop.value) ? prop.value : null;
        if (keyNames.length === 0 || !targetPattern) continue;
        let propVal: AliasValue | null = null;
        for (const keyName of keyNames) {
          const fromSource = value.props.get(keyName);
          if (fromSource && isNonEmptyAliasValue(fromSource)) {
            propVal ??= createAliasValue();
            mergeAliasValue(propVal, fromSource, depth + 1);
          }
          if (keyName === "transactionImportRecord") {
            propVal ??= createAliasValue();
            mergeAliasValue(
              propVal,
              createAliasValue({ isTable: true, isSqlToken: true }),
              depth + 1,
            );
          } else if (TABLE_MUTATING_HELPER_NAMES.has(keyName)) {
            propVal ??= createAliasValue();
            mergeAliasValue(
              propVal,
              createAliasValue({ isHelper: true }),
              depth + 1,
            );
          }
        }
        if (propVal) {
          updated ||= bindPattern(
            targetPattern,
            propVal,
            scope,
            mode,
            depth + 1,
          );
        }
      }
      return updated;
    }
    return false;
  };

  const assignMemberChain = (
    member: AstNode,
    rhsVal: AliasValue,
    scope: AstNode,
  ): boolean => {
    if (!isNonEmptyAliasValue(rhsVal)) return false;
    const chain: string[][] = [];
    let current: AstNode | null = member;
    while (current?.type === "MemberExpression") {
      const props = staticPropertyNames(
        current.property,
        Boolean(current.computed),
        scope,
      );
      if (props.length === 0) return false;
      chain.unshift(props);
      current = unwrapExpression(current.object);
    }
    if (current?.type !== "Identifier" || typeof current.name !== "string") {
      return false;
    }
    const rootScope = resolveAssignmentScope(scope, current.name);
    const root = ensureLocal(rootScope, current.name);
    let updated = false;
    const applyAt = (container: AliasValue, idx: number): void => {
      const keys = chain[idx]!;
      for (const key of keys) {
        let next = container.props.get(key);
        if (!next) {
          next = createAliasValue();
          container.props.set(key, next);
          updated = true;
        }
        if (idx === chain.length - 1) {
          updated ||= mergeAliasValue(next, rhsVal);
        } else {
          applyAt(next, idx + 1);
        }
      }
    };
    applyAt(root, 0);
    return updated;
  };

  // Pass 2: propagate scoped variable / destructuring / nested object / string aliases to a fixed point.
  let changed = true;
  while (changed) {
    changed = false;
    for (const { node, parent } of bindNodes) {
      if (node.type === "VariableDeclarator") {
        const id = isAstNode(node.id) ? node.id : null;
        if (!id || !node.init) continue;
        const evalScope = enclosingScope(parent ?? node, "block");
        const declScope =
          parent?.type === "VariableDeclaration" && parent.kind === "var"
            ? enclosingScope(parent, "function")
            : evalScope;
        changed ||= bindPattern(
          id,
          evalExpr(node.init, evalScope),
          declScope,
          "declare",
        );
      } else if (node.type === "AssignmentExpression") {
        const left = isAstNode(node.left) ? node.left : null;
        if (!left) continue;
        const scope = enclosingScope(node, "block");
        const rhsVal = evalExpr(node.right, scope);
        if (left.type === "MemberExpression") {
          changed ||= assignMemberChain(left, rhsVal, scope);
        } else {
          changed ||= bindPattern(left, rhsVal, scope, "assign");
        }
      }
    }
  }

  // Pass 3: detect direct Drizzle mutations, table-mutating helpers, and raw/interpolated/concatenated SQL DML.
  const violations: BoundaryViolation[] = [];
  const excerptFor = (node: AstNode) =>
    typeof node.start === "number" && typeof node.end === "number"
      ? source
          .slice(node.start, Math.min(node.end, node.start + 140))
          .replaceAll(/\s+/gu, " ")
          .trim()
      : "";

  const checkRenderedSqlCandidates = (
    node: AstNode,
    candidates: readonly string[],
  ): void => {
    for (const rendered of candidates) {
      const cleaned = stripSqlComments(rendered);
      const match = RAW_SQL_MUTATION_RE.exec(cleaned);
      if (match) {
        violations.push({
          file: relPath,
          line: lineNumberAt(source, node.start ?? 0),
          kind: "raw_sql_mutation",
          excerpt: match[0].replaceAll(/\s+/gu, " ").trim(),
        });
        return;
      }
    }
  };

  for (const node of candidates) {
    const scope = enclosingScope(node, "block");
    if (node.type === "CallExpression") {
      const callee = unwrapExpression(node.callee);
      const args = Array.isArray(node.arguments) ? node.arguments : [];
      if (callee?.type === "MemberExpression") {
        const methods = staticPropertyNames(
          callee.property,
          Boolean(callee.computed),
          scope,
        );
        const mutationMethod = methods.find((m) =>
          DRIZZLE_MUTATION_METHODS.has(m),
        );
        if (
          mutationMethod !== undefined &&
          args.length >= 1 &&
          isTransactionImportRecordTableExpr(args[0], scope)
        ) {
          violations.push({
            file: relPath,
            line: lineNumberAt(source, node.start ?? 0),
            kind: "drizzle_mutation",
            excerpt: `.${mutationMethod}(${excerptFor(args[0] as AstNode)})`,
          });
        }
      }
      if (
        callee &&
        isTableMutatingHelperExpr(callee, scope) &&
        args.some((arg) => containsTransactionImportRecordTableArg(arg, scope))
      ) {
        violations.push({
          file: relPath,
          line: lineNumberAt(source, node.start ?? 0),
          kind: "table_helper_mutation",
          excerpt: excerptFor(node),
        });
      }
    } else if (node.type === "Literal" && typeof node.value === "string") {
      checkRenderedSqlCandidates(node, [node.value]);
    } else {
      checkRenderedSqlCandidates(node, renderSqlCandidates(node, scope));
    }
  }

  return violations;
}

describe('TransactionImportRecord ("TransactionImportRecord" / transactionImportRecord) write boundary', () => {
  it('forbids direct "TransactionImportRecord" mutations outside transaction-import-record-writer.ts across src/ and tooling/', () => {
    const files = globSync("{src,tooling}/**/*.{ts,tsx}", { cwd: WEB_ROOT })
      .map((file) => file.replaceAll("\\", "/"))
      .filter(
        (file) =>
          !/\.(?:test|spec|fixtures|live-eval)\.tsx?$/u.test(file) &&
          !file.endsWith(".d.ts") &&
          !file.startsWith("src/server/testing/") &&
          !file.startsWith("tooling/test/") &&
          !file.startsWith("tooling/db-ddl/"),
      )
      .sort();

    expect(files).toContain(OWNING_TRANSACTION_IMPORT_RECORD_WRITER);
    expect(files).toContain(
      "src/domains/transaction-import/server/repo/source-intake-stages.ts",
    );

    const violations: BoundaryViolation[] = [];
    for (const relPath of files) {
      if (relPath === OWNING_TRANSACTION_IMPORT_RECORD_WRITER) continue;
      const source = readFileSync(join(WEB_ROOT, relPath), "utf8");
      violations.push(
        ...findDirectTransactionImportRecordMutationViolations(relPath, source),
      );
    }

    expect(
      violations.map((v) => `${v.file}:${v.line} [${v.kind}] ${v.excerpt}`),
    ).toEqual([]);
  }, 30_000);

  it("catches direct, aliased, computed, nested, cross-scope, concatenated, commented, and space-aliased bypasses", () => {
    const bypassSamples = [
      // Direct Drizzle table mutations
      `await tx.insert(transactionImportRecord).values({ importId, statementRowId });`,
      `await tx\n  .update(transactionImportRecord)\n  .set({ rowPosition: 2 })\n  .where(eq(transactionImportRecord.importId, importId));`,
      `await tx.delete(transactionImportRecord).where(eq(transactionImportRecord.statementRowId, rowId));`,
      // Aliased imports & local / destructured / chained table aliases
      `import { transactionImportRecord as tir } from "~/server/db/schema";\nawait tx.insert(tir).values({ importId, statementRowId });`,
      `const tir = transactionImportRecord;\nawait tx.update(tir).set({ rowPosition: 1 });`,
      `const { transactionImportRecord: tir } = schema;\nawait tx.delete(tir).where(eq(tir.importId, importId));`,
      `const first = schema.transactionImportRecord;\nconst second = first;\nawait tx.update(second).set({ rowPosition: 3 });`,
      // Computed member lookups with const string bindings
      `const key = "transactionImportRecord" as const;\nawait tx.delete(schema[key]);`,
      `const key = "table" as const;\nconst obj = { table: transactionImportRecord };\nawait tx.delete(obj[key]);`,
      `const method = "delete" as const;\nawait tx[method](transactionImportRecord);`,
      // Cross-scope variable name reuse & intra-scope reassignment collisions
      `async function read() {\n  const table = "TransactionImport";\n  return tx.execute(sql\`SELECT * FROM \${sql.identifier(table)}\`);\n}\nasync function erase() {\n  const table = transactionImportRecord;\n  return tx.execute(sql\`DELETE FROM \${table} WHERE "importId" = \${importId}\`);\n}`,
      `async function read() {\n  const key = "transactionImport" as const;\n  return tx.select().from(schema[key]);\n}\nasync function erase() {\n  const key = "transactionImportRecord" as const;\n  return tx.delete(schema[key]);\n}`,
      `let table: unknown = "TransactionImport";\ntable = transactionImportRecord;\nawait tx.execute(sql\`DELETE FROM \${table} WHERE "importId" = \${importId}\`);`,
      `let key: "transactionImport" | "transactionImportRecord" = "transactionImport";\nkey = "transactionImportRecord";\nawait tx.delete(schema[key]);`,
      // Inline object destructuring & deeply nested object/destructuring aliases
      `const { t: tir } = { t: transactionImportRecord };\nawait tx.delete(tir);`,
      `const nested = { db: { target: transactionImportRecord } };\nawait tx.delete(nested.db.target);`,
      `const nested = { db: { target: transactionImportRecord } };\nconst { db: { target: tir } } = nested;\nawait tx.update(tir).set({ rowPosition: 1 });`,
      `const { db: inner } = { db: { target: transactionImportRecord } };\nawait tx.delete(inner.target);`,
      `const nestedSql = { a: { b: sql.identifier("TransactionImportRecord") } };\nawait tx.execute(sql\`DELETE FROM \${nestedSql.a.b} WHERE "importId" = \${importId}\`);`,
      `const { a: { b: tbl } } = { a: { b: sql.identifier("TransactionImportRecord") } };\nawait tx.execute(sql\`DELETE FROM \${tbl} WHERE "importId" = \${importId}\`);`,
      // Object aliases & destructured object properties
      `const obj = { table: transactionImportRecord };\nawait tx.delete(obj.table);`,
      `const obj = { table: transactionImportRecord };\nconst alias = obj;\nawait tx.update(alias.table).set({ rowPosition: 4 });`,
      `const obj = { table: transactionImportRecord };\nconst { table: tir } = obj;\nawait tx.insert(tir).values({ importId, statementRowId });`,
      // Generic table-mutating helpers
      `await updateAndReturn(tx, transactionImportRecord, { rowPosition: 1 }, where);`,
      `await removeRows(tx, { table: transactionImportRecord, where, mode: "hard" }, now);`,
      `import { insertAndReturn as insRow } from "~/server/db/helpers/crud";\nawait insRow(tx, transactionImportRecord, row);`,
      // Concatenated sql.raw / getTableName / string bindings
      `await tx.execute(sql.raw('DELETE FROM "' + getTableName(transactionImportRecord) + '"'));`,
      `const tbl = getTableName(transactionImportRecord);\nawait client.query('UPDATE "' + tbl + '" SET "rowPosition" = 1');`,
      `const verb = 'DELETE FROM ';\nconst target = '"TransactionImportRecord"';\nawait tx.execute(sql.raw(verb + target));`,
      // Interpolated Drizzle SQL templates (direct, aliased, sql.identifier, sql.raw, getTableName)
      `await tx.execute(sql\`INSERT INTO \${transactionImportRecord} ("importId", "statementRowId") VALUES (\${importId}, \${rowId})\`);`,
      `const tir = transactionImportRecord;\nawait tx.execute(sql\`UPDATE \${tir} SET "rowPosition" = 1 WHERE "statementRowId" = \${rowId}\`);`,
      `await tx.execute(sql\`DELETE FROM \${schema.transactionImportRecord} WHERE "importId" = \${importId}\`);`,
      `const ident = sql.identifier("TransactionImportRecord");\nawait tx.execute(sql\`DELETE FROM \${ident} WHERE "importId" = \${importId}\`);`,
      `await tx.execute(sql\`UPDATE \${sql.identifier(getTableName(transactionImportRecord))} SET "rowPosition" = 2 WHERE "statementRowId" = \${rowId}\`);`,
      `import { getTableName as tblName, sql as rawSql } from "drizzle-orm";\nconst name = tblName(transactionImportRecord);\nconst ident = rawSql.identifier(name);\nawait tx.execute(rawSql\`DELETE FROM \${ident} WHERE "importId" = \${importId}\`);`,
      `const rawTable = sql.raw('public."TransactionImportRecord"');\nawait tx.execute(sql\`INSERT INTO \${rawTable} ("importId", "statementRowId") VALUES (\${importId}, \${rowId})\`);`,
      `const tbl = sql\`"TransactionImportRecord"\`;\nawait tx.execute(sql\`UPDATE \${tbl} m SET "rowPosition" = 5 WHERE m."statementRowId" = \${rowId}\`);`,
      `const holders = { tbl: sql.identifier("TransactionImportRecord") };\nawait tx.execute(sql\`DELETE FROM \${holders.tbl} WHERE "importId" = \${importId}\`);`,
      // SQL comments between keywords & table name, plus quoted aliases containing spaces
      `await tx.execute(sql\`DELETE FROM /* comment */ "TransactionImportRecord" WHERE "importId" = \${importId}\`);`,
      `await tx.execute(sql\`DELETE /* c1 */ FROM /* c2 */ "TransactionImportRecord" WHERE "importId" = \${importId}\`);`,
      `await tx.execute(sql\`INSERT INTO -- line comment\n "TransactionImportRecord" ("importId", "statementRowId") VALUES (\${importId}, \${rowId})\`);`,
      `await tx.execute(sql\`UPDATE /* c */ ONLY /* c2 */ "TransactionImportRecord" /* c3 */ AS "my alias" SET "rowPosition" = 1\`);`,
      `await tx.execute(sql\`UPDATE "TransactionImportRecord" "spaced alias" SET "rowPosition" = 1 WHERE "spaced alias"."statementRowId" = \${rowId}\`);`,
      `await tx.execute(sql\`UPDATE "TransactionImportRecord" AS "weird ""quoted"" alias" -- comment\n SET "rowPosition" = 1\`);`,
      // Raw, quoted-alias, & schema-qualified SQL DML
      `await tx.execute(sql\`UPDATE "TransactionImportRecord" SET "rowPosition" = 1 WHERE "statementRowId" = \${rowId}\`);`,
      `await tx.execute(sql\`UPDATE "TransactionImportRecord" m SET "rowPosition" = 1 WHERE m."statementRowId" = \${rowId}\`);`,
      `await tx.execute(sql\`UPDATE "TransactionImportRecord" "m" SET "rowPosition" = 1 WHERE "m"."statementRowId" = \${rowId}\`);`,
      `await tx.execute(sql\`UPDATE ONLY public."TransactionImportRecord" AS "m" SET "rowPosition" = 2 WHERE "m"."statementRowId" = \${rowId}\`);`,
      `await tx.execute(sql\`DELETE FROM "TransactionImportRecord" WHERE "importId" = \${importId}\`);`,
      `await tx.execute(sql\`INSERT INTO "TransactionImportRecord" ("importId", "statementRowId") VALUES (\${importId}, \${rowId})\`);`,
      `await tx.execute(sql\`INSERT INTO public."TransactionImportRecord" ("importId", "statementRowId") VALUES (\${importId}, \${rowId})\`);`,
      `await tx.execute(sql\`UPDATE public.TransactionImportRecord SET "rowPosition" = 1 WHERE "statementRowId" = \${rowId}\`);`,
      `await tx.execute(sql\`DELETE FROM "public"."TransactionImportRecord" WHERE "importId" = \${importId}\`);`,
      `await tx.execute(sql\`MERGE INTO "TransactionImportRecord" USING src ON true WHEN NOT MATCHED THEN INSERT ("importId", "statementRowId") VALUES (src.a, src.b)\`);`,
      `await tx.execute(sql\`TRUNCATE TABLE "TransactionImportRecord"\`);`,
      `await client.query(\`UPDATE "\${getTableName(transactionImportRecord)}" SET "rowPosition" = 1\`);`,
      `await client.query('UPDATE public."TransactionImportRecord" SET "rowPosition" = NULL WHERE "importId" = $1', [importId]);`,
    ];

    for (const sample of bypassSamples) {
      expect(
        findDirectTransactionImportRecordMutationViolations(
          "synthetic/bypass.ts",
          sample,
        ),
      ).toHaveLength(1);
    }

    const readOnlySamples = [
      `await tx.select().from(transactionImportRecord).where(eq(transactionImportRecord.importId, importId));`,
      `await tx.execute(sql\`SELECT "importId", "statementRowId" FROM "TransactionImportRecord" WHERE "statementRowId" = \${rowId}\`);`,
      `await tx.execute(sql\`SELECT * FROM /* comment */ "TransactionImportRecord" WHERE "importId" = \${importId}\`);`,
      `await tx.execute(sql\`SELECT 1 FROM \${transactionImportRecord} member JOIN "TransactionImport" i ON i.id = member."importId"\`);`,
      `await tx.execute(sql\`SELECT * FROM public."TransactionImportRecord" WHERE "importId" = \${importId}\`);`,
      `await tx.execute(sql\`UPDATE "TransactionImport" /* TransactionImportRecord */ SET "completedAt" = now() WHERE id = \${importId}\`);`,
      `await tx.execute(sql\`INSERT INTO "SourceTransactionRecord" (id) VALUES (\${rowId})\`);`,
      `const key = "transactionImport" as const;\nawait tx.delete(schema[key]);`,
      `async function readMemberships() {\n  const table = transactionImportRecord;\n  return tx.select().from(table);\n}\nasync function completeImport() {\n  const table = transactionImport;\n  return tx.update(table).set({ completedAt: new Date() });\n}`,
      `const msg = "Failed to update TransactionImportRecord metadata";`,
      `// Never call tx.insert(transactionImportRecord) outside transaction-import-record-writer.ts.`,
    ];
    for (const sample of readOnlySamples) {
      expect(
        findDirectTransactionImportRecordMutationViolations(
          "synthetic/readonly.ts",
          sample,
        ),
      ).toEqual([]);
    }
  });
});
