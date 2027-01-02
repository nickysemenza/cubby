import type { EmailId } from "@cubby/schemas/identifiers";
import { ne, sql } from "drizzle-orm";
import { PgDialect, QueryBuilder } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import {
  emailFinancialAssociationsForTargetSql,
  emailFinancialAssociationsReadForTargets,
  emailLinkDecisionHistoryReadForEmail,
  emailLinkDecisionsForEmailSql,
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
  });

  it("scopes Decision by multiple target fields", () => {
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

    expect(scoped.sql).toMatch(
      /AND \(\(d\.value->>'transactionId'\)::uuid = ANY\(\$\d+::uuid\[\]\) OR \(d\.value->>'fundingTransactionId'\)::uuid=\$\d+::uuid\)/u,
    );
    expect(scoped.params).toContain(`{${CARD_TX_ID},${FUNDING_TX_ID}}`);
    expect(scoped.params).toContain(FUNDING_TX_ID);
    expect(scoped.params).toContain(EMAIL_ID);
  });

  it("projects identical link decision columns and enum constants for current and history queries", () => {
    const current = dialect.sqlToQuery(
      emailLinkDecisionsForEmailSql(sql`${EMAIL_ID}::uuid`),
    );
    const history = dialect.sqlToQuery(
      qb
        .select()
        .from(emailLinkDecisionHistoryReadForEmail(sql`${EMAIL_ID}::uuid`))
        .getSQL(),
    );

    for (const query of [current, history]) {
      expect(query.sql).toContain(`AS "eventId"`);
      expect(query.sql).toContain(`AS "purchaseId"`);
      expect(query.sql).toContain(`AS "evidenceChecksum"`);
      expect(query.sql).toContain(`AS "decidedByUserId"`);
      expect(query.sql).toContain(`AS "proposedBy"`);
      expect(query.sql).toContain(`AS authority`);
      expect(query.sql).toContain(`AS status`);
      expect(query.sql).toContain(`AS active`);
      expect(query.sql).toContain(`AS "emailId"`);
      expect(query.sql).toContain(`AS "originalId"`);
      expect(query.sql).toContain(`THEN 'member'`);
      expect(query.sql).toContain(`ELSE 'automatic'`);
    }
    expect(history.sql).toContain(`EXISTS (SELECT 1 FROM`);
  });
});
