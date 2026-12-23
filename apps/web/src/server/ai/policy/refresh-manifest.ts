import {
  aiRefreshManifest,
  type AiRefreshManifest,
  type AiProvenance,
} from "@cubby/schemas/ai-evaluation";
import { MAILBOX_RESEARCH_VERSION } from "@cubby/schemas/mailbox-research";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { z } from "zod";

import {
  FIELD_SUGGESTION_FEATURE,
  MAILBOX_TRIAGE_FEATURE,
  MAILBOX_RELEVANCE_FEATURE,
  SELECTION_OVERFLOW_FEATURE,
} from "./features";
import { fieldDecisionRows } from "./field-decisions";

/** The features whose changed policy refreshes stored automatic work. */
const automaticFeatures = [
  MAILBOX_TRIAGE_FEATURE,
  MAILBOX_RELEVANCE_FEATURE,
  FIELD_SUGGESTION_FEATURE,
  SELECTION_OVERFLOW_FEATURE,
];
const fieldPolicyKey = (entity: string, field: string) =>
  `field:${entity}.${field}`;

/** Field work depends on review and automatic assignment policy as well as inference. */
function fieldPolicyFingerprint(
  row: ReturnType<typeof fieldDecisionRows>[number],
) {
  return sha256Hex(
    JSON.stringify({
      mode: row.mode,
      apply: row.apply,
      fillOnly: row.fillOnly,
      // Omitted when undefined, so only fields declaring it change fingerprint.
      undecided: row.undecided,
      bestGuess: row.bestGuess,
      rules: row.rules,
      options: row.options,
      basis: row.basis,
      prompt: row.prompt,
      roster: row.roster,
    }),
  );
}

let compiled: Promise<AiRefreshManifest> | undefined;

/**
 * The manifest is a function of static declarations, so it is hashed once per
 * isolate; every evaluation used to rehash every feature and field policy.
 * Callers receive a copy and may not mutate the shared result.
 */
export async function compiledRefreshManifest(): Promise<AiRefreshManifest> {
  // A failed compile is not cached; the next caller recompiles.
  compiled ??= compileRefreshManifest().catch((error: unknown) => {
    compiled = undefined;
    throw error;
  });
  return structuredClone(await compiled);
}

async function compileRefreshManifest(): Promise<AiRefreshManifest> {
  const entries: AiRefreshManifest = {};
  const templates = new Map<string, unknown>([
    [
      MAILBOX_TRIAGE_FEATURE.feature,
      {
        prompt: MAILBOX_TRIAGE_FEATURE.prompt("Synthetic message"),
        routingVersion: MAILBOX_RESEARCH_VERSION,
      },
    ],
    [
      MAILBOX_RELEVANCE_FEATURE.feature,
      {
        request: MAILBOX_RELEVANCE_FEATURE.request("Synthetic message"),
        schema: z.toJSONSchema(MAILBOX_RELEVANCE_FEATURE.schema),
        routingVersion: MAILBOX_RESEARCH_VERSION,
      },
    ],
    [
      SELECTION_OVERFLOW_FEATURE.feature,
      {
        request: SELECTION_OVERFLOW_FEATURE.request(
          "Synthetic rules",
          "Synthetic subject",
          "synthetic-option",
        ),
        schema: z.toJSONSchema(SELECTION_OVERFLOW_FEATURE.schema),
      },
    ],
  ]);
  for (const feature of automaticFeatures) {
    entries[feature.feature] = {
      promptVersion: feature.promptVersion,
      generation: 0,
      policyFingerprint: await sha256Hex(
        JSON.stringify({
          tier: feature.tier,
          model: feature.model,
          effort: "effort" in feature ? feature.effort : null,
          maxTokens: "maxTokens" in feature ? feature.maxTokens : null,
          promptVersion: feature.promptVersion,
          template: templates.get(feature.feature),
        }),
      ),
    };
  }
  for (const row of fieldDecisionRows()) {
    if (!row.field || !row.entity) continue;
    entries[fieldPolicyKey(row.entity, row.field)] = {
      promptVersion: row.promptVersion,
      generation: 0,
      policyFingerprint: await fieldPolicyFingerprint(row),
    };
  }
  return aiRefreshManifest.parse(entries);
}

export function dependencyStamps(
  manifest: AiRefreshManifest,
  features: readonly string[],
): AiProvenance["dependencies"] {
  return [...new Set(features)]
    .sort()
    .flatMap((feature) =>
      manifest[feature] ? [{ feature, ...manifest[feature] }] : [],
    );
}
