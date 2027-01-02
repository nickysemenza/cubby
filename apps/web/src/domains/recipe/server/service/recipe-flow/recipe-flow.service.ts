import type { RecipeId } from "@cubby/schemas/identifiers";
import {
  type RecipeFlowAiPlan,
  type RecipeFlowArtifact,
  type RecipeFlowGenerateInput,
  type RecipeFlowPlan,
  type RecipeFlowWarning,
  recipeFlowArtifactSchema,
  safeNormalizeRecipeFlowAiPlan,
} from "@cubby/schemas/recipe-flow";
import type { RawRecipeOutput as RecipeOut } from "@cubby/schemas/recipe-raw-read";

import {
  flowPromptInput,
  listConsistentFlowCandidates,
  productionRecipeFlowReadPorts,
  recipeFlowContentFingerprint,
  recipeFlowOrThrow,
  type RecipeFlowReadPorts,
} from "~/domains/recipe/server/repo/recipe-flow-state";
import { validateRecipeFlowPlan } from "~/domains/recipe/server/repo/recipe-flow-validation";
import { type AiCallOwner } from "~/server/ai/policy/call-owner";
import { RECIPE_FLOW_PRIMARY_FEATURE } from "~/server/ai/policy/features";
import { runStructuredFeature } from "~/server/ai/run-feature";
import { type AiRunContext, recordFeatureUsage } from "~/server/ai/usage";
import type { Database } from "~/server/db";

interface RecipeFlowPorts extends RecipeFlowReadPorts {
  readonly recordFeatureUsage: typeof recordFeatureUsage;
  readonly generateRecipeFlow: (
    recipeJson: string,
    guidance: string | null,
    ctx: AiRunContext<RecipeFlowAiPlan>,
  ) => Promise<RecipeFlowAiPlan>;
}

const productionRecipeFlowPorts: RecipeFlowPorts = {
  ...productionRecipeFlowReadPorts,
  recordFeatureUsage,
  generateRecipeFlow: (recipeJson, guidance, ctx) =>
    runStructuredFeature(
      RECIPE_FLOW_PRIMARY_FEATURE,
      RECIPE_FLOW_PRIMARY_FEATURE.request(recipeJson, guidance),
      ctx,
    ),
};

// The public router accepts a recipe shortcode, then resolves it at its
// boundary. Flow persistence and AI-usage records intentionally keep the UUID.
type RecipeFlowGenerateRequest = Omit<RecipeFlowGenerateInput, "id"> & {
  id: RecipeId;
};

type RecipeFlowCandidateSuggestion =
  | {
      ok: true;
      plan: RecipeFlowPlan;
      warnings: RecipeFlowWarning[];
    }
  | {
      ok: false;
      issues: string[];
    };

function assessRecipeFlowCandidate(
  recipe: RecipeOut,
  candidate: RecipeFlowAiPlan,
): RecipeFlowCandidateSuggestion {
  const normalized = safeNormalizeRecipeFlowAiPlan(candidate);
  if (!normalized.success) {
    return {
      ok: false,
      issues: normalized.error.issues.map((issue) => {
        const path = issue.path.join(".");
        return path ? `${path}: ${issue.message}` : issue.message;
      }),
    };
  }

  if (!normalized.data.walkthrough) {
    return {
      ok: false,
      issues: ["generated recipe flow is missing its walkthrough"],
    };
  }

  const validation = validateRecipeFlowPlan(recipe, normalized.data);
  return validation.ok
    ? {
        ok: true,
        plan: normalized.data,
        warnings: validation.warnings,
      }
    : validation;
}

async function recordFlowCacheHit(
  db: Database,
  recipeId: RecipeId,
  owner: AiCallOwner,
  ports: RecipeFlowPorts,
): Promise<void> {
  await ports.recordFeatureUsage(
    RECIPE_FLOW_PRIMARY_FEATURE,
    {
      db,
      ...owner,
      operation: "generateRecipeFlow",
      entity: { entityKind: "recipe", entityId: recipeId },
    },
    { transport: "cache", durationMs: 0, cacheStatus: "hit" },
  );
}

export async function generateRecipeFlow(
  db: Database,
  input: RecipeFlowGenerateRequest,
  owner: AiCallOwner,
  ports: RecipeFlowPorts = productionRecipeFlowPorts,
): Promise<RecipeFlowArtifact> {
  const [recipe, candidates] = await Promise.all([
    recipeFlowOrThrow(db, input.id, ports),
    listConsistentFlowCandidates(db, input.id, ports),
  ]);
  const latest = candidates[0];
  const guidance =
    input.guidance === undefined
      ? (latest?.result.guidance ?? null)
      : input.guidance;
  const promptInput = flowPromptInput(recipe);
  const fingerprint = await recipeFlowContentFingerprint(promptInput, guidance);
  const current = candidates.find(
    (candidate) =>
      candidate.inputFingerprint === fingerprint &&
      candidate.result.contentFingerprint === fingerprint,
  );
  if (current && !input.force) {
    await recordFlowCacheHit(db, input.id, owner, ports);
    return current.result;
  }

  let answeredModel: string = RECIPE_FLOW_PRIMARY_FEATURE.model;
  let assessed:
    | { candidate: RecipeFlowAiPlan; result: RecipeFlowCandidateSuggestion }
    | undefined;
  const candidate = await ports.generateRecipeFlow(
    JSON.stringify(promptInput, null, 2),
    guidance,
    {
      db,
      ...owner,
      operation: "generateRecipeFlow",
      cacheStatus: "miss",
      entity: { entityKind: "recipe", entityId: input.id },
      // A forced regenerate must also skip the AI Gateway's response cache:
      // the request body is unchanged, so an unforced call would be served
      // the very flow the user asked to replace.
      force: input.force,
      answerRevision: {
        contentFingerprint: fingerprint,
        guidance,
        ...(input.force ? { regeneration: crypto.randomUUID() } : {}),
      },
      validate: (plan) => {
        const result = assessRecipeFlowCandidate(recipe, plan);
        assessed = { candidate: plan, result };
        return result;
      },
      onAnswered: (model) => {
        answeredModel = model;
      },
    },
  );
  const suggestion =
    assessed?.candidate === candidate
      ? assessed.result
      : assessRecipeFlowCandidate(recipe, candidate);
  if (!suggestion.ok) {
    throw new Error(
      `Generated recipe flow is invalid: ${suggestion.issues.join("; ")}`,
    );
  }
  return recipeFlowArtifactSchema.parse({
    plan: suggestion.plan,
    guidance,
    warnings: suggestion.warnings,
    contentFingerprint: fingerprint,
    model: answeredModel,
    promptVersion: RECIPE_FLOW_PRIMARY_FEATURE.promptVersion,
    generatedAt: new Date(),
  });
}
