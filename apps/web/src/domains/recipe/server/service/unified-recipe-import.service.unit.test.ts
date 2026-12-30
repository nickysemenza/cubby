import type { ImportRecipe } from "@cubby/schemas/import-recipe";
import { describe, expect, it, vi } from "vite-plus/test";

import type { AiChatRequest } from "~/server/ai/policy/feature-identity";
import type { RecipeExtractModelOutput } from "~/server/ai/policy/prompts/recipe-import";
import type { AiRunContext } from "~/server/ai/usage";

import { importSingleRecipe } from "./unified-recipe-import.service";

const mockAiCtx = (): AiRunContext => ({
  operation: "recipe.testUnifiedImport",
  interactive: true,
});

const SYNTHETIC_EXTRACTED: RecipeExtractModelOutput = {
  title: "Synthetic Garlic Flatbread",
  description: "Crisp stovetop flatbread.",
  recipe_yield: "Makes 6 flatbreads, serves 4",
  servings: 4,
  times: {
    prep: "15 min",
    prep_minutes: 15,
    cook: "10 min",
    cook_minutes: 10,
  },
  equipment: ["Cast-iron skillet"],
  notes: ["Best served warm."],
  sections: [
    {
      name: "Dough",
      ingredients: ["2 cups all-purpose flour", "1 tsp kosher salt"],
      instructions: ["Mix dough and rest 10 minutes."],
    },
    {
      name: "Topping",
      ingredients: ["2 tbsp olive oil"],
      instructions: ["Brush with oil and cook in skillet."],
    },
  ],
};

describe("unified-recipe-import.service", () => {
  it("uses the $0 structured scrape fast path for URLs with JSON-LD and runs hybrid ingredient parsing", async () => {
    const scrapedRecipe: ImportRecipe = {
      meta: { title: "Synthetic Soup" },
      sections: [
        {
          ingredients: ["2 cups vegetable broth", "1 cup lentils"],
          instructions: ["Simmer until tender."],
        },
      ],
      url: "https://recipes.example.test/soup",
    };

    const classifyPage = vi.fn();
    const extractStructured = vi.fn();

    const result = await importSingleRecipe(
      { kind: "url", url: "https://recipes.example.test/soup" },
      {
        ai: mockAiCtx(),
        fetchPageOrScrape: vi.fn(async () => ({
          kind: "scraped" as const,
          recipe: scrapedRecipe,
          finalUrl: "https://recipes.example.test/soup",
        })),
        classifyPage,
        extractStructured,
      },
    );

    expect(result.meta.title).toBe("Synthetic Soup");
    expect(result.sections[0]?.parsedIngredients).toHaveLength(2);
    expect(result.sections[0]?.parsedIngredients?.[0]?.items[0]?.name).toBe(
      "vegetable broth",
    );
    expect(classifyPage).not.toHaveBeenCalled();
    expect(extractStructured).not.toHaveBeenCalled();
  });

  it.each([
    ["bot_challenge_or_paywall", /paywall or bot check/iu],
    ["roundup_listicle", /roundup or collection/iu],
    ["non_recipe", /does not appear to contain a recipe/iu],
  ] as const)(
    "rejects URL when Jev page gate classifies it as %s",
    async (choice, pattern) => {
      const extractStructured = vi.fn();
      await expect(
        importSingleRecipe(
          { kind: "url", url: "https://recipes.example.test/blocked" },
          {
            ai: mockAiCtx(),
            fetchPageOrScrape: vi.fn(async () => ({
              kind: "unstructured" as const,
              markdown: "# Access Denied\nPlease verify you are human.",
              title: "Blocked",
              finalUrl: "https://recipes.example.test/blocked",
              directFailureReason: "no schema",
            })),
            classifyPage: vi.fn(async () => choice),
            extractStructured,
          },
        ),
      ).rejects.toThrow(pattern);

      expect(extractStructured).not.toHaveBeenCalled();
    },
  );

  it("extracts unstructured URLs via readable Markdown -> Jev gate -> fast model -> escalation on empty validation", async () => {
    const extractStructured = vi.fn(
      async (): Promise<RecipeExtractModelOutput> => ({
        title: "Synthetic Garlic Flatbread",
        sections: [{ ingredients: [], instructions: [] }],
      }),
    );
    const extractEscalation = vi.fn(async () => SYNTHETIC_EXTRACTED);

    const result = await importSingleRecipe(
      { kind: "url", url: "https://blog.example.test/flatbread" },
      {
        ai: mockAiCtx(),
        fetchPageOrScrape: vi.fn(async () => ({
          kind: "unstructured" as const,
          html: "<article><h1>Synthetic Garlic Flatbread</h1><p>2 cups all-purpose flour, 1 tsp kosher salt. Mix and cook.</p></article>",
          title: "Synthetic Garlic Flatbread",
          finalUrl: "https://blog.example.test/flatbread",
          directFailureReason: "no json-ld",
        })),
        classifyPage: vi.fn(async () => "usable_recipe" as const),
        extractStructured,
        extractEscalation,
      },
    );

    expect(extractStructured).toHaveBeenCalledTimes(1);
    expect(extractEscalation).toHaveBeenCalledTimes(1);
    // Regression: the escalation started again on the fast tier.
    expect(extractEscalation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ minTier: "standard" }),
    );
    expect(result.meta.title).toBe("Synthetic Garlic Flatbread");
    expect(result.servings).toBe(4);
    expect(result.sections).toHaveLength(2);
    expect(result.sections[0]?.parsedIngredients).toHaveLength(2);
    expect(result.meta.recipe_yield).toMatchObject({
      value: 6,
      unit: "flatbread",
    });
  });

  it("falls back to readable Markdown + LLM extraction for non-schema HTML paste", async () => {
    const extractStructured = vi.fn(async () => SYNTHETIC_EXTRACTED);
    const result = await importSingleRecipe(
      {
        kind: "html",
        url: "https://blog.example.test/flatbread",
        html: "<html><body><main><h1>Synthetic Garlic Flatbread</h1><p>Mix 2 cups all-purpose flour and bake.</p></main></body></html>",
      },
      {
        ai: mockAiCtx(),
        extractStructured,
      },
    );

    expect(extractStructured).toHaveBeenCalledTimes(1);
    expect(result.meta.title).toBe("Synthetic Garlic Flatbread");
    expect(result.url).toBe("https://blog.example.test/flatbread");
  });

  it("extracts unstructured prose/markdown text directly", async () => {
    const extractStructured = vi.fn(async () => SYNTHETIC_EXTRACTED);
    const result = await importSingleRecipe(
      {
        kind: "text",
        text: "Synthetic Garlic Flatbread\n\nMix 2 cups flour and 1 tsp salt. Cook on cast iron.",
      },
      {
        ai: mockAiCtx(),
        extractStructured,
      },
    );

    expect(extractStructured).toHaveBeenCalledTimes(1);
    expect(result.meta.title).toBe("Synthetic Garlic Flatbread");
    expect(result.sections[0]?.parsedIngredients?.[0]?.items[0]?.name).toBe(
      "all-purpose flour",
    );
  });

  it("extracts recipes from 1 to 4 base64/URL photos and rejects >4 images", async () => {
    const extractStructured = vi.fn(
      async (_request: AiChatRequest) => SYNTHETIC_EXTRACTED,
    );
    const tinyPngDataUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+8X8AAAAASUVORK5CYII=";

    const result = await importSingleRecipe(
      {
        kind: "image",
        images: [tinyPngDataUrl, "https://images.example.test/page2.jpg"],
        contextText: "Page 1 and 2 of recipe card",
      },
      {
        ai: mockAiCtx(),
        extractStructured,
      },
    );

    expect(extractStructured).toHaveBeenCalledTimes(1);
    expect(extractStructured.mock.calls[0]?.[0].messages[0]?.content).toEqual([
      {
        type: "image",
        source: {
          type: "inline",
          value: tinyPngDataUrl.split(",")[1],
          mimeType: "image/png",
        },
      },
      {
        type: "image",
        source: { type: "url", value: "https://images.example.test/page2.jpg" },
      },
      {
        type: "text",
        content: expect.stringContaining("Page 1 and 2 of recipe card"),
      },
    ]);

    expect(result.meta.title).toBe("Synthetic Garlic Flatbread");

    await expect(
      importSingleRecipe(
        {
          kind: "image",
          images: [
            tinyPngDataUrl,
            tinyPngDataUrl,
            tinyPngDataUrl,
            tinyPngDataUrl,
            tinyPngDataUrl,
          ],
        },
        { ai: mockAiCtx(), extractStructured },
      ),
    ).rejects.toThrow(/At most 4 recipe photos/u);
  });

  it("converts PDF bytes to Markdown via AI.toMarkdown and falls back to inline PDF on escalation", async () => {
    const fakePdfBase64 = Buffer.from("%PDF-1.4 synthetic recipe pdf").toString(
      "base64",
    );
    const convertPdf = vi.fn(async () => ({
      markdown: "# Synthetic Garlic Flatbread\n- 2 cups all-purpose flour",
      tokens: 42,
    }));
    const extractStructured = vi.fn(
      async (_request: AiChatRequest): Promise<RecipeExtractModelOutput> => ({
        title: "Synthetic PDF",
        sections: [],
      }),
    );
    const extractEscalation = vi.fn(
      async (_request: AiChatRequest) => SYNTHETIC_EXTRACTED,
    );

    const result = await importSingleRecipe(
      {
        kind: "pdf",
        dataBase64: `data:application/pdf;base64,${fakePdfBase64}`,
        filename: "flatbread.pdf",
      },
      {
        ai: mockAiCtx(),
        convertPdf,
        extractStructured,
        extractEscalation,
      },
    );

    expect(convertPdf).toHaveBeenCalledTimes(1);
    expect(extractStructured).toHaveBeenCalledTimes(1);
    expect(extractStructured.mock.calls[0]?.[0].messages[0]?.content).toEqual([
      {
        type: "text",
        content: expect.stringContaining("2 cups all-purpose flour"),
      },
      {
        type: "text",
        content: expect.stringContaining("Extract the complete recipe"),
      },
    ]);
    expect(
      extractEscalation.mock.calls[0]?.[0].messages[0]?.content,
    ).toContainEqual({
      type: "document",
      source: {
        type: "inline",
        value: fakePdfBase64,
        mimeType: "application/pdf",
      },
    });

    expect(result.meta.title).toBe("Synthetic Garlic Flatbread");
    expect(result.sections).toHaveLength(2);
  });
});
