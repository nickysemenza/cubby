import { entitySchema } from "@cubby/schemas/entity";
import type {
  EntityReportOut,
  OperatorHealth,
  ReportBlock,
  ReportRecordRow,
} from "@cubby/schemas/entity-report";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { retailerShortlistInput } from "@cubby/schemas/retailer-capture";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { purchaseAssociatedEmailsSql } from "~/domains/email/server/repo/email-sql";
import { loadPurchaseEffectiveDeliveryStatuses } from "~/domains/shipment/server/repo/delivery-state";
import { readRetailerShortlist } from "~/domains/work/server/repo/retailer-shortlist";
import { formatCurrency } from "~/lib/number-format";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { shipment } from "~/server/db/schema";
import {
  isoText,
  operatorRows,
} from "~/server/generic/entity-report/repo/operator-baseline";

/** A posted charge this far off the Purchase's lines is a conservation failure, not rounding. */
const TOLERANCE_MINOR = 1;

const purchaseRow = z.object({
  id: z.uuid(),
  shortcode: z.string(),
  orderId: z.string().nullable(),
  date: z.string().nullable(),
  statedMinor: z.number().nullable(),
  linesMinor: z.number().nullable(),
  lineCount: z.number(),
  settledMinor: z.number().nullable(),
  importRun: z.string().nullable(),
});

const sourceRow = z.object({
  kind: z.enum(["email", "shopOrder", "run"]),
  code: z.string(),
  title: z.string().nullable(),
  accepted: z.boolean(),
  at: z.string().nullable(),
});

const settlementRow = z.object({
  transaction: z.string(),
  merchant: z.string().nullable(),
  account: z.string().nullable(),
  accountName: z.string().nullable(),
  allocatedMinor: z.number(),
  amountMinor: z.number(),
  date: z.string().nullable(),
  status: z.string().nullable(),
});

const money = (minor: number | null) =>
  minor === null ? "—" : formatCurrency(minor / 100);

/** Who speaks for a Purchase, strongest first: the accepted import source, Shop, linked mail, exports. */
const AUTHORITY: Record<z.infer<typeof sourceRow>["kind"], number> = {
  email: 1,
  shopOrder: 2,
  run: 3,
};

/**
 * `purchase.operator`: every source observing the order ranked by authority, whether its money is
 * conserved (stated total vs SUM of Expense lines vs posted settlement), and the Emails, Shop
 * orders and Shipments it converged on with Cubby's `effectiveDeliveryStatus`.
 */
export async function purchaseOperatorReport(
  db: Database,
  code: string,
): Promise<EntityReportOut> {
  const lines = expenseLineKindSchema.enum;
  const [purchase] = await operatorRows(
    db,
    purchaseRow,
    sql`SELECT p.id::text AS id, p.shortcode, p."orderId", p.date::text AS date,
      p."statedTotalMinor"::float8 AS "statedMinor",
      (SELECT sum(e."costMinor")::float8 FROM "Expense" e WHERE e."purchaseId" = p.id AND ${notDeleted("e")}) AS "linesMinor",
      (SELECT count(*)::int FROM "Expense" e WHERE e."purchaseId" = p.id AND ${notDeleted("e")} AND e."lineKind" IN (${lines.principal}, ${lines.unclassified})) AS "lineCount",
      (SELECT sum(fa."amountMinor")::float8 FROM "FinancialTransactionAllocation" fa JOIN "FinancialTransaction" f ON f.id = fa."transactionId" AND ${notDeleted("f")}
        WHERE fa."purchaseId" = p.id AND ${notDeleted("fa")}) AS "settledMinor",
      r.shortcode AS "importRun"
    FROM "Purchase" p LEFT JOIN "Run" r ON r.id = p."runId"
    WHERE p.shortcode = ${code} AND ${notDeleted("p")} LIMIT 1`,
  );
  if (!purchase)
    return {
      blocks: [
        { kind: "note", text: "This Purchase is deleted.", tone: "muted" },
      ],
    };
  const [sources, settlements, shipments, delivery] = await Promise.all([
    operatorRows(
      db,
      sourceRow,
      sql`SELECT ${entitySchema.enum.email}::text AS kind, m.shortcode AS code, NULL::text AS title, false AS accepted, ${isoText(sql`m."receivedAt"`)} AS at
        FROM (${purchaseAssociatedEmailsSql(sql`${purchase.id}::uuid`)}) m
      UNION ALL
      SELECT ${entitySchema.enum.shopOrder}::text, so.shortcode, so."displayName", false, ${isoText(sql`so."lastSyncedAt"`)}
        FROM "ShopOrder" so WHERE so."linkedPurchaseId" = ${purchase.id}::uuid AND ${notDeleted("so")}
      UNION ALL
      SELECT DISTINCT ${entitySchema.enum.run}::text, r.shortcode, r.purpose, false, ${isoText(sql`r."startedAt"`)}
        FROM "AuditLog" a JOIN "Run" r ON r.id = a."runId" AND ${notDeleted("r")}
        WHERE a."entityId" = ${purchase.id}::uuid
      LIMIT 40`,
    ),
    operatorRows(
      db,
      settlementRow,
      sql`SELECT f.shortcode AS transaction, f.merchant, a.shortcode AS account, a.name AS "accountName",
        fa."amountMinor"::float8 AS "allocatedMinor", f."amountMinor"::float8 AS "amountMinor", f."transactionDate"::text AS date, f.status
      FROM "FinancialTransactionAllocation" fa JOIN "FinancialTransaction" f ON f.id = fa."transactionId" AND ${notDeleted("f")}
      LEFT JOIN "FinancialAccount" a ON a.id = f."accountId"
      WHERE fa."purchaseId" = ${purchase.id}::uuid AND ${notDeleted("fa")} ORDER BY f."transactionDate", f.shortcode LIMIT 20`,
    ),
    repositoryQueries(db)
      .select({ shortcode: shipment.shortcode, name: shipment.name })
      .from(shipment)
      .where(
        and(
          eq(shipment.purchaseId, parseEntityId("purchase", purchase.id)),
          notDeleted(shipment),
        ),
      )
      .orderBy(shipment.shortcode)
      .limit(20),
    loadPurchaseEffectiveDeliveryStatuses(db, [purchase.id]),
  ]);
  const effective = delivery.get(purchase.id) ?? null;
  const importRun = purchase.importRun;
  const ranked = sources
    .map((source) => ({
      ...source,
      accepted: source.kind === "run" && source.code === importRun,
    }))
    .sort(
      (a, b) =>
        Number(b.accepted) - Number(a.accepted) ||
        AUTHORITY[a.kind] - AUTHORITY[b.kind] ||
        (b.at ?? "").localeCompare(a.at ?? ""),
    );

  const stated = purchase.statedMinor;
  const linesTotal = purchase.linesMinor;
  const settled = purchase.settledMinor;
  const linesOff =
    stated !== null &&
    linesTotal !== null &&
    Math.abs(stated - linesTotal) > TOLERANCE_MINOR;
  const settlementOff =
    settled !== null &&
    linesTotal !== null &&
    Math.abs(Math.abs(settled) - linesTotal) > TOLERANCE_MINOR;
  const unsettled = settled === null && (linesTotal ?? 0) > 0;

  let health: OperatorHealth = "ok";
  const notes: string[] = [];
  if (linesOff) {
    health = "warning";
    notes.push(`Lines ${money(linesTotal)} vs stated ${money(stated)}`);
  }
  if (settlementOff) {
    health = "warning";
    notes.push(
      `Settled ${money(settled === null ? null : Math.abs(settled))} vs lines ${money(linesTotal)}`,
    );
  }
  if (effective === "exception" || effective === "delayed") {
    health = "warning";
    notes.push(`Delivery ${effective}`);
  }
  const summary = [
    linesOff || settlementOff
      ? "Money not conserved"
      : unsettled
        ? "Awaiting settlement"
        : "Money conserved",
    effective ? `Delivery ${effective.replaceAll("_", " ")}` : null,
    ...notes,
  ]
    .filter(Boolean)
    .join(" · ");

  const recovery = (
    await readRetailerShortlist(
      db,
      retailerShortlistInput.parse({
        includeReceiptOnly: true,
        limit: 1,
        ordersPerRetailer: 1,
      }),
      code,
    )
  ).retailers[0]?.purchases[0];
  const blocks: ReportBlock[] = [
    ...(recovery
      ? [
          {
            kind: "note" as const,
            text: [
              recovery.evidence,
              recovery.lastAttemptAt &&
                "Last attempt " + recovery.lastAttemptAt,
            ]
              .filter(Boolean)
              .join(" · "),
            tone: "muted" as const,
          },
        ]
      : []),
    {
      kind: "stats",
      title: "Money conservation",
      figures: [
        {
          label: "Stated total",
          value: stated === null ? null : stated / 100,
          format: "money",
        },
        {
          label: "SUM(Expense)",
          value: linesTotal === null ? null : linesTotal / 100,
          format: "money",
          tone: linesOff ? "warning" : undefined,
        },
        {
          label: "Settled",
          value: settled === null ? null : Math.abs(settled) / 100,
          format: "money",
          tone: settlementOff ? "warning" : undefined,
        },
        { label: "Lines", value: purchase.lineCount, format: "count" },
      ],
    },
    {
      kind: "records",
      key: "operator:settlement",
      title: "Settlement proof",
      empty: unsettled
        ? "No posted charge is allocated to this Purchase yet."
        : "No settlement needed.",
      rows: settlements.map((row): ReportRecordRow => ({
        entity: "financialTransaction",
        id: row.transaction,
        title: row.merchant ?? row.transaction,
        trailing: money(row.allocatedMinor),
        badges: [
          ...(row.status
            ? [{ label: row.status, tone: "muted" as const }]
            : []),
          ...(Math.abs(row.allocatedMinor) !== Math.abs(row.amountMinor)
            ? [
                {
                  label: `of ${money(row.amountMinor)}`,
                  tone: "muted" as const,
                },
              ]
            : []),
        ],
        lines: [
          ...(row.account
            ? [
                {
                  text: row.accountName ?? row.account,
                  ref: { entity: "financialAccount", id: row.account },
                },
              ]
            : []),
          ...(row.date ? [{ text: row.date, tone: "muted" as const }] : []),
        ],
      })),
    },
    {
      kind: "records",
      key: "operator:sources",
      title: "Observing sources by authority",
      empty: "No source observes this Purchase.",
      rows: ranked.map((source, index): ReportRecordRow => ({
        entity: source.kind,
        id: source.code,
        title: source.title ?? source.code,
        trailing: `#${index + 1}`,
        at: source.at ?? undefined,
        badges: [
          {
            label: source.accepted
              ? "Import source"
              : source.kind === "email"
                ? "Gmail"
                : source.kind === "shopOrder"
                  ? "Shop"
                  : "Run",
            tone: source.accepted ? "positive" : "muted",
          },
        ],
      })),
    },
    {
      kind: "records",
      key: "operator:delivery",
      title: "Delivery convergence",
      empty: "No Shipment is linked.",
      rows: shipments.map((row): ReportRecordRow => ({
        entity: "shipment",
        id: row.shortcode,
        title: row.name,
        trailing: null,
      })),
      footer: effective ? `effectiveDeliveryStatus: ${effective}` : undefined,
    },
  ];
  return {
    blocks,
    operator: {
      health,
      summary,
      sentryUrl: null,
      cloudflareUrl: null,
      durationMs: null,
      runId: importRun,
    },
  };
}
