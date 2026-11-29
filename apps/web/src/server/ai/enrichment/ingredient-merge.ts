// AI-assisted ingredient merge suggestions
//
// EPUB imports create near-duplicate ingredients that string matching can't
// catch (scallion≈green onion, cilantro≈coriander, garbanzo≈chickpea).
// `merge-shortlist.ts` assembles a lexical+semantic shortlist; this asks the
// decision tier to pick exactly one target in a single call via
// `runAiSelection` (no agentic search loop). Suggestions only — merge is
// destructive, so the user confirms.
import {
  type IngredientId,
  type IngredientShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import { createLogger } from "@cubby/worker-tracing";

import { settleDecisionWorkItems } from "~/server/ai/decision-model";
import { type AiCallOwner } from "~/server/ai/policy/call-owner";
import { INGREDIENT_MERGE_FEATURE } from "~/server/ai/policy/features";
import type { MergeShortlistEntry } from "~/server/ai/policy/prompts/ingredient-selection";
import { runAiSelection } from "~/server/ai/selection";
import type { Database } from "~/server/db";

import {
  buildMergeShortlist,
  ingredientMergeSpec,
  type MergeShortlistPort,
} from "./merge-shortlist";

const log = createLogger("suggestIngredientMergeBatch");

export interface IngredientMergeAiPort {
  select: typeof runAiSelection<MergeShortlistEntry>;
}

const productionIngredientMergeAiPort: IngredientMergeAiPort = {
  select: runAiSelection,
};

export type { IngredientMergeSuggestion } from "./proposals";
import type { IngredientMergeSuggestion } from "./proposals";

/**
 * Suggest an existing ingredient to merge a bare/imported one into. Read-only —
 * returns a candidate (or null) for the user to confirm; merges nothing.
 *
 * `shortlistPort` is a test-only seam over {@link buildMergeShortlist}'s own
 * lexical/semantic ports; production callers never pass it.
 */
export async function suggestIngredientMerge(
  db: Database,
  source: { id: IngredientId; name: string },
  owner: AiCallOwner,
  ai: IngredientMergeAiPort = productionIngredientMergeAiPort,
  shortlistPort?: MergeShortlistPort,
): Promise<IngredientMergeSuggestion> {
  const { candidates: shortlist, semanticUnavailable } =
    await buildMergeShortlist(db, source, owner, 20, shortlistPort);
  if (shortlist.length === 0) {
    return {
      target: null,
      confidence: "low",
      reasoning: "No duplicate found.",
      ...(semanticUnavailable ? { semanticUnavailable } : {}),
    };
  }

  const { selected, confidence, reasoning } = await ai.select(
    ingredientMergeSpec,
    {
      subject: INGREDIENT_MERGE_FEATURE.subject(source.name),
      candidates: shortlist,
      usage: {
        db,
        ...owner,
        operation: "suggestIngredientMerge",
        cacheStatus: "none",
        entity: { entityKind: "ingredient", entityId: source.id },
      },
    },
  );

  if (!selected) {
    return {
      target: null,
      confidence,
      reasoning: reasoning || "No duplicate found.",
      ...(semanticUnavailable ? { semanticUnavailable } : {}),
    };
  }
  return {
    target: {
      id: selected.id,
      shortcode: parseShortcodeFor("ingredient", selected.shortcode),
      name: selected.name,
    },
    confidence,
    reasoning,
    ...(semanticUnavailable ? { semanticUnavailable } : {}),
  };
}

interface IngredientMergeBatchSuggestion extends IngredientMergeSuggestion {
  source: { id: IngredientId; shortcode: IngredientShortcode; name: string };
}

/** Batch {@link suggestIngredientMerge} for the workbench's "Suggest merges". */
export async function suggestIngredientMergeBatch(
  db: Database,
  sources: { id: IngredientId; shortcode: IngredientShortcode; name: string }[],
  owner: AiCallOwner,
): Promise<IngredientMergeBatchSuggestion[]> {
  const capped = sources.slice(0, 20);
  const out: IngredientMergeBatchSuggestion[] = [];
  const results = await settleDecisionWorkItems(capped, (s) =>
    suggestIngredientMerge(db, s, owner),
  );
  results.forEach((result, j) => {
    const source = capped[j]!;
    if (result.status === "fulfilled") {
      out.push({ source, ...result.value });
    } else {
      log.error(`${source.name} failed`, { error: result.reason });
      out.push({
        source,
        target: null,
        confidence: "low",
        reasoning: "Lookup failed.",
      });
    }
  });
  return out;
}
