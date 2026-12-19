import {
  emailStatus,
  mailboxClassification,
} from "@cubby/schemas/mailbox-research";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { and, inArray, eq, getTableColumns, sql, Subquery } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { email, orderMail } from "~/server/db/schema";
import { loadEmailQualityCheckHooks } from "~/server/entity-kernel/plugins";
import { qualityCheck } from "~/server/generic/data-quality/repo/builders";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

/** Bump when the rules or their declared scoring metadata change. */
const EMAIL_QUALITY_RULES_VERSION = 6;

type EmailQualityRecord = Awaited<
  ReturnType<typeof loadEmailQualityRecords>
>[number];
const observed = qualityCheck.observed<EmailQualityRecord>;
const when = qualityCheck.when<EmailQualityRecord>;

/** Automated decisions are final; an import outcome resolves relevance, so
 * linked or imported mail is never undecided and no member review is owed. */
export const emailChecks = defineStoredEntityChecks({
  entity: "email",
  table: email,
  rulesVersion: EMAIL_QUALITY_RULES_VERSION,
  load: loadEmailQualityRecords,
  checks: {
    email_relevance_undecided: when(
      (r) => !r.historyHeld,
      observed(
        (r) =>
          r.linked ||
          r.completedImport ||
          (r.classification !== null && r.classification !== "uncertain"),
      ),
    ),
    email_original_missing: when(
      (r) =>
        !r.historyHeld &&
        (r.classification === "related" || r.classification === "uncertain"),
      observed(
        (r) =>
          r.orderMailId !== null &&
          r.contentClearedAt === null &&
          (r.hasRetainedText === true || r.hasRetainedAttachment),
      ),
    ),
    email_preview_missing: when(
      (r) => r.classification === "related" && !r.linked,
      observed((r) => r.hasCurrentPreview),
    ),
    email_not_imported: when(
      (r) => r.classification === "related",
      // A completed batch can leave individual sources waiting for evidence.
      // A live link still counts while the Email status catches up.
      observed(
        (r) =>
          r.linked ||
          (r.status !== emailStatus.enum.unsettled && r.completedImport) ||
          r.completedShipment,
      ),
    ),
  },
});

async function loadEmailQualityRecords(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  const { completedShipmentEmailSql, emailLinkedSql, historyHeldEmailSql } =
    await loadEmailQualityCheckHooks();
  // Probe completed mail_import Run sources through the partial GIN index for
  // this page's IDs instead of materializing every Run row's TOAST payload.
  // Explicit JSON null is preserved while absent keys and scalar sources do
  // not match the object containment predicate.
  // Guard the expensive Run/link/attachment/preview probes by classification:
  // `unrelated` emails already satisfy `email_relevance_undecided` and skip
  // the other three checks, avoiding ~85-90% of correlated subqueries per batch.
  const scopedEmails = new Subquery(
    sql`
    SELECT original.*, (
      original.classification IS DISTINCT FROM ${mailboxClassification.enum.unrelated}
      AND EXISTS (
        SELECT 1
        FROM "Run" import
        WHERE ${notDeleted("import")}
          AND import.purpose = ${runPurpose.enum.mail_import}
          AND import.status = ${runStatus.enum.completed}
          AND jsonb_typeof(import.input -> 'sources') = 'array'
          AND import."ledgerPartyId" = original."ledgerPartyId"
          AND (import.input -> 'sources') @> jsonb_build_array(
            jsonb_build_object(
              'orderMailId',
              coalesce(to_jsonb(original."orderMailId"::text), 'null'::jsonb)
            )
          )
      )
    ) AS "completedImport"
    FROM "Email" original
    WHERE ${notDeleted("original")} AND original.id = ANY(${uuidArrayParam(ids)})
  `,
    getTableColumns(email),
    "Email",
  );
  // Domain evidence is resolved only for this ID page. No retained body is read.
  return unwrapDb(db)
    .select({
      id: email.id,
      shortcode: email.shortcode,
      classification: email.classification,
      status: email.status,
      historyHeld: historyHeldEmailSql(),
      orderMailId: email.orderMailId,
      contentClearedAt: email.contentClearedAt,
      hasRetainedText: orderMail.hasRetainedText,
      hasRetainedAttachment: sql<boolean>`(
        "Email".classification IN (${mailboxClassification.enum.related}, ${mailboxClassification.enum.uncertain})
        AND "Email"."orderMailId" IS NOT NULL
        AND "Email"."contentClearedAt" IS NULL
        AND coalesce(${orderMail.hasRetainedText}, false) = false
        AND EXISTS (
          SELECT 1 FROM "OrderMailAttachment" attachment
          WHERE attachment."orderMailId" = "Email"."orderMailId"
            AND (attachment."pendingObjectKey" IS NOT NULL OR attachment."imageId" IS NOT NULL)
        )
      )`,
      hasCurrentPreview: sql<boolean>`(
        "Email".classification = ${mailboxClassification.enum.related}
        AND EXISTS (
          SELECT 1 FROM "EmailCandidateObservation" preview
          WHERE preview."emailId" = "Email"."id"
            AND preview.preview->>'checksum' = "Email"."checksum"
        )
      )`,
      linked: sql<boolean>`(
        "Email".classification IS DISTINCT FROM ${mailboxClassification.enum.unrelated}
        AND ${emailLinkedSql()}
      )`,
      completedShipment: completedShipmentEmailSql(),
      completedImport: sql<boolean>`"Email"."completedImport"`,
    })
    .from(scopedEmails)
    .leftJoin(
      orderMail,
      and(
        eq(orderMail.id, email.orderMailId),
        inArray(email.classification, [
          mailboxClassification.enum.related,
          mailboxClassification.enum.uncertain,
        ]),
        sql`${email.contentClearedAt} IS NULL`,
      ),
    );
}
