import { globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vite-plus/test";

const WEB_SRC_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);

const OWNING_ALLOCATION_REPO =
  "domains/financial-transaction/server/repo/financial-transaction-allocations.ts";
const LOW_LEVEL_PURCHASE_EVENT_MUTATIONS =
  "domains/financial-transaction/server/repo/purchase-event-mutations.ts";

const PURCHASE_EVENT_HELPER_NAME_RE =
  /^(?:create|update|delete|reject|restore|insert)PurchaseEvent\w*$/u;

const TABLE_MUTATING_HELPER_NAMES = new Set([
  "moneyPatchSql",
  "insertAndReturn",
  "updateAndReturn",
  "touchUpdatedAt",
  "insertPayloadWithIdentity",
  "insertPayloadsWithIdentities",
  "removeRows",
]);

const RAW_SQL_MUTATION_RE =
  /\b(?:INSERT\s+INTO|UPDATE(?:\s+ONLY)?|DELETE\s+FROM(?:\s+ONLY)?)\s+(?:(?:"?[A-Za-z_][\w$]*"?\s*\.\s*)?"?FinancialTransactionAllocation"?)\b/iu;

const DRIZZLE_MUTATION_METHODS = new Set(["insert", "update", "delete"]);

type AstNode = Record<string, unknown> & {
  type?: string;
  start?: number;
  end?: number;
};

type BoundaryViolation = {
  file: string;
  line: number;
  kind:
    | "drizzle_mutation"
    | "purchase_event_mutation"
    | "table_helper_mutation"
    | "raw_sql_mutation";
  excerpt: string;
};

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

function walkAst(root: unknown, visit: (node: AstNode) => void): void {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object") continue;
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i -= 1) stack.push(current[i]);
      continue;
    }
    if (isAstNode(current)) {
      visit(current);
      const keys = Object.keys(current);
      for (let i = keys.length - 1; i >= 0; i -= 1) {
        const key = keys[i]!;
        if (key === "type" || key === "start" || key === "end") continue;
        const child = current[key];
        if (child && typeof child === "object") stack.push(child);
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

function staticPropertyName(node: unknown, computed: boolean): string | null {
  const expr = unwrapExpression(node);
  if (!expr) return null;
  if (
    !computed &&
    expr.type === "Identifier" &&
    typeof expr.name === "string"
  ) {
    return expr.name;
  }
  if (expr.type === "Literal" && typeof expr.value === "string") {
    return expr.value;
  }
  return null;
}

function staticStringValue(node: unknown): string | null {
  const expr = unwrapExpression(node);
  if (!expr) return null;
  if (expr.type === "Literal" && typeof expr.value === "string") {
    return expr.value;
  }
  if (
    expr.type === "TemplateLiteral" &&
    Array.isArray(expr.expressions) &&
    expr.expressions.length === 0 &&
    Array.isArray(expr.quasis) &&
    expr.quasis.length === 1
  ) {
    const quasi = expr.quasis[0] as AstNode | undefined;
    const value = quasi?.value as { cooked?: string; raw?: string } | undefined;
    return value?.cooked ?? value?.raw ?? null;
  }
  return null;
}

function collectBoundPatternNames(node: unknown, out: string[]): void {
  const target = isAstNode(node) ? node : null;
  if (!target) return;
  if (target.type === "Identifier" && typeof target.name === "string") {
    out.push(target.name);
    return;
  }
  if (target.type === "AssignmentPattern") {
    collectBoundPatternNames(target.left, out);
    return;
  }
  if (target.type === "RestElement") {
    collectBoundPatternNames(target.argument, out);
    return;
  }
  if (target.type === "ObjectPattern" && Array.isArray(target.properties)) {
    for (const prop of target.properties) {
      if (!isAstNode(prop)) continue;
      if (prop.type === "RestElement") {
        collectBoundPatternNames(prop.argument, out);
      } else if (prop.type === "Property") {
        collectBoundPatternNames(prop.value, out);
      }
    }
    return;
  }
  if (target.type === "ArrayPattern" && Array.isArray(target.elements)) {
    for (const element of target.elements) {
      collectBoundPatternNames(element, out);
    }
  }
}

function addAliases(set: Set<string>, names: readonly string[]): boolean {
  let updated = false;
  for (const name of names) {
    if (!set.has(name)) {
      set.add(name);
      updated = true;
    }
  }
  return updated;
}

function findDirectAllocationMutationViolations(
  relPath: string,
  source: string,
): BoundaryViolation[] {
  // Every detectable allocation table/entity/SQL reference contains the table
  // or entity identifier (case-insensitive); skipping unrelated files avoids
  // parsing thousands of UI files with zero loss of coverage.
  if (!/financialtransactionallocation/iu.test(source)) return [];
  const { program } = parseSync(relPath, source);
  const tableAliases = new Set<string>(["financialTransactionAllocation"]);
  const tableMapAliases = new Set<string>(["purchaseEventTables"]);
  const tableEntryAliases = new Set<string>();
  const helperAliases = new Set<string>();
  const tableMutatingHelperAliases = new Set<string>(
    TABLE_MUTATING_HELPER_NAMES,
  );
  const entityLiteralAliases = new Set<string>();
  const sqlTokenAliases = new Set<string>();

  const isTableMapExpr = (raw: unknown): boolean => {
    const expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return tableMapAliases.has(expr.name);
    }
    if (expr.type === "MemberExpression") {
      return (
        staticPropertyName(expr.property, Boolean(expr.computed)) ===
        "purchaseEventTables"
      );
    }
    return false;
  };

  const isAllocationTableEntryExpr = (raw: unknown): boolean => {
    const expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return tableEntryAliases.has(expr.name);
    }
    if (expr.type === "MemberExpression") {
      if (isAllocationTableEntryExpr(expr.object)) return true;
      const prop = staticPropertyName(expr.property, Boolean(expr.computed));
      if (prop === "FinancialTransactionAllocation") return true;
      if (
        Boolean(expr.computed) &&
        isTableMapExpr(expr.object) &&
        isAllocationEntityLiteral(expr.property)
      ) {
        return true;
      }
    }
    return false;
  };

  const isAllocationTableExpr = (raw: unknown): boolean => {
    if (isAllocationTableEntryExpr(raw)) return true;
    const expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return tableAliases.has(expr.name);
    }
    if (expr.type === "MemberExpression") {
      const prop = staticPropertyName(expr.property, Boolean(expr.computed));
      if (prop === "financialTransactionAllocation") return true;
    }
    return false;
  };

  const isPurchaseEventHelperExpr = (raw: unknown): boolean => {
    const expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return (
        PURCHASE_EVENT_HELPER_NAME_RE.test(expr.name) ||
        helperAliases.has(expr.name)
      );
    }
    if (expr.type === "MemberExpression") {
      const prop = staticPropertyName(expr.property, Boolean(expr.computed));
      return prop !== null && PURCHASE_EVENT_HELPER_NAME_RE.test(prop);
    }
    return false;
  };

  const isTableMutatingHelperExpr = (raw: unknown): boolean => {
    const expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return tableMutatingHelperAliases.has(expr.name);
    }
    if (expr.type === "MemberExpression") {
      const prop = staticPropertyName(expr.property, Boolean(expr.computed));
      return prop !== null && TABLE_MUTATING_HELPER_NAMES.has(prop);
    }
    return false;
  };

  const isAllocationEntityLiteral = (raw: unknown): boolean => {
    const expr = unwrapExpression(raw);
    if (!expr) return false;
    const str = staticStringValue(expr);
    if (str === "FinancialTransactionAllocation") return true;
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return entityLiteralAliases.has(expr.name);
    }
    return false;
  };

  const containsAllocationTableArg = (raw: unknown): boolean => {
    if (isAllocationTableExpr(raw)) return true;
    const expr = unwrapExpression(raw);
    if (expr?.type === "ObjectExpression" && Array.isArray(expr.properties)) {
      return expr.properties.some((prop) => {
        if (!isAstNode(prop) || prop.type !== "Property") return false;
        const key = staticPropertyName(prop.key, Boolean(prop.computed));
        return key === "table" && isAllocationTableExpr(prop.value);
      });
    }
    return false;
  };

  const isAllocationSqlTokenExpr = (raw: unknown): boolean => {
    if (isAllocationTableExpr(raw) || isAllocationEntityLiteral(raw)) {
      return true;
    }
    const expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return sqlTokenAliases.has(expr.name);
    }
    const text = staticStringValue(expr);
    if (text !== null && /\bFinancialTransactionAllocation\b/iu.test(text)) {
      return true;
    }
    if (expr.type === "CallExpression") {
      const args = Array.isArray(expr.arguments) ? expr.arguments : [];
      return args.some((arg) => isAllocationSqlTokenExpr(arg));
    }
    if (expr.type === "TaggedTemplateExpression") {
      return isAllocationSqlTokenExpr(expr.quasi);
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
        return /\bFinancialTransactionAllocation\b/iu.test(part);
      });
      return (
        hasRawName ||
        expressions.some((subExpr) => isAllocationSqlTokenExpr(subExpr))
      );
    }
    return false;
  };

  // Pass 1: collect import aliases (e.g. `financialTransactionAllocation as alloc`,
  // `createPurchaseEventRecord as createRec`, `moneyPatchSql as patchSql`,
  // `purchaseEventTables as tables`).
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
      if (imported === "financialTransactionAllocation") {
        tableAliases.add(local);
      }
      if (imported === "purchaseEventTables") {
        tableMapAliases.add(local);
      }
      if (PURCHASE_EVENT_HELPER_NAME_RE.test(imported)) {
        helperAliases.add(local);
      }
      if (TABLE_MUTATING_HELPER_NAMES.has(imported)) {
        tableMutatingHelperAliases.add(local);
      }
    }
  });

  const addAlias = (set: Set<string>, name: string): boolean => {
    if (set.has(name)) return false;
    set.add(name);
    return true;
  };

  const propagateIdentifierAlias = (name: string, rhs: unknown): boolean => {
    let updated = false;
    if (isAllocationTableExpr(rhs)) updated ||= addAlias(tableAliases, name);
    if (isTableMapExpr(rhs)) updated ||= addAlias(tableMapAliases, name);
    if (isAllocationTableEntryExpr(rhs))
      updated ||= addAlias(tableEntryAliases, name);
    if (isPurchaseEventHelperExpr(rhs))
      updated ||= addAlias(helperAliases, name);
    if (isTableMutatingHelperExpr(rhs))
      updated ||= addAlias(tableMutatingHelperAliases, name);
    if (isAllocationEntityLiteral(rhs))
      updated ||= addAlias(entityLiteralAliases, name);
    if (isAllocationSqlTokenExpr(rhs))
      updated ||= addAlias(sqlTokenAliases, name);
    return updated;
  };

  const patternLocalName = (target: AstNode | null): string | null => {
    if (target?.type === "Identifier" && typeof target.name === "string") {
      return target.name;
    }
    if (
      target?.type === "AssignmentPattern" &&
      isAstNode(target.left) &&
      target.left.type === "Identifier" &&
      typeof target.left.name === "string"
    ) {
      return target.left.name;
    }
    return null;
  };

  const taintPattern = (
    target: unknown,
    sets: readonly Set<string>[],
  ): boolean => {
    const names: string[] = [];
    collectBoundPatternNames(target, names);
    let updated = false;
    for (const set of sets) {
      updated ||= addAliases(set, names);
    }
    return updated;
  };

  const propagateObjectPatternAliases = (
    pattern: AstNode,
    init: unknown,
  ): boolean => {
    if (!Array.isArray(pattern.properties)) return false;
    if (isAllocationTableEntryExpr(init)) {
      return taintPattern(pattern, [tableAliases, tableEntryAliases]);
    }
    let updated = false;
    for (const prop of pattern.properties) {
      if (!isAstNode(prop) || prop.type !== "Property") continue;
      const keyName = staticPropertyName(prop.key, Boolean(prop.computed));
      const isComputedAllocKey =
        Boolean(prop.computed) && isAllocationEntityLiteral(prop.key);
      if (
        (keyName === "FinancialTransactionAllocation" || isComputedAllocKey) &&
        isTableMapExpr(init)
      ) {
        updated ||= taintPattern(prop.value, [tableAliases, tableEntryAliases]);
        continue;
      }
      const localName = patternLocalName(
        isAstNode(prop.value) ? prop.value : null,
      );
      if (!keyName || !localName) continue;
      if (keyName === "financialTransactionAllocation") {
        updated ||= addAlias(tableAliases, localName);
      } else if (keyName === "purchaseEventTables") {
        updated ||= addAlias(tableMapAliases, localName);
      } else if (PURCHASE_EVENT_HELPER_NAME_RE.test(keyName)) {
        updated ||= addAlias(helperAliases, localName);
      } else if (TABLE_MUTATING_HELPER_NAMES.has(keyName)) {
        updated ||= addAlias(tableMutatingHelperAliases, localName);
      }
    }
    return updated;
  };

  // Pass 2: propagate local variable / destructuring / assignment aliases to a fixed point
  // so chained aliases (`const a = financialTransactionAllocation; const b = a;`) are caught.
  let changed = true;
  while (changed) {
    changed = false;
    walkAst(program, (node) => {
      if (node.type === "VariableDeclarator") {
        const id = isAstNode(node.id) ? node.id : null;
        if (!id || !node.init) return;
        if (id.type === "Identifier" && typeof id.name === "string") {
          changed ||= propagateIdentifierAlias(id.name, node.init);
        } else if (id.type === "ObjectPattern") {
          changed ||= propagateObjectPatternAliases(id, node.init);
        }
      } else if (node.type === "AssignmentExpression") {
        const left = isAstNode(node.left) ? node.left : null;
        if (left?.type === "Identifier" && typeof left.name === "string") {
          changed ||= propagateIdentifierAlias(left.name, node.right);
        } else if (left?.type === "ObjectPattern") {
          changed ||= propagateObjectPatternAliases(left, node.right);
        }
      }
    });
  }

  // Pass 3: detect direct Drizzle mutations, purchase-event helper writes,
  // table-mutating SQL/CRUD helpers (e.g. moneyPatchSql), and raw/interpolated SQL DML.
  const violations: BoundaryViolation[] = [];
  const excerptFor = (node: AstNode) =>
    typeof node.start === "number" && typeof node.end === "number"
      ? source
          .slice(node.start, Math.min(node.end, node.start + 140))
          .replaceAll(/\s+/gu, " ")
          .trim()
      : "";

  walkAst(program, (node) => {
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
          isAllocationTableExpr(args[0])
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
        isPurchaseEventHelperExpr(callee) &&
        args.some((arg) => isAllocationEntityLiteral(arg))
      ) {
        violations.push({
          file: relPath,
          line: lineNumberAt(source, node.start ?? 0),
          kind: "purchase_event_mutation",
          excerpt: excerptFor(node),
        });
      }
      if (
        callee &&
        isTableMutatingHelperExpr(callee) &&
        args.some((arg) => containsAllocationTableArg(arg))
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

    if (node.type === "TemplateLiteral") {
      const quasis = Array.isArray(node.quasis) ? node.quasis : [];
      const expressions = Array.isArray(node.expressions)
        ? node.expressions
        : [];
      let rendered = "";
      for (let i = 0; i < quasis.length; i += 1) {
        const quasi = quasis[i] as AstNode | undefined;
        const val = quasi?.value as
          | { cooked?: string; raw?: string }
          | undefined;
        rendered += val?.cooked ?? val?.raw ?? "";
        if (i < expressions.length) {
          const expr = expressions[i];
          if (isAllocationSqlTokenExpr(expr)) {
            rendered += '"FinancialTransactionAllocation"';
          } else {
            rendered += "__EXPR__";
          }
        }
      }
      const match = RAW_SQL_MUTATION_RE.exec(rendered);
      if (match) {
        violations.push({
          file: relPath,
          line: lineNumberAt(source, node.start ?? 0),
          kind: "raw_sql_mutation",
          excerpt: match[0].replaceAll(/\s+/gu, " ").trim(),
        });
      }
      return;
    }

    if (node.type === "Literal" && typeof node.value === "string") {
      const match = RAW_SQL_MUTATION_RE.exec(node.value);
      if (match) {
        violations.push({
          file: relPath,
          line: lineNumberAt(source, node.start ?? 0),
          kind: "raw_sql_mutation",
          excerpt: match[0].replaceAll(/\s+/gu, " ").trim(),
        });
      }
    }
  });

  return violations;
}

describe("FinancialTransactionAllocation write boundary", () => {
  it("forbids direct FinancialTransactionAllocation mutations outside financial-transaction-allocations.ts", () => {
    const files = globSync("**/*.{ts,tsx}", { cwd: WEB_SRC_ROOT })
      .map((file) => file.replaceAll("\\", "/"))
      .filter(
        (file) =>
          !/\.(?:test|spec|fixtures|live-eval)\.tsx?$/u.test(file) &&
          !file.endsWith(".d.ts"),
      )
      .sort();

    expect(files).toContain(OWNING_ALLOCATION_REPO);

    const violations: BoundaryViolation[] = [];
    for (const relPath of files) {
      if (relPath === OWNING_ALLOCATION_REPO) continue;
      const source = readFileSync(join(WEB_SRC_ROOT, relPath), "utf8");
      const found = findDirectAllocationMutationViolations(relPath, source);
      if (relPath === LOW_LEVEL_PURCHASE_EVENT_MUTATIONS) {
        // Low-level primitive may only perform its single internal insert branch
        // (createPurchaseEventRecord) and single internal returning-update branch
        // (updatePurchaseEventRowReturning); all external callers of both helpers
        // for "FinancialTransactionAllocation" are still forbidden above.
        const allowedExcerpts = new Set([
          ".insert(financialTransactionAllocation)",
          ".update(financialTransactionAllocation)",
        ]);
        const unexpected = found.filter(
          (v) =>
            !(v.kind === "drizzle_mutation" && allowedExcerpts.has(v.excerpt)),
        );
        const allowedCounts = new Map<string, number>();
        for (const v of found) {
          if (v.kind === "drizzle_mutation" && allowedExcerpts.has(v.excerpt)) {
            allowedCounts.set(
              v.excerpt,
              (allowedCounts.get(v.excerpt) ?? 0) + 1,
            );
          }
        }
        for (const [excerpt, count] of allowedCounts) {
          if (count > 1) {
            violations.push({
              file: relPath,
              line: 1,
              kind: "drizzle_mutation",
              excerpt: `${excerpt} (expected at most 1 internal branch, found ${count})`,
            });
          }
        }
        violations.push(...unexpected);
        continue;
      }
      violations.push(...found);
    }

    expect(
      violations.map((v) => `${v.file}:${v.line} [${v.kind}] ${v.excerpt}`),
    ).toEqual([]);
  });

  it("catches direct, local-aliased, purchaseEventTables, moneyPatchSql, renamed-helper, interpolated-SQL, and schema-qualified bypasses", () => {
    const bypassSamples = [
      // Direct Drizzle table mutations
      `await tx.insert(financialTransactionAllocation).values({ transactionId, purchaseId, amountMinor });`,
      `await tx\n  .update(financialTransactionAllocation)\n  .set({ purchaseId })\n  .where(eq(financialTransactionAllocation.id, id));`,
      `await tx.delete(financialTransactionAllocation).where(eq(financialTransactionAllocation.id, id));`,
      // Aliased imports & local / destructured / chained table aliases
      `import { financialTransactionAllocation as alloc } from "~/server/db/schema";\nawait tx.update(alloc).set({ confirmsMerchant: false });`,
      `const alloc = financialTransactionAllocation;\nawait tx.insert(alloc).values({ transactionId, purchaseId, amountMinor });`,
      `const { financialTransactionAllocation: alloc } = schema;\nawait tx.delete(alloc).where(eq(alloc.id, id));`,
      `const first = schema.financialTransactionAllocation;\nconst second = first;\nawait tx.update(second).set({ purchaseId });`,
      // purchaseEventTables table-registry lookups (direct, nested, aliased, destructured)
      `await tx.update(purchaseEventTables.FinancialTransactionAllocation.table).set({ confirmsMerchant: false });`,
      `await tx.update(purchaseEventTables.FinancialTransactionAllocation.target.table).set({ confirmsMerchant: false });`,
      `import { purchaseEventTables as tables } from "~/domains/financial-transaction/server/repo/purchase-event-records";\nawait tx.delete(tables["FinancialTransactionAllocation"].table).where(where);`,
      `const { FinancialTransactionAllocation: entry } = purchaseEventTables;\nconst { table } = entry;\nawait tx.insert(table).values(row);`,
      `const { FinancialTransactionAllocation: { target: { table } } } = purchaseEventTables;\nawait tx.update(table).set({ confirmsMerchant: false });`,
      `const { target } = purchaseEventTables.FinancialTransactionAllocation;\nawait tx.execute(moneyPatchSql(target.table, patches));`,
      // Table-mutating SQL/CRUD helpers (moneyPatchSql, insertAndReturn, removeRows, etc.)
      `await tx.execute(moneyPatchSql(financialTransactionAllocation, patches));`,
      `import { moneyPatchSql as patchSql } from "~/domains/financial-transaction/server/repo/money-patches";\nawait tx.execute(patchSql(purchaseEventTables.FinancialTransactionAllocation.table, patches));`,
      `await mp.moneyPatchSql(financialTransactionAllocation, patches);`,
      `await updateAndReturn(tx, financialTransactionAllocation, { confirmsMerchant: false }, where);`,
      `await removeRows(tx, { table: financialTransactionAllocation, where, mode: "soft" }, now);`,
      // Direct, renamed-import, local-alias, and namespace purchase-event helper mutations
      `await createPurchaseEventRecord(db, "FinancialTransactionAllocation", row, actor);`,
      `await updatePurchaseEventWhere(tx, "FinancialTransactionAllocation", { purchaseId }, where, actor);`,
      `await updatePurchaseEventRecordsReturning(tx, "FinancialTransactionAllocation", changes, actor);`,
      `await rejectPurchaseEventWhere(tx, "FinancialTransactionAllocation", where, actor);`,
      `import { createPurchaseEventRecord as createRec } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";\nawait createRec(db, "FinancialTransactionAllocation", row, actor);`,
      `const updateRec = updatePurchaseEventRecords;\nconst entity = "FinancialTransactionAllocation";\nawait updateRec(db, entity, changes, actor);`,
      `await pem.rejectPurchaseEventWhere(tx, "FinancialTransactionAllocation", where, actor);`,
      // Interpolated Drizzle SQL templates (direct, aliased, sql.identifier, sql.raw, getTableName)
      `await tx.execute(sql\`INSERT INTO \${financialTransactionAllocation} ("transactionId") VALUES (\${id})\`);`,
      `const alloc = financialTransactionAllocation;\nawait tx.execute(sql\`UPDATE \${alloc} SET "purchaseId" = \${id}\`);`,
      `await tx.execute(sql\`DELETE FROM \${schema.financialTransactionAllocation} WHERE id = \${id}\`);`,
      `await tx.execute(sql\`UPDATE \${purchaseEventTables.FinancialTransactionAllocation.table} SET "purchaseId" = \${id}\`);`,
      `const ident = sql.identifier("FinancialTransactionAllocation");\nawait tx.execute(sql\`DELETE FROM \${ident} WHERE id = \${id}\`);`,
      `await tx.execute(sql\`UPDATE \${sql.identifier(getTableName(financialTransactionAllocation))} SET "purchaseId" = \${id}\`);`,
      `import { getTableName as tblName, sql as rawSql } from "drizzle-orm";\nconst name = tblName(financialTransactionAllocation);\nconst ident = rawSql.identifier(name);\nawait tx.execute(rawSql\`DELETE FROM \${ident} WHERE id = \${id}\`);`,
      `const rawTable = sql.raw('public."FinancialTransactionAllocation"');\nawait tx.execute(sql\`INSERT INTO \${rawTable} ("transactionId") VALUES (\${id})\`);`,
      `const tbl = sql\`"FinancialTransactionAllocation"\`;\nawait tx.execute(sql\`DELETE FROM \${tbl} WHERE id = \${id}\`);`,
      // Raw & schema-qualified SQL DML
      `await tx.execute(sql\`UPDATE "FinancialTransactionAllocation" SET "purchaseId" = \${id}\`);`,
      `await tx.execute(sql\`DELETE FROM "FinancialTransactionAllocation" WHERE id = \${id}\`);`,
      `await tx.execute(sql\`INSERT INTO "FinancialTransactionAllocation" ("transactionId") VALUES (\${id})\`);`,
      `await tx.execute(sql\`INSERT INTO public."FinancialTransactionAllocation" ("transactionId") VALUES (\${id})\`);`,
      `await tx.execute(sql\`UPDATE public.FinancialTransactionAllocation SET "purchaseId" = \${id}\`);`,
      `await tx.execute(sql\`DELETE FROM "public"."FinancialTransactionAllocation" WHERE id = \${id}\`);`,
      `await client.query('UPDATE public."FinancialTransactionAllocation" SET "purchaseId" = $1', [id]);`,
    ];

    for (const sample of bypassSamples) {
      expect(
        findDirectAllocationMutationViolations("synthetic/bypass.ts", sample),
      ).toHaveLength(1);
    }

    const readOnlySamples = [
      `await tx.select().from(financialTransactionAllocation).where(notDeleted(financialTransactionAllocation));`,
      `await tx.select().from(purchaseEventTables.FinancialTransactionAllocation.table);`,
      `await tx.execute(sql\`SELECT 1 FROM "FinancialTransactionAllocation" a JOIN "Purchase" p ON p.id = a."purchaseId"\`);`,
      `await tx.execute(sql\`SELECT * FROM public."FinancialTransactionAllocation" WHERE "deletedAt" IS NULL\`);`,
      `// Never call tx.update(financialTransactionAllocation) outside the owner repo.`,
    ];
    for (const sample of readOnlySamples) {
      expect(
        findDirectAllocationMutationViolations("synthetic/readonly.ts", sample),
      ).toEqual([]);
    }
  });
});
