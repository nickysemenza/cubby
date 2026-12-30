import type { emailClassificationObservationInput } from "@cubby/schemas/email-observations";
import { runEntityId } from "@cubby/schemas/identifiers";
import type { SupportedDecisionModel } from "@cubby/schemas/values/ai/models";
import type { z } from "zod";

import { paidRunPreflight } from "~/domains/purchase-import/server/service/execution-transport";
import { assertRunExecutable } from "~/domains/run/server/repo/execution-context";
import {
  decisionChoiceFitsContext,
  decisionModelFor,
  type DecisionChoiceResult,
  runDecisionChoice,
} from "~/server/ai/decision-model";
import {
  MAILBOX_RELEVANCE_FEATURE,
  MAILBOX_TRIAGE_FEATURE,
} from "~/server/ai/policy/features";
import { mailTriageChoices } from "~/server/ai/policy/prompts/mail";
import { runStructuredFeature } from "~/server/ai/run-feature";
import type { Database } from "~/server/db";

import { gmailRelevanceAllowed } from "../../repo/gmail/execution-policy";
import type { MailRelevance } from "./relevance";
import type { MailTriage } from "./triage";

export type GmailClassificationCall = Pick<
  z.output<typeof emailClassificationObservationInput>,
  "model" | "promptVersion" | "operation"
>;

type OnClassificationCall = (call: GmailClassificationCall) => void;

/** The Email a call is for; a message with no row yet has none. */
const emailEntity = (emailId: string | null | undefined) =>
  emailId ? { entityKind: "email", entityId: emailId } : null;

/**
 * `decisionModel` is an explicit replay override; omitted routes by question
 * input. `emailId` attributes the call's usage to the Email being classified.
 */
export const productionMailTriage =
  (
    db: Database,
    runId: string,
    onCall?: OnClassificationCall,
    decisionModel?: SupportedDecisionModel,
    emailId?: string | null,
  ): MailTriage =>
  async (subject) => {
    const prompt = MAILBOX_TRIAGE_FEATURE.prompt(subject);
    if (!decisionChoiceFitsContext(prompt)) return "uncertain";
    const executionRunId = runEntityId.parse(runId);
    const question = {
      ...prompt,
      feature: MAILBOX_TRIAGE_FEATURE,
      decisionModel,
      usage: {
        db,
        runId: executionRunId,
        operation: "mailbox-triage",
        entity: emailEntity(emailId),
        beforeIncludedRequest: async () => {
          await assertRunExecutable(db, executionRunId);
        },
        beforePaidRequest: paidRunPreflight(db, executionRunId),
      },
    };
    let model = decisionModelFor(question);
    const result = await runDecisionChoice({
      ...question,
      onAnswered: (answered) => {
        model = answered;
      },
    });
    onCall?.({
      model,
      promptVersion: MAILBOX_TRIAGE_FEATURE.promptVersion,
      operation: "mailbox-triage",
    });
    return mailTriageClassification(result);
  };

export function mailTriageClassification({
  selectedIndex,
  confidence,
}: Pick<DecisionChoiceResult, "selectedIndex" | "confidence">) {
  if (selectedIndex === null) return "uncertain";
  const choice = mailTriageChoices[selectedIndex] ?? "uncertain";
  return choice === "unrelated" && confidence !== "high" ? "uncertain" : choice;
}

export const productionMailRelevance =
  (
    db: Database,
    runId: string,
    onCall?: OnClassificationCall,
    emailId?: string | null,
  ): MailRelevance =>
  async (request) => {
    if (!(await gmailRelevanceAllowed(db, runId)))
      throw new Error(
        "Classification-only Gmail Runs cannot use the relevance model.",
      );
    const executionRunId = runEntityId.parse(runId);
    let answeredModel: string = MAILBOX_RELEVANCE_FEATURE.model;
    const result = await runStructuredFeature(
      MAILBOX_RELEVANCE_FEATURE,
      request,
      {
        db,
        runId: executionRunId,
        operation: "mailbox-relevance",
        entity: emailEntity(emailId),
        beforeIncludedRequest: async () => {
          await assertRunExecutable(db, executionRunId);
        },
        beforePaidRequest: paidRunPreflight(db, executionRunId),
        onAnswered: (model) => {
          answeredModel = model;
        },
      },
    );
    onCall?.({
      model: answeredModel,
      promptVersion: MAILBOX_RELEVANCE_FEATURE.promptVersion,
      operation: "mailbox-relevance",
    });
    return result;
  };
