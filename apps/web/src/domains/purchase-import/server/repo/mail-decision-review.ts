import { correctEmailRelevanceInput } from "@cubby/schemas/email-actions";
import {
  emailEvidenceJudgments,
  emailEvidenceSubjects,
  reviewEmailEvidenceInput,
  reviewEmailEvidenceOut,
  type EmailEvidenceKind,
} from "@cubby/schemas/email-decision-review";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { mailboxClassification } from "@cubby/schemas/mailbox-research";
import { suggestionReviewOut } from "@cubby/schemas/suggestion";
import { and, eq, like, sql } from "drizzle-orm";
import { z } from "zod";

import {
  emailLinkDecisionHistoryReadForDecision,
  emailLinkDecisionsReadForDecision,
  emailReviewsReadForField,
  emailReviewsReadForFieldPrefix,
  type EmailReviewRow,
} from "~/domains/email/server/repo/email-decision-sql";
import { emailLinkSubject } from "~/domains/email/server/repo/email-link-decision";
import { decideEmailPurchase } from "~/domains/email/server/repo/email-purchase-decision";
import { emailPurchaseChoiceBasis } from "~/domains/email/server/repo/email-purchase-links";
import {
  appendEmailReview,
  appendEmailReviewWithInsertion,
} from "~/domains/email/server/repo/email-review-write";
import type { EmailEvidenceWriteScope } from "~/domains/purchase-import/server/repo/email-evidence-write-scope";
import { withEmailReviewBoundary } from "~/domains/purchase-import/server/repo/email-review-intent";
import type { PreparedEmailRelevanceCorrection } from "~/domains/purchase-import/server/repo/gmail/relevance-correction";
import {
  publishPreparedEmailRelevanceCorrection,
  prepareEmailRelevanceCorrection,
  withEmailRelevancePreparation,
  EmailCorrectionCleanupError,
} from "~/domains/purchase-import/server/repo/gmail/relevance-correction";
import {
  mailOutcomeByHandleSql,
  storedMailOutcome,
} from "~/domains/purchase-money/server/repo/mail-outcome";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  email,
  emailClassificationObservation,
  purchase,
  ledgerParty,
  orderMail,
  runOperation,
} from "~/server/db/schema";
import { decision as decisionTable } from "~/server/db/tables/field-provenance";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { parseInput } from "~/server/errors/parse-input";

type Review = z.infer<typeof reviewEmailEvidenceInput>;

/** One reviewable mail decision, whichever owner holds it. */
type MailDecisionHandle = {
  family: EmailEvidenceKind;
  id: string;
  subject: unknown;
  judgment: unknown;
  fingerprint: string | null;
  emailId: string | null;
  originalId: string | null;
  checksum: string | null;
};

const REVIEW_ACTIONS = {
  email_relevance: ["correct", "wrong", "uncertain"],
  email_link: ["correct", "wrong", "dismissed"],
  mail_import_outcome: ["correct", "wrong", "uncertain", "ungraded"],
} as const satisfies Record<EmailEvidenceKind, readonly Review["verdict"][]>;

const observationHandle = (
  row: typeof emailClassificationObservation.$inferSelect,
): MailDecisionHandle => ({
  family: "email_relevance",
  id: row.id,
  subject: emailEvidenceSubjects.email_relevance.parse({
    kind: "email_relevance",
    entity: "email",
    recordId: row.emailId,
    checksum: row.checksum,
    observationId: row.id,
  }),
  judgment: { classification: row.classification, stage: row.stage },
  fingerprint: row.checksum,
  emailId: row.emailId,
  originalId: null,
  checksum: row.checksum,
});

/**
 * Resolve a stored review handle to its owner. Carried decisions keep their old
 * Suggestion id; a prediction's Suggestion handle resolves through its subject.
 */
async function resolveMailDecisionHandle(
  db: Database,
  id: string,
): Promise<MailDecisionHandle | null> {
  const client = getDb(db);
  const history = emailLinkDecisionHistoryReadForDecision(sql`${id}`);
  const [decision] = await client
    .select()
    .from(history)
    .where(eq(history.id, id))
    .limit(1);
  if (decision)
    return {
      family: "email_link",
      id: decision.id,
      subject: emailLinkSubject(decision),
      judgment: { decision: decision.decision },
      fingerprint: decision.evidenceChecksum,
      emailId: decision.emailId,
      originalId: decision.originalId,
      checksum: decision.evidenceChecksum,
    };
  const [outcome] = await client
    .select({ runId: runOperation.runId, result: runOperation.result })
    .from(runOperation)
    .where(mailOutcomeByHandleSql(id))
    .limit(1);
  if (outcome) {
    const stored = z
      .object({
        mailOutcome: storedMailOutcome.shape.mailOutcome,
        target: z.object({ entityId: z.uuid() }),
      })
      .parse(outcome.result);
    return {
      family: "mail_import_outcome",
      id: stored.mailOutcome.id,
      subject: emailEvidenceSubjects.mail_import_outcome.parse({
        kind: "mail_import_outcome",
        entity: "email",
        recordId: stored.target.entityId,
        checksum: stored.mailOutcome.checksum,
        runId: outcome.runId,
      }),
      judgment: stored.mailOutcome.judgment,
      fingerprint: stored.mailOutcome.fingerprint,
      emailId: stored.target.entityId,
      originalId: null,
      checksum: stored.mailOutcome.checksum,
    };
  }
  const [observation] = await client
    .select()
    .from(emailClassificationObservation)
    .where(eq(emailClassificationObservation.id, id))
    .limit(1);
  if (observation) return observationHandle(observation);
  return null;
}

function emailRelevanceApplication(
  subject: z.infer<typeof emailEvidenceSubjects.email_relevance>,
  input: Review,
) {
  if (!input.correction.present)
    throw new Error(
      "Email relevance application requires a current checksum and correction",
    );
  const checksum = correctEmailRelevanceInput.shape.expectedChecksum.parse(
    subject.checksum,
  );
  return {
    expectedChecksum: checksum,
    reviewedChecksum: checksum,
    ...parseInput(
      correctEmailRelevanceInput.pick({ classification: true, reason: true }),
      {
        classification: input.correction.value,
        reason: input.reason ?? "Member reviewed the Email evidence",
      },
    ),
  };
}

type RelevanceApplicationPlan = {
  subject: z.infer<typeof emailEvidenceSubjects.email_relevance>;
  correction: ReturnType<typeof emailRelevanceApplication>;
};

function assertReviewable(
  handle: MailDecisionHandle,
  input: Review,
): RelevanceApplicationPlan | null {
  const { family } = handle;
  if (!REVIEW_ACTIONS[family].some((action) => action === input.verdict))
    throw new Error(`Unsupported ${family} review action ${input.verdict}`);
  if (
    input.intent === "apply" &&
    input.verdict !== "correct" &&
    !input.correction.present
  )
    throw new Error(
      "Applying Feedback requires acceptance or an explicit correction",
    );
  if (input.intent !== "history" && family === "mail_import_outcome")
    throw new Error("Mail import outcome grades are history only");
  if (input.intent === "apply" && family === "email_relevance") {
    const subject = emailEvidenceSubjects.email_relevance.parse(handle.subject);
    return { subject, correction: emailRelevanceApplication(subject, input) };
  }
  if (input.correction.present) {
    if (family === "mail_import_outcome")
      parseInput(
        emailEvidenceJudgments.mail_import_outcome,
        input.correction.value,
      );
    if (family === "email_link")
      parseInput(emailEvidenceJudgments.email_link, input.correction.value);
    if (family === "email_relevance")
      parseInput(mailboxClassification, input.correction.value);
  }
  return null;
}

async function recordEmailReviewStatus(
  db: Database,
  actorContext: EntityKernelContext["actorContext"],
  handle: Pick<MailDecisionHandle, "id" | "emailId">,
  value: string,
) {
  await repositoryQueries(db)
    .insert(decisionTable)
    .values({
      channel: "assignment",
      kind: "set",
      subject: `email:${handle.emailId!}`,
      slot: `review-status:${handle.id}`,
      field: `review-status:${handle.id}`,
      other: null,
      value,
      actorKind:
        actorContext.channel === "system"
          ? "system"
          : actorContext.agentId
            ? "agent"
            : "member",
      actorId: actorContext.agentId ?? actorContext.userId,
    });
}

/** The label a relevance review states, the correction or else its acceptance. */
function reviewedClassification(handle: MailDecisionHandle, input: Review) {
  if (handle.family !== "email_relevance") return null;
  const value = input.correction.present
    ? input.correction.value
    : input.verdict === "correct"
      ? emailEvidenceJudgments.email_relevance.parse(handle.judgment)
          .classification
      : null;
  return mailboxClassification.safeParse(value).data ?? null;
}

const applicationOperation = (operationId: string) =>
  `command-application:${operationId}`;

async function applicationReceipt(
  db: Database,
  handle: MailDecisionHandle,
  operationId: string,
) {
  const op = applicationOperation(operationId);
  const reviews = emailReviewsReadForField(sql`${`review:${handle.id}:${op}`}`);
  const [receipt] = await getDb(db)
    .select()
    .from(reviews)
    .where(and(eq(reviews.subjectId, handle.id), eq(reviews.operationId, op)))
    .limit(1);
  return receipt;
}

type Outcome = z.infer<typeof reviewEmailEvidenceOut>;

/**
 * Re-verify the target handle inside the serialized write boundary so concurrent
 * unrelated-Email compaction cannot retire evidence between initial lookup and
 * review persistence.
 */
async function revalidateMailDecisionHandle(
  db: Database,
  handle: MailDecisionHandle,
  input: Review,
) {
  const live = await resolveMailDecisionHandle(db, input.id);
  if (!live || live.family !== handle.family || live.id !== handle.id)
    throw new Error("Email evidence not found");
  if (live.checksum !== input.checksum)
    throw new Error("Email evidence checksum changed");
  if (live.family === "email_relevance") {
    if (!live.emailId) throw new Error("Email evidence not found");
    const [existingEmail] = await getDb(db)
      .select({ id: email.id })
      .from(email)
      .where(eq(email.id, parseEntityId("email", live.emailId)))
      .limit(1);
    if (!existingEmail) throw new Error("Email evidence not found");
  }
}

/** Domain mutation, then its receipt, in the caller's one transaction. */
async function applyReview(
  db: Database,
  context: EntityKernelContext,
  handle: MailDecisionHandle,
  input: Review,
  writeReview: (db: Database) => Promise<{ event: EmailReviewRow }>,
  prepared: PreparedEmailRelevanceCorrection | null,
  scope: EmailEvidenceWriteScope | null,
): Promise<Outcome> {
  const prior = await applicationReceipt(db, handle, input.operationId);
  if (prior) {
    const { event: command } = await writeReview(db);
    const receipt = z
      .object({ commandFeedbackId: z.uuid() })
      .safeParse(prior.metadata);
    if (receipt.data?.commandFeedbackId !== command.id)
      throw new Error("Invalid immutable application receipt for this command");
    const current = reviewEmailEvidenceOut.safeParse(prior.receipt);
    if (current.success) return current.data;
    const { suggestionId, ...legacy } = suggestionReviewOut.parse(
      prior.receipt,
    );
    return reviewEmailEvidenceOut.parse({ ...legacy, id: suggestionId });
  }
  await revalidateMailDecisionHandle(db, handle, input);
  if (handle.family === "email_link") {
    const links = emailLinkDecisionsReadForDecision(sql`${handle.id}`);
    const [current] = await getDb(db)
      .select()
      .from(links)
      .where(eq(links.id, handle.id))
      .limit(1);
    if (!current?.active || current.status === "superseded")
      throw new Error("Email link evidence is stale");
    if (current.status === "applied")
      throw new Error("Another command already resolved this Email decision");
    if (input.expectedFingerprint !== (current.evidenceChecksum ?? handle.id))
      throw new Error("Email evidence fingerprint changed");
    const subject = emailEvidenceSubjects.email_link.parse(handle.subject);
    if (!subject.recordId || !subject.eventId)
      throw new Error("Historical Email event has no current Email target");
    const [mail] = await getDb(db)
      .select({ code: email.shortcode })
      .from(email)
      .where(eq(email.id, parseEntityId("email", subject.recordId)))
      .limit(1);
    const decision = emailEvidenceJudgments.email_link.parse(
      input.correction.present ? input.correction.value : handle.judgment,
    ).decision;
    const [target] = await getDb(db)
      .select({ code: purchase.shortcode })
      .from(purchase)
      .where(and(eq(purchase.id, current.purchaseId), notDeleted(purchase)))
      .limit(1);
    if (!mail || !target) throw new Error("Email link target no longer exists");
    await decideEmailPurchase(
      db,
      {
        id: parseShortcodeFor("email", mail.code),
        purchaseId: parseShortcodeFor("purchase", target.code),
        expectedChecksum: subject.checksum,
        choiceBasis: emailPurchaseChoiceBasis({
          emailId: subject.recordId,
          purchaseId: current.purchaseId,
          eventId: subject.eventId,
          decisionId: handle.id,
        }),
        decision,
      },
      context.actorContext,
      {
        eventId: subject.eventId,
        originalId: subject.originalId,
      },
    );
    await recordEmailReviewStatus(db, context.actorContext, handle, "applied");
  } else {
    const reviews = emailReviewsReadForFieldPrefix(
      sql`${`review:${handle.id}:command-application:%`}`,
    );
    const [resolved] = await getDb(db)
      .select({ id: reviews.id })
      .from(reviews)
      .where(
        and(
          eq(reviews.subjectId, handle.id),
          like(reviews.operationId, "command-application:%"),
        ),
      )
      .limit(1);
    if (resolved)
      throw new Error("Another command already resolved this Email decision");
    if (input.expectedFingerprint !== (handle.fingerprint ?? handle.id))
      throw new Error("Email evidence fingerprint changed");
    if (!scope)
      throw new Error("Email application requires its outer write scope");
    if (!prepared || prepared.emailId !== handle.emailId)
      throw new Error("Email review requires its source-bound preparation");
    await publishPreparedEmailRelevanceCorrection(
      db,
      prepared,
      context.actorContext,
      scope,
    );
  }
  // The review commits with its application: a refused application records nothing.
  const { event: command } = await writeReview(db);
  const outcome: Outcome = {
    id: handle.id,
    feedbackId: command.id,
    status: "applied",
    applied: true,
  };
  await appendEmailReview(db, {
    family: handle.family,
    subjectId: handle.id,
    emailId: null,
    originalId: null,
    checksum: null,
    operationId: applicationOperation(input.operationId),
    verdict: "ungraded",
    intent: "apply",
    authority: "member",
    actorUserId: context.actorContext.userId,
    subject: z.json().parse(handle.subject),
    receipt: outcome,
    metadata: { kind: "assessment_application", commandFeedbackId: command.id },
  });
  return outcome;
}

/** A committed receipt replays before provider preparation; the review commits with the application. */
async function prepareAndApplyRelevance(
  db: Database,
  context: EntityKernelContext,
  handle: MailDecisionHandle,
  input: Review,
  application: RelevanceApplicationPlan,
  execute: (
    prepared: PreparedEmailRelevanceCorrection | null,
  ) => Promise<Outcome>,
) {
  const hasReceipt = async () =>
    Boolean(await applicationReceipt(db, handle, input.operationId));
  if (await hasReceipt()) return execute(null);
  const { subject, correction } = application;
  const [source] = await getDb(db)
    .select({ code: email.shortcode })
    .from(email)
    .where(eq(email.id, parseEntityId("email", subject.recordId)))
    .limit(1);
  if (!source) throw new Error("Email no longer exists");
  let prepared: PreparedEmailRelevanceCorrection;
  try {
    prepared = await prepareEmailRelevanceCorrection(
      db,
      { id: parseShortcodeFor("email", source.code), ...correction },
      context.actorContext,
    );
  } catch (error) {
    // A committed receipt cannot conceal a failed cleanup from this invocation.
    if (error instanceof EmailCorrectionCleanupError) throw error;
    // Another invocation may have committed while this one's provider preparation failed.
    if (await hasReceipt()) return execute(null);
    throw error;
  }
  return withEmailRelevancePreparation(db, prepared, execute);
}

/** Review the exact evidence revision and use the Email owner's write boundary. */
export async function reviewEmailEvidence(
  db: Database,
  context: EntityKernelContext,
  raw: z.input<typeof reviewEmailEvidenceInput>,
  emailScope?: EmailEvidenceWriteScope,
): Promise<Outcome> {
  const input = reviewEmailEvidenceInput.parse(raw);
  const actor = context.actorContext;
  if (actor.runId || actor.agentId?.startsWith("pi:"))
    throw new Error("Email evidence review requires a member");
  const handle = await resolveMailDecisionHandle(db, input.id);
  if (!handle || handle.family !== input.kind)
    throw new Error("Email evidence not found");
  const client = getDb(db);
  const [owned] = await client
    .select({ id: ledgerParty.id })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.kind, "member"),
        eq(ledgerParty.userId, actor.userId),
        notDeleted(ledgerParty),
        // includes-deleted: the original owner can still review retained Email evidence.
        sql`(EXISTS (SELECT 1 FROM ${email} WHERE ${email.id} = ${handle.emailId}::uuid AND ${email.ledgerPartyId} = ${ledgerParty.id})
        OR EXISTS (SELECT 1 FROM ${orderMail} WHERE ${orderMail.id} = ${handle.originalId}::uuid AND ${orderMail.ledgerPartyId} = ${ledgerParty.id}))`,
      ),
    )
    .limit(1);
  if (!owned) throw new Error("Email evidence not found");
  if (input.checksum !== handle.checksum)
    throw new Error("Email evidence checksum changed");
  const relevanceApplication = assertReviewable(handle, input);
  const writeReview = (transactionDb: Database) =>
    appendEmailReviewWithInsertion(transactionDb, {
      family: handle.family,
      subjectId: handle.id,
      emailId: handle.emailId,
      originalId: handle.originalId,
      checksum: handle.checksum,
      classification: reviewedClassification(handle, input),
      operationId: input.operationId,
      verdict: input.verdict,
      correction: input.correction,
      reason: input.reason,
      evidence: input.evidence,
      intent: input.intent,
      authority: "member",
      actorUserId: context.actorContext.userId,
      subject: z.json().parse(handle.subject),
      metadata: {
        kind: "assessment_review",
        application: null,
        expectedFingerprint: input.expectedFingerprint ?? null,
      },
    });
  if (input.intent === "apply") {
    const execute = (prepared: PreparedEmailRelevanceCorrection | null) =>
      withEmailReviewBoundary(
        db,
        handle,
        (scopedDb, scope) =>
          withTransactionDatabase(scopedDb, (transactionDb) =>
            applyReview(
              transactionDb,
              { ...context, db: transactionDb },
              handle,
              input,
              writeReview,
              prepared,
              scope,
            ),
          ),
        emailScope,
      );
    return relevanceApplication
      ? prepareAndApplyRelevance(
          db,
          context,
          handle,
          input,
          relevanceApplication,
          execute,
        )
      : execute(null);
  }
  const { event, status } = await withEmailReviewBoundary(
    db,
    handle,
    (scopedDb) =>
      withTransactionDatabase(scopedDb, async (transactionDb) => {
        await revalidateMailDecisionHandle(transactionDb, handle, input);
        const { event, inserted } = await writeReview(transactionDb);
        const next =
          input.verdict === "uncertain"
            ? null
            : input.verdict === "wrong"
              ? "rejected"
              : "resolved";
        if (handle.family !== "email_link")
          return { event, status: next ?? "pending" };
        const links = emailLinkDecisionsReadForDecision(sql`${handle.id}`);
        const [current] = await getDb(transactionDb)
          .select({ active: links.active, status: links.status })
          .from(links)
          .where(eq(links.id, handle.id))
          .limit(1);
        if (
          !inserted ||
          !next ||
          !current?.active ||
          ["applied", "superseded"].includes(current.status)
        )
          return { event, status: current?.status ?? "historical" };
        await recordEmailReviewStatus(
          transactionDb,
          context.actorContext,
          handle,
          next,
        );
        return { event, status: next };
      }),
    emailScope,
  );
  return {
    id: handle.id,
    feedbackId: event.id,
    status,
    applied: false,
  };
}
