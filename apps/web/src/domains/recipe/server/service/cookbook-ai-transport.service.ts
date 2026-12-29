import type { ActorContext } from "@cubby/schemas/context";
import type { RunId, RunShortcode } from "@cubby/schemas/identifiers";
import type {
  CookbookDecideInput,
  CookbookDecideOut,
  CookbookExtractStructuredInput,
  CookbookExtractStructuredOut,
  finishCookbookExtractionRunInput,
  finishCookbookExtractionRunOut,
  reportCookbookRunProgressInput,
  reportCookbookRunProgressOut,
  startCookbookExtractionRunInput,
  startCookbookExtractionRunOut,
} from "@cubby/schemas/import-recipe";
import {
  CHAT_CLASSIFIER_MODEL,
  DECISION_MODEL,
  FAST_MODEL,
  FAST_VISION_DECISION_MODEL,
  type OpenAiEffort,
  type SupportedChatModel,
  type SupportedDecisionModel,
  VISION_DECISION_MODEL,
} from "@cubby/schemas/values/ai/models";
import type { AiAvoidedUsage } from "@cubby/schemas/values/ai/pricing";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import type { z } from "zod";

import {
  finishCookbookExtractionRunRecord,
  reportCookbookExtractionProgressRecord,
  resolveCookbookExtractionRunId,
  startCookbookExtractionRunRecord,
} from "~/domains/run/server/repo/ensure-run";
import {
  type DecisionChoiceArgs,
  type DecisionChoiceResult,
  runDecisionChoice,
} from "~/server/ai/decision-model";
import {
  EMBEDDED_IMAGE_MAX_BYTES,
  embeddedImageBytes,
  type DecisionImage,
} from "~/server/ai/policy/decision-choice";
import type { AiChatRequest } from "~/server/ai/policy/feature-identity";
import {
  type AiStructuredFeature,
  COOKBOOK_CHUNK_QA_FEATURE,
  COOKBOOK_EXTRACT_SPANS_ESCALATION_FEATURE,
  COOKBOOK_EXTRACT_SPANS_FEATURE,
  COOKBOOK_IMAGE_TRIAGE_FEATURE,
  COOKBOOK_SECTION_TRIAGE_FEATURE,
} from "~/server/ai/policy/features";
import {
  COOKBOOK_IMAGE_CLASSES,
  COOKBOOK_QA_VERDICTS,
  COOKBOOK_SECTION_CLASSES,
  cookbookChunkQaPrompt,
  cookbookImageTriagePrompt,
  cookbookSectionTriagePrompt,
  cookbookSpansExtractRequest,
  type CookbookSpansPayload,
} from "~/server/ai/policy/prompts/cookbook-extract";
import { runStructuredFeature } from "~/server/ai/run-feature";
import type { AiRunContext } from "~/server/ai/usage";
import type { Database } from "~/server/db";
import { createLogger } from "~/server/observability/log";

const log = createLogger("cookbook.ai-transport");

/** Probabilities inside `[0.40, 0.85]` escalate text decisions from Jev to Clef. */
const COOKBOOK_TEXT_ESCALATION_MIN_PROBABILITY = 0.4;
const COOKBOOK_TEXT_ESCALATION_MAX_PROBABILITY = 0.85;

/** Primary vision classifier for cookbook image triage (never `DECISION_MODEL`). */
export const COOKBOOK_IMAGE_PRIMARY_MODEL: SupportedDecisionModel =
  CHAT_CLASSIFIER_MODEL;

const COOKBOOK_IMAGE_DECISION_LADDER: readonly {
  readonly model: SupportedDecisionModel;
  readonly operation: string;
}[] = [
  { model: COOKBOOK_IMAGE_PRIMARY_MODEL, operation: "cookbook.triage_image" },
  {
    model: FAST_VISION_DECISION_MODEL,
    operation: "cookbook.triage_image.fallback_clef_flash",
  },
  {
    model: VISION_DECISION_MODEL,
    operation: "cookbook.triage_image.fallback_clef",
  },
];

const SUPPORTED_VISION_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

const DATA_URL_RE = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/iu;

export interface CookbookAiTransportContext {
  readonly db: Database;
  readonly actorContext: ActorContext;
}

export interface CookbookAiTransportPorts {
  readonly startRun: typeof startCookbookExtractionRunRecord;
  readonly finishRun: typeof finishCookbookExtractionRunRecord;
  readonly reportProgress?: typeof reportCookbookExtractionProgressRecord;
  readonly resolveRunId: (
    db: Database,
    actor: ActorContext,
    runId: RunShortcode,
  ) => Promise<RunId>;
  readonly runDecisionChoice: (
    args: DecisionChoiceArgs,
  ) => Promise<DecisionChoiceResult>;
  readonly runStructuredFeature: (
    spec: AiStructuredFeature<CookbookSpansPayload>,
    request: AiChatRequest,
    ctx: AiRunContext<CookbookSpansPayload>,
  ) => Promise<CookbookSpansPayload>;
}

const productionCookbookAiTransportPorts: CookbookAiTransportPorts = {
  startRun: startCookbookExtractionRunRecord,
  finishRun: finishCookbookExtractionRunRecord,
  reportProgress: reportCookbookExtractionProgressRecord,
  resolveRunId: resolveCookbookExtractionRunId,
  runDecisionChoice,
  runStructuredFeature,
};

function shouldEscalateTextDecision(result: DecisionChoiceResult): boolean {
  if (result.selectedIndex === null || result.probability === null) return true;
  return (
    result.probability >= COOKBOOK_TEXT_ESCALATION_MIN_PROBABILITY &&
    result.probability <= COOKBOOK_TEXT_ESCALATION_MAX_PROBABILITY
  );
}

function normalizeVisionMime(
  mime: string | undefined,
): "image/png" | "image/jpeg" | "image/webp" | null {
  if (!mime) return null;
  const lowered = mime.trim().toLowerCase();
  const canonical = lowered === "image/jpg" ? "image/jpeg" : lowered;
  if (!SUPPORTED_VISION_MIMES.has(canonical)) return null;
  // SAFETY: membership check against `SUPPORTED_VISION_MIMES` narrows to the three literals.
  return canonical as "image/png" | "image/jpeg" | "image/webp";
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/u;

function buildDecisionImages(
  imageBase64: string | undefined,
  imageMime: string | undefined,
  fallbackMime: string,
  path?: string,
): DecisionImage[] | undefined {
  if (!imageBase64) return undefined;
  const trimmed = imageBase64.trim();
  if (!trimmed) return undefined;
  const dataUrlMatch = DATA_URL_RE.exec(trimmed);
  const rawBase64 = (dataUrlMatch ? dataUrlMatch[2]! : trimmed).replace(
    /\s+/gu,
    "",
  );
  if (!rawBase64 || rawBase64.length % 4 !== 0 || !BASE64_RE.test(rawBase64)) {
    log.warn(
      "Cookbook triage image has invalid base64; falling back to metadata-only triage",
      { path },
    );
    return undefined;
  }
  const contentType = normalizeVisionMime(
    dataUrlMatch?.[1] ?? imageMime ?? fallbackMime,
  );
  if (!contentType) return undefined;
  // The same budget and arithmetic Clef validation applies, so an image this
  // keeps can never fail `validateEmbeddedImages` (CUBBY-34Y).
  const decodedBytes = embeddedImageBytes(rawBase64);
  if (decodedBytes > EMBEDDED_IMAGE_MAX_BYTES) {
    log.warn(
      "Cookbook triage image exceeds 4 MiB vision limit; falling back to metadata-only triage",
      { path, decodedBytes, contentType },
    );
    return undefined;
  }
  return [{ content_type: contentType, base64: rawBase64 }];
}

function mapCookbookReasoning(
  reasoning: CookbookExtractStructuredInput["reasoning"],
  fallback: OpenAiEffort,
): OpenAiEffort {
  switch (reasoning) {
    case "off":
      return "none";
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "high":
      return "high";
    case "default":
    case undefined:
      return fallback;
  }
}

function isEscalationRequestedModel(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  return normalized !== FAST_MODEL && normalized !== "fast";
}

export async function startCookbookExtractionRun(
  db: Database,
  actor: ActorContext,
  input: z.output<typeof startCookbookExtractionRunInput>,
  ports: CookbookAiTransportPorts = productionCookbookAiTransportPorts,
): Promise<z.output<typeof startCookbookExtractionRunOut>> {
  const created = await ports.startRun(db, actor, input);
  return { runId: created.runId };
}

export async function finishCookbookExtractionRun(
  db: Database,
  actor: ActorContext,
  input: z.output<typeof finishCookbookExtractionRunInput>,
  ports: CookbookAiTransportPorts = productionCookbookAiTransportPorts,
): Promise<z.output<typeof finishCookbookExtractionRunOut>> {
  return ports.finishRun(db, actor, input);
}

export async function reportCookbookRunProgress(
  db: Database,
  actor: ActorContext,
  input: z.output<typeof reportCookbookRunProgressInput>,
  ports: CookbookAiTransportPorts = productionCookbookAiTransportPorts,
): Promise<z.output<typeof reportCookbookRunProgressOut>> {
  if (!ports.reportProgress) return { ok: true };
  return ports.reportProgress(db, actor, input);
}

export async function runCookbookDecision(
  ctx: CookbookAiTransportContext,
  input: CookbookDecideInput,
  ports: CookbookAiTransportPorts = productionCookbookAiTransportPorts,
): Promise<CookbookDecideOut> {
  const runId = await ports.resolveRunId(ctx.db, ctx.actorContext, input.runId);
  const baseUsage = {
    db: ctx.db,
    runId,
    interactive: false,
  };

  if (input.kind === "triage_section") {
    const prompt = cookbookSectionTriagePrompt(input);
    const primary = await ports.runDecisionChoice({
      feature: COOKBOOK_SECTION_TRIAGE_FEATURE,
      ...prompt,
      decisionModel: DECISION_MODEL,
      usage: { ...baseUsage, operation: "cookbook.triage_section" },
    });
    let finalResult = primary;
    if (shouldEscalateTextDecision(primary)) {
      try {
        const escalated = await ports.runDecisionChoice({
          feature: COOKBOOK_SECTION_TRIAGE_FEATURE,
          ...prompt,
          decisionModel: VISION_DECISION_MODEL,
          usage: {
            ...baseUsage,
            operation: "cookbook.triage_section.escalate",
          },
        });
        if (escalated.selectedIndex !== null) finalResult = escalated;
      } catch (error) {
        if (primary.selectedIndex === null) throw error;
        log.warn(
          "Cookbook section triage escalation failed; keeping Jev pick",
          {
            docPath: input.doc_path,
            error: getErrorMessage(error),
          },
        );
      }
    }
    const sectionClass =
      finalResult.selectedIndex !== null
        ? (COOKBOOK_SECTION_CLASSES[finalResult.selectedIndex] ??
          "single_recipe")
        : "single_recipe";
    return { kind: "section", class: sectionClass };
  }

  if (input.kind === "qa_chunk") {
    const prompt = cookbookChunkQaPrompt(input);
    const primary = await ports.runDecisionChoice({
      feature: COOKBOOK_CHUNK_QA_FEATURE,
      ...prompt,
      decisionModel: DECISION_MODEL,
      usage: { ...baseUsage, operation: "cookbook.qa_chunk" },
    });
    let finalResult = primary;
    if (shouldEscalateTextDecision(primary)) {
      try {
        const escalated = await ports.runDecisionChoice({
          feature: COOKBOOK_CHUNK_QA_FEATURE,
          ...prompt,
          decisionModel: VISION_DECISION_MODEL,
          usage: {
            ...baseUsage,
            operation: "cookbook.qa_chunk.escalate",
          },
        });
        if (escalated.selectedIndex !== null) finalResult = escalated;
      } catch (error) {
        if (primary.selectedIndex === null) throw error;
        log.warn("Cookbook chunk QA escalation failed; keeping Jev verdict", {
          chunkId: input.chunk_id,
          error: getErrorMessage(error),
        });
      }
    }
    const verdict =
      finalResult.selectedIndex !== null
        ? (COOKBOOK_QA_VERDICTS[finalResult.selectedIndex] ?? "pass")
        : "pass";
    return { kind: "qa", verdict };
  }

  // `triage_image`: vision-capable decision models ONLY (NEVER `DECISION_MODEL`).
  const prompt = cookbookImageTriagePrompt(input);
  const images = buildDecisionImages(
    input.imageBase64,
    input.imageMime,
    input.mime,
    input.path,
  );
  let lastError: unknown;
  for (const rung of COOKBOOK_IMAGE_DECISION_LADDER) {
    try {
      const result = await ports.runDecisionChoice({
        feature: COOKBOOK_IMAGE_TRIAGE_FEATURE,
        ...prompt,
        ...(images ? { images } : {}),
        decisionModel: rung.model,
        usage: { ...baseUsage, operation: rung.operation },
      });
      const imageClass =
        result.selectedIndex === null
          ? undefined
          : COOKBOOK_IMAGE_CLASSES[result.selectedIndex];
      if (!imageClass)
        throw new Error("Vision decision did not select an image class");
      return { kind: "image", class: imageClass };
    } catch (error) {
      lastError = error;
      log.warn("Cookbook image triage model failed", {
        model: rung.model,
        path: input.path,
        error: getErrorMessage(error),
      });
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(
        "Cookbook image triage failed across all vision decision rungs",
      );
}

export async function runCookbookStructuredExtraction(
  ctx: CookbookAiTransportContext,
  input: CookbookExtractStructuredInput,
  ports: CookbookAiTransportPorts = productionCookbookAiTransportPorts,
): Promise<CookbookExtractStructuredOut> {
  const runId = await ports.resolveRunId(ctx.db, ctx.actorContext, input.runId);
  const isEscalation = isEscalationRequestedModel(input.model);
  const baseFeature = isEscalation
    ? COOKBOOK_EXTRACT_SPANS_ESCALATION_FEATURE
    : COOKBOOK_EXTRACT_SPANS_FEATURE;
  const spec: AiStructuredFeature<CookbookSpansPayload> = {
    ...baseFeature,
    maxTokens: Math.min(input.maxTokens, baseFeature.maxTokens),
    effort: mapCookbookReasoning(input.reasoning, baseFeature.effort),
  };
  let actualModel: SupportedChatModel | undefined;
  let capturedUsage: AiAvoidedUsage | undefined;
  const payload = await ports.runStructuredFeature(
    spec,
    cookbookSpansExtractRequest({ system: input.system, user: input.user }),
    {
      db: ctx.db,
      runId,
      interactive: false,
      ...(isEscalation ? { minTier: "standard" as const } : {}),
      operation: isEscalation
        ? "cookbook.extract_spans.escalate"
        : "cookbook.extract_spans",
      onAnswered: (model) => {
        actualModel = model;
      },
      onUsage: (usage) => {
        capturedUsage = usage;
      },
    },
  );
  const usage =
    capturedUsage &&
    (capturedUsage.inputTokens != null || capturedUsage.outputTokens != null)
      ? {
          input_tokens: capturedUsage.inputTokens ?? 0,
          output_tokens: capturedUsage.outputTokens ?? 0,
          cache_read_tokens: capturedUsage.cacheReadTokens ?? 0,
          cache_write_tokens: capturedUsage.cacheWriteTokens ?? 0,
        }
      : undefined;
  return {
    input: payload,
    ...(usage ? { usage } : {}),
    truncated: false,
    actual_model: actualModel ?? spec.model,
  };
}
