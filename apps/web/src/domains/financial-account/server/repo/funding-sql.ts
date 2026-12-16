import { entitySchema } from "@cubby/schemas/entity";
import type { DisplayItem } from "@cubby/schemas/entity-definitions/label-field";
import { sql, type SQL } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { sqlEnumConstant } from "~/server/db/sql-enum";

const ledgerPartyEntity = sqlEnumConstant(
  entitySchema,
  entitySchema.enum.ledgerParty,
);

/**
 * The party whose funding period covers every day from `from` through `to`.
 * Nonempty history replaces the undated fallback; a gap remains unknown.
 */
const fundingPartyCoveringSql = (account: SQL, from: SQL, to: SQL) => sql`(
  CASE WHEN jsonb_array_length(${account}."fundingPeriods") = 0 THEN ${account}."ledgerPartyId"
  ELSE (SELECT party.id FROM jsonb_array_elements(${account}."fundingPeriods") period
    JOIN "LedgerParty" party ON party.shortcode = period->>'ledgerPartyId' AND ${notDeleted("party")}
    WHERE ${from} IS NOT NULL AND ${to} IS NOT NULL
      AND (period->>'validFrom' IS NULL OR (period->>'validFrom')::date <= ${from})
      AND (period->>'validTo' IS NULL OR ${to} <= (period->>'validTo')::date)
  ) END
)`;

/**
 * Statement imports store only `postedDate`, which can trail the charge by days
 * and cross a period boundary. A posting date therefore resolves a party only
 * when one period also covers this many preceding days; otherwise it stays unknown.
 */
const POSTING_LAG_DAYS = 14;

/**
 * The days a settlement row's charge may fall on: its charge date, else the
 * posting date and the lag before it. A dated membership must cover them all.
 */
const paymentDateWindowSql = (payment: SQL) => ({
  from: sql`coalesce(${payment}."transactionDate", ${payment}."postedDate" - ${sql.raw(String(POSTING_LAG_DAYS))})`,
  to: sql`coalesce(${payment}."transactionDate", ${payment}."postedDate")`,
});

/** Funding party for a settlement row, by charge date, else a boundary-safe posting date. */
export const paymentFundingPartySql = (account: SQL, payment: SQL) => {
  const { from, to } = paymentDateWindowSql(payment);
  return fundingPartyCoveringSql(account, from, to);
};

/** Linked detail rows preserve dated membership order on every client. */
export const accountPartyPeriodItemsSql = (periods: SQL) => sql<DisplayItem[]>`(
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'entity', ${ledgerPartyEntity},
    'id', period->>'ledgerPartyId',
    'title', coalesce(party.name, period->>'ledgerPartyId'),
    'subtitle', CASE
      WHEN period->>'validFrom' IS NULL AND period->>'validTo' IS NULL THEN NULL
      ELSE coalesce(period->>'validFrom', '…') || ' → ' || coalesce(period->>'validTo', '…')
    END,
    'trailing', NULL
  ) ORDER BY ordinal), '[]'::jsonb)
  FROM jsonb_array_elements(${periods}) WITH ORDINALITY history(period, ordinal)
  LEFT JOIN "LedgerParty" party ON party.shortcode = period->>'ledgerPartyId' AND ${notDeleted("party")}
)`;
