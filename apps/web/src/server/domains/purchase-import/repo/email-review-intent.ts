import {
  emailEvidenceKind,
  emailEvidenceSubjects,
  type EmailEvidenceKind,
} from "@cubby/schemas/email-decision-review";
import {
  emailProtectingIntentFrontier,
  type EmailProtectingIntentFrontier,
} from "@cubby/schemas/email-observations";
import { emailId } from "@cubby/schemas/identifiers";
import { suggestionProducer } from "@cubby/schemas/suggestion";
import { correctionAuthorityReceiptKinds } from "@cubby/schemas/suggestion-correction";
import { and, asc, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import { email } from "~/server/db/retained-tables";
import { decision } from "~/server/db/tables/field-provenance";
import {
  emailReviewsRead,
  emailReviewsForIntentSql,
  emailReviewsReadForIntent,
} from "~/server/domains/email/repo/email-decision-sql";
import {
  assertEmailEvidenceScope,
  withEmailEvidenceWrite,
  type EmailEvidenceWriteScope,
} from "~/server/domains/purchase-import/repo/email-evidence-write-scope";

type ReviewSubject = {
  family: EmailEvidenceKind;
  subject: unknown;
};

const relevantReview = (input: ReviewSubject) => {
  if (input.family === "email_relevance" || input.family === "email_link")
    return true;
  return false;
};

function emailIntentSubjectSql(id: SQL, originalId: SQL) {
  return and(
    inArray(emailReviewsRead.family, [
      emailEvidenceKind.enum.email_relevance,
      emailEvidenceKind.enum.email_link,
    ]),
    or(
      eq(emailReviewsRead.emailId, id),
      and(
        eq(emailReviewsRead.family, emailEvidenceKind.enum.email_link),
        isNull(emailReviewsRead.emailId),
        eq(emailReviewsRead.originalId, originalId),
      ),
    ),
  );
}

/** Same retained-subject boundary used by admission before bounded pagination. */
export function emailHasProtectingIntentSql(id: SQL, originalId: SQL) {
  const subject = emailIntentSubjectSql(id, originalId);
  const kind = sql`${emailReviewsRead.metadata}->>${suggestionProducer.keyof().enum.kind}`;
  return sql`(EXISTS (SELECT 1 FROM ${emailReviewsForIntentSql(id, originalId)} "EmailReview"
    WHERE ${subject} AND ((${emailReviewsRead.authority} = ${"member"}
      AND (${kind} IS NULL OR NOT (${kind} = ANY(${textArrayParam(correctionAuthorityReceiptKinds.options)}))))
      OR ${kind} IN (${"email_resolution"}, ${"email_link"}))) OR EXISTS (
      SELECT 1 FROM ${decision} d
      WHERE d.channel=${"assignment"} AND (d.field LIKE 'link:%' OR d.field LIKE 'link-receipt:%') AND d."actorKind"=${"member"}
        AND (d.subject='email:'||${id} OR d.subject='mailOriginal:'||${originalId})))`;
}

/** Retained subjects and all checksums matter; active projections are not an intent history. */
export async function readEmailProtectingIntent(
  db: Database,
  id: z.infer<typeof emailId>,
): Promise<EmailProtectingIntentFrontier> {
  const [mail] = await getDb(db)
    .select({
      originalId: email.orderMailId,
    })
    .from(email)
    .where(and(eq(email.id, id), notDeleted(email)))
    .limit(1);
  if (!mail)
    return {
      status: "held",
      emailId: id,
      reason: "Email intent subject is no longer live",
    };
  const scopedReviews = emailReviewsReadForIntent(
    sql`${id}`,
    mail.originalId ? sql`${mail.originalId}` : null,
  );
  const rows = await getDb(db)
    .select({
      id: scopedReviews.id,
      authority: scopedReviews.authority,
      kind: sql<
        string | null
      >`${scopedReviews.metadata}->>${suggestionProducer.keyof().enum.kind}`,
      family: scopedReviews.family,
      subject: scopedReviews.subject,
    })
    .from(scopedReviews)
    .where(emailIntentSubjectSql(sql`${id}`, sql`${mail.originalId}`))
    .orderBy(asc(scopedReviews.id));
  const feedbackIds: string[] = [];
  for (const row of rows) {
    const command =
      row.authority === "member" &&
      !correctionAuthorityReceiptKinds.options.some(
        (kind) => kind === row.kind,
      );
    const domainDecision =
      row.kind === "email_resolution" || row.kind === "email_link";
    if (!command && !domainDecision) continue;
    const kind = emailEvidenceKind.safeParse(row.family);
    if (
      !kind.success ||
      !emailEvidenceSubjects[kind.data].safeParse(row.subject).success
    )
      return {
        status: "held",
        emailId: id,
        reason: "Retained Email intent has an invalid subject",
      };
    feedbackIds.push(row.id);
  }
  const links = await getDb(db)
    .select({ id: decision.id })
    .from(decision)
    .where(
      and(
        eq(decision.channel, "assignment"),
        eq(decision.actorKind, "member"),
        sql`(${decision.field} LIKE 'link:%' OR ${decision.field} LIKE 'link-receipt:%')`,
        or(
          eq(decision.subject, `email:${id}`),
          mail.originalId
            ? eq(decision.subject, `mailOriginal:${mail.originalId}`)
            : undefined,
        ),
      ),
    );
  feedbackIds.push(...links.map((link) => link.id));
  return emailProtectingIntentFrontier.parse({
    status: "captured",
    emailId: id,
    feedbackIds,
  });
}

/** Select only Email review writes; other families retain their own transaction owner. */
export async function withEmailReviewBoundary<T>(
  db: Database,
  input: ReviewSubject,
  action: (
    transactionDb: Database,
    scope: EmailEvidenceWriteScope | null,
  ) => Promise<T>,
  scope?: EmailEvidenceWriteScope,
): Promise<T> {
  if (!relevantReview(input)) return action(db, null);
  if (scope !== undefined) {
    assertEmailEvidenceScope(db, scope);
    return action(db, scope);
  }
  return withEmailEvidenceWrite(db, action);
}
