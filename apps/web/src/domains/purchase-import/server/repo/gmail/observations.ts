import type { ActorContext } from "@cubby/schemas/context";
import {
  emailCandidatePreview,
  type EmailCandidatePreview,
} from "@cubby/schemas/email-candidates";
import {
  emailClassificationObservationInput,
  emailRetrievalFailureInput,
  emailClassificationPublicationEvidence,
  type EmailClassificationPublicationEvidence,
} from "@cubby/schemas/email-observations";
import type { RunId } from "@cubby/schemas/identifiers";
import type { EmailId } from "@cubby/schemas/identifiers";
import { parseEntityId, runEntityId } from "@cubby/schemas/identifiers";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import { isEqual } from "es-toolkit";
import { z } from "zod";

import { appendEmailReview } from "~/domains/email/server/repo/email-review-write";
import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import { readRetainedMail } from "~/domains/mail/server/repo/retained-mail";
import { prepareEmailEvidenceCandidates } from "~/domains/purchase-import/server/repo/gmail/evidence-candidates";
import type { Database, DrizzleTransaction } from "~/server/db";
import { databaseForTransaction } from "~/server/db/helpers/core";
import {
  emailClassificationObservation,
  emailCandidateObservation,
  emailRetrievalFailure,
  email as emailTable,
  mailboxMessage,
  run,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { recordChange } from "~/server/generic/changes/repo/change";
import { findOrCreateWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import {
  isSentinelMailboxChecksum,
  lockMailboxMessagesInCanonicalOrder,
} from "./mailbox-message";
import {
  gmailPublicationTransaction,
  isRunLockedInGmailPublication,
  joinGmailPublication,
} from "./publication-context";

/** The caller holds the Email lock; stored unknown telemetry remains unknown. */
export async function snapshotStoredEmailPrediction(
  tx: DrizzleTransaction,
  email: typeof emailTable.$inferSelect,
) {
  if (email.classification === null) return null;
  const stage = emailClassificationObservationInput.shape.stage.safeParse(
    email.classificationStage,
  );

  const observations = emailClassificationObservation;
  const storedStage = stage.success ? stage.data : null;
  // Re-retrieved bytes can replace the stored prediction without changing the Email's original checksum.
  const [previous] = await tx
    .select()
    .from(observations)
    .where(
      and(
        eq(observations.emailId, email.id),
        eq(observations.classification, email.classification),
        sql`${observations.stage} IS NOT DISTINCT FROM ${storedStage}`,
        sql`${observations.reason} IS NOT DISTINCT FROM ${email.classificationReason}`,
        sql`${observations.classificationVersion} IS NOT DISTINCT FROM ${email.classificationVersion}`,
      ),
    )
    .orderBy(desc(observations.createdAt))
    .limit(1);
  if (previous) return previous;
  const [latest] = await tx
    .select({ createdAt: observations.createdAt })
    .from(observations)
    .where(eq(observations.emailId, email.id))
    .orderBy(desc(observations.createdAt))
    .limit(1);
  const [owner] = email.runId
    ? await tx
        .select({ id: run.id })
        .from(run)
        .where(
          and(
            eq(run.id, email.runId),
            eq(run.ledgerPartyId, email.ledgerPartyId),
          ),
        )
        .limit(1)
    : [];
  const values = {
    ...emailClassificationObservationInput.parse({
      emailId: email.id,
      runId: owner?.id ?? null,
      checksum: email.checksum,
      classification: email.classification,
      stage: storedStage,
      reason: email.classificationReason,
      classificationVersion: email.classificationVersion,
    }),
    createdAt: new Date(
      Math.max(Date.now(), (latest?.createdAt.getTime() ?? 0) + 1),
    ),
  };
  const [snapshot] = await tx
    .insert(emailClassificationObservation)
    .values({ ...values, id: crypto.randomUUID() })
    .returning();
  if (!snapshot)
    throw new Error("Email historical prediction insert returned no row");
  await recordChange(tx, { kind: "source", categories: ["email"] });
  return snapshot;
}

function sameClassificationObservation(
  previous: typeof emailClassificationObservation.$inferSelect,
  parsed: z.output<typeof emailClassificationObservationInput>,
) {
  return (
    previous.runId === parsed.runId &&
    previous.checksum === parsed.checksum &&
    previous.classification === parsed.classification &&
    previous.stage === parsed.stage &&
    previous.reason === parsed.reason &&
    previous.classificationVersion === parsed.classificationVersion &&
    previous.model === parsed.model &&
    previous.promptVersion === parsed.promptVersion &&
    previous.operation === parsed.operation &&
    previous.usageId === parsed.usageId &&
    isEqual(previous.conflict, parsed.conflict)
  );
}

async function requireClassificationRunOwner(
  tx: DrizzleTransaction,
  runId: string,
  ownerId: typeof emailTable.$inferSelect.ledgerPartyId,
) {
  const [owner] = await tx
    .select({ id: run.id })
    .from(run)
    .where(
      and(eq(run.id, runEntityId.parse(runId)), eq(run.ledgerPartyId, ownerId)),
    )
    .for("update")
    .limit(1);
  if (!owner)
    throw new Error(
      "Email classification observation Run ownership does not match",
    );
}

/** Append predictions independently of effective routing and member labels. */
export async function recordEmailClassificationObservation(
  db: Database,
  input: z.input<typeof emailClassificationObservationInput>,
  actor?: ActorContext,
  publication?: EmailClassificationPublicationEvidence,
  lockedEmail?: typeof emailTable.$inferSelect,
) {
  const parsed = emailClassificationObservationInput.parse(input);
  const suppliedEvidence = emailClassificationPublicationEvidence.parse(
    publication ?? {},
  );
  const capture = suppliedEvidence.originalCapture;
  return joinGmailPublication(db, async (tx) => {
    const runAlreadyVerified = Boolean(
      parsed.runId && isRunLockedInGmailPublication(db, parsed.runId),
    );
    let email: typeof emailTable.$inferSelect | undefined;
    if (
      lockedEmail &&
      lockedEmail.id === parseEntityId("email", parsed.emailId)
    ) {
      email = lockedEmail;
      if (parsed.runId && !runAlreadyVerified)
        await requireClassificationRunOwner(
          tx,
          parsed.runId,
          email.ledgerPartyId,
        );
    } else if (parsed.runId && !runAlreadyVerified) {
      const [initial] = await tx
        .select()
        .from(emailTable)
        .where(eq(emailTable.id, parseEntityId("email", parsed.emailId)))
        .limit(1);
      if (!initial)
        throw new Error("Email classification observation has no Email");
      await requireClassificationRunOwner(
        tx,
        parsed.runId,
        initial.ledgerPartyId,
      );
      [email] = await tx
        .select()
        .from(emailTable)
        .where(eq(emailTable.id, initial.id))
        .for("update")
        .limit(1);
      if (!email || email.ledgerPartyId !== initial.ledgerPartyId)
        throw new Error("Email classification observation ownership changed");
    } else {
      [email] = await tx
        .select()
        .from(emailTable)
        .where(eq(emailTable.id, parseEntityId("email", parsed.emailId)))
        .for("update")
        .limit(1);
      if (!email)
        throw new Error("Email classification observation has no Email");
    }
    if (
      capture &&
      (capture.binding.ledgerPartyId !== email.ledgerPartyId ||
        capture.binding.mailboxId !== email.mailboxId ||
        capture.binding.messageId !== email.messageId)
    )
      throw new Error(
        "Email original capture does not match its publication owner and original",
      );
    await snapshotStoredEmailPrediction(tx, email);
    const [previous] = await tx
      .select()
      .from(emailClassificationObservation)
      .where(eq(emailClassificationObservation.emailId, parsed.emailId))
      .orderBy(
        desc(emailClassificationObservation.createdAt),
        desc(emailClassificationObservation.id),
      )
      .limit(1);
    if (previous && sameClassificationObservation(previous, parsed)) {
      const evidence = emailClassificationPublicationEvidence.safeParse(
        previous.publication ?? {},
      );
      if (evidence.success && isEqual(evidence.data, suppliedEvidence)) {
        return previous;
      }
      // A new capture is a new immutable observation, never a retrofit of historical proof.
    }
    const resolutionAuthority: "member" | "automatic" | "unknown" = actor
      ? actor.runId
        ? "automatic"
        : "member"
      : parsed.runId
        ? "automatic"
        : "unknown";
    const [observation] = await tx
      .insert(emailClassificationObservation)
      .values({
        ...parsed,
        id: crypto.randomUUID(),
        publication: suppliedEvidence,
        application:
          parsed.stage === "resolution" && resolutionAuthority === "automatic"
            ? "applied"
            : "observed",
        createdAt: new Date(
          Math.max(Date.now(), (previous?.createdAt.getTime() ?? 0) + 1),
        ),
      })
      .returning();
    if (!observation)
      throw new Error(
        "Email classification observation insert returned no row",
      );
    if (parsed.stage === "resolution" && actor && !actor.runId) {
      const actorKind =
        actor.channel === "system"
          ? ("system" as const)
          : actor.agentId
            ? ("agent" as const)
            : ("member" as const);
      await tx.insert(decision).values(
        Object.entries({
          classification: parsed.classification,
          classificationReason: parsed.reason,
          classificationVersion: parsed.classificationVersion,
        }).map(([field, value]) => ({
          channel: "assignment" as const,
          kind: "set" as const,
          subject: `email:${email.id}`,
          slot: field,
          field,
          value,
          other: null,
          actorKind,
          actorId: actor.agentId ?? actor.userId,
        })),
      );
    }
    if (parsed.stage === "resolution")
      await appendEmailReview(databaseForTransaction(tx), {
        family: "email_relevance",
        subjectId: observation.id,
        emailId: observation.emailId,
        originalId: email.orderMailId,
        checksum: observation.checksum,
        classification: parsed.classification,
        operationId: "resolution",
        verdict: "correct",
        authority: resolutionAuthority,
        actorUserId: actor?.userId ?? null,
        intent: "apply",
        correction: { present: true, value: parsed.classification },
        reason: parsed.reason,
        subject: {
          kind: "email_relevance",
          entity: "email",
          recordId: observation.emailId,
          checksum: observation.checksum,
          observationId: observation.id,
        },
        metadata: { kind: "email_resolution", predictionId: observation.id },
      });
    await recordChange(tx, { kind: "source", categories: ["email"] });
    return observation;
  });
}

/**
 * Called inside the transaction that publishes the effective Email routing.
 * `reconcile: false` is for a writer that reconciles the Email itself. It
 * reads no derived Email column, so inside a Gmail publication it joins
 * without reconciling earlier deferred writes: the next reader or the
 * publication's last reconcile covers both.
 */
export async function recordEmailClassificationApplication(
  db: Database,
  predictionId: string,
  options: { reconcile?: false } = {},
) {
  return joinGmailPublication(db, async (tx) => {
    const [applied] = await tx
      .update(emailClassificationObservation)
      .set({ application: "applied" })
      .where(
        and(
          eq(emailClassificationObservation.id, predictionId),
          ne(emailClassificationObservation.application, "applied"),
        ),
      )
      .returning({ emailId: emailClassificationObservation.emailId });
    if (options.reconcile === false || gmailPublicationTransaction(db)) return;
    const [prediction] = applied
      ? [applied]
      : await tx
          .select({ emailId: emailClassificationObservation.emailId })
          .from(emailClassificationObservation)
          .where(eq(emailClassificationObservation.id, predictionId))
          .limit(1);
    if (prediction)
      await reconcileEmail(databaseForTransaction(tx), prediction.emailId);
  });
}

/** Missing originals retain raw provider diagnostics without inventing a prediction. */
export async function recordEmailRetrievalFailure(
  db: Database,
  input: {
    ledgerPartyId: string;
    mailboxId: string;
    messageId: string;
    runId?: RunId;
    httpStatus: number | null;
    error: string;
  },
) {
  await joinGmailPublication(db, async (tx) => {
    const [existingIdentity] = await lockMailboxMessagesInCanonicalOrder(tx, [
      {
        ledgerPartyId: input.ledgerPartyId,
        provider: "gmail",
        mailboxId: input.mailboxId,
        messageId: input.messageId,
      },
    ]);
    const preservedChecksum =
      existingIdentity?.checksum &&
      !isSentinelMailboxChecksum(existingIdentity.checksum)
        ? existingIdentity.checksum
        : "unavailable";
    const { row } = await findOrCreateWithShortcode(tx, "email", {
      where: and(
        eq(
          emailTable.ledgerPartyId,
          parseEntityId("ledgerParty", input.ledgerPartyId),
        ),
        eq(emailTable.provider, "gmail"),
        eq(emailTable.mailboxId, input.mailboxId),
        eq(emailTable.messageId, input.messageId),
      ),
      values: () => ({
        ledgerPartyId: parseEntityId("ledgerParty", input.ledgerPartyId),
        provider: "gmail",
        mailboxId: input.mailboxId,
        messageId: input.messageId,
        threadId: existingIdentity?.threadId ?? null,
        receivedAt: existingIdentity?.internalDate ?? null,
        sender: existingIdentity?.senderAddress ?? null,
        subject: existingIdentity?.subject ?? null,
        classification: existingIdentity?.classification ?? null,
        classificationVersion: existingIdentity?.classificationVersion ?? null,
        checksum: preservedChecksum,
        status: "pending" as const,
        executionPolicy: "classification_only" as const,
      }),
    });
    if (existingIdentity) {
      await tx
        .update(mailboxMessage)
        .set({
          emailId: row.id,
          compactedAt: null,
          lastSeenAt: new Date(),
        })
        .where(eq(mailboxMessage.id, existingIdentity.id));
    }
    await tx.insert(emailRetrievalFailure).values(
      emailRetrievalFailureInput.parse({
        emailId: row.id,
        runId: input.runId ?? null,
        httpStatus: input.httpStatus,
        error: input.error,
      }),
    );
  });
}

/** Persist a checksum-fenced immutable preview; selection grants no import authority. */
export async function recordEmailCandidateObservation(
  db: Database,
  input: {
    emailId: EmailId;
    preview: EmailCandidatePreview;
    allowPendingClassification?: boolean;
  },
) {
  const preview = emailCandidatePreview.parse(input.preview);
  if (preview.status === "selected") {
    const selected = preview.candidates[preview.decision.selectedIndex ?? -1];
    if (
      !selected ||
      selected.id !== preview.candidateId ||
      !isEqual(selected, preview.candidate)
    )
      throw new Error(
        "Email candidate index does not name its exact evidence candidate",
      );
  }
  return joinGmailPublication(db, async (tx) => {
    const [email] = await tx
      .select()
      .from(emailTable)
      .where(eq(emailTable.id, parseEntityId("email", input.emailId)))
      .for("update")
      .limit(1);
    if (
      !email ||
      !email.orderMailId ||
      (!input.allowPendingClassification &&
        email.classification !== "related") ||
      email.contentClearedAt ||
      email.checksum !== preview.checksum ||
      `${email.provider}:${email.mailboxId}:${email.messageId}` !==
        preview.sourceKey
    )
      throw new Error("Email candidate source changed before persistence");
    const [original] = await readRetainedMail(
      tx,
      {
        ledgerPartyIds: [email.ledgerPartyId],
        mailboxId: email.mailboxId,
        messageId: email.messageId,
        orderMailIds: [email.orderMailId],
      },
      "update",
    );
    if (!original || original.rawChecksum !== preview.checksum)
      throw new Error("Email candidate source changed before persistence");
    const content =
      original.content.bodyHtml ?? original.content.bodyText ?? "";
    if ((await sha256Hex(content)) !== preview.contentChecksum)
      throw new Error("Email candidate source changed before persistence");
    const prepared = await prepareEmailEvidenceCandidates({
      sourceKey: preview.sourceKey,
      checksum: preview.checksum,
      content,
    });
    if (
      JSON.stringify(prepared.candidates) !== JSON.stringify(preview.candidates)
    )
      throw new Error(
        "Email candidate evidence roster changed before persistence",
      );
    if (preview.runId && !isRunLockedInGmailPublication(db, preview.runId)) {
      const [owner] = await tx
        .select()
        .from(run)
        .where(
          and(
            eq(run.id, runEntityId.parse(preview.runId)),
            eq(run.ledgerPartyId, email.ledgerPartyId),
          ),
        )
        .for("update")
        .limit(1);
      if (!owner)
        throw new Error("Email candidate Run ownership does not match");
    }
    const [previous] = await tx
      .select()
      .from(emailCandidateObservation)
      .where(eq(emailCandidateObservation.emailId, email.id))
      .orderBy(
        desc(emailCandidateObservation.createdAt),
        desc(emailCandidateObservation.id),
      )
      .limit(1);
    if (previous && isEqual(previous.preview, preview)) return previous;
    const [record] = await tx
      .insert(emailCandidateObservation)
      .values({ emailId: email.id, runId: preview.runId, preview })
      .returning();
    if (!record)
      throw new Error("Email candidate observation insert returned no row");
    await tx
      .update(emailTable)
      .set({
        funnelPreviewState: preview.status,
        updatedAt: sql`${emailTable.updatedAt}`,
      })
      .where(
        and(
          eq(emailTable.id, email.id),
          eq(emailTable.checksum, preview.checksum),
          sql`${emailTable.funnelPreviewState} IS DISTINCT FROM ${preview.status}`,
        ),
      );
    await recordChange(tx, { kind: "source", categories: ["email"] });
    return record;
  });
}
