import type { WYieldResult } from "@cubby/recipebridge";
import type { WScrapedRecipe } from "@cubby/recipebridge/html";
import { sanitizeSectionName } from "@cubby/schemas/codec";
import {
  type ImportRecipe,
  importRecipeSchema,
} from "@cubby/schemas/import-recipe";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import type { ReadonlyDeep } from "type-fest";

import {
  type HybridIngredientParseOptions,
  parseIngredientLinesHybrid,
} from "~/domains/recipe/server/service/hybrid-ingredient-parser";
import { wRecipeYieldToRecipeYield } from "~/lib/import-recipe-normalizer";
import { runDecisionChoice } from "~/server/ai/decision-model";
import {
  convertPdfToMarkdown,
  type PdfMarkdownPort,
} from "~/server/ai/markdown-conversion";
import type {
  AiChatRequest,
  AiImagePart,
} from "~/server/ai/policy/feature-identity";
import {
  RECIPE_EXTRACT_ESCALATION_FEATURE,
  RECIPE_EXTRACT_STRUCTURED_FEATURE,
  RECIPE_PAGE_GATE_FEATURE,
} from "~/server/ai/policy/features";
import {
  RECIPE_PAGE_GATE_CHOICES,
  type RecipeExtractModelOutput,
  type RecipeExtractRequestInput,
  type RecipePageGateChoice,
  type RecipePageGateInput,
  recipeExtractEscalationRequest,
  recipeExtractRequest,
  recipePageGatePrompt,
} from "~/server/ai/policy/prompts/recipe-import";
import { runStructuredFeature } from "~/server/ai/run-feature";
import type { AiRunContext } from "~/server/ai/usage";
import {
  fetchRecipePageOrScrape,
  hasUsableRecipeContent,
  scrapedToImportRecipe,
  type ScraperFetchOptions,
} from "~/server/clients/scraper";
import { validateExternalHttpUrl } from "~/server/external-fetch";
import { createLogger } from "~/server/observability/log";
import { wasm } from "~/server/wasm";
import { htmlWasm } from "~/server/wasm-html";

const log = createLogger("recipe.unified-import");

const MAX_RECIPE_IMAGES = 4;
const MAX_PDF_BYTES = 20 * 1024 * 1024;
const IMAGE_DATA_URL_RE =
  /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/iu;
const PDF_DATA_URL_PREFIX_RE = /^data:application\/pdf;base64,/iu;

export type UnifiedRecipeImportSource =
  | {
      kind: "url";
      url: string;
    }
  | {
      kind: "html";
      html: string;
      url: string;
    }
  | {
      kind: "text";
      text: string;
      url?: string;
    }
  | {
      kind: "image";
      /** 1 to 4 recipe photos/screenshots as base64 data URLs or public HTTP(S) URLs. */
      images: readonly string[];
      contextText?: string;
    }
  | {
      kind: "pdf";
      /** Base64-encoded PDF bytes (raw base64 or `data:application/pdf;base64,...`). */
      dataBase64: string;
      filename?: string;
    };

export interface UnifiedRecipeImportOptions {
  /** AI context for gating, extraction, escalation, and hybrid ingredient repair. */
  ai?: AiRunContext | null;
  scraperOptions?: ScraperFetchOptions;
  hybridParserOptions?: Omit<HybridIngredientParseOptions, "ai">;
  pdfPort?: PdfMarkdownPort | null;
  /** Test seam for URL fetch + structured scrape. */
  fetchPageOrScrape?: typeof fetchRecipePageOrScrape;
  /** Test seam for HTML structured parse. */
  parseHtmlStructured?: (html: string, url: string) => WScrapedRecipe;
  /** Test seam for HTML-to-readable-Markdown extraction. */
  extractReadableMarkdown?: (html: string) => string;
  /** Test seam for Jev page gate classification. */
  classifyPage?: (
    input: RecipePageGateInput,
    ctx: AiRunContext,
  ) => Promise<{ choice: RecipePageGateChoice; probability: number | null }>;
  /** Test seam for fast (`FAST_MODEL`) structured extraction. */
  extractStructured?: (
    request: AiChatRequest,
    ctx: AiRunContext<RecipeExtractModelOutput>,
  ) => Promise<RecipeExtractModelOutput>;
  /** Test seam for standard (`STANDARD_MODEL`) escalation extraction. */
  extractEscalation?: (
    request: AiChatRequest,
    ctx: AiRunContext<RecipeExtractModelOutput>,
  ) => Promise<RecipeExtractModelOutput>;
  /** Test seam for Workers AI PDF-to-Markdown conversion. */
  convertPdf?: typeof convertPdfToMarkdown;
  /** Test seam for hybrid ingredient parsing. */
  parseIngredientsHybrid?: typeof parseIngredientLinesHybrid;
  /** Test seam for yield string parsing. */
  parseYield?: (raw: string) => ReadonlyDeep<WYieldResult>;
}

const cleanLines = (lines: readonly string[]): string[] =>
  lines.map((line) => line.trim()).filter((line) => line.length > 0);

function validateExtractedRecipe(output: RecipeExtractModelOutput): string[] {
  const issues: string[] = [];
  if (!output.title.trim()) {
    issues.push("Missing recipe title.");
  }
  const sections = output.sections
    .map((section) => ({
      ingredients: cleanLines(section.ingredients),
      instructions: cleanLines(section.instructions),
    }))
    .filter(
      (section) =>
        section.ingredients.length > 0 || section.instructions.length > 0,
    );
  if (sections.length === 0) {
    issues.push(
      "No recipe sections with ingredients or instructions were extracted.",
    );
    return issues;
  }
  const totalIngredients = sections.reduce(
    (sum, s) => sum + s.ingredients.length,
    0,
  );
  const totalInstructions = sections.reduce(
    (sum, s) => sum + s.instructions.length,
    0,
  );
  if (totalIngredients === 0) {
    issues.push("No ingredient lines were extracted.");
  }
  if (totalInstructions === 0) {
    issues.push("No preparation instructions were extracted.");
  }
  return issues;
}

function hasAnyRecipeBody(output: RecipeExtractModelOutput): boolean {
  return output.sections.some(
    (section) =>
      cleanLines(section.ingredients).length > 0 ||
      cleanLines(section.instructions).length > 0,
  );
}

function normalizeImageSources(
  images: readonly string[],
): AiImagePart["source"][] {
  if (images.length === 0) {
    throw new Error("Provide at least one recipe photo or screenshot.");
  }
  if (images.length > MAX_RECIPE_IMAGES) {
    throw new Error(
      `At most ${MAX_RECIPE_IMAGES} recipe photos can be extracted at once.`,
    );
  }
  return images.map((entry, idx) => {
    const trimmed = entry.trim();
    const dataMatch = IMAGE_DATA_URL_RE.exec(trimmed);
    if (dataMatch) {
      const mimeType = dataMatch[1]!.toLowerCase();
      const base64 = dataMatch[2]!.replace(/\s+/gu, "");
      if (!base64) {
        throw new Error(`Image ${idx + 1} has empty base64 data.`);
      }
      return {
        type: "inline",
        value: base64,
        mimeType,
      };
    }
    const validated = validateExternalHttpUrl(trimmed);
    return {
      type: "url",
      value: validated.toString(),
    };
  });
}

function decodeBase64Pdf(dataBase64: string): {
  bytes: Uint8Array;
  cleanBase64: string;
} {
  const cleanBase64 = dataBase64
    .trim()
    .replace(PDF_DATA_URL_PREFIX_RE, "")
    .replace(/\s+/gu, "");
  if (!cleanBase64 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(cleanBase64)) {
    throw new Error("PDF input must be valid base64 data.");
  }
  const bytes = Buffer.from(cleanBase64, "base64");
  if (bytes.byteLength === 0) {
    throw new Error("PDF file is empty.");
  }
  if (bytes.byteLength > MAX_PDF_BYTES) {
    throw new Error("PDF file exceeds the 20 MiB upload limit.");
  }
  return { bytes: new Uint8Array(bytes), cleanBase64 };
}

function modelOutputToImportRecipe(
  output: RecipeExtractModelOutput,
  options: {
    url?: string;
    parseYield: (raw: string) => ReadonlyDeep<WYieldResult>;
  },
): ImportRecipe {
  const yieldText = output.recipe_yield?.trim();
  const parsedYield = yieldText ? options.parseYield(yieldText) : null;
  const structuredYield = parsedYield
    ? wRecipeYieldToRecipeYield(parsedYield.recipe_yield)
    : null;

  const sections = output.sections
    .map((section) => ({
      name: sanitizeSectionName(section.name) ?? undefined,
      ingredients: cleanLines(section.ingredients),
      instructions: cleanLines(section.instructions),
    }))
    .filter(
      (section) =>
        section.ingredients.length > 0 || section.instructions.length > 0,
    );

  const equipment = output.equipment
    ?.map((item) => item.trim())
    .filter(Boolean);
  const notes = output.notes?.map((item) => item.trim()).filter(Boolean);
  const keywords = output.keywords?.map((item) => item.trim()).filter(Boolean);

  return {
    meta: {
      title: output.title.trim() || "Untitled Recipe",
      description: output.description?.trim() || undefined,
      recipe_yield: structuredYield ?? (yieldText || undefined),
      times: output.times,
      equipment: equipment && equipment.length > 0 ? equipment : undefined,
      notes: notes && notes.length > 0 ? notes : undefined,
      category: output.category?.trim() || undefined,
      cuisine: output.cuisine?.trim() || undefined,
      keywords: keywords && keywords.length > 0 ? keywords : undefined,
      author: output.author?.trim() || undefined,
    },
    sections,
    servings:
      structuredYield?.servings?.max != null &&
      structuredYield.servings.max > structuredYield.servings.min
        ? undefined
        : (output.servings ??
          parsedYield?.servings ??
          structuredYield?.servings?.min),
    url: options.url,
  };
}

async function finalizeWithHybridIngredients(
  recipe: ImportRecipe,
  options: UnifiedRecipeImportOptions | undefined,
): Promise<ImportRecipe> {
  const parseHybrid =
    options?.parseIngredientsHybrid ?? parseIngredientLinesHybrid;

  const flatIngredients = recipe.sections.flatMap(
    (section) => section.ingredients,
  );
  if (flatIngredients.length === 0) {
    return importRecipeSchema.parse(recipe);
  }

  const hybridParsed = await parseHybrid(flatIngredients, {
    ...options?.hybridParserOptions,
    ai: options?.ai,
  });

  let cursor = 0;
  const sections = recipe.sections.map((section) => {
    const count = section.ingredients.length;
    const parsedIngredients = hybridParsed.slice(cursor, cursor + count);
    cursor += count;
    return {
      ...section,
      parsedIngredients,
    };
  });

  return importRecipeSchema.parse({
    ...recipe,
    sections,
  });
}

async function extractRecipeWithEscalation(args: {
  fastInput: RecipeExtractRequestInput;
  escalationInput?: RecipeExtractRequestInput;
  ai: AiRunContext;
  options?: UnifiedRecipeImportOptions;
}): Promise<RecipeExtractModelOutput> {
  const runFast =
    args.options?.extractStructured ??
    ((request: AiChatRequest, ctx: AiRunContext<RecipeExtractModelOutput>) =>
      runStructuredFeature(RECIPE_EXTRACT_STRUCTURED_FEATURE, request, ctx));
  const runEscalation =
    args.options?.extractEscalation ??
    ((request: AiChatRequest, ctx: AiRunContext<RecipeExtractModelOutput>) =>
      runStructuredFeature(RECIPE_EXTRACT_ESCALATION_FEATURE, request, ctx));

  let firstAttempt: RecipeExtractModelOutput | undefined;
  let issues: string[];

  try {
    firstAttempt = await runFast(recipeExtractRequest(args.fastInput), {
      ...args.ai,
      operation: `${args.ai.operation}.extractFast`,
    });
    issues = validateExtractedRecipe(firstAttempt);
    if (issues.length === 0) {
      return firstAttempt;
    }
    log.info("Fast recipe extraction had validation gaps; escalating once", {
      kind: args.fastInput.kind,
      issues,
    });
  } catch (error) {
    issues = [`Fast extraction failed: ${getErrorMessage(error)}`];
    log.warn("Fast recipe extraction failed; escalating once", {
      kind: args.fastInput.kind,
      error: getErrorMessage(error),
    });
  }

  const escalated = await runEscalation(
    recipeExtractEscalationRequest(
      args.escalationInput ?? args.fastInput,
      issues,
      firstAttempt,
    ),
    {
      ...args.ai,
      operation: `${args.ai.operation}.extractEscalation`,
      // The fast tier already gave the answer this call corrects.
      minTier: "standard",
    },
  );

  if (!hasAnyRecipeBody(escalated)) {
    throw new Error(
      "Could not extract a usable recipe (no ingredients or instructions were found).",
    );
  }
  return escalated;
}

function pageGateErrorFor(choice: RecipePageGateChoice): Error {
  switch (choice) {
    case "bot_challenge_or_paywall":
      return new Error(
        "This page appears to be behind a paywall or bot check. Paste the recipe text or page HTML from your browser instead.",
      );
    case "roundup_listicle":
      return new Error(
        "This page looks like a recipe roundup or collection rather than a single recipe. Open one specific recipe page and paste its URL.",
      );
    case "non_recipe":
      return new Error(
        "This page does not appear to contain a recipe. Check the URL or paste the recipe text directly.",
      );
    case "usable_recipe":
      return new Error("Unexpected page gate rejection for usable_recipe.");
  }
}

/**
 * Unified single-recipe import pipeline for every source (`url`, `html`, `text`,
 * `image`, `pdf`). Always returns a canonical v2 `ImportRecipe` whose
 * ingredient lines have passed through Pass A Rust WASM + Pass B batched
 * `FAST_MODEL` repair.
 */
export async function importSingleRecipe(
  source: UnifiedRecipeImportSource,
  options?: UnifiedRecipeImportOptions,
): Promise<ImportRecipe> {
  const parseYield =
    options?.parseYield ?? ((raw: string) => wasm.parse_yield(raw));
  const extractReadableMarkdown =
    options?.extractReadableMarkdown ??
    ((html: string) => htmlWasm.extract_readable_markdown(html));

  if (source.kind === "url") {
    const fetchPage = options?.fetchPageOrScrape ?? fetchRecipePageOrScrape;
    const outcome = await fetchPage(source.url, options?.scraperOptions);

    if (outcome.kind === "scraped") {
      return finalizeWithHybridIngredients(outcome.recipe, options);
    }

    const markdown =
      outcome.markdown?.trim() ||
      (outcome.html ? extractReadableMarkdown(outcome.html).trim() : "");

    if (!markdown) {
      throw new Error(
        "No readable recipe content was found at that URL. Paste the recipe text or page HTML instead.",
      );
    }

    const ai = options?.ai;
    if (!ai) {
      throw new Error(
        "No structured recipe markup was found at that URL and AI extraction is unavailable. Paste the page HTML or recipe text instead.",
      );
    }

    const classifyPage =
      options?.classifyPage ??
      (async (input: RecipePageGateInput, ctx: AiRunContext) => {
        const prompt = recipePageGatePrompt(input);
        const result = await runDecisionChoice({
          feature: RECIPE_PAGE_GATE_FEATURE,
          ...prompt,
          usage: {
            ...ctx,
            operation: `${ctx.operation}.pageGate`,
          },
        });
        const choice =
          result.selectedIndex != null
            ? (RECIPE_PAGE_GATE_CHOICES[result.selectedIndex] ?? "non_recipe")
            : "non_recipe";
        return { choice, probability: result.probability };
      });

    const gate = await classifyPage(
      {
        url: outcome.finalUrl,
        title: outcome.title,
        markdown,
      },
      ai,
    );
    if (gate.choice !== "usable_recipe") {
      throw pageGateErrorFor(gate.choice);
    }

    const extracted = await extractRecipeWithEscalation({
      fastInput: {
        kind: "markdown",
        markdown,
        url: outcome.finalUrl,
        title: outcome.title,
      },
      ai,
      options,
    });

    return finalizeWithHybridIngredients(
      modelOutputToImportRecipe(extracted, {
        url: outcome.finalUrl,
        parseYield,
      }),
      options,
    );
  }

  if (source.kind === "html") {
    const validatedUrl = validateExternalHttpUrl(source.url).toString();
    const parseStructured =
      options?.parseHtmlStructured ?? htmlWasm.parse_scraped_recipe;

    let recipe: ImportRecipe | undefined;
    try {
      const scraped = parseStructured(source.html, validatedUrl);
      if (hasUsableRecipeContent(scraped))
        recipe = scrapedToImportRecipe(scraped);
    } catch {
      // SILENT: fall through to readable Markdown + LLM extraction.
    }

    if (recipe) return finalizeWithHybridIngredients(recipe, options);

    const markdown = extractReadableMarkdown(source.html).trim();
    if (!markdown) {
      throw new Error("No readable recipe content found in that HTML.");
    }

    const ai = options?.ai;
    if (!ai) {
      throw new Error(
        "No structured recipe markup was found in that HTML and AI extraction is unavailable.",
      );
    }

    const extracted = await extractRecipeWithEscalation({
      fastInput: {
        kind: "markdown",
        markdown,
        url: validatedUrl,
      },
      ai,
      options,
    });

    return finalizeWithHybridIngredients(
      modelOutputToImportRecipe(extracted, {
        url: validatedUrl,
        parseYield,
      }),
      options,
    );
  }

  if (source.kind === "text") {
    const text = source.text.trim();
    if (!text) {
      throw new Error("Paste recipe text or Markdown to extract.");
    }
    const url = source.url?.trim()
      ? validateExternalHttpUrl(source.url.trim()).toString()
      : undefined;
    const ai = options?.ai;
    if (!ai) {
      throw new Error("AI extraction is unavailable for text import.");
    }

    const extracted = await extractRecipeWithEscalation({
      fastInput: { kind: "text", text, url },
      ai,
      options,
    });

    return finalizeWithHybridIngredients(
      modelOutputToImportRecipe(extracted, { url, parseYield }),
      options,
    );
  }

  if (source.kind === "image") {
    const images = normalizeImageSources(source.images);
    const ai = options?.ai;
    if (!ai) {
      throw new Error("AI extraction is unavailable for recipe photos.");
    }

    const extracted = await extractRecipeWithEscalation({
      fastInput: {
        kind: "image",
        images,
        contextText: source.contextText,
      },
      ai,
      options,
    });

    return finalizeWithHybridIngredients(
      modelOutputToImportRecipe(extracted, { parseYield }),
      options,
    );
  }

  // kind === "pdf"
  const { bytes, cleanBase64 } = decodeBase64Pdf(source.dataBase64);
  const ai = options?.ai;
  if (!ai) {
    throw new Error("AI extraction is unavailable for PDF recipes.");
  }

  const filename = source.filename?.trim() || "recipe.pdf";
  const convertPdf = options?.convertPdf ?? convertPdfToMarkdown;
  const converted = await convertPdf(bytes, filename, options?.pdfPort);

  const inlineDocument = {
    type: "inline" as const,
    value: cleanBase64,
    mimeType: "application/pdf",
  };

  const fastInput: RecipeExtractRequestInput = converted?.markdown
    ? {
        kind: "pdf",
        markdown: converted.markdown,
        filename,
      }
    : {
        kind: "pdf",
        document: inlineDocument,
        filename,
      };

  // Escalation attaches the raw PDF document alongside any extracted Markdown so
  // scanned/complex layouts can be read visually by `STANDARD_MODEL`.
  const escalationInput: RecipeExtractRequestInput = {
    kind: "pdf",
    markdown: converted?.markdown,
    document: inlineDocument,
    filename,
  };

  const extracted = await extractRecipeWithEscalation({
    fastInput,
    escalationInput,
    ai,
    options,
  });

  return finalizeWithHybridIngredients(
    modelOutputToImportRecipe(extracted, { parseYield }),
    options,
  );
}
