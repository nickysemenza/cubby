import {
  financialTransactionKind,
  SETTLEMENT_CANDIDATE_LIMIT,
} from "@cubby/schemas/financial-transaction";
import { financialTransactionStatus } from "@cubby/schemas/financial-transaction-fields";
import type { PurchaseShortcode } from "@cubby/schemas/identifiers";
import { fxStatusSchema } from "@cubby/schemas/money";
import { nullableMinorToMoney } from "@cubby/schemas/values/money";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { and, inArray, type SQL, sql } from "drizzle-orm";
import { uniq } from "es-toolkit";
import { z } from "zod";

import {
  type SettlementConflictKind,
  settlementConflictKinds,
  settlementConflictSql,
} from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import { SETTLEMENT_CANDIDATE_WINDOW_DAYS } from "~/domains/purchase/server/repo/settlement-predicates";
import type { Database } from "~/server/db";
import { minorToDollarsSql } from "~/server/db/computed/money";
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
  const { subjects, candidates } = await listPurchasesSettlementCandidates(db, [
    purchaseId,
  ]);
  const subject = subjects.get(purchaseId)!;
  return {
    purchase: {
      date: subject.date,
      statedTotal: nullableMinorToMoney(subject.statedTotal),
      sourceCurrency: subject.sourceCurrency,
      fxStatus: subject.fxStatus,
      vendorName: subject.vendorName,
    },
    candidates: candidates.get(purchaseId) ?? [],
  };
}

const candidateRow = z.object({
  purchaseCode: z.string(),
  transactionId: z.string(),
  days: z.number(),
  merchantMatches: z.boolean(),
  exactAmount: z.boolean(),
  nearAmount: z.boolean(),
  fxBandMatch: z.boolean(),
  partyConflict: z.boolean(),
  tenderConflict: z.boolean(),
});

/**
 * `listPurchaseSettlementCandidates` for several Purchases in one ranked
 * statement: each Purchase's search is a LATERAL over its own facts, so the
 * conflict predicates are planned once rather than once per Purchase.
 */
async function listPurchasesSettlementCandidates(
  db: Database,
  purchaseIds: readonly PurchaseShortcode[],
) {
  const codes = uniq(purchaseIds);
  const parsed = new Map(
    codes.map((code) => [code, parseShortcode(code)] as const),
  );
  const shortcodes = [...parsed.values()].flatMap((value) =>
    value?.type === "purchase" ? [value.shortcode] : [],
  );
  // Only the facts ranking reads: a full Purchase read planned its whole
  // detail projection for every connection freshness check.
  const facts = shortcodes.length
    ? await getDb(db)
        .select({
          shortcode: purchaseTable.shortcode,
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
            inArray(purchaseTable.shortcode, shortcodes),
            notDeleted(purchaseTable),
          ),
        )
    : [];
  const byShortcode = new Map(facts.map((row) => [row.shortcode, row]));
  const subjects = codes.map((code) => {
    const value = parsed.get(code);
    const row =
      value?.type === "purchase" ? byShortcode.get(value.shortcode) : undefined;
    if (!row) throw createAppError("PURCHASE_NOT_FOUND", "Purchase not found");
    return { code, ...row };
  });
  const out = new Map<string, Candidate[]>(codes.map((code) => [code, []]));
  const result = {
    subjects: new Map(subjects.map((subject) => [subject.code, subject])),
    candidates: out,
  };
  const dated = subjects.filter((subject) => subject.date !== null);
  if (dated.length === 0) return result;

  const subjectRows = sql.join(
    dated.map(
      (subject, ordinal) =>
        sql`(${ordinal}::int, ${subject.code}::text, ${subject.date}::date,
          ${subject.statedTotal}::numeric,
          ${subject.vendorName}::text,
          ${subject.sourceCurrency}::text,
          ${subject.fxStatus}::text)`,
    ),
    sql`, `,
  );
  const effectiveDate = sql`coalesce("FinancialTransaction"."postedDate", "FinancialTransaction"."transactionDate")::date`;
  const days = sql`abs(${effectiveDate} - subject.date)`;
  const residual = sql`((${minorToDollarsSql(sql`"FinancialTransaction"."amountMinor"`, "numeric")}) - (
    SELECT coalesce(sum((${minorToDollarsSql(sql`a."amountMinor"`, "numeric")})), 0) FROM "FinancialTransactionAllocation" a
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
  const centsOff = (amount: SQL) =>
    sql`abs(round((${amount} * 100)::numeric) - subject.stated_cents)`;
  const amountWithin = (centsAllowed: number) => sql`(
    "FinancialTransaction".kind = ${financialTransactionKind.enum.purchase}
    AND subject.stated_cents IS NOT NULL
    AND (${centsOff(sql`(${minorToDollarsSql(sql`"FinancialTransaction"."amountMinor"`, "numeric")})`)} <= ${centsAllowed}
      OR ${centsOff(residual)} <= ${centsAllowed})
  )`;
  const exactAmount = amountWithin(0);
  const nearAmount = sql`(${amountWithin(1)} AND NOT ${exactAmount})`;
  // An estimated foreign-currency total is a reference-rate guess: the card's
  // settled charge lands within a few percent of it, never to the cent.
  const fxTolerance = sql`greatest(100, ceil(abs(subject.stated_cents) * 0.06))`;
  const fxBandMatch = sql`(
    subject.source_currency IS NOT NULL
    AND subject.fx_status = ${estimatedFx}
    AND subject.stated_cents IS NOT NULL
    AND "FinancialTransaction".kind = ${financialTransactionKind.enum.purchase}
    AND NOT ${exactAmount} AND NOT ${nearAmount}
    AND (${centsOff(sql`(${minorToDollarsSql(sql`"FinancialTransaction"."amountMinor"`, "numeric")})`)} <= ${fxTolerance}
      OR ${centsOff(residual)} <= ${fxTolerance})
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
    SELECT subject.code AS "purchaseCode", ranked."transactionId", ranked.days,
      ranked."merchantMatches", ranked."exactAmount", ranked."nearAmount",
      ranked."fxBandMatch", ranked."partyConflict", ranked."tenderConflict"
    FROM (VALUES ${subjectRows}) subject(ordinal, code, date, stated_cents, vendor_name, source_currency, fx_status)
    CROSS JOIN LATERAL (
      SELECT scored.*, row_number() OVER (ORDER BY
        (scored."partyConflict" OR scored."tenderConflict") ASC,
        scored."exactAmount" DESC, scored."nearAmount" DESC,
        scored."fxBandMatch" DESC, scored."merchantMatches" DESC, scored.days ASC,
        scored."transactionId" ASC) AS rank
      FROM (
        SELECT "FinancialTransaction".shortcode AS "transactionId",
          ${days} AS days, ${merchantMatches} AS "merchantMatches",
          ${exactAmount} AS "exactAmount", ${nearAmount} AS "nearAmount",
          ${fxBandMatch} AS "fxBandMatch",
          ${conflictWith("party")} AS "partyConflict",
          ${conflictWith("tender")} AS "tenderConflict"
        FROM "FinancialTransaction"
        JOIN "FinancialAccount" ON "FinancialAccount".id = "FinancialTransaction"."accountId"
        WHERE ${notDeleted("FinancialTransaction")}
          AND ${notDeleted("FinancialAccount")}
          AND "FinancialTransaction".status <> ${voidTransaction}
          AND "FinancialTransaction"."ledgerTransferId" IS NULL
          AND "FinancialTransaction".kind IN (${purchaseTransaction}, ${refundTransaction})
          AND ${days} <= ${SETTLEMENT_CANDIDATE_WINDOW_DAYS}
          AND ((${residual} <> 0 AND sign(${residual}) = sign((${minorToDollarsSql(sql`"FinancialTransaction"."amountMinor"`, "numeric")}))) OR ${targetAllocation})
      ) scored
      ORDER BY rank
      LIMIT ${SETTLEMENT_CANDIDATE_LIMIT}
    ) ranked
    ORDER BY subject.ordinal, ranked.rank`,
    "objects",
  );
  for (const row of z.array(candidateRow).parse(rows)) {
    const { purchaseCode, partyConflict, tenderConflict, ...candidate } = row;
    out.get(purchaseCode)?.push({
      ...candidate,
      conflicts: settlementConflictKinds.filter((kind) =>
        kind === "party" ? partyConflict : tenderConflict,
      ),
    });
  }
  return result;
}

type Candidate = {
  transactionId: string;
  days: number;
  merchantMatches: boolean;
  exactAmount: boolean;
  nearAmount: boolean;
  /** Within ±6% of an estimated foreign-currency total. */
  fxBandMatch: boolean;
  conflicts: SettlementConflictKind[];
};
