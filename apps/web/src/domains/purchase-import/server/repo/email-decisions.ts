import {
  emailDecisionsInput,
  emailDecisionsOut,
  emailEvidenceKind,
  emailEvidenceJudgments,
} from "@cubby/schemas/email-decision-review";
import { feedbackAuthority, feedbackVerdict } from "@cubby/schemas/suggestion";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { resolveShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";

const ref = (entity: string, id: SQL) =>
  sql`jsonb_build_object('entity', ${entity}::text, 'id', (${id})::text)`;

const liveMailOf = (original: SQL) =>
  sql`(SELECT mail.id FROM "Email" mail WHERE mail."orderMailId" = ${original} AND ${notDeleted("mail")} LIMIT 1)`;

/** The Emails and Purchases an automation read names; null names no record scope. */
type MailDecisionScope = {
  emailIds: readonly string[];
  purchaseIds: readonly string[];
} | null;

const anyOf = (column: SQL, ids: readonly string[]) =>
  ids.length
    ? sql`${column} = ANY(${textArrayParam(ids)}::uuid[])`
    : sql`false`;

/**
 * Materialize all member reviews once per query instead of probing `"Decision"`
 * in a correlated lateral per observation/outcome row (~280k rows).
 */
const memberReviewsCtes = sql`
  member_reviews AS MATERIALIZED (
    SELECT
      d.id,
      d.at AS "createdAt",
      CASE
        WHEN d.value->>'subjectId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN (d.value->>'subjectId')::uuid
      END AS "subjectId",
      d.value->>'operationId' AS "operationId",
      d.value->>'verdict' AS verdict,
      d.value->'metadata'->>'kind' AS "metaKind"
    FROM "Decision" d
    WHERE d.channel = ${"assignment"}
      AND d.field LIKE 'review:%'
      AND d.kind = ${"set"}
      AND jsonb_typeof(d.value) = 'object'
      AND d.value->>'authority' = ${feedbackAuthority.enum.member}
  ),
  resolved_subjects AS MATERIALIZED (
    SELECT DISTINCT "subjectId"
    FROM member_reviews
    WHERE "operationId" = ${"resolution"}
      AND "subjectId" IS NOT NULL
  ),
  latest_grade AS MATERIALIZED (
    SELECT DISTINCT ON ("subjectId")
      "subjectId", id, verdict, "createdAt"
    FROM member_reviews
    WHERE "subjectId" IS NOT NULL
      AND "operationId" <> ${"decision"}
      AND "metaKind" IS DISTINCT FROM ${"assessment_application"}
    ORDER BY "subjectId", "createdAt" DESC, id DESC
  )`;

const reviewJoin = (subject: SQL) =>
  sql`LEFT JOIN latest_grade latest ON latest."subjectId" = ${subject}`;

const linkPurchaseIdSql = sql`coalesce(history_target."mergedIntoId", history_target.id, split_part(d.field, ':', 2)::uuid)`;

const linkBaseFrom = sql`
  FROM "Decision" d
  LEFT JOIN "Entity" history_target
    ON history_target.id = CASE WHEN d.field LIKE 'link:%' THEN split_part(d.field, ':', 2)::uuid END
  LEFT JOIN "Email" owner
    ON owner.id = CASE WHEN d.subject LIKE 'email:%' THEN substring(d.subject from 7)::uuid END
    AND ${notDeleted("owner")}`;

const linkBaseWhere = (scope: MailDecisionScope) => sql`
  WHERE d.channel = ${"assignment"}
    AND d.kind = ${"set"}
    AND d.field LIKE 'link:%'
    AND (d.subject LIKE 'email:%' OR d.subject LIKE 'mailOriginal:%')
    AND coalesce(
      d.value->>${"authority"},
      CASE WHEN d."actorKind" = ${"member"}
        THEN ${feedbackAuthority.enum.member}
        ELSE ${feedbackAuthority.enum.automatic}
      END
    ) = ${feedbackAuthority.enum.automatic}
    ${
      scope
        ? sql`AND (${anyOf(linkPurchaseIdSql, scope.purchaseIds)}
            OR ${anyOf(sql`owner.id`, scope.emailIds)}
            OR (owner.id IS NULL AND ${anyOf(liveMailOf(sql`(d.value->>'originalId')::uuid`), scope.emailIds)}))`
        : sql``
    }`;

const outcomeLinkedPredicate = (target: SQL) => sql`
  "EmailPurchaseLink" link
  WHERE link."emailId" = ${target}
    AND link."ownerEligible" = true
    AND link.kind IN (${"accepted"}, ${"linked"})`;

const outcomeBaseWhere = (scope: MailDecisionScope) => {
  const target = sql`op."targetEntityId"`;
  return sql`
    WHERE op.kind = ${"target_outcome"}
      AND op."hasMailOutcome" = true
      AND op."targetEntityId" IS NOT NULL
      ${
        scope
          ? sql`AND (${anyOf(target, scope.emailIds)}
              OR (${scope.purchaseIds.length > 0} AND EXISTS (SELECT 1 FROM ${outcomeLinkedPredicate(target)}
                AND ${anyOf(sql`link."purchaseId"`, scope.purchaseIds)})))`
          : sql``
      }`;
};

function relevanceCountBranch(scope: MailDecisionScope, reviewFilter: SQL) {
  return sql`
    SELECT count(*)::int AS cnt
    FROM "EmailClassificationObservation" o
    ${reviewJoin(sql`o.id`)}
    WHERE o.application IN (${"applied"}, ${"unverified"})
      AND NOT EXISTS (SELECT 1 FROM resolved_subjects rs WHERE rs."subjectId" = o.id)
      ${scope ? sql`AND ${anyOf(sql`o."emailId"`, scope.emailIds)}` : sql``}
      ${reviewFilter}`;
}

function linkCountBranch(scope: MailDecisionScope, reviewFilter: SQL) {
  return sql`
    SELECT count(*)::int AS cnt
    ${linkBaseFrom}
    ${reviewJoin(sql`d.id`)}
    ${linkBaseWhere(scope)}
    ${reviewFilter}`;
}

function outcomeCountBranch(scope: MailDecisionScope, reviewFilter: SQL) {
  const handle = sql`(op.result #>> '{mailOutcome,id}')::uuid`;
  return sql`
    SELECT count(*)::int AS cnt
    FROM "RunOperation" op
    ${reviewJoin(handle)}
    ${outcomeBaseWhere(scope)}
    ${reviewFilter}`;
}

/**
 * Lightweight top-N key selector per branch: avoids building JSONB judgments,
 * refs, and `EmailPurchaseLink` aggregations for rows outside the requested page.
 */
function relevanceKeyBranch(
  scope: MailDecisionScope,
  reviewFilter: SQL,
  branchLimit: number,
) {
  return sql`(
    SELECT
      o.id,
      o.id AS "rowId",
      ${"email_relevance"}::text AS kind,
      o."createdAt",
      latest.verdict,
      latest."createdAt" AS "reviewedAt"
    FROM "EmailClassificationObservation" o
    ${reviewJoin(sql`o.id`)}
    WHERE o.application IN (${"applied"}, ${"unverified"})
      AND NOT EXISTS (SELECT 1 FROM resolved_subjects rs WHERE rs."subjectId" = o.id)
      ${scope ? sql`AND ${anyOf(sql`o."emailId"`, scope.emailIds)}` : sql``}
      ${reviewFilter}
    ORDER BY o."createdAt" DESC NULLS LAST, o.id DESC NULLS LAST
    LIMIT ${branchLimit}
  )`;
}

function linkKeyBranch(
  scope: MailDecisionScope,
  reviewFilter: SQL,
  branchLimit: number,
) {
  return sql`(
    SELECT
      d.id,
      d.id AS "rowId",
      ${"email_link"}::text AS kind,
      d.at AS "createdAt",
      latest.verdict,
      latest."createdAt" AS "reviewedAt"
    ${linkBaseFrom}
    ${reviewJoin(sql`d.id`)}
    ${linkBaseWhere(scope)}
    ${reviewFilter}
    ORDER BY d.at DESC, d.id DESC
    LIMIT ${branchLimit}
  )`;
}

function outcomeKeyBranch(
  scope: MailDecisionScope,
  reviewFilter: SQL,
  branchLimit: number,
) {
  const handle = sql`(op.result #>> '{mailOutcome,id}')::uuid`;
  const createdAt = sql`((op.result #>> '{mailOutcome,createdAt}')::timestamptz AT TIME ZONE 'UTC')`;
  return sql`(
    SELECT
      ${handle} AS id,
      op.id AS "rowId",
      ${"mail_import_outcome"}::text AS kind,
      ${createdAt} AS "createdAt",
      latest.verdict,
      latest."createdAt" AS "reviewedAt"
    FROM "RunOperation" op
    ${reviewJoin(handle)}
    ${outcomeBaseWhere(scope)}
    ${reviewFilter}
    ORDER BY ${createdAt} DESC, ${handle} DESC
    LIMIT ${branchLimit}
  )`;
}

/** Page immutable Email evidence for grading without projecting a Suggestion. */
export async function listEmailDecisions(
  db: Database,
  raw: z.input<typeof emailDecisionsInput>,
) {
  const input = emailDecisionsInput.parse(raw);
  const records = input.recordIds
    ? [...(await resolveShortcodes(db, input.recordIds)).values()]
    : null;
  const idsOf = (entity: string) =>
    (records ?? [])
      .filter((record) => record.entity === entity)
      .map((record) => record.id);
  const scope: MailDecisionScope = records
    ? { emailIds: idsOf("email"), purchaseIds: idsOf("purchase") }
    : null;
  const reviewFilter =
    input.reviewStatus === "wrong"
      ? sql`AND latest.verdict = ${feedbackVerdict.enum.wrong}`
      : input.reviewStatus === "unreviewed"
        ? sql`AND latest.id IS NULL`
        : input.reviewStatus === "reviewed"
          ? sql`AND latest.id IS NOT NULL`
          : sql``;
  const enabledKinds = input.kind ? [input.kind] : emailEvidenceKind.options;
  const branchLimit = input.offset + input.limit;

  const countBuilders = {
    email_relevance: relevanceCountBranch,
    email_link: linkCountBranch,
    mail_import_outcome: outcomeCountBranch,
  };
  const keyBuilders = {
    email_relevance: relevanceKeyBranch,
    email_link: linkKeyBranch,
    mail_import_outcome: outcomeKeyBranch,
  };

  const countBranches = enabledKinds.map((kind) =>
    countBuilders[kind](scope, reviewFilter),
  );
  const keyBranches = enabledKinds.map((kind) =>
    keyBuilders[kind](scope, reviewFilter, branchLimit),
  );

  const client = repositoryQueries(db);
  const [total, rows] = await Promise.all([
    client.execute<{ count: number }>(sql`
      WITH ${memberReviewsCtes}
      SELECT COALESCE(SUM(cnt), 0)::int AS count
      FROM (${sql.join(countBranches, sql` UNION ALL `)}) counts
    `),
    client.execute<{
      id: string;
      records: unknown;
      kind: string;
      judgment: unknown;
      checksum: string | null;
      fingerprint: string | null;
      createdAt: string | Date;
      reviewedAt: string | Date | null;
      verdict: unknown;
      applicationVerified: boolean;
    }>(
      sql`
        WITH ${memberReviewsCtes},
        page_keys AS (
          SELECT id, "rowId", kind, "createdAt", verdict, "reviewedAt"
          FROM (${sql.join(keyBranches, sql` UNION ALL `)}) combined
          ORDER BY "createdAt" DESC, id DESC
          LIMIT ${input.limit} OFFSET ${input.offset}
        ),
        hydrated AS (
          SELECT
            pk.id,
            pk.kind,
            CASE pk.kind
              WHEN ${"email_relevance"} THEN jsonb_build_object('classification', o.classification, 'stage', o.stage)
              WHEN ${"email_link"} THEN jsonb_build_object(${emailEvidenceJudgments.email_link.keyof().enum.decision}::text, d.value->>${"decision"})
              ELSE op.result #> '{mailOutcome,judgment}'
            END AS judgment,
            pk."createdAt",
            CASE pk.kind
              WHEN ${"email_relevance"} THEN o.checksum
              WHEN ${"email_link"} THEN d.value->>'evidenceChecksum'
              ELSE op.result #>> '{mailOutcome,fingerprint}'
            END AS fingerprint,
            CASE pk.kind
              WHEN ${"email_relevance"} THEN o.checksum
              WHEN ${"email_link"} THEN d.value->>'evidenceChecksum'
              ELSE op.result #>> '{mailOutcome,checksum}'
            END AS checksum,
            CASE pk.kind
              WHEN ${"email_relevance"} THEN (o.application = ${"applied"})
              ELSE true
            END AS "applicationVerified",
            pk.verdict,
            pk."reviewedAt",
            CASE pk.kind
              WHEN ${"email_relevance"} THEN jsonb_build_array(${ref("email", sql`o."emailId"`)})
              WHEN ${"email_link"} THEN jsonb_build_array(
                ${ref("email", sql`COALESCE(owner.id, ${liveMailOf(sql`(d.value->>'originalId')::uuid`)})`)},
                ${ref("purchase", linkPurchaseIdSql)}
              )
              ELSE jsonb_build_array(${ref("email", sql`op."targetEntityId"`)})
                || COALESCE((
                  SELECT jsonb_agg(DISTINCT ${ref("purchase", sql`link."purchaseId"`)})
                  FROM ${outcomeLinkedPredicate(sql`op."targetEntityId"`)}
                ), '[]'::jsonb)
            END AS refs
          FROM page_keys pk
          LEFT JOIN "EmailClassificationObservation" o
            ON pk.kind = ${"email_relevance"} AND o.id = pk."rowId"
          LEFT JOIN "Decision" d
            ON pk.kind = ${"email_link"} AND d.id = pk."rowId"
          LEFT JOIN "Entity" history_target
            ON pk.kind = ${"email_link"} AND history_target.id = CASE WHEN d.field LIKE 'link:%' THEN split_part(d.field, ':', 2)::uuid END
          LEFT JOIN "Email" owner
            ON pk.kind = ${"email_link"} AND owner.id = CASE WHEN d.subject LIKE 'email:%' THEN substring(d.subject from 7)::uuid END AND ${notDeleted("owner")}
          LEFT JOIN "RunOperation" op
            ON pk.kind = ${"mail_import_outcome"} AND op.id = pk."rowId"
        )
        SELECT
          h.id,
          h.kind,
          h.judgment,
          h."createdAt",
          h.fingerprint,
          h.checksum,
          h."applicationVerified",
          h.verdict,
          h."reviewedAt",
          ARRAY(
            SELECT jsonb_build_object('entity', e.kind, 'id', e.shortcode)
            FROM jsonb_array_elements(h.refs) WITH ORDINALITY ref(value, position)
            JOIN "Entity" e ON e.kind = ref.value->>'entity' AND e.id = (ref.value->>'id')::uuid
            WHERE e.shortcode IS NOT NULL ORDER BY ref.position
          ) AS records
        FROM hydrated h
        ORDER BY h."createdAt" DESC, h.id DESC
      `,
      "objects",
    ),
  ]);
  const items = rows.map((row) => ({
    ...row,
    createdAt: new Date(row.createdAt).toISOString(),
    reviewedAt: row.reviewedAt ? new Date(row.reviewedAt).toISOString() : null,
  }));
  const totalCount = total.rows[0]?.count ?? 0;
  return emailDecisionsOut.parse({
    items,
    totalCount,
    nextOffset:
      input.offset + items.length < totalCount
        ? input.offset + items.length
        : null,
  });
}
