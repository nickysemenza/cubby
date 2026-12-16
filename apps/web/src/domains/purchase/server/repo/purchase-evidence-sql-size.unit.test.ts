import { sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import { financialTransactionItemizationSql } from "~/domains/financial-transaction/server/repo/financial-reconciliation";
import { acceptedOrdersBoundToSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { unpricedForeignExpenseSql } from "~/domains/purchase-money/server/repo/writer-policy";
import {
  financialTransactionCoverageSql,
  financialTransactionEvidenceFieldResolutionsSql,
} from "~/domains/purchase/server/repo/purchase-evidence-policy";

// Postgres plans every inlined copy of a correlated subquery separately, so
// the compiled size of the transaction read's evidence columns is a proxy for
// its planner memory on a 1 GB compute. These bounds catch a regression that
// re-inlines the accepted-order projection or a policy chain; they are not
// exact sizes, so harmless edits keep passing.
const dialect = new PgDialect();
const compile = (fragment: SQL) =>
  dialect.sqlToQuery(sql`SELECT ${fragment}`).sql;
const occurrences = (text: string, needle: string) =>
  text.split(needle).length - 1;

describe("financial transaction evidence SQL size", () => {
  const read = [
    financialTransactionItemizationSql('"FinancialTransaction"."id"'),
    financialTransactionEvidenceFieldResolutionsSql("FinancialTransaction"),
    financialTransactionCoverageSql("FinancialTransaction"),
  ]
    .map(compile)
    .join("\n");

  it("keeps the evidence columns of one transaction read compact", () => {
    expect(read.length).toBeLessThan(38_000);
    expect(occurrences(read, "LATERAL")).toBeLessThanOrEqual(10);
  });

  it("projects accepted orders once per evidence probe", () => {
    // A separate primary-key lookup validates the retained shipment proof.
    const proof = '"SourceOrderObservation" proof_source';
    expect(occurrences(read, proof)).toBe(1);
    expect(
      occurrences(read.replace(proof, ""), '"SourceOrderObservation"'),
    ).toBeLessThanOrEqual(9);
    expect(occurrences(read, '"Decision"')).toBeLessThanOrEqual(6);
    expect(occurrences(read, '"Entity"')).toBeLessThanOrEqual(9);
  });

  it("tests both unpriced provenances with one accepted-line probe", () => {
    const unpriced = compile(
      unpricedForeignExpenseSql({
        id: sql`line.id`,
        purchaseId: sql`line."purchaseId"`,
        lineKind: sql`line."lineKind"`,
        cost: sql`line."costMinor"`,
      }),
    );
    expect(occurrences(unpriced, '"SourceOrderObservation" observation')).toBe(
      2,
    );
  });

  it("restricts original accepted orders by Purchase alone", () => {
    const [original, reimport] = compile(
      acceptedOrdersBoundToSql((id) => sql`${id} = target.id`),
    ).split("UNION ALL");
    expect(original).toContain('observation."purchaseId" = target.id');
    expect(original).not.toContain("reimport-purchase");
    expect(reimport).toContain("reimport-purchase");
  });
});
