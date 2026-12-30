// AI-assisted USDA food matching
//
// Cookbook ingredients ("AP flour", "orange juice") rarely match the USDA
// description verbatim, and raw name-search is dominated by branded products.
// `usda-shortlist.ts` assembles a shortlist from v2 WASM-derived query
// variants (`canonicalName`, `form`, `edibleState`, `brand`); this asks the
// decision tier to pick exactly one candidate in a single call via
// `runAiSelection` (no agentic search loop).
import type { Confidence } from "@cubby/schemas/ai";
import type { IngredientId } from "@cubby/schemas/identifiers";
import type { UsdaFoodListRow } from "@cubby/schemas/usda";

import { type AiCallOwner } from "~/server/ai/policy/call-owner";
import { USDA_FOOD_SUGGEST_FEATURE } from "~/server/ai/policy/features";
import type { UsdaShortlistEntry } from "~/server/ai/policy/prompts/ingredient-selection";
import { runAiSelection } from "~/server/ai/selection";
import type { Database } from "~/server/db";

import {
  buildUsdaQueryProfile,
  buildUsdaShortlist,
  usdaFoodSpec,
  type UsdaIngredientHint,
  type UsdaLookupPort,
  type UsdaQueryProfile,
} from "./usda-shortlist";

export type { UsdaIngredientHint, UsdaLookupPort } from "./usda-shortlist";

export interface UsdaFoodSuggestion {
  food: UsdaFoodListRow | null;
  confidence: Confidence;
  reasoning: string;
}

export interface UsdaMatchAiPort {
  select: typeof runAiSelection<UsdaShortlistEntry>;
}

const productionUsdaMatchAiPort: UsdaMatchAiPort = { select: runAiSelection };

const formatSubjectDescriptor = (
  ingredientName: string,
  profile: UsdaQueryProfile,
): string => {
  const qualifiers = [
    profile.canonicalName.toLowerCase() !== ingredientName.trim().toLowerCase()
      ? `canonical: ${profile.canonicalName}`
      : null,
    profile.form ? `form: ${profile.form}` : null,
    profile.edibleState ? `state: ${profile.edibleState}` : null,
    profile.brand ? `brand: ${profile.brand}` : null,
  ].filter(Boolean);
  return qualifiers.length > 0
    ? `${ingredientName} (${qualifiers.join(", ")})`
    : ingredientName;
};

/**
 * Shortlist USDA foods ourselves ({@link buildUsdaShortlist}), then ask the
 * decision tier to pick exactly one in a single call. Returns the
 * full chosen food (with inferred unit mappings) so callers can link it
 * without a re-fetch, or null when nothing fits.
 */
export async function suggestUsdaFood(
  usdaService: UsdaLookupPort,
  db: Database,
  ingredientName: string,
  opts: {
    owner: AiCallOwner;
    ingredientId?: IngredientId;
    hint?: UsdaIngredientHint;
  },
  ai: UsdaMatchAiPort = productionUsdaMatchAiPort,
): Promise<UsdaFoodSuggestion> {
  const profile = buildUsdaQueryProfile(ingredientName, opts.hint);
  const shortlist = await buildUsdaShortlist(
    usdaService,
    ingredientName,
    25,
    opts.hint,
    profile,
  );
  if (shortlist.length === 0) {
    return {
      food: null,
      confidence: "low",
      reasoning: "No USDA candidates found.",
    };
  }

  const descriptor = formatSubjectDescriptor(ingredientName, profile);
  const { selected, confidence, reasoning } = await ai.select(usdaFoodSpec, {
    subject: USDA_FOOD_SUGGEST_FEATURE.subject(descriptor),
    candidates: shortlist,
    usage: {
      db,
      ...opts.owner,
      operation: "suggestUsdaFood",
      cacheStatus: "none",
      entity: opts.ingredientId
        ? { entityKind: "ingredient", entityId: opts.ingredientId }
        : null,
    },
  });

  if (!selected) {
    return {
      food: null,
      confidence,
      reasoning: reasoning || "No suitable match found.",
    };
  }
  return { food: selected.food, confidence, reasoning };
}
