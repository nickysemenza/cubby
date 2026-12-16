import type {
  EntityReportOut,
  OperatorHealth,
  ReportBlock,
  ReportRecordRow,
} from "@cubby/schemas/entity-report";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";

import {
  claimColumns,
  claimJoins,
  claimRecordRow,
  claimSchema,
} from "~/domains/financial-transaction/server/repo/report-financial-transaction-operator";
import { formatCurrency } from "~/lib/number-format";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialTransaction,
  sourceTransactionRecord,
  transactionImport,
} from "~/server/db/schema";
import { operatorRows } from "~/server/generic/entity-report/repo/operator-baseline";

const recordRow = claimSchema.extend({
  id: z.uuid(),
  identityScope: z.string().nullable(),
  providerIdentity: z.string().nullable(),
  dispositionReason: z.string().nullable(),
  amountMinor: z.number().nullable(),
  statementDate: z.string().nullable(),
  accepted: z.string().nullable(),
  superseded: z.boolean(),
  withdrawn: z.boolean(),
  retired: z.boolean(),
});

/**
 * `sourceTransactionRecord.operator`: the provider claim's identity, how its account descriptor
 * mapped to a Financial Account, the transaction it was accepted as, and other records claiming
 * the same provider identity.
 */
export async function sourceTransactionRecordOperatorReport(
  db: Database,
  code: string,
): Promise<EntityReportOut> {
  const [record] = await operatorRows(
    db,
    recordRow,
    sql`SELECT r.id::text AS id, ${claimColumns}, r."identityScope", r."providerIdentity", r."dispositionReason",
      r."amountMinor"::float8 AS "amountMinor", r."statementDate"::text AS "statementDate", f.shortcode AS accepted,
      r."supersededByEventId" IS NOT NULL AS superseded, r."withdrawnAt" IS NOT NULL AS withdrawn, r."retiredAt" IS NOT NULL AS retired
    FROM "SourceTransactionRecord" r ${claimJoins} LEFT JOIN "FinancialTransaction" f ON f.id = r."acceptedTransactionId"
    WHERE r.shortcode = ${code} AND ${notDeleted("r")} LIMIT 1`,
  );
  if (!record)
    return {
      blocks: [
        { kind: "note", text: "This source record is deleted.", tone: "muted" },
      ],
    };
  const siblings = record.providerIdentity
    ? await repositoryQueries(db)
        .select({
          shortcode: sourceTransactionRecord.shortcode,
          batch: transactionImport.shortcode,
          accepted: financialTransaction.shortcode,
        })
        .from(sourceTransactionRecord)
        .leftJoin(
          transactionImport,
          eq(transactionImport.id, sourceTransactionRecord.batchId),
        )
        .leftJoin(
          financialTransaction,
          eq(
            financialTransaction.id,
            sourceTransactionRecord.acceptedTransactionId,
          ),
        )
        .where(
          and(
            eq(
              sourceTransactionRecord.providerIdentity,
              record.providerIdentity,
            ),
            eq(sourceTransactionRecord.source, record.source),
            ne(
              sourceTransactionRecord.id,
              parseEntityId("sourceTransactionRecord", record.id),
            ),
            notDeleted(sourceTransactionRecord),
          ),
        )
        .orderBy(desc(sourceTransactionRecord.createdAt))
        .limit(10)
    : [];
  let health: OperatorHealth = "ok";
  const notes: string[] = [];
  if (record.reviewState && record.reviewState !== "ready") {
    health = "warning";
    notes.push(record.reviewState.replaceAll("_", " "));
  }
  if (!record.mappedAccount && !record.withdrawn && !record.retired) {
    health = "warning";
    notes.push("Account unmapped");
  }
  if (
    !record.accepted &&
    record.disposition === "open" &&
    !record.withdrawn &&
    !record.superseded
  ) {
    if (health === "ok") health = "warning";
    notes.push("Not accepted as a transaction");
  }
  const state = record.withdrawn
    ? "Withdrawn"
    : record.superseded
      ? "Superseded"
      : record.retired
        ? "Retired"
        : record.accepted
          ? `Accepted as ${record.accepted}`
          : record.disposition === "ignored"
            ? "Ignored"
            : "Open";
  const blocks: ReportBlock[] = [
    {
      kind: "records",
      key: "operator:claim",
      title: "Provider claim",
      empty: "No claim.",
      rows: [
        claimRecordRow(record),
        {
          entity: null,
          id: null,
          key: "identity",
          title: `Identity ${record.identityKind ?? "unknown"}${record.identityScope ? ` · ${record.identityScope}` : ""}`,
          trailing:
            record.amountMinor === null
              ? null
              : formatCurrency(record.amountMinor / 100),
          lines: [
            ...(record.providerIdentity
              ? [{ text: record.providerIdentity, tone: "muted" as const }]
              : []),
            ...(record.statementDate
              ? [
                  {
                    text: `Statement ${record.statementDate}`,
                    tone: "muted" as const,
                  },
                ]
              : []),
            ...(record.dispositionReason
              ? [{ text: record.dispositionReason, tone: "muted" as const }]
              : []),
          ],
        },
        {
          entity: record.accepted ? "financialTransaction" : null,
          id: record.accepted,
          key: "accepted",
          title: state,
          trailing: null,
          state: record.accepted
            ? { kind: "done", label: "Accepted" }
            : record.withdrawn ||
                record.superseded ||
                record.retired ||
                record.disposition === "ignored"
              ? { kind: "skipped", label: state }
              : { kind: "warning", label: "Open" },
        },
      ],
    },
    {
      kind: "records",
      key: "operator:siblings",
      title: "Same provider identity",
      empty: "No other record claims this provider identity.",
      rows: siblings.map((row): ReportRecordRow => ({
        entity: "sourceTransactionRecord",
        id: row.shortcode,
        title: row.shortcode,
        trailing: row.accepted,
        lines: row.batch
          ? [
              {
                text: row.batch,
                ref: { entity: "transactionImport", id: row.batch },
                tone: "muted",
              },
            ]
          : undefined,
      })),
    },
  ];
  return {
    blocks,
    operator: {
      health,
      summary: [state, ...notes].join(" · "),
      sentryUrl: null,
      cloudflareUrl: null,
      durationMs: null,
      runId: null,
    },
  };
}
