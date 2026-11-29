import type { AiChatRequest } from "~/server/ai/policy/feature-identity";

const SELECTION_FRAME =
  "You are given a subject and a shortlist of `id: candidate` lines. Choose exactly one entry's id, or null when none fits. Keep reasoning to one sentence of at most 25 words.";

export const selectionOverflowRequest = (
  rules: string,
  subject: string,
  shortlist: string,
): AiChatRequest => ({
  systemPrompts: [SELECTION_FRAME, rules, `Shortlist:\n${shortlist}`],
  messages: [{ role: "user", content: subject }],
});
