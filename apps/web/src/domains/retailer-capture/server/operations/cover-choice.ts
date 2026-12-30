import {
  FAST_VISION_DECISION_MODEL,
  VISION_DECISION_MODEL,
} from "@cubby/schemas/values/ai/models";

import { createAppError } from "~/server/errors/app-error";

export const coverChoices = [
  "product_photo",
  "wrong_product",
  "logo_or_banner",
  "unusable",
] as const;

const models = [FAST_VISION_DECISION_MODEL, VISION_DECISION_MODEL] as const;

export async function coverChoice(
  choose: (
    model: (typeof models)[number],
  ) => Promise<{ selectedIndex: number | null; probability: number | null }>,
) {
  for (const model of models) {
    try {
      const result = await choose(model);
      const verdict =
        result.selectedIndex === null
          ? undefined
          : coverChoices[result.selectedIndex];
      if (!verdict || result.probability === null) break;
      if (model === FAST_VISION_DECISION_MODEL && result.probability < 0.65)
        continue;
      return { verdict, confidence: result.probability, model };
    } catch {
      // SILENT: fall through from fast Clef to full Clef, which may have a cached answer even when a fresh send is disallowed.
      if (model === VISION_DECISION_MODEL)
        throw createAppError(
          "OPERATION_KIND_UNSUPPORTED",
          "Cover verification unavailable. Leave this cover unresolved and continue with other evidence.",
        );
    }
  }
  throw createAppError(
    "OPERATION_KIND_UNSUPPORTED",
    "Cover verification unavailable. The verifier made no selection. Leave this cover unresolved.",
  );
}
