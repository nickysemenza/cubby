import type {
  EntityReportOut,
  ReportBlock,
  ReportRecordRow,
} from "@cubby/schemas/entity-report";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { formatCurrency } from "~/lib/number-format";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { operatorRows } from "~/server/generic/entity-report/repo/operator-baseline";

/** Settlement candidates are Purchases dated this close to the charge. */
const CANDIDATE_DAYS = 7;

const transactionRow = z.object({
  id: z.uuid(),
  shortcode: z.string(),
  kind: z.string(),
  status: z.string(),
  amountMinor: z.number(),
  date: z.string().nullable(),
  merchant: z.string().nullable(),
  account: z.string().nullable(),
  accountName: z.string().nullable(),
  transfer: z.string().nullable(),
  allocatedMinor: z.number().nullable(),
});

export const claimSchema = z.object({
  shortcode: z.string(),
  source: z.string(),
  providerTransactionId: z.string().nullable(),
  providerAccountId: z.string().nullable(),
  accountDescriptor: z.string().nullable(),
  identityKind: z.string().nullable(),
  disposition: z.string().nullable(),
  reviewState: z.string().nullable(),
  batch: z.string().nullable(),
  mappedAccount: z.string().nullable(),
});

const legRow = z.object({
  shortcode: z.string(),
  amountMinor: z.number(),
  account: z.string().nullable(),
  date: z.string().nullable(),
});

const allocationRow = z.object({
  purchase: z.string(),
  orderId: z.string().nullable(),
  amountMinor: z.number(),
  purchaseCount: z.number(),
});

const candidateRow = z.object({
  purchase: z.string(),
  orderId: z.string().nullable(),
  statedMinor: z.number(),
  date: z.string().nullable(),
  vendor: z.string().nullable(),
});

const money = (minor: number | null) =>
  minor === null ? "—" : formatCurrency(minor / 100);

/** One provider record's claim on a transaction, shared with `sourceTransactionRecord.operator`. */
export function claimRecordRow(
  row: z.infer<typeof claimSchema>,
): ReportRecordRow {
  return {
    entity: "sourceTransactionRecord",
    id: row.shortcode,
    title: `${row.source}${row.providerTransactionId ? ` · ${row.providerTransactionId}` : ""}`,
    trailing: row.identityKind,
    badges: [
      ...(row.disposition
        ? [
            {
              label: row.disposition.replaceAll("_", " "),
              tone: "muted" as const,
            },
          ]
        : []),
      ...(row.reviewState && row.reviewState !== "ready"
        ? [
            {
              label: row.reviewState.replaceAll("_", " "),
              tone: "warning" as const,
            },
          ]
        : []),
    ],
    lines: [
      {
        text: `Account ${row.accountDescriptor ?? row.providerAccountId ?? "unnamed"} → ${row.mappedAccount ?? "unmapped"}`,
        tone: row.mappedAccount ? "muted" : "warning",
      },
      ...(row.batch
        ? [
            {
              text: row.batch,
              ref: { entity: "transactionImport", id: row.batch },
              tone: "muted" as const,
            },
          ]
        : []),
    ],
  };
}

export const claimColumns = sql`r.shortcode, r.source, r."providerTransactionId", r."providerAccountId", r."accountDescriptor",
  r."identityKind", r.disposition, r."reviewState", i.shortcode AS batch, a.name AS "mappedAccount"`;
export const claimJoins = sql`LEFT JOIN "TransactionImport" i ON i.id = r."batchId" LEFT JOIN "FinancialAccount" a ON a.id = r."accountId"`;

/**
 * `financialTransaction.operator`: which provider records claim the transaction and how their
 * accounts mapped, its transfer pair, the Purchases it settles, and the unsettled Purchases it
 * could settle.
 */
export async function financialTransactionOperatorReport(
  db: Database,
  code: string,
): Promise<EntityReportOut> {
  const [transaction] = await operatorRows(
    db,
    transactionRow,
    sql`SELECT f.id::text AS id, f.shortcode, f.kind, f.status, f."amountMinor"::float8 AS "amountMinor", coalesce(f."transactionDate", f."postedDate")::text AS date,
      f.merchant, a.shortcode AS account, a.name AS "accountName", t.shortcode AS transfer,
      (SELECT sum(fa."amountMinor")::float8 FROM "FinancialTransactionAllocation" fa WHERE fa."transactionId" = f.id AND ${notDeleted("fa")}) AS "allocatedMinor"
    FROM "FinancialTransaction" f LEFT JOIN "FinancialAccount" a ON a.id = f."accountId" LEFT JOIN "LedgerTransfer" t ON t.id = f."ledgerTransferId"
    WHERE f.shortcode = ${code} AND ${notDeleted("f")} LIMIT 1`,
  );
  if (!transaction)
    return {
      blocks: [
        { kind: "note", text: "This transaction is deleted.", tone: "muted" },
      ],
    };
  const [claims, legs, allocations, candidates] = await Promise.all([
    operatorRows(
      db,
      claimSchema,
      sql`SELECT ${claimColumns} FROM "SourceTransactionRecord" r ${claimJoins}
      WHERE r."acceptedTransactionId" = ${transaction.id}::uuid AND ${notDeleted("r")} ORDER BY r."createdAt" LIMIT 10`,
    ),
    transaction.transfer
      ? operatorRows(
          db,
          legRow,
          sql`SELECT f.shortcode, f."amountMinor"::float8 AS "amountMinor", a.name AS account, coalesce(f."transactionDate", f."postedDate")::text AS date
          FROM "FinancialTransaction" f JOIN "LedgerTransfer" t ON t.id = f."ledgerTransferId" LEFT JOIN "FinancialAccount" a ON a.id = f."accountId"
          WHERE t.shortcode = ${transaction.transfer} AND f.id <> ${transaction.id}::uuid AND ${notDeleted("f")} LIMIT 4`,
        )
      : Promise.resolve([]),
    operatorRows(
      db,
      allocationRow,
      sql`SELECT p.shortcode AS purchase, p."orderId", fa."amountMinor"::float8 AS "amountMinor", count(*) OVER ()::int4 AS "purchaseCount"
      FROM "FinancialTransactionAllocation" fa JOIN "Purchase" p ON p.id = fa."purchaseId"
      WHERE fa."transactionId" = ${transaction.id}::uuid AND ${notDeleted("fa")} ORDER BY p.shortcode LIMIT 20`,
    ),
    transaction.date
      ? operatorRows(
          db,
          candidateRow,
          sql`SELECT p.shortcode AS purchase, p."orderId", p."statedTotalMinor"::float8 AS "statedMinor", p.date::text AS date, v.name AS vendor
          FROM "Purchase" p LEFT JOIN "Vendor" v ON v.id = p."vendorId"
          WHERE ${notDeleted("p")} AND p."statedTotalMinor" = abs(${transaction.amountMinor}::bigint)
            AND p.date BETWEEN ${transaction.date}::date - ${CANDIDATE_DAYS}::int AND ${transaction.date}::date + ${CANDIDATE_DAYS}::int
            AND NOT EXISTS (SELECT 1 FROM "FinancialTransactionAllocation" fa WHERE fa."purchaseId" = p.id AND ${notDeleted("fa")})
          ORDER BY abs(p.date - ${transaction.date}::date), p.shortcode LIMIT 5`,
        )
      : Promise.resolve([]),
  ]);
  const allocated = transaction.allocatedMinor;
  const overAllocated =
    allocated !== null &&
    Math.abs(allocated) > Math.abs(transaction.amountMinor) + 1;
  const unmapped = claims.filter((row) => row.mappedAccount === null);
  const reviewing = claims.filter(
    (row) => row.reviewState && row.reviewState !== "ready",
  );

  const allocationSummary =
    allocated === null
      ? undefined
      : `Allocated ${money(Math.abs(allocated))} of ${money(Math.abs(transaction.amountMinor))}`;
  const notes: string[] = [];
  if (overAllocated && allocationSummary) notes.push(allocationSummary);
  if (unmapped.length) notes.push("Provider account unmapped");
  if (!claims.length && transaction.status !== "expected")
    notes.push("No provider record claims it");
  if (reviewing.length)
    notes.push(`${countLabel(reviewing.length, "source record")} in review`);
  const purchaseCount = allocations[0]?.purchaseCount;
  const summary = [
    `${transaction.kind.replaceAll("_", " ")} · ${transaction.status} · ${money(transaction.amountMinor)}`,
    purchaseCount ? `settles ${countLabel(purchaseCount, "Purchase")}` : null,
    ...notes,
  ]
    .filter(Boolean)
    .join(" · ");

  const blocks: ReportBlock[] = [
    {
      kind: "records",
      key: "operator:claims",
      title: "Provider claims",
      empty: "No imported provider record claims this transaction.",
      rows: claims.map(claimRecordRow),
    },
    {
      kind: "records",
      key: "operator:account",
      title: "Account mapping",
      empty: "No account.",
      rows: [
        {
          entity: transaction.account ? "financialAccount" : null,
          id: transaction.account,
          key: "account",
          title: transaction.accountName ?? "No account",
          trailing: null,
          state: transaction.account
            ? { kind: "done", label: "Booked to" }
            : { kind: "warning", label: "Unmapped" },
        },
      ],
    },
    ...(transaction.transfer
      ? [
          {
            kind: "records" as const,
            key: "operator:transfer",
            title: "Transfer pair",
            empty: "",
            footer:
              legs.length === 0
                ? "The other leg is not imported yet."
                : undefined,
            rows: [
              {
                entity: "ledgerTransfer",
                id: transaction.transfer,
                title: "Ledger transfer",
                trailing: null,
              } satisfies ReportRecordRow,
              ...legs.map((leg): ReportRecordRow => ({
                entity: "financialTransaction",
                id: leg.shortcode,
                title: leg.account ?? leg.shortcode,
                trailing: money(leg.amountMinor),
                lines: leg.date
                  ? [{ text: leg.date, tone: "muted" }]
                  : undefined,
              })),
            ],
          },
        ]
      : []),
    {
      kind: "records",
      key: "operator:settlement",
      title: "Settles",
      empty: "Not allocated to a Purchase.",
      rows: allocations.map((row): ReportRecordRow => ({
        entity: "purchase",
        id: row.purchase,
        title: row.orderId ? `Order ${row.orderId}` : row.purchase,
        trailing: money(row.amountMinor),
      })),
      footer: allocationSummary,
    },
    ...(allocations.length === 0 && candidates.length
      ? [
          {
            kind: "records" as const,
            key: "operator:candidates",
            title: "Settlement candidates",
            empty: "No unsettled Purchase of the same total nearby.",
            rows: candidates.map((row): ReportRecordRow => ({
              entity: "purchase",
              id: row.purchase,
              title: row.vendor ?? row.orderId ?? row.purchase,
              trailing: money(row.statedMinor),
              badges: [{ label: "Same total", tone: "muted" }],
              lines: row.date ? [{ text: row.date, tone: "muted" }] : undefined,
            })),
          },
        ]
      : []),
  ];
  return {
    blocks,
    operator: {
      health: notes.length ? "warning" : "ok",
      summary,
      sentryUrl: null,
      cloudflareUrl: null,
      durationMs: null,
      runId: null,
    },
  };
}
