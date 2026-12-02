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
import { sha256Hex } from "@cubby/shared/sha256";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import { isEqual } from "es-toolkit";
import { z } from "zod";

import { scrubErrorMessage } from "~/lib/error-diagnostics";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  withHouseholdWrite,
} from "~/server/db/helpers/core";
import {
  emailClassificationObservation,
  emailCandidateObservation,
  emailRetrievalFailure,
  email as emailTable,
  runFinding,
  run,
} from "~/server/db/schema";
import { appendEmailReview } from "~/server/domains/email/repo/email-review-write";
import { emailPurchaseAssociationsSql } from "~/server/domains/email/repo/email-sql";
import { readRetainedMail } from "~/server/domains/mail/repo/retained-mail";
import {
  publishRunFinding,
  resolveRunFindingRow,
} from "~/server/domains/run/repo/run-finding";
import { recordChange } from "~/server/generic/changes/repo/change";
import { findOrCreateWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { assertWorkflowEffect } from "~/server/workflows/runs/execution";

import {
  deferEmailStateReconcile,
  joinGmailPublication,
} from "./admitted-source";

/** {@link withHouseholdWrite}, joining an enclosing Gmail publication instead. */
const publicationHouseholdWrite = <T>(
  db: Database,
  work: (tx: DrizzleTransaction) => Promise<T>,
) => joinGmailPublication(db, work, withHouseholdWrite);

/** The caller holds the Email lock; stored unknown telemetry remains unknown. */
export async function snapshotStoredEmailPrediction(
  tx: DrizzleTransaction,
  email: typeof emailTable.$inferSelect,
) {
  if (email.classification === null) return null;
  const stage = emailClassificationObservationInput.shape.stage.safeParse(
    email.classificationStage,
  );

  const history = await tx
    .select()
    .from(emailClassificationObservation)
    .where(eq(emailClassificationObservation.emailId, email.id))
    .orderBy(desc(emailClassificationObservation.createdAt));
  // A stored prediction can describe re-retrieved bytes rather than Email’s
  // first observation; do not fabricate a duplicate at the original checksum.
  const previous = history.find(
    (row) =>
      row.classification === email.classification &&
      row.stage === (stage.success ? stage.data : null) &&
      row.reason === email.classificationReason &&
      row.classificationVersion === email.classificationVersion,
  );
  if (previous) return previous;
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
  const { append, evidenceRow, recordIdentity } =
    await import("~/server/kernel/api");
  const { emailPredictionEvidence } =
    await import("~/server/domains/email/repo/email-state");
  const values = {
    ...emailClassificationObservationInput.parse({
      emailId: email.id,
      runId: owner?.id ?? null,
      checksum: email.checksum,
      classification: email.classification,
      stage: stage.success ? stage.data : null,
      reason: email.classificationReason,
      classificationVersion: email.classificationVersion,
    }),
    createdAt: new Date(
      Math.max(Date.now(), (history[0]?.createdAt.getTime() ?? 0) + 1),
    ),
  };
  const id = recordIdentity(
    { kind: "emailState", key: email.id },
    "EmailClassificationObservation",
    JSON.stringify({ ...values, createdAt: undefined }),
  );
  await append(databaseForTransaction(tx), [
    evidenceRow(emailPredictionEvidence, { ...values, id }),
  ]);
  const [snapshot] = await tx
    .select()
    .from(emailClassificationObservation)
    .where(eq(emailClassificationObservation.id, id));
  if (!snapshot)
    throw new Error("Email historical prediction insert returned no row");
  await recordChange(tx, { kind: "source", categories: ["email"] });
  return snapshot;
}

const acceptedAssociationConflictSummary =
  "Email was classified unrelated despite an accepted Purchase association";

/** Retire only findings whose current Email no longer has the conflict. */
async function reconcileAcceptedAssociationFindings(
  tx: DrizzleTransaction,
  emailId: EmailId,
): Promise<boolean> {
  const [current] = await tx
    .select({
      classification: emailTable.classification,
      checksum: emailTable.checksum,
      hasAssociation: sql<boolean>`EXISTS (
        SELECT 1 FROM (${emailPurchaseAssociationsSql()}) association
      )`,
    })
    .from(emailTable)
    .where(eq(emailTable.id, emailId))
    .for("update")
    .limit(1);
  if (!current) return false;
  const conflictStillCurrent =
    current.classification === "unrelated" && current.hasAssociation;
  if (conflictStillCurrent) return true;

  const stale = await tx
    .select({ id: runFinding.id })
    .from(runFinding)
    .where(
      and(
        eq(runFinding.entityKind, "email"),
        eq(runFinding.entityId, emailId),
        eq(runFinding.kind, "other"),
        eq(runFinding.summary, acceptedAssociationConflictSummary),
        eq(runFinding.active, true),
        eq(runFinding.status, "pending"),
      ),
    )
    .for("update");
  for (const finding of stale)
    await resolveRunFindingRow(tx, finding.id, {
      verdict: "correct",
      intent: "history",
      authority: "automatic",
      actorUserId: null,
      status: "superseded",
      metadata: {
        kind: "email_classification_conflict_no_longer_current",
        classification: current.classification,
        currentChecksum: current.checksum,
        acceptedPurchaseAssociation: current.hasAssociation,
      },
    });
  return false;
}

/** The current Email state and accepted Purchase association own this finding. */
export async function reconcileEmailAcceptedAssociationFindings(
  db: Database,
  emailId: EmailId,
) {
  return publicationHouseholdWrite(db, (tx) =>
    reconcileAcceptedAssociationFindings(tx, emailId),
  );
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

/** Append predictions independently of effective routing and member labels. */
export async function recordEmailClassificationObservation(
  db: Database,
  input: z.input<typeof emailClassificationObservationInput>,
  actor?: ActorContext,
  publication?: EmailClassificationPublicationEvidence,
) {
  const parsed = emailClassificationObservationInput.parse(input);
  const suppliedEvidence = emailClassificationPublicationEvidence.parse(
    publication ?? {},
  );
  const capture = suppliedEvidence.originalCapture;
  return publicationHouseholdWrite(db, async (tx) => {
    const [initial] = await tx
      .select()
      .from(emailTable)
      .where(eq(emailTable.id, parseEntityId("email", parsed.emailId)))
      .limit(1);
    if (!initial)
      throw new Error("Email classification observation has no Email");
    if (parsed.runId) {
      const [owner] = await tx
        .select()
        .from(run)
        .where(
          and(
            eq(run.id, runEntityId.parse(parsed.runId)),
            eq(run.ledgerPartyId, initial.ledgerPartyId),
          ),
        )
        .for("update")
        .limit(1);
      if (!owner)
        throw new Error(
          "Email classification observation Run ownership does not match",
        );
    }
    const [email] = await tx
      .select()
      .from(emailTable)
      .where(eq(emailTable.id, initial.id))
      .for("update")
      .limit(1);
    if (!email || email.ledgerPartyId !== initial.ledgerPartyId)
      throw new Error("Email classification observation ownership changed");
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
    const { append, evidenceRow, recordIdentity, decide, recordSubject } =
      await import("~/server/kernel/api");
    const { emailPredictionEvidence } =
      await import("~/server/domains/email/repo/email-state");
    const id = recordIdentity(
      { kind: "emailState", key: email.id },
      "EmailClassificationObservation",
      JSON.stringify({
        previousId: previous?.id ?? null,
        ...parsed,
        publication: suppliedEvidence,
      }),
    );
    await append(databaseForTransaction(tx), [
      evidenceRow(emailPredictionEvidence, {
        ...parsed,
        id,
        publication: suppliedEvidence,
        application:
          parsed.stage === "resolution" && resolutionAuthority === "automatic"
            ? "applied"
            : "observed",
        createdAt: new Date(
          Math.max(Date.now(), (previous?.createdAt.getTime() ?? 0) + 1),
        ),
      }),
    ]);
    const [observation] = await tx
      .select()
      .from(emailClassificationObservation)
      .where(eq(emailClassificationObservation.id, id));
    if (parsed.stage === "resolution" && actor && !actor.runId)
      await decide(
        databaseForTransaction(tx),
        actor,
        Object.entries({
          classification: parsed.classification,
          classificationReason: parsed.reason,
          classificationVersion: parsed.classificationVersion,
        }).map(([field, value]) => ({
          channel: "assignment" as const,
          kind: "set" as const,
          subject: recordSubject("email", email.id),
          field,
          value,
          scopes: [{ kind: "emailState", key: email.id }],
        })),
      );
    if (!observation)
      throw new Error(
        "Email classification observation insert returned no row",
      );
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
    // A review conflict is a worklist filter, not a Run finding. Retain it only
    // as a Run finding when the observation itself provides the contradiction.
    if (parsed.conflict?.kind === "accepted_unrelated" && parsed.runId)
      await publishRunFinding(tx, {
        runId: runEntityId.parse(parsed.runId),
        ledgerPartyId: email.ledgerPartyId,
        entityId: email.id,
        entityKind: "email",
        kind: "other",
        summary:
          "Email was classified unrelated despite an accepted Purchase association",
        evidenceFingerprint: `email-classification:${observation.id}:${observation.checksum ?? "unknown"}`,
        // A conflict is not an executable fix; any other payload here made
        // the Run's findings unreadable (2026-11-09).
        proposedFix: null,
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
  return joinGmailPublication(
    db,
    async (tx) => {
      const rows = await tx
        .update(emailClassificationObservation)
        .set({ application: "applied" })
        .where(
          and(
            eq(emailClassificationObservation.id, predictionId),
            ne(emailClassificationObservation.application, "applied"),
          ),
        )
        .returning();
      const emailIds = rows.length
        ? [...new Set(rows.map((row) => row.emailId))]
        : (
            await tx
              .select({ emailId: emailClassificationObservation.emailId })
              .from(emailClassificationObservation)
              .where(eq(emailClassificationObservation.id, predictionId))
              .limit(1)
          ).map((row) => row.emailId);
      if (!emailIds.length) return;
      const { emitWrites, reconcileNow } = await import("~/server/kernel/api");
      const scopes = rows.map((row) => ({
        kind: "emailState",
        key: row.emailId,
      }));
      const database = databaseForTransaction(tx);
      if (rows.length)
        await emitWrites(database, {
          table: emailClassificationObservation,
          ids: [predictionId],
          columns: ["application"],
          discovers: scopes,
          after: rows,
        });
      const shouldReconcile =
        options.reconcile !== false && !deferEmailStateReconcile(db, emailIds);
      if (shouldReconcile)
        await reconcileNow(
          database,
          emailIds.map((key) => ({ kind: "emailState", key })),
        );
      if (shouldReconcile)
        for (const emailId of emailIds)
          await reconcileAcceptedAssociationFindings(tx, emailId);
    },
    withHouseholdWrite,
    { deferred: true },
  );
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
  await publicationHouseholdWrite(db, async (tx) => {
    // A lapsed claim's failed read may be its own abort; only a live owner records it.
    await assertWorkflowEffect(databaseForTransaction(tx));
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
        checksum: "unavailable",
        status: "pending" as const,
        executionPolicy: "classification_only" as const,
      }),
    });
    await tx.insert(emailRetrievalFailure).values(
      emailRetrievalFailureInput.parse({
        emailId: row.id,
        runId: input.runId ?? null,
        httpStatus: input.httpStatus,
        error: scrubErrorMessage(input.error),
      }),
    );
  });
}

/** Persist a checksum-fenced immutable preview; selection grants no import authority. */
export async function recordEmailCandidateObservation(
  db: Database,
  input: { emailId: EmailId; preview: EmailCandidatePreview },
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
  return publicationHouseholdWrite(db, async (tx) => {
    const [email] = await tx
      .select()
      .from(emailTable)
      .where(eq(emailTable.id, parseEntityId("email", input.emailId)))
      .for("update")
      .limit(1);
    if (
      !email ||
      !email.orderMailId ||
      email.classification !== "related" ||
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
    const { prepareEmailEvidenceCandidates } =
      await import("~/server/domains/purchase-import/repo/gmail/evidence-candidates");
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
    if (preview.runId) {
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
    await recordChange(tx, { kind: "source", categories: ["email"] });
    return record;
  });
}
