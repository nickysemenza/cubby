import {
  auditChangeSubjects,
  auditLogActionSchema,
} from "@cubby/schemas/audit";
import type { ReportBlock } from "@cubby/schemas/entity-report";
import { parseEntityRef, type RunId } from "@cubby/schemas/identifiers";
import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import { and, desc, eq, inArray, max, sql } from "drizzle-orm";

import type { RunDetailStep } from "~/contracts/run-detail.contract";
import type { Database } from "~/server/db/database";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import { auditLog } from "~/server/db/retained-tables";

const RECORD_LIMIT = 25;

/** Read existing evidence only. Composition batches labels and public codes before transport. */
export async function runResultsBlocks(
  db: Database,
  runId: RunId,
  steps: readonly Pick<
    RunDetailStep,
    "key" | "label" | "done" | "skipped" | "failed"
  >[],
): Promise<ReportBlock[]> {
  const connection = getDb(db);
  const changed = connection
    .select({
      entity: auditLog.entityKind,
      id: auditLog.entityId,
      created:
        sql<boolean>`bool_or(${auditLog.action} = ${auditLogActionSchema.enum.create})`.as(
          "created",
        ),
      edited:
        sql<boolean>`bool_or(${auditLog.action} = ${auditLogActionSchema.enum.update})`.as(
          "edited",
        ),
      deleted:
        sql<boolean>`bool_or(${auditLog.action} = ${auditLogActionSchema.enum.delete})`.as(
          "deleted",
        ),
      at: max(auditLog.createdAt).as("at"),
    })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.runId, runId),
        inArray(auditLog.entityKind, auditChangeSubjects),
      ),
    )
    .groupBy(auditLog.entityKind, auditLog.entityId)
    .as("changed");
  const rows = await connection
    .select({
      entity: changed.entity,
      id: changed.id,
      created: changed.created,
      edited: changed.edited,
      deleted: changed.deleted,
      totalRecords: sql<number>`count(*) OVER()`.mapWith(Number),
      totalCreated:
        sql<number>`count(*) FILTER (WHERE ${changed.created}) OVER()`.mapWith(
          Number,
        ),
      totalEdited:
        sql<number>`count(*) FILTER (WHERE ${changed.edited}) OVER()`.mapWith(
          Number,
        ),
      totalDeleted:
        sql<number>`count(*) FILTER (WHERE ${changed.deleted}) OVER()`.mapWith(
          Number,
        ),
    })
    .from(changed)
    .orderBy(desc(changed.at), changed.entity, changed.id)
    .limit(RECORD_LIMIT);
  const totals = rows[0] ?? {
    totalRecords: 0,
    totalCreated: 0,
    totalEdited: 0,
    totalDeleted: 0,
  };
  const figure = (
    label: string,
    value: number,
    icon: CrossPlatformIconName,
  ) => ({
    label,
    value,
    format: "count" as const,
    icon,
  });
  const blocks: ReportBlock[] = [
    {
      kind: "stats",
      title: "Changed by this Run",
      figures: [
        figure("Records", totals.totalRecords, "records"),
        figure("Created", totals.totalCreated, "created"),
        figure("Edited", totals.totalEdited, "update"),
        figure("Deleted", totals.totalDeleted, "delete"),
      ],
    },
    {
      kind: "records",
      title: "Records changed",
      totalCount: totals.totalRecords,
      empty:
        "No record changes are attributed to this Run. Published Suggestions and processed inputs appear separately.",
      rows: rows.map((row) => {
        const ref = parseEntityRef(row.entity, row.id);
        return {
          entity: ref.entity,
          id: ref.id,
          title: ref.entity,
          trailing: null,
          badges: [
            ...(row.created ? [{ label: "Created" }] : []),
            ...(row.edited ? [{ label: "Edited" }] : []),
            ...(row.deleted ? [{ label: "Deleted" }] : []),
          ],
        };
      }),
    },
  ];
  if (totals.totalRecords > 0)
    blocks.push({
      kind: "note",
      text: "Each record is counted once per action, even if changed repeatedly. A record can be both created and edited. Changes contains the full history and field differences.",
    });
  if (steps.length)
    blocks.push(
      {
        kind: "table",
        title: "Inputs processed",
        columns: ["Step", "Completed work units", "Skipped", "Failed"],
        rows: steps.map((step) => ({
          id: step.key,
          cells: [
            step.label,
            String(step.done),
            String(step.skipped),
            String(step.failed),
          ],
        })),
      },
      {
        kind: "note",
        text: "Work units can revisit a record or process it in several steps; they are not unique record counts. Steps shows the input scopes and available review links.",
      },
    );
  return blocks;
}
