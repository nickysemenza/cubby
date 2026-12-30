import { VISION_DECISION_MODEL } from "@cubby/schemas/values/ai/models";

import { createAppError } from "~/server/errors/app-error";

export const coverChoices = [
  "product_photo",
  "wrong_product",
  "logo_or_banner",
  "unusable",
] as const;

export async function coverChoice(
  choose: (
    model: typeof VISION_DECISION_MODEL,
  ) => Promise<{ selectedIndex: number | null; probability: number | null }>,
) {
  let result: { selectedIndex: number | null; probability: number | null };
  try {
    result = await choose(VISION_DECISION_MODEL);
  } catch {
    throw createAppError(
      "OPERATION_KIND_UNSUPPORTED",
      "Cover verification unavailable. Leave this cover unresolved and continue with other evidence.",
    );
  }
  const verdict =
    result.selectedIndex === null
      ? undefined
      : coverChoices[result.selectedIndex];
  if (!verdict || result.probability === null)
    throw createAppError(
      "OPERATION_KIND_UNSUPPORTED",
      "Cover verification unavailable. The verifier made no selection. Leave this cover unresolved.",
    );
  return {
    verdict,
    confidence: result.probability,
    model: VISION_DECISION_MODEL,
  };
}
