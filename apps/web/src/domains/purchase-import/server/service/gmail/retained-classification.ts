import { emailReclassifyResult } from "@cubby/schemas/email-actions";
import {
  MAILBOX_RESEARCH_VERSION,
  retainedMailClassificationWait,
} from "@cubby/schemas/mailbox-research";

import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import type { OwnedEmail } from "~/domains/purchase-import/server/repo/gmail/reclassify-state";
import { readRetainedClassificationQuestion } from "~/domains/purchase-import/server/repo/gmail/retained-classification-admission";
import type { RunRow } from "~/domains/run/server/repo/ai-work-state";
import {
  answerInputHashOf,
  buildAnswerEnvelope,
} from "~/server/ai/repo/model-answer";
import type { Database } from "~/server/db";
import { WorkEvidenceObsoleteError } from "~/server/errors/work-errors";
import { wakePurchaseDiscovery } from "~/server/worker/background-jobs";

import { publishGmailEvidence } from "../../repo/gmail/admitted-source";
import {
  recordEmailClassificationApplication,
  recordEmailClassificationObservation,
} from "../../repo/gmail/observations";
import {
  runUncertainMailClassification,
  uncertainMailAsk,
} from "./uncertain-mail";

/** Apply the direct Answer verdict to its exact retained revision. */
export async function classifyRetainedEmail(
  db: Database,
  owner: RunRow,
  email: OwnedEmail,
  answerOnly: boolean,
) {
  const result = (
    outcome: "frozen" | "confirmed" | "replaced",
    classification = email.classification,
  ) =>
    emailReclassifyResult.parse({
      id: email.shortcode,
      outcome,
      classification,
      stage: outcome === "frozen" ? email.classificationStage : "model",
      conflict: false,
      error: null,
    });
  if (owner.trigger !== "scheduled") return result("frozen");
  const question = {
    owner: { ledgerPartyId: email.ledgerPartyId, mailboxId: email.mailboxId },
    message: { messageId: email.messageId, checksum: email.checksum },
  };
  const inputHash = await answerInputHashOf(
    buildAnswerEnvelope(uncertainMailAsk, question),
  );
  const saved = await readRetainedClassificationQuestion(db, email, inputHash);
  if (!saved) return result("frozen");
  if (saved.output == null) {
    if (answerOnly || !saved.mayRequest) return result("frozen");
    try {
      await runUncertainMailClassification(db, question, {
        runId: owner.id,
        record: { entity: "email", id: email.id },
      });
    } catch (error) {
      if (error instanceof WorkEvidenceObsoleteError) return result("frozen");
      throw error;
    }
  }
  const outcome = await publishGmailEvidence(
    db,
    {
      ...question.owner,
      messageId: email.messageId,
      expected: email,
      runId: owner.id,
      executionPolicy: "classification_only",
      sessionClassification: true,
      recordHandlingReceipt: false,
    },
    async (tx, current, publication) => {
      if (!current) return result("frozen");
      const live = await readRetainedClassificationQuestion(
        tx,
        current,
        inputHash,
      );
      if (live?.output == null) return result("frozen");
      const savedAnswer = uncertainMailAsk.output.parse(live.output);
      // Cached negative answers may predate completeness checks. This path
      // has only retained normalized bodies, so it cannot verify a negative.
      const answer =
        savedAnswer.disposition === "classified" &&
        savedAnswer.relevance === "unrelated"
          ? ({ disposition: "exception", reason: "ambiguous" } as const)
          : savedAnswer;
      const classification =
        answer.disposition === "classified" ? answer.relevance : "uncertain";
      const reason =
        answer.disposition === "classified"
          ? `Isolated classification: ${answer.kind}`
          : retainedMailClassificationWait[
              answer.reason === "classifier_unavailable"
                ? "exhausted"
                : answer.reason
            ];
      const observation = await recordEmailClassificationObservation(
        tx,
        {
          emailId: current.id,
          runId: owner.id,
          checksum: current.checksum,
          classification,
          stage: "model",
          reason,
          classificationVersion: MAILBOX_RESEARCH_VERSION,
          promptVersion: uncertainMailAsk.promptVersion,
        },
        undefined,
        undefined,
        current,
      );
      publication.recordObservation(observation);
      await recordEmailClassificationApplication(tx, observation.id);
      return result(
        classification === current.classification ? "confirmed" : "replaced",
        classification,
      );
    },
  );
  if (outcome && outcome.outcome !== "frozen") {
    await reconcileEmail(db, email.id);
  }
  // A newly related Email is ready for Mail import now, not at the next tick.
  if (outcome?.outcome === "replaced" && outcome.classification === "related")
    await wakePurchaseDiscovery("retained_reclassified_related");
  return outcome ?? result("frozen");
}
