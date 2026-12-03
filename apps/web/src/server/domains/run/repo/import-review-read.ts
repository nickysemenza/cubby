import { suggestionStatus } from "@cubby/schemas/ai";
import type { LedgerPartyId, RunId } from "@cubby/schemas/identifiers";
import { decisionChannel, decisionKind } from "@cubby/schemas/kernel/stage";
import { sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { z } from "zod";

import { notDeleted } from "~/server/db/helpers/predicates";
import { scopeState } from "~/server/db/kernel-schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";

const current = sql`SELECT
  substr(s."scopeKey", 20)::uuid AS id,
  s.gaps->0->'review' AS review, s.gaps->0->>'input' AS summary,
  (s.gaps->0->>'since')::timestamptz AT TIME ZONE 'UTC' AS "createdAt",
  ${sqlEnumConstant(suggestionStatus, "pending")}::text AS status, true AS active, false AS "autoApplied", '[]'::jsonb AS resolutions
FROM "ScopeState" s
WHERE s."scopeKind" = 'importReview' AND s."mergedIntoKey" IS NULL
  AND s.gaps <> '[]'::jsonb`;

const history = sql`SELECT DISTINCT ON (d.slot)
  substr(d.slot, 20)::uuid AS id, d.value->'review' AS review,
  d.value->>'summary' AS summary, coalesce((d.value->>'createdAt')::timestamp, d.at) AS "createdAt",
  d.value->>'status' AS status, false AS active,
  false AS "autoApplied", coalesce(d.value->'answers', '[]'::jsonb) AS resolutions
FROM "Decision" d
WHERE d.channel = ${sqlEnumConstant(decisionChannel, "assignment")} AND d.kind = ${sqlEnumConstant(decisionKind, "set")} AND d.field = 'importReview'
ORDER BY d.slot, d.at DESC, (d.value->>'legacyOrdinal')::int DESC NULLS LAST, d.id DESC`;

/** Work reads its current gaps directly. The Run detail and explicit review
 * commands can also read members' decisions on those records. */
export function importReviewRows(name: string, withHistory = false) {
  const original = sql`source.review`;
  const fix = sql`${original}->'proposedFix'`;
  const renderedFix = withHistory
    ? sql`CASE WHEN retained.id IS NULL OR ${fix}?'proposedExtraction' THEN ${fix}
    ELSE ${fix} || jsonb_build_object('proposedExtraction', retained.extraction) END`
    : fix;
  const contents = withHistory
    ? sql`${current} UNION ALL (${history})`
    : current;
  const query = new QueryBuilder()
    .select({
      id: sql<string>`source.id`.as("id"),
      runId: sql<RunId | null>`(${original}->>'runId')::uuid`.as("runId"),
      ledgerPartyId:
        sql<LedgerPartyId>`(${original}->>'ledgerPartyId')::uuid`.as(
          "ledgerPartyId",
        ),
      entityKind: sql<string>`${original}->>'entityKind'`.as("entityKind"),
      entityId:
        sql<string>`coalesce(target."mergedIntoId", (${original}->>'entityId')::uuid)`.as(
          "entityId",
        ),
      kind: sql<string>`${original}->>'kind'`.as("kind"),
      summary: sql<string>`source.summary`.as("summary"),
      proposedFix: sql<unknown>`nullif(${renderedFix},'null'::jsonb)`.as(
        "proposedFix",
      ),
      probability: sql<number | null>`(${original}->>'probability')::float8`.as(
        "probability",
      ),
      expiresAt:
        sql<Date | null>`(${original}->>'expiresAt')::timestamptz AT TIME ZONE 'UTC'`
          .mapWith(scopeState.reconciledAt)
          .as("expiresAt"),
      evidenceFingerprint: sql<string>`${original}->>'evidenceFingerprint'`.as(
        "evidenceFingerprint",
      ),
      status: sql<string>`source.status`.as("status"),
      active:
        sql<boolean>`source.active AND (${notDeleted("target")} OR target."mergedIntoId" IS NOT NULL)`.as(
          "active",
        ),
      autoApplied: sql<boolean>`source."autoApplied"`.as("autoApplied"),
      resolutions: sql<unknown>`source.resolutions`.as("resolutions"),
      createdAt: sql<Date>`source."createdAt"`
        .mapWith({
          mapFromDriverValue: (value) =>
            scopeState.reconciledAt.mapFromDriverValue(value),
        })
        .as("createdAt"),
    })
    .from(sql`(${contents}) source`)
    .leftJoin(
      sql`"Entity" target`,
      sql`target.id=(${original}->>'entityId')::uuid AND target.kind=${original}->>'entityKind'`,
    );
  if (withHistory)
    query.leftJoin(
      sql`"SourceOrderObservation" retained`,
      sql`
      retained.id = CASE WHEN pg_input_is_valid(${fix}->>'observationId',${"uuid"})
        THEN (${fix}->>'observationId')::uuid END AND retained.checksum=${fix}#>>'{source,checksum}'`,
    );
  return query.as(name);
}

export const importReviewGap = importReviewRows("ImportReviewGap");
export const importReviewHistory = importReviewRows(
  "ImportReviewHistory",
  true,
);

/** A gap has a live subject and its exclusive evidence deadline has not passed. */
export const openImportReviewSql = (row: typeof importReviewGap) =>
  sql`(${row.active} AND (${row.expiresAt} IS NULL OR ${row.expiresAt} > now() AT TIME ZONE 'UTC'))`;

export const findingHasExpired = (expiresAt: Date | string | null): boolean =>
  expiresAt !== null && new Date(expiresAt).getTime() <= Date.now();

export const openRunImportReviews = (runId: ReturnType<typeof sql>) => sql`(
  (${runId})::text IN (SELECT s.gaps->0->'review'->>'runId' FROM "ScopeState" s
  WHERE s."scopeKind"='importReview' AND s."mergedIntoKey" IS NULL AND s.gaps <> '[]'::jsonb
    AND (s.gaps->0->>'until' IS NULL OR (s.gaps->0->>'until')::timestamptz > now())
    AND s.gaps->0->'review'->>'runId' IS NOT NULL)
)`;

/** The status reads show: retired and rejected findings read dismissed. */
export const importReviewStatus = z.enum(["open", "applied", "dismissed"]);

/** `open` while pending and current. */
export const presentedReviewStatus = (row: typeof importReviewGap) =>
  sql<
    z.infer<typeof importReviewStatus>
  >`CASE WHEN ${row.status} = ${"pending"} AND ${row.active} THEN ${importReviewStatus.enum.open} WHEN ${row.status} = ${"applied"} THEN ${importReviewStatus.enum.applied} ELSE ${importReviewStatus.enum.dismissed} END`;

/** The finding as reads show it, with `status` in its presented vocabulary. */
export const importReviewColumns = {
  id: importReviewHistory.id,
  runId: importReviewHistory.runId,
  ledgerPartyId: importReviewHistory.ledgerPartyId,
  entityKind: importReviewHistory.entityKind,
  entityId: importReviewHistory.entityId,
  kind: importReviewHistory.kind,
  summary: importReviewHistory.summary,
  proposedFix: importReviewHistory.proposedFix,
  probability: importReviewHistory.probability,
  expiresAt: importReviewHistory.expiresAt,
  status: presentedReviewStatus(importReviewHistory),
  autoApplied: importReviewHistory.autoApplied,
  createdAt: importReviewHistory.createdAt,
};
