import { runEntityId } from "@cubby/schemas/identifiers";
import type { SupportedDecisionModel } from "@cubby/schemas/values/ai/models";

import { readCandidateOwnerEmail } from "~/domains/purchase-import/server/repo/gmail/candidate-source";
import { paidRunPreflight } from "~/domains/purchase-import/server/service/execution-transport";
import { assertRunExecutable } from "~/domains/run/server/repo/execution-context";
import {
  decisionChoiceFitsContext,
  decisionModelFor,
  runDecisionChoice,
} from "~/server/ai/decision-model";
import {
  MAILBOX_TRIAGE_FEATURE,
  type AiDecisionFeature,
} from "~/server/ai/policy/features";
import type { Database } from "~/server/db";

import { gmailExecutionPolicy } from "../../repo/gmail/execution-policy";
import type { EmailCandidateChoice } from "./candidate-extraction";

const MAILBOX_ORDER_CANDIDATE_FEATURE = {
  ...MAILBOX_TRIAGE_FEATURE,
  feature: "mailbox-order-candidate",
  promptVersion: "2026-10-10.1",
} satisfies AiDecisionFeature;

export async function productionCandidateChoice(
  db: Database,
  runId: string,
  input: { emailId: string; ledgerPartyId: string },
) {
  const email = await readCandidateOwnerEmail(db, input);
  if (!email) throw new Error("Email candidate owner is unavailable");
  await gmailExecutionPolicy(db, runId, email);
  let model: SupportedDecisionModel | null = null;
  const choose: EmailCandidateChoice = async (prompt) => {
    if (!decisionChoiceFitsContext(prompt))
      return {
        selectedIndex: null,
        confidence: "high",
        probability: 0,
        ranked: [],
      };
    const executionRunId = runEntityId.parse(runId);
    const question = {
      ...prompt,
      feature: MAILBOX_ORDER_CANDIDATE_FEATURE,
      usage: {
        db,
        runId: executionRunId,
        operation: "mailbox-order-candidate",
        beforeIncludedRequest: async () => {
          await assertRunExecutable(db, executionRunId);
        },
        beforePaidRequest: paidRunPreflight(db, executionRunId),
      },
    };
    model = decisionModelFor(question);
    const result = await runDecisionChoice({
      ...question,
      onAnswered: (answered) => {
        model = answered;
      },
    });
    if (result.probability === null) {
      return {
        selectedIndex: null,
        confidence: "low",
        probability: 0,
        ranked: [],
      };
    }
    return { ...result, probability: result.probability };
  };
  return {
    choose,
    get model() {
      return model;
    },
    promptVersion: MAILBOX_ORDER_CANDIDATE_FEATURE.promptVersion,
  };
}
