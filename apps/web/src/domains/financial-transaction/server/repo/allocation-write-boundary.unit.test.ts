import { globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vite-plus/test";

const WEB_SRC_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);

const OWNING_ALLOCATION_REPO =
  "domains/financial-transaction/server/repo/financial-transaction-allocations.ts";
const LOW_LEVEL_PURCHASE_EVENT_MUTATIONS =
  "domains/financial-transaction/server/repo/purchase-event-mutations.ts";

/** Strip JS/TS comments while preserving quoted strings and template literals. */
function stripComments(source: string): string {
  let out = "";
  let i = 0;
  let quote: '"' | "'" | "`" | null = null;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += next!;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < source.length) {
        if (source[i] === "*" && source[i + 1] === "/") {
          out += "  ";
          i += 2;
          break;
        }
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function lineNumberAt(source: string, index: number): number {
  return source.slice(0, index).split("\n").length;
}

type BoundaryViolation = {
  file: string;
  line: number;
  kind: "drizzle_mutation" | "purchase_event_mutation" | "raw_sql_mutation";
  excerpt: string;
};

function allocationTableIdentifiers(code: string): string[] {
  const names = new Set(["financialTransactionAllocation"]);
  const aliasPattern =
    /\bfinancialTransactionAllocation\s+as\s+([A-Za-z_$][\w$]*)\b/gu;
  for (const match of code.matchAll(aliasPattern)) {
    if (match[1]) names.add(match[1]);
  }
  return [...names];
}

function findDirectAllocationMutationViolations(
  relPath: string,
  source: string,
): BoundaryViolation[] {
  const code = stripComments(source);
  const violations: BoundaryViolation[] = [];

  const aliases = allocationTableIdentifiers(code)
    .map((name) => name.replaceAll("$", "\\$"))
    .join("|");
  const drizzleMutationRe = new RegExp(
    `\\.(insert|update|delete)\\s*\\(\\s*(?:[A-Za-z_$][\\w$]*\\.)?(?:${aliases})\\b`,
    "gu",
  );
  for (const match of code.matchAll(drizzleMutationRe)) {
    violations.push({
      file: relPath,
      line: lineNumberAt(code, match.index ?? 0),
      kind: "drizzle_mutation",
      excerpt: match[0].replaceAll(/\s+/gu, " ").trim(),
    });
  }

  const purchaseEventMutationRe =
    /\b(?:create|update|delete|reject|restore|insert)PurchaseEvent\w*\s*\([^;{}]*?["']FinancialTransactionAllocation["']/gu;
  for (const match of code.matchAll(purchaseEventMutationRe)) {
    violations.push({
      file: relPath,
      line: lineNumberAt(code, match.index ?? 0),
      kind: "purchase_event_mutation",
      excerpt: match[0].replaceAll(/\s+/gu, " ").trim(),
    });
  }

  const rawSqlMutationRe =
    /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+"?FinancialTransactionAllocation"?\b/giu;
  for (const match of code.matchAll(rawSqlMutationRe)) {
    violations.push({
      file: relPath,
      line: lineNumberAt(code, match.index ?? 0),
      kind: "raw_sql_mutation",
      excerpt: match[0].replaceAll(/\s+/gu, " ").trim(),
    });
  }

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
              v.excerpt === ".insert(financialTransactionAllocation"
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

  it("catches Drizzle, purchase-event helper, aliased, and raw SQL allocation write bypasses", () => {
    const bypassSamples = [
      `await tx.insert(financialTransactionAllocation).values({ transactionId, purchaseId, amountMinor });`,
      `await tx\n  .update(financialTransactionAllocation)\n  .set({ purchaseId })\n  .where(eq(financialTransactionAllocation.id, id));`,
      `await tx.delete(financialTransactionAllocation).where(eq(financialTransactionAllocation.id, id));`,
      `import { financialTransactionAllocation as alloc } from "~/server/db/schema";\nawait tx.update(alloc).set({ confirmsMerchant: false });`,
      `await createPurchaseEventRecord(db, "FinancialTransactionAllocation", row, actor);`,
      `await updatePurchaseEventWhere(tx, "FinancialTransactionAllocation", { purchaseId }, where, actor);`,
      `await rejectPurchaseEventWhere(tx, "FinancialTransactionAllocation", where, actor);`,
      `await tx.execute(sql\`UPDATE "FinancialTransactionAllocation" SET "purchaseId" = \${id}\`);`,
      `await tx.execute(sql\`DELETE FROM "FinancialTransactionAllocation" WHERE id = \${id}\`);`,
      `await tx.execute(sql\`INSERT INTO "FinancialTransactionAllocation" ("transactionId") VALUES (\${id})\`);`,
    ];

    for (const sample of bypassSamples) {
      expect(
        findDirectAllocationMutationViolations("synthetic/bypass.ts", sample),
      ).toHaveLength(1);
    }

    const readOnlySamples = [
      `await tx.select().from(financialTransactionAllocation).where(notDeleted(financialTransactionAllocation));`,
      `await tx.execute(sql\`SELECT 1 FROM "FinancialTransactionAllocation" a JOIN "Purchase" p ON p.id = a."purchaseId"\`);`,
      `// Never call tx.update(financialTransactionAllocation) outside the owner repo.`,
    ];
    for (const sample of readOnlySamples) {
      expect(
        findDirectAllocationMutationViolations("synthetic/readonly.ts", sample),
      ).toEqual([]);
    }
  });
});
