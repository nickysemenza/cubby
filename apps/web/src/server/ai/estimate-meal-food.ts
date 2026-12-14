import {
  type MealFoodEstimateInput,
  type MealFoodEstimateOut,
  mealFoodEstimateOut,
} from "@cubby/schemas/ai";

import { MEAL_FOOD_ESTIMATE_FEATURE } from "~/server/ai/policy/features";
import type { MealFoodEstimateModelOutput } from "~/server/ai/policy/prompts/meal-food-estimate";
import {
  runStructuredFeature,
  type StructuredRunPorts,
} from "~/server/ai/run-feature";
import type { AiRunContext } from "~/server/ai/usage";
import { inspectImageFile } from "~/server/domains/image/repo/image-integrity";
import { constraintViolation } from "~/server/errors/app-error";

const MAX_MEAL_FOOD_JPEG_BYTES = 10 * 1024 * 1024;
const MAX_MEAL_FOOD_JPEG_BASE64_LENGTH =
  Math.ceil(MAX_MEAL_FOOD_JPEG_BYTES / 3) * 4;
const MAX_ESTIMATE_KCAL = 20_000;
const MAX_ESTIMATE_MACRO_GRAMS = 2_000;

const JPEG_DATA_URL_PREFIX = /^data:image\/jpeg;base64,/iu;
const ANY_DATA_URL_PREFIX = /^data:/iu;

async function inspectRenderableJpeg(bytes: Uint8Array): Promise<void> {
  const inspected = await inspectImageFile(bytes, "image/jpeg");
  if (inspected.detectedContentType !== "image/jpeg") {
    constraintViolation("Meal photo must be a JPEG image.");
  }
}

async function normalizeJpegBase64(
  raw: string | undefined,
  inspectJpeg: (bytes: Uint8Array) => Promise<void>,
): Promise<string | undefined> {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  let payload = trimmed;
  if (JPEG_DATA_URL_PREFIX.test(payload)) {
    payload = payload.replace(JPEG_DATA_URL_PREFIX, "");
    if (!payload.trim()) {
      constraintViolation(
        "Meal photo must be valid base64-encoded JPEG bytes.",
      );
    }
  } else if (ANY_DATA_URL_PREFIX.test(payload)) {
    constraintViolation("Meal photo must be a JPEG image.");
  }

  const encoded = payload.replace(/\s+/gu, "");
  if (
    !encoded ||
    encoded.length > MAX_MEAL_FOOD_JPEG_BASE64_LENGTH ||
    encoded.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)
  ) {
    constraintViolation(
      "Meal photo must be valid base64-encoded JPEG bytes within 10 MiB.",
    );
  }

  const bytes = Buffer.from(encoded, "base64");
  if (
    bytes.byteLength === 0 ||
    bytes.byteLength > MAX_MEAL_FOOD_JPEG_BYTES ||
    bytes.toString("base64") !== encoded
  ) {
    constraintViolation(
      "Meal photo must be valid base64-encoded JPEG bytes within 10 MiB.",
    );
  }

  if (
    bytes.byteLength < 3 ||
    bytes[0] !== 0xff ||
    bytes[1] !== 0xd8 ||
    bytes[2] !== 0xff
  ) {
    constraintViolation("Meal photo must be a JPEG image.");
  }

  await inspectJpeg(bytes);
  return encoded;
}

function validateMealFoodEstimate(
  candidate: MealFoodEstimateModelOutput,
): { ok: true } | { ok: false; issues: string[] } {
  const issues: string[] = [];
  if (!candidate.name.trim()) {
    issues.push("name must be a non-empty food name");
  }
  if (!candidate.assumptions.trim()) {
    issues.push(
      "assumptions must briefly state portion and ingredient assumptions",
    );
  }
  if (
    !Number.isFinite(candidate.kcal) ||
    candidate.kcal < 0 ||
    candidate.kcal > MAX_ESTIMATE_KCAL
  ) {
    issues.push(
      `kcal must be a finite number between 0 and ${MAX_ESTIMATE_KCAL}`,
    );
  }
  for (const [field, value] of [
    ["protein", candidate.protein],
    ["carbs", candidate.carbs],
    ["fat", candidate.fat],
  ] as const) {
    if (
      !Number.isFinite(value) ||
      value < 0 ||
      value > MAX_ESTIMATE_MACRO_GRAMS
    ) {
      issues.push(
        `${field} must be a finite gram amount between 0 and ${MAX_ESTIMATE_MACRO_GRAMS}`,
      );
    }
  }
  return issues.length === 0 ? { ok: true } : { ok: false, issues };
}

function roundKcal(value: number): number {
  const rounded = Math.round(value);
  return Object.is(rounded, -0) ? 0 : rounded;
}

function roundMacro(value: number): number {
  const rounded = Math.round(value * 10) / 10;
  return Object.is(rounded, -0) ? 0 : rounded;
}

interface EstimateMealFoodPorts {
  structuredRunPorts?: StructuredRunPorts;
  inspectJpeg?: (bytes: Uint8Array) => Promise<void>;
}

/**
 * Produces one editable nutrition estimate from a provided JPEG photo and/or
 * voice transcript or manual description. Never reads private health/meal
 * context, never persists personal media/text, and never writes meal rows.
 */
export async function estimateMealFood(
  input: MealFoodEstimateInput,
  ctx: Pick<
    AiRunContext<MealFoodEstimateModelOutput>,
    "db" | "runId" | "interactive" | "funding" | "planAndPaidOnly"
  >,
  ports?: EstimateMealFoodPorts,
): Promise<MealFoodEstimateOut> {
  const description = input.description?.trim() || undefined;
  const jpegBase64 = await normalizeJpegBase64(
    input.jpegBase64,
    ports?.inspectJpeg ?? inspectRenderableJpeg,
  );
  if (!description && !jpegBase64) {
    constraintViolation("Provide a food description, a JPEG photo, or both.");
  }

  const request = MEAL_FOOD_ESTIMATE_FEATURE.request({
    description,
    jpegBase64,
  });

  const runCtx: AiRunContext<MealFoodEstimateModelOutput> = {
    db: ctx.db,
    ...(ctx.runId
      ? { runId: ctx.runId }
      : { interactive: ctx.interactive ?? true }),
    ...(ctx.funding ? { funding: ctx.funding } : {}),
    ...(ctx.planAndPaidOnly ? { planAndPaidOnly: ctx.planAndPaidOnly } : {}),
    operation: "estimateMealFood",
    cacheStatus: "none",
    // Ephemeral one-time estimate: never upload personal photos to R2 via
    // retainModelMedia, never persist prompts/answers in ModelAsk/ModelAnswer,
    // and never store them in the response cache.
    ownAsk: true,
    applicationCache: false,
    validate: validateMealFoodEstimate,
  };

  const raw = await runStructuredFeature(
    MEAL_FOOD_ESTIMATE_FEATURE,
    request,
    runCtx,
    ports?.structuredRunPorts,
  );

  return mealFoodEstimateOut.parse({
    name: raw.name.trim(),
    kcal: roundKcal(raw.kcal),
    protein: roundMacro(raw.protein),
    carbs: roundMacro(raw.carbs),
    fat: roundMacro(raw.fat),
    assumptions: raw.assumptions.trim(),
  });
}
