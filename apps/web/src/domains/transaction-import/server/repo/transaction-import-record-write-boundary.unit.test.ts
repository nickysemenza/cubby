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
  stringValue?: string;
  props: Map<string, AliasValue>;
};

function createAliasValue(
  init?: Partial<Omit<AliasValue, "props">>,
): AliasValue {
  return {
    isTable: init?.isTable ?? false,
    isHelper: init?.isHelper ?? false,
    isSqlToken: init?.isSqlToken ?? false,
    ...(init?.stringValue !== undefined
      ? { stringValue: init.stringValue }
      : {}),
    props: new Map<string, AliasValue>(),
  };
}

function mergeAliasValue(
  target: AliasValue,
  incoming: AliasValue,
  depth = 0,
): boolean {
  if (depth > MAX_ALIAS_DEPTH) return false;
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
  if (incoming.stringValue !== undefined && target.stringValue === undefined) {
    target.stringValue = incoming.stringValue;
    updated = true;
  }
  for (const [key, propVal] of incoming.props) {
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
  const env = new Map<string, AliasValue>();
  env.set(
    "transactionImportRecord",
    createAliasValue({ isTable: true, isSqlToken: true }),
  );
  for (const helper of TABLE_MUTATING_HELPER_NAMES) {
    env.set(helper, createAliasValue({ isHelper: true }));
  }

  const ensureEnv = (name: string): AliasValue => {
    let value = env.get(name);
    if (!value) {
      value = createAliasValue();
      env.set(name, value);
    }
    return value;
  };

  const staticStringValue = (raw: unknown, depth = 0): string | null => {
    if (depth > MAX_ALIAS_DEPTH) return null;
    const expr = unwrapExpression(raw);
    if (!expr) return null;
    if (expr.type === "Literal" && typeof expr.value === "string") {
      return expr.value;
    }
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return env.get(expr.name)?.stringValue ?? null;
    }
    if (expr.type === "TemplateLiteral") {
      const quasis = Array.isArray(expr.quasis) ? expr.quasis : [];
      const expressions = Array.isArray(expr.expressions)
        ? expr.expressions
        : [];
      let combined = "";
      for (let i = 0; i < quasis.length; i += 1) {
        const quasi = quasis[i] as AstNode | undefined;
        const val = quasi?.value as
          | { cooked?: string; raw?: string }
          | undefined;
        combined += val?.cooked ?? val?.raw ?? "";
        if (i < expressions.length) {
          const part = staticStringValue(expressions[i], depth + 1);
          if (part === null) return null;
          combined += part;
        }
      }
      return combined;
    }
    if (isStringConcatBinary(expr)) {
      const left = staticStringValue(expr.left, depth + 1);
      const right = staticStringValue(expr.right, depth + 1);
      if (left !== null && right !== null) return left + right;
      return null;
    }
    return null;
  };

  const staticPropertyName = (
    node: unknown,
    computed: boolean,
  ): string | null => {
    const expr = unwrapExpression(node);
    if (!expr) return null;
    if (
      !computed &&
      expr.type === "Identifier" &&
      typeof expr.name === "string"
    ) {
      return expr.name;
    }
    return staticStringValue(expr);
  };

  const evalExpr = (raw: unknown, depth = 0): AliasValue => {
    if (depth > MAX_ALIAS_DEPTH) return createAliasValue();
    const expr = unwrapExpression(raw);
    if (!expr) return createAliasValue();

    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return env.get(expr.name) ?? createAliasValue();
    }

    if (expr.type === "MemberExpression") {
      const prop = staticPropertyName(expr.property, Boolean(expr.computed));
      if (prop === "transactionImportRecord") {
        return createAliasValue({ isTable: true, isSqlToken: true });
      }
      const objVal = evalExpr(expr.object, depth + 1);
      if (prop !== null) {
        const nested = objVal.props.get(prop);
        if (nested) return nested;
        if (TABLE_MUTATING_HELPER_NAMES.has(prop)) {
          return createAliasValue({ isHelper: true });
        }
      }
      return createAliasValue();
    }

    if (expr.type === "ObjectExpression" && Array.isArray(expr.properties)) {
      const objVal = createAliasValue();
      for (const prop of expr.properties) {
        if (!isAstNode(prop)) continue;
        if (prop.type === "SpreadElement") {
          const spreadVal = evalExpr(prop.argument, depth + 1);
          for (const [key, val] of spreadVal.props) {
            const target = objVal.props.get(key) ?? createAliasValue();
            mergeAliasValue(target, val, depth + 1);
            objVal.props.set(key, target);
          }
          continue;
        }
        if (prop.type !== "Property") continue;
        const propName = staticPropertyName(prop.key, Boolean(prop.computed));
        if (!propName) continue;
        const propVal = evalExpr(prop.value, depth + 1);
        const existing = objVal.props.get(propName) ?? createAliasValue();
        mergeAliasValue(existing, propVal, depth + 1);
        objVal.props.set(propName, existing);
      }
      return objVal;
    }

    const strVal = staticStringValue(expr, depth + 1);
    if (strVal !== null) {
      return createAliasValue({
        stringValue: strVal,
        isSqlToken: isTransactionImportRecordSqlIdentifierText(strVal),
      });
    }

    if (expr.type === "CallExpression") {
      const args = Array.isArray(expr.arguments) ? expr.arguments : [];
      if (args.some((arg) => evalExpr(arg, depth + 1).isSqlToken)) {
        return createAliasValue({ isSqlToken: true });
      }
      return createAliasValue();
    }

    if (expr.type === "TaggedTemplateExpression") {
      return evalExpr(expr.quasi, depth + 1);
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
        expressions.some((subExpr) => evalExpr(subExpr, depth + 1).isSqlToken)
      ) {
        return createAliasValue({ isSqlToken: true });
      }
      return createAliasValue();
    }

    if (isStringConcatBinary(expr)) {
      const parts = flattenConcatParts(expr);
      if (parts.some((part) => evalExpr(part, depth + 1).isSqlToken)) {
        return createAliasValue({ isSqlToken: true });
      }
      return createAliasValue();
    }

    return createAliasValue();
  };

  const isTransactionImportRecordTableExpr = (raw: unknown): boolean =>
    evalExpr(raw).isTable;

  const isTableMutatingHelperExpr = (raw: unknown): boolean =>
    evalExpr(raw).isHelper;

  const containsTransactionImportRecordTableArg = (raw: unknown): boolean => {
    const evaluated = evalExpr(raw);
    if (evaluated.isTable) return true;
    return evaluated.props.get("table")?.isTable ?? false;
  };

  const renderSqlExpr = (raw: unknown, depth = 0): string => {
    if (depth > MAX_ALIAS_DEPTH) return "__EXPR__";
    const expr = unwrapExpression(raw);
    if (!expr) return "__EXPR__";

    if (expr.type === "Literal" && typeof expr.value === "string") {
      return expr.value;
    }

    if (expr.type === "TemplateLiteral") {
      const quasis = Array.isArray(expr.quasis) ? expr.quasis : [];
      const expressions = Array.isArray(expr.expressions)
        ? expr.expressions
        : [];
      let rendered = "";
      for (let i = 0; i < quasis.length; i += 1) {
        const quasi = quasis[i] as AstNode | undefined;
        const val = quasi?.value as
          | { cooked?: string; raw?: string }
          | undefined;
        rendered += val?.cooked ?? val?.raw ?? "";
        if (i < expressions.length) {
          const subExpr = expressions[i];
          const nextQuasi = quasis[i + 1] as AstNode | undefined;
          const nextVal = nextQuasi?.value as
            | { cooked?: string; raw?: string }
            | undefined;
          const nextPart = nextVal?.cooked ?? nextVal?.raw ?? "";
          const subVal = evalExpr(subExpr);
          if (subVal.stringValue !== undefined) {
            rendered += subVal.stringValue;
          } else if (subVal.isSqlToken) {
            const alreadyQuoted =
              rendered.endsWith('"') && nextPart.startsWith('"');
            rendered += alreadyQuoted
              ? "TransactionImportRecord"
              : '"TransactionImportRecord"';
          } else {
            rendered += renderSqlExpr(subExpr, depth + 1);
          }
        }
      }
      return rendered;
    }

    if (expr.type === "TaggedTemplateExpression") {
      return renderSqlExpr(expr.quasi, depth + 1);
    }

    if (isStringConcatBinary(expr)) {
      const parts = flattenConcatParts(expr);
      const renderedParts = parts.map((part) => {
        const val = evalExpr(part);
        if (val.stringValue !== undefined) {
          return { text: val.stringValue, isToken: false };
        }
        if (val.isSqlToken) {
          return { text: null, isToken: true };
        }
        return { text: renderSqlExpr(part, depth + 1), isToken: false };
      });
      let rendered = "";
      for (let i = 0; i < renderedParts.length; i += 1) {
        const current = renderedParts[i]!;
        if (current.isToken) {
          const nextText = renderedParts[i + 1]?.text ?? "";
          const alreadyQuoted =
            rendered.endsWith('"') && nextText.startsWith('"');
          rendered += alreadyQuoted
            ? "TransactionImportRecord"
            : '"TransactionImportRecord"';
        } else {
          rendered += current.text ?? "__EXPR__";
        }
      }
      return rendered;
    }

    const val = evalExpr(expr);
    if (val.stringValue !== undefined) return val.stringValue;
    if (val.isSqlToken) return '"TransactionImportRecord"';
    return "__EXPR__";
  };

  // Pass 1: collect import aliases (e.g. `transactionImportRecord as tir`, `removeRows as delRows`).
  walkAst(program, (node) => {
    if (node.type !== "ImportDeclaration") return;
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
          ensureEnv(local),
          createAliasValue({ isTable: true, isSqlToken: true }),
        );
      }
      if (TABLE_MUTATING_HELPER_NAMES.has(imported)) {
        mergeAliasValue(ensureEnv(local), createAliasValue({ isHelper: true }));
      }
    }
  });

  const bindPattern = (
    pattern: AstNode | null,
    value: AliasValue,
    depth = 0,
  ): boolean => {
    if (!pattern || depth > MAX_ALIAS_DEPTH) return false;
    if (pattern.type === "Identifier" && typeof pattern.name === "string") {
      return mergeAliasValue(ensureEnv(pattern.name), value);
    }
    if (pattern.type === "AssignmentPattern") {
      const left = isAstNode(pattern.left) ? pattern.left : null;
      let updated = bindPattern(left, value, depth + 1);
      if (pattern.right) {
        updated ||= bindPattern(left, evalExpr(pattern.right), depth + 1);
      }
      return updated;
    }
    if (pattern.type === "ObjectPattern" && Array.isArray(pattern.properties)) {
      let updated = false;
      for (const prop of pattern.properties) {
        if (!isAstNode(prop) || prop.type !== "Property") continue;
        const keyName = staticPropertyName(prop.key, Boolean(prop.computed));
        const targetPattern = isAstNode(prop.value) ? prop.value : null;
        if (!keyName || !targetPattern) continue;
        const propVal = createAliasValue();
        const fromSource = value.props.get(keyName);
        if (fromSource) mergeAliasValue(propVal, fromSource, depth + 1);
        if (keyName === "transactionImportRecord") {
          mergeAliasValue(
            propVal,
            createAliasValue({ isTable: true, isSqlToken: true }),
            depth + 1,
          );
        } else if (TABLE_MUTATING_HELPER_NAMES.has(keyName)) {
          mergeAliasValue(
            propVal,
            createAliasValue({ isHelper: true }),
            depth + 1,
          );
        }
        updated ||= bindPattern(targetPattern, propVal, depth + 1);
      }
      return updated;
    }
    return false;
  };

  const assignMemberChain = (member: AstNode, rhsVal: AliasValue): boolean => {
    const chain: string[] = [];
    let current: AstNode | null = member;
    while (current?.type === "MemberExpression") {
      const prop = staticPropertyName(
        current.property,
        Boolean(current.computed),
      );
      if (!prop) return false;
      chain.unshift(prop);
      current = unwrapExpression(current.object);
    }
    if (current?.type !== "Identifier" || typeof current.name !== "string") {
      return false;
    }
    let container = ensureEnv(current.name);
    let updated = false;
    for (let i = 0; i < chain.length - 1; i += 1) {
      const seg = chain[i]!;
      let next = container.props.get(seg);
      if (!next) {
        next = createAliasValue();
        container.props.set(seg, next);
        updated = true;
      }
      container = next;
    }
    const leaf = chain.at(-1)!;
    let target = container.props.get(leaf);
    if (!target) {
      target = createAliasValue();
      container.props.set(leaf, target);
      updated = true;
    }
    updated ||= mergeAliasValue(target, rhsVal);
    return updated;
  };

  // Pass 2: propagate local variable / destructuring / nested object / string aliases to a fixed point.
  let changed = true;
  while (changed) {
    changed = false;
    walkAst(program, (node) => {
      if (node.type === "VariableDeclarator") {
        const id = isAstNode(node.id) ? node.id : null;
        if (!id || !node.init) return;
        changed ||= bindPattern(id, evalExpr(node.init));
      } else if (node.type === "AssignmentExpression") {
        const left = isAstNode(node.left) ? node.left : null;
        if (!left) return;
        const rhsVal = evalExpr(node.right);
        if (left.type === "MemberExpression") {
          changed ||= assignMemberChain(left, rhsVal);
        } else {
          changed ||= bindPattern(left, rhsVal);
        }
      }
    });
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

  const checkRenderedSql = (node: AstNode, rendered: string): void => {
    const cleaned = stripSqlComments(rendered);
    const match = RAW_SQL_MUTATION_RE.exec(cleaned);
    if (match) {
      violations.push({
        file: relPath,
        line: lineNumberAt(source, node.start ?? 0),
        kind: "raw_sql_mutation",
        excerpt: match[0].replaceAll(/\s+/gu, " ").trim(),
      });
    }
  };

  walkAst(program, (node, parent) => {
    if (node.type === "CallExpression") {
      const callee = unwrapExpression(node.callee);
      const args = Array.isArray(node.arguments) ? node.arguments : [];
      if (callee?.type === "MemberExpression") {
        const method = staticPropertyName(
          callee.property,
          Boolean(callee.computed),
        );
        if (
          method !== null &&
          DRIZZLE_MUTATION_METHODS.has(method) &&
          args.length >= 1 &&
          isTransactionImportRecordTableExpr(args[0])
        ) {
          violations.push({
            file: relPath,
            line: lineNumberAt(source, node.start ?? 0),
            kind: "drizzle_mutation",
            excerpt: `.${method}(${excerptFor(args[0] as AstNode)})`,
          });
        }
      }
      if (
        callee &&
        isTableMutatingHelperExpr(callee) &&
        args.some((arg) => containsTransactionImportRecordTableArg(arg))
      ) {
        violations.push({
          file: relPath,
          line: lineNumberAt(source, node.start ?? 0),
          kind: "table_helper_mutation",
          excerpt: excerptFor(node),
        });
      }
      return;
    }

    if (isStringConcatBinary(node)) {
      if (isStringConcatBinary(parent)) return;
      checkRenderedSql(node, renderSqlExpr(node));
      return;
    }

    if (node.type === "TemplateLiteral") {
      if (isStringConcatBinary(parent)) return;
      checkRenderedSql(node, renderSqlExpr(node));
      return;
    }

    if (node.type === "Literal" && typeof node.value === "string") {
      if (isStringConcatBinary(parent)) return;
      checkRenderedSql(node, node.value);
    }
  });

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
  });

  it("catches direct, aliased, computed, nested, concatenated, commented, and space-aliased bypasses", () => {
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
