import type { EmailId } from "@cubby/schemas/identifiers";
import { ne, sql } from "drizzle-orm";
import { PgDialect, QueryBuilder } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import {
  emailFinancialAssociationsForTargetSql,
  emailFinancialAssociationsRead,
  emailFinancialAssociationsReadForTargets,
} from "./email-decision-sql";

const CARD_TX_ID = "11111111-1111-4111-8111-111111111111";
const FUNDING_TX_ID = "22222222-2222-4222-8222-222222222222";
const ACCOUNT_ID = "33333333-3333-4333-8333-333333333333";
const EMAIL_ID = "44444444-4444-4444-8444-444444444444" as EmailId;

describe("emailFinancialAssociations target scoping", () => {
  const dialect = new PgDialect();
  const qb = new QueryBuilder();

  it("pushes transactionId, accountId, and fundingTransactionId filters inside the Decision projection", () => {
    const transactionQuery = dialect.sqlToQuery(
      emailFinancialAssociationsForTargetSql(
        "transactionId",
        sql`${CARD_TX_ID}::uuid`,
      ),
    );
    expect(transactionQuery.sql).toContain(
      `AND (d.value->>'transactionId')::uuid=`,
    );
    expect(transactionQuery.params).toContain(CARD_TX_ID);

    const accountQuery = dialect.sqlToQuery(
      emailFinancialAssociationsForTargetSql(
        "accountId",
        sql`${ACCOUNT_ID}::uuid`,
      ),
    );
    expect(accountQuery.sql).toContain(
      `AND (coalesce(d.value->>'reviewedAccountId',d.value->>'matchedAccountId'))::uuid=`,
    );
    expect(accountQuery.params).toContain(ACCOUNT_ID);

    const fundingQuery = dialect.sqlToQuery(
      emailFinancialAssociationsForTargetSql(
        "fundingTransactionId",
        sql`${FUNDING_TX_ID}::uuid`,
      ),
    );
    expect(fundingQuery.sql).toContain(
      `AND (d.value->>'fundingTransactionId')::uuid=`,
    );
    expect(fundingQuery.params).toContain(FUNDING_TX_ID);
    // The funding filter must sit before the member-correction anti-join so
    // non-matching financial decisions skip the correlated NOT EXISTS lookup.
    expect(
      fundingQuery.sql.indexOf(`(d.value->>'fundingTransactionId')::uuid=`),
    ).toBeLessThan(fundingQuery.sql.indexOf("NOT EXISTS"));
  });

  it("matches emailFinancialAssociationsRead projection parity while scoping Decision by multiple targets", () => {
    const unscoped = dialect.sqlToQuery(
      qb
        .select({
          id: emailFinancialAssociationsRead.id,
          emailId: emailFinancialAssociationsRead.emailId,
          transactionId: emailFinancialAssociationsRead.transactionId,
          fundingTransactionId:
            emailFinancialAssociationsRead.fundingTransactionId,
          accountId: emailFinancialAssociationsRead.accountId,
          actorKind: emailFinancialAssociationsRead.actorKind,
        })
        .from(emailFinancialAssociationsRead)
        .getSQL(),
    );
    const scopedView = emailFinancialAssociationsReadForTargets([
      { field: "transactionId", ids: [CARD_TX_ID, FUNDING_TX_ID] },
      { field: "fundingTransactionId", id: sql`${FUNDING_TX_ID}::uuid` },
    ]);
    const scoped = dialect.sqlToQuery(
      qb
        .select({
          id: scopedView.id,
          emailId: scopedView.emailId,
          transactionId: scopedView.transactionId,
          fundingTransactionId: scopedView.fundingTransactionId,
          accountId: scopedView.accountId,
          actorKind: scopedView.actorKind,
        })
        .from(scopedView)
        .where(ne(scopedView.emailId, EMAIL_ID))
        .limit(1)
        .getSQL(),
    );

    // Same projection columns and member-precedence semantics as the unscoped read.
    expect(scoped.sql.slice(0, scoped.sql.indexOf("FROM"))).toBe(
      unscoped.sql.slice(0, unscoped.sql.indexOf("FROM")),
    );
    expect(scoped.sql).toContain("NOT EXISTS");
    // Scoped predicate lives inside the Decision WHERE clause before NOT EXISTS.
    expect(scoped.sql).toMatch(
      /AND \(\(d\.value->>'transactionId'\)::uuid = ANY\(\$\d+::uuid\[\]\) OR \(d\.value->>'fundingTransactionId'\)::uuid=\$\d+::uuid\)/u,
    );
    expect(
      scoped.sql.indexOf(`(d.value->>'transactionId')::uuid = ANY(`),
    ).toBeLessThan(scoped.sql.indexOf("NOT EXISTS"));
    expect(scoped.params).toContain(`{${CARD_TX_ID},${FUNDING_TX_ID}}`);
    expect(scoped.params).toContain(FUNDING_TX_ID);
    expect(scoped.params).toContain(EMAIL_ID);
  });
});
