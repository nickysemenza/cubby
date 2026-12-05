import { chatgptContract } from "~/contracts/chatgpt.contract";
import { requireChatGptPlan } from "~/server/ai/chatgpt/client";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const chatgptHandlers = implementOperationDomain(chatgptContract, {
  authorizationHost: async (context) =>
    (
      await requireChatGptPlan((await context.currentParty())?.id, true)
    ).authorizationHost(),
  connect: async (context, input) =>
    (
      await requireChatGptPlan((await context.currentParty())?.id, true)
    ).authorizePlan(input),
});
