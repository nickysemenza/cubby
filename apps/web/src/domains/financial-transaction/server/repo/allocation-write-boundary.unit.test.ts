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
  kind: "drizzle_mutation" | "purchase_event_mutation" | "raw_sql_mutation";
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

function findDirectAllocationMutationViolations(
  relPath: string,
  source: string,
): BoundaryViolation[] {
  const { program } = parseSync(relPath, source);
  const tableAliases = new Set<string>(["financialTransactionAllocation"]);
  const helperAliases = new Set<string>();
  const entityLiteralAliases = new Set<string>();

  const isAllocationTableExpr = (raw: unknown): boolean => {
    const expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return tableAliases.has(expr.name);
    }
    if (expr.type === "MemberExpression") {
      return (
        staticPropertyName(expr.property, Boolean(expr.computed)) ===
        "financialTransactionAllocation"
      );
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

  const isSqlRawAllocationExpr = (raw: unknown): boolean => {
    const expr = unwrapExpression(raw);
    if (!expr || expr.type !== "CallExpression") return false;
    const args = Array.isArray(expr.arguments) ? expr.arguments : [];
    return args.some((arg) => {
      const text = staticStringValue(arg);
      return text !== null && /\bFinancialTransactionAllocation\b/iu.test(text);
    });
  };

  // Pass 1: collect import aliases (e.g. `financialTransactionAllocation as alloc`,
  // `createPurchaseEventRecord as createRec`).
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
      if (PURCHASE_EVENT_HELPER_NAME_RE.test(imported)) {
        helperAliases.add(local);
      }
    }
  });

  // Pass 2: propagate local variable / destructuring / assignment aliases to a fixed point
  // so chained aliases (`const a = financialTransactionAllocation; const b = a;`) are caught.
  let changed = true;
  while (changed) {
    changed = false;
    walkAst(program, (node) => {
      if (node.type === "VariableDeclarator") {
        const id = isAstNode(node.id) ? node.id : null;
        const init = node.init;
        if (!id || !init) return;
        if (id.type === "Identifier" && typeof id.name === "string") {
          if (isAllocationTableExpr(init) && !tableAliases.has(id.name)) {
            tableAliases.add(id.name);
            changed = true;
          }
          if (isPurchaseEventHelperExpr(init) && !helperAliases.has(id.name)) {
            helperAliases.add(id.name);
            changed = true;
          }
          if (
            isAllocationEntityLiteral(init) &&
            !entityLiteralAliases.has(id.name)
          ) {
            entityLiteralAliases.add(id.name);
            changed = true;
          }
        } else if (
          id.type === "ObjectPattern" &&
          Array.isArray(id.properties)
        ) {
          for (const prop of id.properties) {
            if (!isAstNode(prop) || prop.type !== "Property") continue;
            const keyName = staticPropertyName(
              prop.key,
              Boolean(prop.computed),
            );
            const target = isAstNode(prop.value) ? prop.value : null;
            const localName =
              target?.type === "Identifier" && typeof target.name === "string"
                ? target.name
                : target?.type === "AssignmentPattern" &&
                    isAstNode(target.left) &&
                    target.left.type === "Identifier" &&
                    typeof target.left.name === "string"
                  ? target.left.name
                  : null;
            if (!keyName || !localName) continue;
            if (
              keyName === "financialTransactionAllocation" &&
              !tableAliases.has(localName)
            ) {
              tableAliases.add(localName);
              changed = true;
            }
            if (
              PURCHASE_EVENT_HELPER_NAME_RE.test(keyName) &&
              !helperAliases.has(localName)
            ) {
              helperAliases.add(localName);
              changed = true;
            }
          }
        }
      } else if (node.type === "AssignmentExpression") {
        const left = isAstNode(node.left) ? node.left : null;
        if (left?.type === "Identifier" && typeof left.name === "string") {
          if (
            isAllocationTableExpr(node.right) &&
            !tableAliases.has(left.name)
          ) {
            tableAliases.add(left.name);
            changed = true;
          }
          if (
            isPurchaseEventHelperExpr(node.right) &&
            !helperAliases.has(left.name)
          ) {
            helperAliases.add(left.name);
            changed = true;
          }
          if (
            isAllocationEntityLiteral(node.right) &&
            !entityLiteralAliases.has(left.name)
          ) {
            entityLiteralAliases.add(left.name);
            changed = true;
          }
        }
      }
    });
  }

  // Pass 3: detect direct Drizzle mutations, purchase-event helper writes, and raw/interpolated SQL DML.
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
          if (
            isAllocationTableExpr(expr) ||
            isAllocationEntityLiteral(expr) ||
            isSqlRawAllocationExpr(expr)
          ) {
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
        // invoked by financial-transaction-allocations.ts (and test fixtures).
        const unexpected = found.filter(
          (v) =>
            !(
              v.kind === "drizzle_mutation" &&
              v.excerpt === ".insert(financialTransactionAllocation)"
            ),
        );
        violations.push(...unexpected);
        continue;
      }
      violations.push(...found);
    }

    expect(
      violations.map((v) => `${v.file}:${v.line} [${v.kind}] ${v.excerpt}`),
    ).toEqual([]);
  });

  it("catches direct, local-aliased, renamed-helper, interpolated-SQL, and schema-qualified bypasses", () => {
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
      // Direct, renamed-import, local-alias, and namespace purchase-event helper mutations
      `await createPurchaseEventRecord(db, "FinancialTransactionAllocation", row, actor);`,
      `await updatePurchaseEventWhere(tx, "FinancialTransactionAllocation", { purchaseId }, where, actor);`,
      `await rejectPurchaseEventWhere(tx, "FinancialTransactionAllocation", where, actor);`,
      `import { createPurchaseEventRecord as createRec } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";\nawait createRec(db, "FinancialTransactionAllocation", row, actor);`,
      `const updateRec = updatePurchaseEventRecords;\nconst entity = "FinancialTransactionAllocation";\nawait updateRec(db, entity, changes, actor);`,
      `await pem.rejectPurchaseEventWhere(tx, "FinancialTransactionAllocation", where, actor);`,
      // Interpolated Drizzle SQL templates
      `await tx.execute(sql\`INSERT INTO \${financialTransactionAllocation} ("transactionId") VALUES (\${id})\`);`,
      `const alloc = financialTransactionAllocation;\nawait tx.execute(sql\`UPDATE \${alloc} SET "purchaseId" = \${id}\`);`,
      `await tx.execute(sql\`DELETE FROM \${schema.financialTransactionAllocation} WHERE id = \${id}\`);`,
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
