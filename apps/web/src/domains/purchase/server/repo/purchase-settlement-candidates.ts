import {
  financialTransactionKind,
  SETTLEMENT_CANDIDATE_LIMIT,
} from "@cubby/schemas/financial-transaction";
import { financialTransactionStatus } from "@cubby/schemas/financial-transaction-fields";
import type { PurchaseShortcode } from "@cubby/schemas/identifiers";
import { fxStatusSchema } from "@cubby/schemas/money";
import { nullableMinorToMoney } from "@cubby/schemas/values/money";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { z } from "zod";

import {
  type SettlementConflictKind,
  settlementConflictKinds,
  settlementConflictSql,
} from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import {
  SETTLEMENT_CANDIDATE_WINDOW_DAYS,
  SETTLEMENT_FX_MINIMUM_TOLERANCE_CENTS,
  SETTLEMENT_FX_TOLERANCE_PERCENT,
} from "~/domains/purchase/server/repo/settlement-predicates";
import type { Database } from "~/server/db";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { purchase as purchaseTable } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { createAppError } from "~/server/errors/app-error";

const purchaseTransaction = sqlEnumConstant(
  financialTransactionKind,
  financialTransactionKind.enum.purchase,
);
const refundTransaction = sqlEnumConstant(
  financialTransactionKind,
  financialTransactionKind.enum.refund,
);
const estimatedFx = sqlEnumConstant(
  fxStatusSchema,
  fxStatusSchema.enum.estimated,
);
const voidTransaction = sqlEnumConstant(
  financialTransactionStatus,
  financialTransactionStatus.enum.void,
);

/** Eligibility and rank apply to the full live set before the advisory limit.
 * Allocation mutations remain authoritative when a suggestion is reviewed.
 */
export async function listPurchaseSettlementCandidates(
  db: Database,
  purchaseId: PurchaseShortcode,
) {
  return (await readPurchaseSettlementCandidates(db, purchaseId)).candidates;
}

/**
 * {@link listPurchaseSettlementCandidates} with the Purchase facts the ranking
 * read, decoded as the Purchase's own read decodes them, so a review needs no
 * separate full Purchase read. Throws `PURCHASE_NOT_FOUND` when absent.
 */
export async function readPurchaseSettlementCandidates(
  db: Database,
  purchaseId: PurchaseShortcode,
) {
  const parsed = parseShortcode(purchaseId);
  if (parsed?.type !== "purchase")
    throw createAppError("PURCHASE_NOT_FOUND", "Purchase not found");

  // Load only the facts needed for the availability check and ranking.
  const [subject] = await getDb(db)
    .select({
      date: purchaseTable.date,
      statedTotal: purchaseTable.statedTotal,
      sourceCurrency: purchaseTable.sourceCurrency,
      fxStatus: purchaseTable.fxStatus,
      vendorName: sql<string | null>`(SELECT v."name" FROM "Vendor" v
        WHERE v."id" = ${purchaseTable.vendorId} AND ${notDeleted("v")})`,
    })
    .from(purchaseTable)
    .where(
      and(
        eq(purchaseTable.shortcode, parsed.shortcode),
        notDeleted(purchaseTable),
      ),
    )
    .limit(1);
  if (!subject)
    throw createAppError("PURCHASE_NOT_FOUND", "Purchase not found");
  const purchase = {
    ...subject,
    statedTotal: nullableMinorToMoney(subject.statedTotal),
  };
  if (subject.date === null) return { purchase, candidates: [] as Candidate[] };

  const effectiveDate = sql`coalesce("FinancialTransaction"."postedDate", "FinancialTransaction"."transactionDate")::date`;
  const days = sql`abs(${effectiveDate} - subject.date)`;
  const amountMinor = sql`"FinancialTransaction"."amountMinor"`;
  const residualMinor = sql`(${amountMinor} - (
    SELECT coalesce(sum(a."amountMinor"), 0) FROM "FinancialTransactionAllocation" a
    WHERE a."transactionId" = "FinancialTransaction".id AND ${notDeleted("a")}
  ))`;
  const targetAllocation = sql`EXISTS (
    SELECT 1 FROM "FinancialTransactionAllocation" a
    JOIN "Purchase" p ON p.id = a."purchaseId" AND ${notDeleted("p")}
    WHERE a."transactionId" = "FinancialTransaction".id AND ${notDeleted("a")}
      AND p.shortcode = subject.code
  )`;
  // POSITION treats source merchant text literally, including '%' and '_'.
  const merchantMatches = sql`(
    subject.vendor_name IS NOT NULL AND length(subject.vendor_name) > 0
    AND position(lower(subject.vendor_name) in lower(coalesce("FinancialTransaction".merchant, ''))) > 0
  )`;
  const centsOff = (amount: SQL) => sql`abs(${amount} - subject.stated_cents)`;
  const closestCents = sql`least(${centsOff(amountMinor)}, ${centsOff(residualMinor)})`;
  const amountWithin = (centsAllowed: number) => sql`(
    "FinancialTransaction".kind = ${financialTransactionKind.enum.purchase}
    AND subject.stated_cents IS NOT NULL
    AND ${closestCents} <= ${centsAllowed}
  )`;
  const exactAmount = amountWithin(0);
  const nearAmount = sql`(${amountWithin(1)} AND NOT ${exactAmount})`;
  // An estimated foreign-currency total is a reference-rate guess: the card's
  // settled charge lands within a few percent of it, never to the cent.
  const fxTolerance = sql`greatest(${SETTLEMENT_FX_MINIMUM_TOLERANCE_CENTS}, ceil(abs(subject.stated_cents) * ${SETTLEMENT_FX_TOLERANCE_PERCENT / 100}))`;
  const fxBandMatch = sql`(
    subject.source_currency IS NOT NULL
    AND subject.fx_status = ${estimatedFx}
    AND subject.stated_cents IS NOT NULL
    AND "FinancialTransaction".kind = ${financialTransactionKind.enum.purchase}
    AND NOT ${exactAmount} AND NOT ${nearAmount}
    AND ${closestCents} <= ${fxTolerance}
  )`;
  const conflictWith = (kind: SettlementConflictKind) => sql`EXISTS (
    SELECT 1 FROM "Purchase" settle_target
    WHERE settle_target.shortcode = subject.code
      AND ${notDeleted("settle_target")}
      AND ${settlementConflictSql(kind, {
        purchase: "settle_target",
        account: '"FinancialAccount"',
        transaction: '"FinancialTransaction"',
      })}
  )`;
  const rows = await unwrapDb(db).execute(
    sql`
    SELECT scored.*
    FROM (
        SELECT "FinancialTransaction".shortcode AS "transactionId",
          ${days} AS days, ${merchantMatches} AS "merchantMatches",
          ${exactAmount} AS "exactAmount", ${nearAmount} AS "nearAmount",
          ${fxBandMatch} AS "fxBandMatch",
          ${conflictWith("party")} AS "partyConflict",
          ${conflictWith("tender")} AS "tenderConflict"
        FROM "FinancialTransaction"
        JOIN "FinancialAccount" ON "FinancialAccount".id = "FinancialTransaction"."accountId"
        CROSS JOIN (VALUES (
          ${purchaseId}::text, ${subject.date}::date, ${subject.statedTotal}::numeric,
          ${subject.vendorName}::text, ${subject.sourceCurrency}::text, ${subject.fxStatus}::text
        )) subject(code, date, stated_cents, vendor_name, source_currency, fx_status)
        WHERE ${notDeleted("FinancialTransaction")}
          AND ${notDeleted("FinancialAccount")}
          AND "FinancialTransaction".status <> ${voidTransaction}
          AND "FinancialTransaction"."ledgerTransferId" IS NULL
          AND "FinancialTransaction".kind IN (${purchaseTransaction}, ${refundTransaction})
          AND ${days} <= ${SETTLEMENT_CANDIDATE_WINDOW_DAYS}
          AND ((${residualMinor} <> 0 AND sign(${residualMinor}) = sign(${amountMinor})) OR ${targetAllocation})
    ) scored
    ORDER BY
      (scored."partyConflict" OR scored."tenderConflict") ASC,
      scored."exactAmount" DESC, scored."nearAmount" DESC,
      scored."fxBandMatch" DESC, scored."merchantMatches" DESC, scored.days ASC,
      scored."transactionId" ASC
    LIMIT ${SETTLEMENT_CANDIDATE_LIMIT}`,
    "objects",
  );
  const candidates = z
    .array(candidateRow)
    .parse(rows)
    .map(({ partyConflict, tenderConflict, ...candidate }): Candidate => ({
      ...candidate,
      conflicts: settlementConflictKinds.filter((kind) =>
        kind === "party" ? partyConflict : tenderConflict,
      ),
    }));
  return { purchase, candidates };
}

const candidateRow = z.object({
  transactionId: z.string(),
  days: z.number(),
  merchantMatches: z.boolean(),
  exactAmount: z.boolean(),
  nearAmount: z.boolean(),
  fxBandMatch: z.boolean(),
  partyConflict: z.boolean(),
  tenderConflict: z.boolean(),
});

type Candidate = {
  transactionId: string;
  days: number;
  merchantMatches: boolean;
  exactAmount: boolean;
  nearAmount: boolean;
  /** Within the FX tolerance of an estimated foreign-currency total. */
  fxBandMatch: boolean;
  conflicts: SettlementConflictKind[];
};
