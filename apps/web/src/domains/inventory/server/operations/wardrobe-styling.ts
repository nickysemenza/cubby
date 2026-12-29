import type {
  WardrobeStyleProviderInput,
  WardrobeStyleProviderOut,
} from "@cubby/schemas/wardrobe";

import { WARDROBE_STYLING_FEATURE } from "~/server/ai/policy/features";
import { runStructuredFeature } from "~/server/ai/run-feature";

export async function generateWardrobeStyles(
  input: WardrobeStyleProviderInput,
): Promise<WardrobeStyleProviderOut> {
  try {
    return await runStructuredFeature(
      WARDROBE_STYLING_FEATURE,
      WARDROBE_STYLING_FEATURE.request(input),
      {
        operation: "styleWardrobe",
        interactive: true,
        funding: "openai_credit",
        ownAsk: true,
        applicationCache: false,
      },
    );
  } catch {
    // SILENT: Provider errors can include the member's request or image data.
    throw new Error(
      "AI styling is unavailable. You can still build a look manually.",
    );
  }
}
