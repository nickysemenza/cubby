/**
 * Tier 2 of the triage ladder: one cross-table evidence packet per unresolved
 * statement cluster, read from Postgres before any model call, and the pure
 * prover that books a cluster from it with zero model spend. Five bounded
 * queries at most: opposite-account legs, prior purchases (inflows only),
 * merchant history, emails and retailer orders.
 */
import {
  financialTransactionKind,
  financialTransactionStatus,
  parseBankDescriptor,
  type FinancialTransactionKind,
} from "@cubby/schemas/financial-transaction-fields";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type { ClusterEvidencePacket } from "~/server/ai/policy/triage-features";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { POSTING_WINDOW_DAYS } from "~/server/domains/financial-transaction/policy/settlement-window";

export type { ClusterEvidencePacket } from "~/server/ai/policy/triage-features";

/** Representative rows a packet carries, so prompts stay compact. */
export const EVIDENCE_SAMPLE_ROWS = 10;
/** How far back a purchase may sit and still explain an inflow as its refund. */
const REFUND_LOOKBACK_DAYS = 120;
const EMAIL_WINDOW_DAYS = 7;
const ORDER_WINDOW_DAYS = 14;
const EMAIL_LIMIT = 8;
const ORDER_LIMIT = 8;
const PRIOR_PURCHASE_LIMIT = 10;
const OPPOSITE_LEG_LIMIT = 40;
/** Merchant keys a cluster searches by, most frequent first. */
const MERCHANT_KEY_LIMIT = 5;
const DAY_MS = 86_400_000;
/** Account kinds that fund a credit card payment. */
const FUNDING_ACCOUNT_KINDS = new Set([
  "bank_account",
  "checking",
  "savings",
  "money_market",
]);
/** Descriptor words too generic to find a merchant's mail or orders by. */
const GENERIC_TOKENS = new Set([
  "the",
  "and",
  "inc",
  "llc",
  "ltd",
  "com",
  "www",
  "pos",
  "tst",
  "payment",
  "purchase",
  "debit",
  "credit",
  "card",
  "online",
]);

type EvidenceRow = {
  id: string;
  shortcode: string;
  statementDate: string;
  /** Cubby convention: positive is money out of the account. */
  amountMinor: bigint;
  merchant: string | null;
  rawDescription: string | null;
  sourceCategory: string | null;
  source: string;
};

/** The merchant key the `FinancialTransaction_merchant_key_idx` index stores. */
const merchantKey = (value: string | null | undefined): string | null =>
  value?.toLowerCase().replace(/\s+/gu, " ").trim() || null;

const rowMerchantKey = (row: {
  merchant: string | null;
  rawDescription: string | null;
}) =>
  merchantKey(row.merchant) ??
  merchantKey(parseBankDescriptor(row.rawDescription).merchant);

const dayNumber = (date: string) => Math.floor(Date.parse(date) / DAY_MS);
const absMinor = (value: bigint) => (value < 0n ? -value : value);
const likePattern = (token: string) =>
  `%${token.replace(/[\\%_]/gu, (char) => `\\${char}`)}%`;

/** Evenly spaced rows across the cluster's date order, ends included. */
function representativeRows(rows: readonly EvidenceRow[]): EvidenceRow[] {
  const ordered = [...rows].sort(
    (a, b) =>
      a.statementDate.localeCompare(b.statementDate) ||
      a.shortcode.localeCompare(b.shortcode),
  );
  if (ordered.length <= EVIDENCE_SAMPLE_ROWS) return ordered;
  const picked = new Set<number>();
  for (let index = 0; index < EVIDENCE_SAMPLE_ROWS; index += 1)
    picked.add(
      Math.round((index * (ordered.length - 1)) / (EVIDENCE_SAMPLE_ROWS - 1)),
    );
  return [...picked].map((index) => ordered[index]!);
}

/** The cluster's merchant keys, most frequent first. */
function clusterMerchantKeys(rows: readonly EvidenceRow[]): string[] {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const key = rowMerchantKey(row);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MERCHANT_KEY_LIMIT)
    .map(([key]) => key);
}

/** The first distinctive word of each merchant key, as LIKE patterns. */
function merchantPatterns(keys: readonly string[]): string[] {
  const tokens = new Set<string>();
  for (const key of keys) {
    const token = key
      .split(/[^\p{L}\p{N}]+/u)
      .find((word) => word.length >= 3 && !GENERIC_TOKENS.has(word));
    if (token) tokens.add(token);
  }
  return [...tokens].map(likePattern);
}

/** How an amount is printed in a subject line: `12.34` and `1,234.56`. */
function amountPatterns(amounts: readonly bigint[]): string[] {
  const patterns = new Set<string>();
  for (const amount of amounts) {
    const whole = amount / 100n;
    const cents = String(amount % 100n).padStart(2, "0");
    patterns.add(likePattern(`${whole}.${cents}`));
    if (whole >= 1_000n)
      patterns.add(likePattern(`${whole.toLocaleString("en-US")}.${cents}`));
  }
  return [...patterns];
}

const minorText = z
  .union([z.string(), z.number(), z.bigint()])
  .transform((value) => BigInt(value));
const dateText = z
  .union([z.string(), z.date()])
  .transform((value) =>
    typeof value === "string" ? value.slice(0, 10) : value.toISOString(),
  );
const instantText = z
  .union([z.string(), z.date()])
  .transform((value) =>
    typeof value === "string" ? value : value.toISOString(),
  );

const legRow = z.object({
  transactionId: z.string(),
  transactionShortcode: z.string(),
  accountShortcode: z.string(),
  accountKind: z.string().nullable(),
  date: dateText,
  amountMinor: minorText,
  merchant: z.string().nullable(),
});
const purchaseRow = z.object({
  transactionId: z.string(),
  transactionShortcode: z.string(),
  date: dateText,
  amountMinor: minorText,
  merchant: z.string().nullable(),
  sameAccount: z.boolean(),
});
const historyRow = z.object({
  priorBookedCount: z.coerce.number(),
  distinctKinds: z.array(z.string()),
  trailingMedianMinor: minorText.nullable(),
  priorSeriesCount: z.coerce.number(),
});
const emailRow = z.object({
  shortcode: z.string(),
  sentAt: instantText,
  sender: z.string().nullable(),
  subject: z.string().nullable(),
  classification: z.string().nullable(),
});
const orderRow = z.object({
  shortcode: z.string(),
  orderedAt: dateText.nullable(),
  grandTotalMinor: minorText.nullable(),
  vendorName: z.string().nullable(),
});

const notVoid = sql`t.status <> ${sqlEnumConstant(financialTransactionStatus, "void")}`;
const bookedOn = sql`coalesce(t."transactionDate", t."postedDate")`;

/**
 * Read one cluster's evidence packet. Every query is bounded by its own
 * window and limit; the five run concurrently, and a cluster with no rows
 * reads nothing.
 */
export async function loadClusterEvidencePacket(
  db: Database,
  input: {
    clusterKey: string;
    accountId: string;
    accountShortcode: string;
    accountKind: string;
    accountName: string;
    direction: "inflow" | "outflow";
    rows: readonly EvidenceRow[];
  },
): Promise<ClusterEvidencePacket> {
  const sample = representativeRows(input.rows);
  const packet: ClusterEvidencePacket = {
    clusterKey: input.clusterKey,
    accountShortcode: input.accountShortcode,
    accountKind: input.accountKind,
    accountName: input.accountName,
    direction: input.direction,
    rowCount: input.rows.length,
    totalAmountMinor: input.rows.reduce(
      (total, row) => total + row.amountMinor,
      0n,
    ),
    sampleRows: sample.map((row) => ({
      shortcode: row.shortcode,
      date: row.statementDate,
      amountMinor: row.amountMinor,
      merchant: row.merchant,
      rawDescription: row.rawDescription,
      sourceCategory: row.sourceCategory,
      source: row.source,
    })),
    oppositeAccountTransfers: [],
    priorMerchantPurchases: [],
    matchingEmails: [],
    matchingOrders: [],
    merchantHistory: {
      priorBookedCount: 0,
      distinctKinds: [],
      trailingMedianMinor: null,
      priorSeriesCount: 0,
    },
  };
  if (!sample.length) return packet;

  const q = repositoryQueries(db);
  const days = sample.map((row) => dayNumber(row.statementDate));
  const firstDate = sample[0]!.statementDate;
  const lastDate = sample.at(-1)!.statementDate;
  const keys = clusterMerchantKeys(input.rows);
  const tokens = merchantPatterns(keys);
  const amounts = [...new Set(sample.map((row) => absMinor(row.amountMinor)))];

  // Matches `FinancialTransaction_amount_day_idx`, so the leg probe is an
  // index lookup per (amount, day) pair inside each row's posting window.
  const legKeys = sample.flatMap((row, index) =>
    Array.from(
      { length: POSTING_WINDOW_DAYS * 2 + 1 },
      (_, offset) =>
        `${absMinor(row.amountMinor)}:${days[index]! + offset - POSTING_WINDOW_DAYS}`,
    ),
  );
  const legs = q.execute<Record<string, unknown>>(sql`
    SELECT t.id::text AS "transactionId",
      t.shortcode AS "transactionShortcode",
      fa.shortcode AS "accountShortcode",
      fa.identity->>'kind' AS "accountKind",
      ${bookedOn}::text AS date,
      t."amountMinor"::text AS "amountMinor",
      t.merchant
    FROM "FinancialTransaction" t
    JOIN "FinancialAccount" fa ON fa.id = t."accountId" AND ${notDeleted("fa")}
    WHERE (abs(t."amountMinor")::text || ':' || (${bookedOn} - DATE '1970-01-01')::text)
        = ANY(${textArrayParam(legKeys)})
      AND ${notDeleted("t")}
      AND ${notVoid}
      AND t."accountId" <> ${input.accountId}::uuid
    ORDER BY 5, 2
    LIMIT ${OPPOSITE_LEG_LIMIT}
  `);

  const minRefund = amounts.reduce((min, value) => (value < min ? value : min));
  const purchases =
    input.direction === "inflow"
      ? q.execute<Record<string, unknown>>(sql`
          SELECT t.id::text AS "transactionId",
            t.shortcode AS "transactionShortcode",
            ${bookedOn}::text AS date,
            t."amountMinor"::text AS "amountMinor",
            t.merchant,
            t."accountId" = ${input.accountId}::uuid AS "sameAccount"
          FROM "FinancialTransaction" t
          WHERE ${notDeleted("t")}
            AND t.kind = ${sqlEnumConstant(financialTransactionKind, "purchase")}
            AND ${notVoid}
            AND t."amountMinor" >= ${String(minRefund)}::bigint
            AND ${bookedOn} BETWEEN ${firstDate}::date - ${REFUND_LOOKBACK_DAYS}::int AND ${lastDate}::date
            AND (t."accountId" = ${input.accountId}::uuid
              OR (t.merchant IS NOT NULL AND t."ledgerTransferId" IS NULL
                AND btrim(regexp_replace(lower(t.merchant), '\\s+', ' ', 'g'))
                  = ANY(${textArrayParam(keys)})))
          ORDER BY 3 DESC, 2
          LIMIT 200
        `)
      : null;

  const outflow = input.direction === "outflow";
  const history = keys.length
    ? q.execute<Record<string, unknown>>(sql`
        SELECT count(*)::int AS "priorBookedCount",
          coalesce(jsonb_agg(DISTINCT t.kind), '[]'::jsonb) AS "distinctKinds",
          round(percentile_cont(0.5) WITHIN GROUP (ORDER BY abs(t."amountMinor"))
            FILTER (WHERE ${bookedOn} >= ${lastDate}::date - 365))::bigint::text
            AS "trailingMedianMinor",
          count(DISTINCT to_char(${bookedOn}, 'YYYY-MM'))::int AS "priorSeriesCount"
        FROM "FinancialTransaction" t
        WHERE ${notDeleted("t")}
          AND ${notVoid}
          AND t.merchant IS NOT NULL
          AND t."ledgerTransferId" IS NULL
          AND btrim(regexp_replace(lower(t.merchant), '\\s+', ' ', 'g'))
            = ANY(${textArrayParam(keys)})
          AND ${outflow ? sql`t."amountMinor" > 0` : sql`t."amountMinor" < 0`}
          AND ${bookedOn} <= ${lastDate}::date
      `)
    : null;

  const mailPatterns = [...tokens, ...amountPatterns(amounts)];
  const emails = mailPatterns.length
    ? q.execute<Record<string, unknown>>(sql`
        SELECT e.shortcode, e."receivedAt" AS "sentAt", e.sender, e.subject,
          e.classification
        FROM "Email" e
        WHERE ${notDeleted("e")}
          AND e."receivedAt" >= ${firstDate}::date - ${EMAIL_WINDOW_DAYS}::int
          AND e."receivedAt" < ${lastDate}::date + ${EMAIL_WINDOW_DAYS + 1}::int
          AND (e.subject ILIKE ANY(${textArrayParam(mailPatterns)})
            OR e.sender ILIKE ANY(${textArrayParam(tokens)}))
        ORDER BY e."receivedAt", e.shortcode
        LIMIT ${EMAIL_LIMIT}
      `)
    : null;

  const orders = q.execute<Record<string, unknown>>(sql`
    SELECT shortcode, "orderedAt", "grandTotalMinor", "vendorName"
    FROM (
      SELECT DISTINCT ON (o."ledgerPartyId", o."orderKey")
        coalesce(p.shortcode, o."orderKey") AS shortcode,
        placed.ordered::text AS "orderedAt",
        total.minor::text AS "grandTotalMinor",
        v.name AS "vendorName",
        coalesce(placed.ordered, o."createdAt"::date) AS "sortDate"
      FROM "SourceOrderObservation" o
      JOIN "Vendor" v ON v.id = o."vendorId" AND ${notDeleted("v")}
      LEFT JOIN "Purchase" p ON p.id = o."purchaseId" AND ${notDeleted("p")}
      CROSS JOIN LATERAL (SELECT CASE
        WHEN o.extraction->'candidate'->>'orderedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
        THEN left(o.extraction->'candidate'->>'orderedAt', 10)::date END AS ordered) placed
      CROSS JOIN LATERAL (SELECT CASE
        WHEN o.extraction->'candidate'->>'printedGrandTotal' ~ '^-?[0-9]+(\\.[0-9]+)?$'
        THEN round((o.extraction->'candidate'->>'printedGrandTotal')::numeric * 100)::bigint
        END AS minor) total
      WHERE coalesce(placed.ordered, o."createdAt"::date)
          BETWEEN ${firstDate}::date - ${ORDER_WINDOW_DAYS}::int
          AND ${lastDate}::date + ${ORDER_WINDOW_DAYS}::int
        AND (total.minor = ANY(${textArrayParam(amounts.map(String))}::bigint[])
          OR lower(v.name) LIKE ANY(${textArrayParam(tokens)}))
      ORDER BY o."ledgerPartyId", o."orderKey", o."createdAt" DESC
    ) found
    ORDER BY "sortDate", shortcode
    LIMIT ${ORDER_LIMIT}
  `);

  const [legRows, purchaseRows, historyRows, emailRows, orderRows] =
    await Promise.all([legs, purchases, history, emails, orders]);

  packet.oppositeAccountTransfers = legRows.rows
    .map((row) => legRow.parse(row))
    .filter((leg) =>
      sample.some(
        (row, index) =>
          leg.amountMinor === -row.amountMinor &&
          Math.abs(dayNumber(leg.date) - days[index]!) <= POSTING_WINDOW_DAYS,
      ),
    )
    .map((leg) => ({ ...leg, accountKind: leg.accountKind ?? "other" }));

  if (purchaseRows) {
    const rowKeys = new Set(keys);
    packet.priorMerchantPurchases = purchaseRows.rows
      .map((row) => purchaseRow.parse(row))
      .filter((buy) =>
        sample.some((row, index) => {
          const gap = days[index]! - dayNumber(buy.date);
          return (
            gap >= 0 &&
            gap <= REFUND_LOOKBACK_DAYS &&
            buy.amountMinor >= absMinor(row.amountMinor)
          );
        }),
      )
      // Same merchant first, then exact amounts, then the most recent.
      .map((buy) => ({
        buy,
        rank: [
          rowKeys.has(merchantKey(buy.merchant) ?? "") ? 0 : 1,
          amounts.includes(buy.amountMinor) ? 0 : 1,
        ],
      }))
      .sort(
        (a, b) =>
          a.rank[0]! - b.rank[0]! ||
          a.rank[1]! - b.rank[1]! ||
          b.buy.date.localeCompare(a.buy.date) ||
          a.buy.transactionShortcode.localeCompare(b.buy.transactionShortcode),
      )
      .slice(0, PRIOR_PURCHASE_LIMIT)
      .map(({ buy }) => ({
        transactionId: buy.transactionId,
        transactionShortcode: buy.transactionShortcode,
        date: buy.date,
        amountMinor: buy.amountMinor,
        merchant: buy.merchant,
      }));
  }

  const summary = historyRows?.rows[0];
  if (summary) packet.merchantHistory = historyRow.parse(summary);
  if (emailRows)
    packet.matchingEmails = emailRows.rows.map((row) => emailRow.parse(row));
  packet.matchingOrders = orderRows.rows.map((row) => orderRow.parse(row));
  return packet;
}

/** A cluster booked straight from its packet, with the records that prove it. */
export type EvidenceProof = {
  kind: "proven";
  transactionKind: FinancialTransactionKind;
  citedRecordIds: string[];
  rationale: string;
};

type PacketRow = ClusterEvidencePacket["sampleRows"][number];

/**
 * One cited record per sample row, or null when any row has none: a single
 * coincidental match never proves a whole cluster.
 */
function coverEveryRow<T extends { transactionId: string; date: string }>(
  rows: readonly PacketRow[],
  candidates: readonly T[],
  fits: (row: PacketRow, candidate: T) => boolean,
): T[] | null {
  const chosen: T[] = [];
  for (const row of rows) {
    const day = dayNumber(row.date);
    const best = candidates
      .filter((candidate) => fits(row, candidate))
      .sort(
        (a, b) =>
          Math.abs(dayNumber(a.date) - day) -
            Math.abs(dayNumber(b.date) - day) ||
          a.transactionId.localeCompare(b.transactionId),
      )[0];
    if (!best) return null;
    chosen.push(best);
  }
  return chosen;
}

const uniqueIds = (records: readonly { transactionId: string }[]) => [
  ...new Set(records.map((record) => record.transactionId)),
];

/**
 * The deterministic Tier 2 verdict for a cluster, or null to escalate.
 * Checked in order: a card payment leg, any own-account transfer leg, a
 * refunded prior purchase, then a unanimous merchant history.
 */
export function proveFromEvidencePacket(
  packet: ClusterEvidencePacket,
): EvidenceProof | null {
  const rows = packet.sampleRows;
  if (!rows.length) return null;

  const legs = coverEveryRow(
    rows,
    packet.oppositeAccountTransfers,
    (row, leg) =>
      leg.amountMinor === -row.amountMinor &&
      Math.abs(dayNumber(leg.date) - dayNumber(row.date)) <=
        POSTING_WINDOW_DAYS,
  );
  if (legs) {
    const cardPayment = legs.every(
      (leg) =>
        (packet.accountKind === "credit_card" &&
          FUNDING_ACCOUNT_KINDS.has(leg.accountKind)) ||
        (leg.accountKind === "credit_card" &&
          FUNDING_ACCOUNT_KINDS.has(packet.accountKind)),
    );
    const accounts = [...new Set(legs.map((leg) => leg.accountShortcode))];
    return cardPayment
      ? {
          kind: "proven",
          transactionKind: "credit_card_payment",
          citedRecordIds: uniqueIds(legs),
          rationale: `Every row has an exact opposite-sign leg within ${POSTING_WINDOW_DAYS} days between a credit card and its funding account (${accounts.join(", ")}).`,
        }
      : {
          kind: "proven",
          transactionKind: "account_transfer",
          citedRecordIds: uniqueIds(legs),
          rationale: `Every row has an exact opposite-sign leg within ${POSTING_WINDOW_DAYS} days on another household account (${accounts.join(", ")}).`,
        };
  }

  if (packet.direction === "inflow") {
    const refunded = coverEveryRow(
      rows,
      packet.priorMerchantPurchases,
      (row, buy) => {
        const key = rowMerchantKey(row);
        const gap = dayNumber(row.date) - dayNumber(buy.date);
        const refund = absMinor(row.amountMinor);
        return (
          key !== null &&
          merchantKey(buy.merchant) === key &&
          gap >= 0 &&
          gap <= REFUND_LOOKBACK_DAYS &&
          buy.amountMinor >= refund &&
          (buy.amountMinor === refund || packet.accountKind === "credit_card")
        );
      },
    );
    if (refunded)
      return {
        kind: "proven",
        transactionKind: "refund",
        citedRecordIds: uniqueIds(refunded),
        rationale: `Every inflow follows a purchase at the same merchant within ${REFUND_LOOKBACK_DAYS} days that is at least as large.`,
      };
  }

  const { priorBookedCount, distinctKinds } = packet.merchantHistory;
  const unanimous =
    distinctKinds.length === 1
      ? financialTransactionKind.safeParse(distinctKinds[0])
      : null;
  if (priorBookedCount >= 3 && unanimous?.success)
    return {
      kind: "proven",
      transactionKind: unanimous.data,
      citedRecordIds: [],
      rationale: `All ${priorBookedCount} earlier ${packet.direction}s at this merchant were booked as ${unanimous.data}.`,
    };
  return null;
}
