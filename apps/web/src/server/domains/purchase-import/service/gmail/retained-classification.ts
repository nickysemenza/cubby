import { emailReclassifyResult } from "@cubby/schemas/email-actions";
import {
  MAILBOX_RESEARCH_VERSION,
  retainedMailClassificationWait,
} from "@cubby/schemas/mailbox-research";

import type { Database } from "~/server/db";
import type { OwnedEmail } from "~/server/domains/purchase-import/repo/gmail/reclassify-state";
import { readRetainedClassificationQuestion } from "~/server/domains/purchase-import/repo/gmail/retained-classification-admission";
import { canClassifyRetainedMail } from "~/server/domains/purchase-import/repo/gmail/session-classification-read";
import type { RunRow } from "~/server/domains/run/repo/ai-work-state";
import { RUN_EXECUTE_PASS } from "~/server/domains/run/repo/run-execution";
import {
  AskAbandonedError,
  AskExhaustedError,
  withAsk,
} from "~/server/kernel/api";
import { askEnvelope, inputHashOf } from "~/server/kernel/envelope";
import { WorkEvidenceObsoleteError } from "~/server/kernel/work-errors";

import { publishGmailEvidence } from "../../repo/gmail/admitted-source";
import {
  recordEmailClassificationApplication,
  recordEmailClassificationObservation,
} from "../../repo/gmail/observations";
import { isHistoryClassificationAvailable } from "./ingest";
import { uncertainMailAsk } from "./uncertain-mail";

async function isAvailable(db: Database, email: OwnedEmail) {
  return (
    (await canClassifyRetainedMail(db, email.id)) &&
    (await isHistoryClassificationAvailable(db, email))
  );
}

/** Apply the Ask's durable verdict to its exact retained revision. */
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
  if (owner.trigger !== "scheduled" || !(await isAvailable(db, email)))
    return result("frozen");
  const question = {
    owner: { ledgerPartyId: email.ledgerPartyId, mailboxId: email.mailboxId },
    message: { messageId: email.messageId, checksum: email.checksum },
  };
  const inputHash = await inputHashOf(askEnvelope(uncertainMailAsk, question));
  const saved = await readRetainedClassificationQuestion(db, inputHash);
  if (saved?.stopped) return result("frozen");
  let exhausted = false;
  if (saved?.output == null && !saved?.sentWithoutAnswer) {
    if (answerOnly) return result("frozen");
    try {
      await withAsk(db, uncertainMailAsk, question, {
        runId: owner.id,
        pass: { name: RUN_EXECUTE_PASS, key: owner.id },
        record: { entity: "email", id: email.id },
        retryUnsent: true,
        waitForUnknown: true,
      });
    } catch (error) {
      if (
        error instanceof AskAbandonedError ||
        error instanceof WorkEvidenceObsoleteError
      )
        return result("frozen");
      if (!(error instanceof AskExhaustedError)) throw error;
      exhausted = true;
    }
  }
  return (
    (await publishGmailEvidence(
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
        if (!current || !(await isAvailable(tx, current)))
          return result("frozen");
        const live = await readRetainedClassificationQuestion(tx, inputHash);
        if (!live || live.stopped) return result("frozen");
        const answer =
          live.output == null
            ? undefined
            : uncertainMailAsk.output.parse(live.output);
        const wait = live.sentWithoutAnswer
          ? retainedMailClassificationWait.sent
          : exhausted
            ? retainedMailClassificationWait.exhausted
            : undefined;
        // Disposal selects effective Unrelated Emails, so a saved negative stays evidence for review.
        const classification =
          answer?.disposition === "classified" && answer.relevance === "related"
            ? "related"
            : "uncertain";
        const reason =
          answer?.disposition === "classified"
            ? classification === "related"
              ? `Isolated classification: ${answer.kind}`
              : retainedMailClassificationWait.unrelated
            : answer
              ? retainedMailClassificationWait[
                  answer.reason === "classifier_unavailable"
                    ? "exhausted"
                    : answer.reason
                ]
              : wait;
        if (!reason) return result("frozen");
        const observation = await recordEmailClassificationObservation(tx, {
          emailId: current.id,
          runId: owner.id,
          checksum: current.checksum,
          classification,
          stage: "model",
          reason,
          classificationVersion: MAILBOX_RESEARCH_VERSION,
          promptVersion: uncertainMailAsk.promptVersion,
        });
        publication.recordObservation(observation);
        await recordEmailClassificationApplication(tx, observation.id);
        return result(
          classification === current.classification ? "confirmed" : "replaced",
          classification,
        );
      },
    )) ?? result("frozen")
  );
}
