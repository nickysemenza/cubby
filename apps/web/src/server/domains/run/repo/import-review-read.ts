import { suggestionStatus } from "@cubby/schemas/ai";
import type { LedgerPartyId, RunId } from "@cubby/schemas/identifiers";
import { sql, type SQLWrapper } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { z } from "zod";

import {
  decisionChannel,
  decisionKind,
} from "~/server/ai/fields/repo/provenance-keys";
import { notDeleted } from "~/server/db/helpers/predicates";
import { related } from "~/server/db/helpers/related";
import { entityIdentity } from "~/server/db/retained-tables";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { decision } from "~/server/db/tables/field-provenance";
import { purchaseReceivingPendingSql } from "~/server/domains/inventory/repo/stock-tracking";

const PENDING = sqlEnumConstant(suggestionStatus, "pending");

/** An open review is its slot's `pending` importReview Decision (`import-review-gaps.ts`). */
const pendingReview = (d: string) =>
  sql`${sql.identifier(d)}.channel = ${decisionChannel.enum.assignment} AND ${sql.identifier(d)}.kind = ${decisionKind.enum.set}
    AND ${sql.identifier(d)}.field = 'importReview' AND ${sql.identifier(d)}.value->>'status' = ${PENDING}`;

const current = sql`SELECT DISTINCT ON (d.slot)
  substr(d.slot, 20)::uuid AS id,
  d.value->'review' AS review, d.value->>'summary' AS summary,
  (d.value->>'createdAt')::timestamptz AT TIME ZONE 'UTC' AS "createdAt",
  ${PENDING}::text AS status, true AS active, false AS "autoApplied", '[]'::jsonb AS resolutions
FROM "Decision" d
WHERE ${pendingReview("d")}
ORDER BY d.slot, d.at DESC, d.id DESC`;

const history = sql`SELECT DISTINCT ON (d.slot)
  substr(d.slot, 20)::uuid AS id, d.value->'review' AS review,
  d.value->>'summary' AS summary, coalesce((d.value->>'createdAt')::timestamp, d.at) AS "createdAt",
  d.value->>'status' AS status, false AS active,
  false AS "autoApplied", coalesce(d.value->'answers', '[]'::jsonb) AS resolutions
FROM "Decision" d
WHERE d.channel = ${decisionChannel.enum.assignment} AND d.kind = ${decisionKind.enum.set} AND d.field = 'importReview'
  AND d.value->>'status' IS DISTINCT FROM ${PENDING}
  AND (d.value->>'retainsPendingReview' IS DISTINCT FROM 'true' OR NOT EXISTS (
    SELECT FROM "Decision" p WHERE p.slot = d.slot AND ${pendingReview("p")}
  ))
ORDER BY d.slot, d.at DESC, (d.value->>'legacyOrdinal')::int DESC NULLS LAST, d.id DESC`;

const withinReviewDeadline = (expiresAt: SQLWrapper) =>
  sql`(${expiresAt} IS NULL OR ${expiresAt} > now() AT TIME ZONE 'UTC')`;

/** Work reads its current gaps directly. The Run detail and explicit review
 * commands can also read members' decisions on those records. */
export function importReviewRows(name: string, withHistory = false) {
  const original = sql`source.review`;
  const entityKind = sql<string>`${original}->>'entityKind'`;
  const entityId = sql<string>`coalesce(target."mergedIntoId", (${original}->>'entityId')::uuid)`;
  const kind = sql<string>`${original}->>'kind'`;
  const expiresAt = sql<Date | null>`(${original}->>'expiresAt')::timestamptz AT TIME ZONE 'UTC'`;
  const recordedActive = sql`source.active AND (${notDeleted("target")} OR target."mergedIntoId" IS NOT NULL)`;
  const livePurchase = related(
    entityIdentity,
    (target) =>
      sql`${target.id} = ${entityId} AND ${target.kind} = ${"purchase"}`,
  ).exists();
  const purchaseArrival = sql`${entityKind} = ${"purchase"} AND ${livePurchase}`;
  const arrivalPending = sql`CASE WHEN ${kind} = ${"arrived"}
    THEN ${purchaseArrival} AND ${purchaseReceivingPendingSql(entityId)}
    ELSE true END`;
  const fix = sql`${original}->'proposedFix'`;
  const renderedFix = withHistory
    ? sql`CASE WHEN retained.id IS NULL OR ${fix}?'proposedExtraction' THEN ${fix}
    ELSE ${fix} || jsonb_build_object('proposedExtraction', retained.extraction) END`
    : fix;
  const contents = withHistory
    ? sql`(${current}) UNION ALL (${history})`
    : current;
  const query = new QueryBuilder()
    .select({
      id: sql<string>`source.id`.as("id"),
      runId: sql<RunId | null>`(${original}->>'runId')::uuid`.as("runId"),
      ledgerPartyId:
        sql<LedgerPartyId>`(${original}->>'ledgerPartyId')::uuid`.as(
          "ledgerPartyId",
        ),
      entityKind: entityKind.as("entityKind"),
      entityId: entityId.as("entityId"),
      kind: kind.as("kind"),
      summary: sql<string>`source.summary`.as("summary"),
      proposedFix: sql<unknown>`nullif(${renderedFix},'null'::jsonb)`.as(
        "proposedFix",
      ),
      probability: sql<number | null>`(${original}->>'probability')::float8`.as(
        "probability",
      ),
      expiresAt: expiresAt.mapWith(decision.at).as("expiresAt"),
      evidenceFingerprint: sql<string>`${original}->>'evidenceFingerprint'`.as(
        "evidenceFingerprint",
      ),
      status: sql<string>`source.status`.as("status"),
      active: sql<boolean>`${recordedActive} AND ${arrivalPending}
        AND (${kind} IS DISTINCT FROM ${"arrived"} OR ${withinReviewDeadline(expiresAt)})`.as(
        "active",
      ),
      // Explicit receiving can record a receipt on an attestation that the live read already clears.
      arrivalSatisfied:
        sql<boolean>`${recordedActive} AND ${purchaseArrival} AND NOT (${arrivalPending})`.as(
          "arrivalSatisfied",
        ),
      autoApplied: sql<boolean>`source."autoApplied"`.as("autoApplied"),
      resolutions: sql<unknown>`source.resolutions`.as("resolutions"),
      createdAt: sql<Date>`source."createdAt"`
        .mapWith({
          mapFromDriverValue: (value) => decision.at.mapFromDriverValue(value),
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
  sql`(${row.active} AND ${withinReviewDeadline(row.expiresAt)})`;

export const findingHasExpired = (expiresAt: Date | string | null): boolean =>
  expiresAt !== null && new Date(expiresAt).getTime() <= Date.now();

export const openRunImportReviews = (runId: ReturnType<typeof sql>) => sql`(
  (${runId}) IN (SELECT ${importReviewGap.runId} FROM ${importReviewGap}
    WHERE ${importReviewGap.runId} IS NOT NULL AND ${openImportReviewSql(importReviewGap)})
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
