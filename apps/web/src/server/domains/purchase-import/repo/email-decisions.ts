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
import {
  emailLinkDecisionHistorySql,
  emailLinkDecisionsSql,
  emailReviewsForFieldSql,
  emailReviewsForSubjectSql,
} from "~/server/domains/email/repo/email-decision-sql";
import { resolveShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";

const ref = (entity: string, id: SQL) =>
  sql`jsonb_build_object('entity', ${entity}::text, 'id', (${id})::text)`;

/** The latest member grade of a handle, excluding its decision and receipts. */
const latestReview = (subject: SQL) => sql`LEFT JOIN LATERAL (
    SELECT r.id, r.verdict, r."createdAt" FROM ${emailReviewsForSubjectSql(subject)} r
    WHERE r."subjectId" = ${subject} AND r.authority = ${feedbackAuthority.enum.member}
      AND r."operationId" <> ${"decision"}
      AND r.metadata->>${"kind"} IS DISTINCT FROM ${"assessment_application"}
    ORDER BY r."createdAt" DESC, r.id DESC LIMIT 1) latest ON true`;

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

/** A prediction routing used, or one from before that was recorded. */
function relevanceBranch(scope: MailDecisionScope, reviewFilter: SQL) {
  const handle = sql`o.id`;
  return sql`
    SELECT o.id, ${"email_relevance"}::text AS kind,
      jsonb_build_object('classification', o.classification, 'stage', o.stage) AS judgment,
      o."createdAt", o.checksum AS fingerprint, o.checksum,
      (o.application = ${"applied"}) AS "applicationVerified",
      latest.verdict, latest."createdAt" AS "reviewedAt",
      jsonb_build_array(${ref("email", sql`o."emailId"`)}) AS refs
    FROM "EmailClassificationObservation" o
    ${latestReview(handle)}
    WHERE o.application IN (${"applied"}, ${"unverified"})
      AND NOT EXISTS (SELECT 1 FROM ${emailReviewsForFieldSql(sql`'review:' || o.id::text || ':resolution'`)} resolved
        WHERE resolved."subjectId" = o.id AND resolved."operationId" = ${"resolution"}
          AND resolved.authority = ${feedbackAuthority.enum.member})
      ${scope ? sql`AND ${anyOf(sql`o."emailId"`, scope.emailIds)}` : sql``}
      ${reviewFilter}`;
}

function linkBranch(scope: MailDecisionScope, reviewFilter: SQL) {
  const mail = sql`COALESCE(d."emailId", ${liveMailOf(sql`d."originalId"`)})`;
  return sql`
    SELECT d.id, ${"email_link"}::text AS kind,
      jsonb_build_object(${emailEvidenceJudgments.email_link.keyof().enum.decision}::text, d.decision) AS judgment,
      d."createdAt", d."evidenceChecksum" AS fingerprint, d."evidenceChecksum" AS checksum,
      true AS "applicationVerified",
      latest.verdict, latest."createdAt" AS "reviewedAt",
      jsonb_build_array(${ref("email", mail)}, ${ref("purchase", sql`d."purchaseId"`)}) AS refs
    FROM ${emailLinkDecisionHistorySql} d
    ${latestReview(sql`d.id`)}
    WHERE d.authority = ${feedbackAuthority.enum.automatic}
      ${
        scope
          ? sql`AND (${anyOf(sql`d."purchaseId"`, scope.purchaseIds)}
              OR ${anyOf(sql`d."emailId"`, scope.emailIds)}
              OR (d."emailId" IS NULL AND ${anyOf(liveMailOf(sql`d."originalId"`), scope.emailIds)}))`
          : sql``
      }
      ${reviewFilter}`;
}

function outcomeBranch(scope: MailDecisionScope, reviewFilter: SQL) {
  const handle = sql`(op.result #>> '{mailOutcome,id}')::uuid`;
  const target = sql`(op.result #>> '{target,entityId}')::uuid`;
  const createdAt = sql`((op.result #>> '{mailOutcome,createdAt}')::timestamptz AT TIME ZONE 'UTC')`;
  // The Email's linked Purchases, from either its id or its retained original.
  const linked = sql`${emailLinkDecisionsSql} link
    WHERE link.active AND link.decision = ${"linked"} AND EXISTS (
      SELECT 1 FROM "Email" mail WHERE mail.id = ${target} AND ${notDeleted("mail")}
        AND (link."emailId" = mail.id OR link."originalId" = mail."orderMailId"))`;
  return sql`
    SELECT ${handle} AS id, ${"mail_import_outcome"}::text AS kind,
      op.result #> '{mailOutcome,judgment}' AS judgment,
      ${createdAt} AS "createdAt", op.result #>> '{mailOutcome,fingerprint}' AS fingerprint,
      op.result #>> '{mailOutcome,checksum}' AS checksum, true AS "applicationVerified",
      latest.verdict, latest."createdAt" AS "reviewedAt",
      jsonb_build_array(${ref("email", target)})
        || COALESCE((SELECT jsonb_agg(${ref("purchase", sql`link."purchaseId"`)}) FROM ${linked}), '[]'::jsonb) AS refs
    FROM "RunOperation" op
    ${latestReview(handle)}
    WHERE op.kind = ${"target_outcome"} AND (op.result->'mailOutcome') IS NOT NULL
      ${
        scope
          ? sql`AND (${anyOf(target, scope.emailIds)}
              OR (${scope.purchaseIds.length > 0} AND EXISTS (SELECT 1 FROM ${linked}
                AND ${anyOf(sql`link."purchaseId"`, scope.purchaseIds)})))`
          : sql``
      }
      ${reviewFilter}`;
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
  const builders = {
    email_relevance: relevanceBranch,
    email_link: linkBranch,
    mail_import_outcome: outcomeBranch,
  };
  const branches = (input.kind ? [input.kind] : emailEvidenceKind.options).map(
    (kind) => builders[kind](scope, reviewFilter),
  );
  const decisions = sql`FROM (${sql.join(branches, sql` UNION ALL `)}) evidence`;
  const client = repositoryQueries(db);
  const total = await client.execute<{ count: number }>(
    sql`SELECT count(*)::int AS count ${decisions}`,
  );
  const rows = await client.execute<{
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
      SELECT evidence.*, ARRAY(
        SELECT jsonb_build_object('entity', e.kind, 'id', e.shortcode)
        FROM jsonb_array_elements(evidence.refs) WITH ORDINALITY ref(value, position)
        JOIN "Entity" e ON e.kind = ref.value->>'entity' AND e.id = (ref.value->>'id')::uuid
        WHERE e.shortcode IS NOT NULL ORDER BY ref.position
      ) AS records
      ${decisions} ORDER BY "createdAt" DESC, id DESC
      LIMIT ${input.limit} OFFSET ${input.offset}`,
    "objects",
  );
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
