import type { statementEscrowInput } from "@cubby/schemas/statement-answers";

import {
  modelAskFor,
  modelOutput,
  structuredModelInput,
  type ModelInput,
  type ModelOutput,
} from "~/server/ai/model-asks";
import {
  HISTORY_MERCHANT_FEATURE,
  HISTORY_SUPPORT_FEATURE,
  HISTORY_ESCROW_FEATURE,
  MERCHANT_IDENTITY_FEATURE,
  MERCHANT_IDENTITY_SUPPORT_FEATURE,
  LOAN_ESCROW_DISBURSEMENT_FEATURE,
} from "~/server/ai/policy/features";
import { statementAsks } from "~/server/domains/financial-transaction/service/statement-asks";

const { choiceRequest, choiceAnswer } = statementAsks;

const merchantIdentityAsk = modelAskFor(MERCHANT_IDENTITY_FEATURE);
const merchantSupportAsk = modelAskFor(MERCHANT_IDENTITY_SUPPORT_FEATURE);
const escrowAsk = modelAskFor(LOAN_ESCROW_DISBURSEMENT_FEATURE);

/** Freeze the complete prompt and transport parameters before hashing the Ask. */
const merchantIdentityRequest = (input: { merchant: string }): ModelInput =>
  structuredModelInput(
    MERCHANT_IDENTITY_FEATURE,
    MERCHANT_IDENTITY_FEATURE.request(input),
  );
function merchantAnswer(output: unknown) {
  const envelope = modelOutput.safeParse(output);
  const parsed = MERCHANT_IDENTITY_FEATURE.schema.safeParse(
    envelope.success ? envelope.data.value : null,
  );
  return parsed.success ? parsed.data : null;
}
const supportRequest = (input: { merchant: string; proposed: string }) =>
  choiceRequest(MERCHANT_IDENTITY_SUPPORT_FEATURE, JSON.stringify(input));
const escrowRequest = (
  input: NonNullable<ReturnType<typeof statementEscrowInput>>,
) => choiceRequest(LOAN_ESCROW_DISBURSEMENT_FEATURE, JSON.stringify(input));
const supportAnswer = (output: ModelOutput) =>
  choiceAnswer(output, MERCHANT_IDENTITY_SUPPORT_FEATURE.choices) ===
  "supported_business";
const escrowAnswer = (output: ModelOutput) =>
  choiceAnswer(output, LOAN_ESCROW_DISBURSEMENT_FEATURE.choices) ===
  "escrow_disbursement";

export const purchaseAsks = {
  historyMerchant: modelAskFor(HISTORY_MERCHANT_FEATURE),
  historySupport: modelAskFor(HISTORY_SUPPORT_FEATURE),
  historyEscrow: modelAskFor(HISTORY_ESCROW_FEATURE),
  historySupportRequest: (input: Parameters<typeof supportRequest>[0]) =>
    structuredModelInput(
      HISTORY_SUPPORT_FEATURE,
      HISTORY_SUPPORT_FEATURE.request(JSON.stringify(input)),
    ),
  historyEscrowRequest: (input: Parameters<typeof escrowRequest>[0]) =>
    structuredModelInput(
      HISTORY_ESCROW_FEATURE,
      HISTORY_ESCROW_FEATURE.request(JSON.stringify(input)),
    ),
  merchantIdentityAsk,
  merchantIdentityRequest,
  merchantAnswer,
  supportRequest,
  supportAnswer,
  escrowRequest,
  escrowAnswer,
  merchantSupportAsk,
  escrowAsk,
};
