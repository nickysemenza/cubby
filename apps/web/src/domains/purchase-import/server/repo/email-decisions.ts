import type { ActorContext } from "@cubby/schemas/context";
import {
  emailDecisionsInput,
  emailDecisionsOut,
  emailEvidenceKind,
  emailEvidenceJudgments,
} from "@cubby/schemas/email-decision-review";
import { feedbackAuthority, feedbackVerdict } from "@cubby/schemas/suggestion";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { purchaseOwnerMatchesPartySql } from "~/domains/purchase-money/server/repo/fulfillment-owner-sql";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import {
  boundTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { ledgerParty } from "~/server/db/schema";
import { resolveShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";

const ref = (entity: string, id: SQL) =>
  sql`jsonb_build_object('entity', ${entity}::text, 'id', (${id})::text)`;

const liveMailOf = (original: SQL, viewerParties: ViewerPartyIds) =>
  sql`(SELECT mail.id FROM "Email" mail WHERE mail."orderMailId" = ${original} AND ${notDeleted("mail")} ${
    viewerParties
      ? sql`AND mail."ledgerPartyId" = ANY(${textArrayParam(viewerParties)}::uuid[])`
      : sql``
  } LIMIT 1)`;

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
 * Exposes 1-row JSONB lookup maps (`resolved_map`, `graded_map`) so Postgres
 * probes them via O(log N) InitPlan binary search instead of misestimating
 * `latest_grade` as 1 row and choosing a 40M-row nested loop.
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
  resolved_map AS MATERIALIZED (
    SELECT coalesce(jsonb_object_agg("subjectId"::text, true), '{}'::jsonb) AS ids
    FROM (
      SELECT DISTINCT "subjectId"
      FROM member_reviews
      WHERE "operationId" = ${"resolution"}
        AND "subjectId" IS NOT NULL
    ) resolved
  ),
  latest_grade AS MATERIALIZED (
    SELECT DISTINCT ON ("subjectId")
      "subjectId", id, verdict, "createdAt"
    FROM member_reviews
    WHERE "subjectId" IS NOT NULL
      AND "operationId" <> ${"decision"}
      AND "metaKind" IS DISTINCT FROM ${"assessment_application"}
    ORDER BY "subjectId", "createdAt" DESC, id DESC
  ),
  graded_map AS MATERIALIZED (
    SELECT coalesce(jsonb_object_agg("subjectId"::text, verdict), '{}'::jsonb) AS verdicts
    FROM latest_grade
  )`;

type ReviewStatusFilter = z.output<typeof emailDecisionsInput>["reviewStatus"];

function reviewFilterFor(
  reviewStatus: ReviewStatusFilter,
  subjectIdText: SQL,
): SQL {
  if (reviewStatus === "wrong")
    return sql`AND ((SELECT verdicts FROM graded_map) ->> ${subjectIdText}) = ${feedbackVerdict.enum.wrong}`;
  if (reviewStatus === "unreviewed")
    return sql`AND NOT ((SELECT verdicts FROM graded_map) ? ${subjectIdText})`;
  if (reviewStatus === "reviewed")
    return sql`AND ((SELECT verdicts FROM graded_map) ? ${subjectIdText})`;
  return sql``;
}

const linkPurchaseIdSql = sql`coalesce(history_target."mergedIntoId", history_target.id, split_part(d.field, ':', 2)::uuid)`;

const linkBaseFrom = (
  scope: MailDecisionScope,
  viewerParties: ViewerPartyIds,
) =>
  scope
    ? sql`
        FROM "Decision" d
        LEFT JOIN "Entity" history_target
          ON history_target.id = CASE WHEN d.field LIKE 'link:%' THEN split_part(d.field, ':', 2)::uuid END
        LEFT JOIN "Email" owner
          ON owner.id = CASE WHEN d.subject LIKE 'email:%' THEN substring(d.subject from 7)::uuid END
          AND ${notDeleted("owner")}
          ${
            viewerParties
              ? sql`AND owner."ledgerPartyId" = ANY(${textArrayParam(viewerParties)}::uuid[])`
              : sql``
          }`
    : sql`FROM "Decision" d`;

const UUID_REGEX =
  "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

/**
 * Viewer mailbox authorization: when a viewer's member `LedgerParty` IDs are
 * supplied, restrict every evidence branch to Emails / OrderMails owned by one
 * of those parties (matching `reviewEmailEvidence`), preventing cross-member
 * count or existence leaks.
 */
type ViewerPartyIds = readonly string[] | null;

const emailOwnedByViewerSql = (emailId: SQL, viewerParties: ViewerPartyIds) =>
  viewerParties
    ? // includes-deleted: original owner can still read retained Email evidence (matches reviewEmailEvidence).
      sql`AND EXISTS (
        SELECT 1 FROM "Email" viewer_email
        WHERE viewer_email.id = ${emailId}
          AND viewer_email."ledgerPartyId" = ANY(${textArrayParam(viewerParties)}::uuid[])
      )`
    : sql``;

const linkOwnedByViewerSql = (viewerParties: ViewerPartyIds) =>
  viewerParties
    ? sql`AND (
        (d.subject LIKE 'email:%'
          AND substring(d.subject from 7) ~* ${UUID_REGEX}
          ${emailOwnedByViewerSql(sql`substring(d.subject from 7)::uuid`, viewerParties)})
        OR (d.subject LIKE 'mailOriginal:%'
          AND substring(d.subject from 14) ~* ${UUID_REGEX}
          AND EXISTS (
            SELECT 1 FROM "OrderMail" viewer_original
            WHERE viewer_original.id = substring(d.subject from 14)::uuid
              AND viewer_original."ledgerPartyId" = ANY(${textArrayParam(viewerParties)}::uuid[])
          ))
        OR (d.value->>'originalId' ~* ${UUID_REGEX}
          AND EXISTS (
            SELECT 1 FROM "OrderMail" viewer_original
            WHERE viewer_original.id = (d.value->>'originalId')::uuid
              AND viewer_original."ledgerPartyId" = ANY(${textArrayParam(viewerParties)}::uuid[])
          ))
      )`
    : sql``;

const linkBaseWhere = (
  scope: MailDecisionScope,
  viewerParties: ViewerPartyIds,
) => sql`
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
    ${linkOwnedByViewerSql(viewerParties)}
    ${
      scope
        ? sql`AND (${anyOf(linkPurchaseIdSql, scope.purchaseIds)}
            OR ${anyOf(sql`owner.id`, scope.emailIds)}
            OR (owner.id IS NULL AND ${anyOf(liveMailOf(sql`(d.value->>'originalId')::uuid`, viewerParties), scope.emailIds)}))`
        : sql``
    }`;

const outcomeLinkedPredicate = (target: SQL) => sql`
  "EmailPurchaseLink" link
  JOIN "Email" link_email
    ON link_email.id = link."emailId" AND ${notDeleted("link_email")}
  JOIN "Purchase" link_purchase
    ON link_purchase.id = link."purchaseId" AND ${notDeleted("link_purchase")}
  LEFT JOIN "VendorAccount" link_account
    ON link_account.id = link_purchase."vendorAccountId"
    AND ${notDeleted("link_account")}
  WHERE link."emailId" = ${target}
    AND link.kind IN (${"accepted"}, ${"linked"})
    AND ${purchaseOwnerMatchesPartySql({
      purchaserOverrideId: sql`link_purchase."purchaserOverrideId"`,
      accountPartyId: sql`link_account."ledgerPartyId"`,
      partyId: sql`link_email."ledgerPartyId"`,
    })}`;

const outcomeBaseWhere = (
  scope: MailDecisionScope,
  viewerParties: ViewerPartyIds,
) => {
  const target = sql`op."targetEntityId"`;
  return sql`
    WHERE op.kind = ${"target_outcome"}
      AND op."hasMailOutcome" = true
      AND op."targetEntityId" IS NOT NULL
      ${emailOwnedByViewerSql(target, viewerParties)}
      ${
        scope
          ? sql`AND (${anyOf(target, scope.emailIds)}
              OR (${scope.purchaseIds.length > 0} AND EXISTS (SELECT 1 FROM ${outcomeLinkedPredicate(target)}
                AND ${anyOf(sql`link."purchaseId"`, scope.purchaseIds)})))`
          : sql``
      }`;
};

function relevanceCountBranch(
  scope: MailDecisionScope,
  reviewStatus: ReviewStatusFilter,
  viewerParties: ViewerPartyIds,
) {
  return sql`
    SELECT count(*)::int AS cnt
    FROM "EmailClassificationObservation" o
    WHERE o.application IN (${"applied"}, ${"unverified"})
      AND NOT ((SELECT ids FROM resolved_map) ? o.id::text)
      ${emailOwnedByViewerSql(sql`o."emailId"`, viewerParties)}
      ${scope ? sql`AND ${anyOf(sql`o."emailId"`, scope.emailIds)}` : sql``}
      ${reviewFilterFor(reviewStatus, sql`o.id::text`)}`;
}

function linkCountBranch(
  scope: MailDecisionScope,
  reviewStatus: ReviewStatusFilter,
  viewerParties: ViewerPartyIds,
) {
  return sql`
    SELECT count(*)::int AS cnt
    ${linkBaseFrom(scope, viewerParties)}
    ${linkBaseWhere(scope, viewerParties)}
    ${reviewFilterFor(reviewStatus, sql`d.id::text`)}`;
}

function outcomeCountBranch(
  scope: MailDecisionScope,
  reviewStatus: ReviewStatusFilter,
  viewerParties: ViewerPartyIds,
) {
  const handleText = sql`((op.result #>> '{mailOutcome,id}')::uuid)::text`;
  return sql`
    SELECT count(*)::int AS cnt
    FROM "RunOperation" op
    ${outcomeBaseWhere(scope, viewerParties)}
    ${reviewFilterFor(reviewStatus, handleText)}`;
}

/**
 * Lightweight top-N key selector per branch: avoids building JSONB judgments,
 * refs, `EmailPurchaseLink` aggregations, and `latest_grade` joins for rows
 * outside the requested page.
 */
function relevanceKeyBranch(
  scope: MailDecisionScope,
  reviewStatus: ReviewStatusFilter,
  viewerParties: ViewerPartyIds,
  branchLimit: number,
) {
  return sql`(
    SELECT
      o.id,
      o.id AS "rowId",
      ${"email_relevance"}::text AS kind,
      o."createdAt"
    FROM "EmailClassificationObservation" o
    WHERE o.application IN (${"applied"}, ${"unverified"})
      AND NOT ((SELECT ids FROM resolved_map) ? o.id::text)
      ${emailOwnedByViewerSql(sql`o."emailId"`, viewerParties)}
      ${scope ? sql`AND ${anyOf(sql`o."emailId"`, scope.emailIds)}` : sql``}
      ${reviewFilterFor(reviewStatus, sql`o.id::text`)}
    ORDER BY o."createdAt" DESC NULLS LAST, o.id DESC NULLS LAST
    LIMIT ${branchLimit}
  )`;
}

function linkKeyBranch(
  scope: MailDecisionScope,
  reviewStatus: ReviewStatusFilter,
  viewerParties: ViewerPartyIds,
  branchLimit: number,
) {
  return sql`(
    SELECT
      d.id,
      d.id AS "rowId",
      ${"email_link"}::text AS kind,
      d.at AS "createdAt"
    ${linkBaseFrom(scope, viewerParties)}
    ${linkBaseWhere(scope, viewerParties)}
    ${reviewFilterFor(reviewStatus, sql`d.id::text`)}
    ORDER BY d.at DESC, d.id DESC
    LIMIT ${branchLimit}
  )`;
}

function outcomeKeyBranch(
  scope: MailDecisionScope,
  reviewStatus: ReviewStatusFilter,
  viewerParties: ViewerPartyIds,
  branchLimit: number,
) {
  const handle = sql`(op.result #>> '{mailOutcome,id}')::uuid`;
  const createdAt = sql`((op.result #>> '{mailOutcome,createdAt}')::timestamptz AT TIME ZONE 'UTC')`;
  return sql`(
    SELECT
      ${handle} AS id,
      op.id AS "rowId",
      ${"mail_import_outcome"}::text AS kind,
      ${createdAt} AS "createdAt"
    FROM "RunOperation" op
    ${outcomeBaseWhere(scope, viewerParties)}
    ${reviewFilterFor(reviewStatus, sql`(${handle})::text`)}
    ORDER BY ${createdAt} DESC, ${handle} DESC
    LIMIT ${branchLimit}
  )`;
}

/** Page immutable Email evidence for grading without projecting a Suggestion. */
export async function listEmailDecisions(
  db: Database,
  raw: z.input<typeof emailDecisionsInput>,
  viewer?: Pick<ActorContext, "userId">,
) {
  const input = emailDecisionsInput.parse(raw);
  const runInSnapshot = async (snapshotDb: Database) => {
    const client = repositoryQueries(snapshotDb);
    let viewerParties: ViewerPartyIds = null;
    if (viewer) {
      const partyRows = await client
        .select({ id: ledgerParty.id })
        .from(ledgerParty)
        .where(
          and(
            eq(ledgerParty.userId, viewer.userId),
            eq(ledgerParty.kind, "member"),
            notDeleted(ledgerParty),
          ),
        );
      viewerParties = partyRows.map((row) => row.id);
      if (viewerParties.length === 0) {
        return emailDecisionsOut.parse({
          items: [],
          totalCount: 0,
          nextOffset: null,
        });
      }
    }
    const records = input.recordIds
      ? [...(await resolveShortcodes(snapshotDb, input.recordIds)).values()]
      : null;
    const idsOf = (entity: string) =>
      (records ?? [])
        .filter((record) => record.entity === entity)
        .map((record) => record.id);
    const scope: MailDecisionScope = records
      ? { emailIds: idsOf("email"), purchaseIds: idsOf("purchase") }
      : null;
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
      countBuilders[kind](scope, input.reviewStatus, viewerParties),
    );
    const keyBranches = enabledKinds.map((kind) =>
      keyBuilders[kind](scope, input.reviewStatus, viewerParties, branchLimit),
    );

    // Execute totalCount and hydrated page in one SQL statement so both share a
    // single MVCC snapshot even when invoked inside a caller's READ COMMITTED transaction.
    const [page] = await client.execute<{
      totalCount: number;
      items: Array<{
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
      }>;
    }>(
      sql`
        WITH ${memberReviewsCtes},
        total_count AS MATERIALIZED (
          SELECT COALESCE(SUM(cnt), 0)::int AS count
          FROM (${sql.join(countBranches, sql` UNION ALL `)}) counts
        ),
        page_keys AS MATERIALIZED (
          SELECT id, "rowId", kind, "createdAt"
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
            latest.verdict,
            latest."createdAt" AS "reviewedAt",
            CASE pk.kind
              WHEN ${"email_relevance"} THEN jsonb_build_array(${ref("email", sql`o."emailId"`)})
              WHEN ${"email_link"} THEN jsonb_build_array(
                ${ref("email", sql`COALESCE(owner.id, ${liveMailOf(sql`(d.value->>'originalId')::uuid`, viewerParties)})`)},
                ${ref("purchase", linkPurchaseIdSql)}
              )
              ELSE jsonb_build_array(${ref("email", sql`op."targetEntityId"`)})
                || COALESCE((
                  SELECT jsonb_agg(DISTINCT ${ref("purchase", sql`link."purchaseId"`)})
                  FROM ${outcomeLinkedPredicate(sql`op."targetEntityId"`)}
                ), '[]'::jsonb)
            END AS refs
          FROM page_keys pk
          LEFT JOIN latest_grade latest
            ON latest."subjectId" = pk.id
          LEFT JOIN "EmailClassificationObservation" o
            ON pk.kind = ${"email_relevance"} AND o.id = pk."rowId"
          LEFT JOIN "Decision" d
            ON pk.kind = ${"email_link"} AND d.id = pk."rowId"
          LEFT JOIN "Entity" history_target
            ON pk.kind = ${"email_link"} AND history_target.id = CASE WHEN d.field LIKE 'link:%' THEN split_part(d.field, ':', 2)::uuid END
          LEFT JOIN "Email" owner
            ON pk.kind = ${"email_link"} AND owner.id = CASE WHEN d.subject LIKE 'email:%' THEN substring(d.subject from 7)::uuid END AND ${notDeleted("owner")}
            ${
              viewerParties
                ? sql`AND owner."ledgerPartyId" = ANY(${textArrayParam(viewerParties)}::uuid[])`
                : sql``
            }
          LEFT JOIN "RunOperation" op
            ON pk.kind = ${"mail_import_outcome"} AND op.id = pk."rowId"
        ),
        page_rows AS (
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
        )
        SELECT
          (SELECT count FROM total_count) AS "totalCount",
          COALESCE(
            (SELECT jsonb_agg(to_jsonb(r) ORDER BY r."createdAt" DESC, r.id DESC) FROM page_rows r),
            '[]'::jsonb
          ) AS items
      `,
      "objects",
    );
    const items = (page?.items ?? []).map((row) => ({
      ...row,
      createdAt: new Date(row.createdAt).toISOString(),
      reviewedAt: row.reviewedAt
        ? new Date(row.reviewedAt).toISOString()
        : null,
    }));
    const totalCount = page?.totalCount ?? 0;
    return emailDecisionsOut.parse({
      items,
      totalCount,
      nextOffset:
        input.offset + items.length < totalCount
          ? input.offset + items.length
          : null,
    });
  };
  return boundTransaction(db)
    ? runInSnapshot(db)
    : withTransactionDatabase(db, runInSnapshot, {
        isolationLevel: "repeatable read",
        accessMode: "read only",
      });
}
