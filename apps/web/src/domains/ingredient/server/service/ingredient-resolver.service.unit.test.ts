import type {
  IngredientId,
  IngredientShortcode,
  RecipeId,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import { testShortcode } from "@cubby/schemas/testing";
import { VISION_DECISION_MODEL } from "@cubby/schemas/values/ai/models";
import { describe, expect, it, vi } from "vite-plus/test";

import type {
  ExactIngredientMatch,
  IngredientMergeCandidate,
} from "~/domains/ingredient/server/repo/search";
import type { HouseholdRecipeMatch } from "~/domains/recipe/server/repo/crud";
import { wasm } from "~/lib/wasm";
import type {
  DecisionChoiceArgs,
  DecisionChoiceResult,
} from "~/server/ai/decision-model";
import type { Database } from "~/server/db";

import {
  buildCanonicalCreationName,
  type IngredientResolverPorts,
  resolveIngredientLinesBatch,
} from "./ingredient-resolver.service";

const fakeDb = {} as Database;

const ingId = (suffix: string) =>
  `00000000-0000-4000-8000-${suffix.padStart(12, "0")}` as IngredientId;
const recId = (suffix: string) =>
  `10000000-0000-4000-8000-${suffix.padStart(12, "0")}` as RecipeId;
const ingCode = (seed: string): IngredientShortcode =>
  testShortcode("ingredient", seed);
const recCode = (seed: string): RecipeShortcode =>
  testShortcode("recipe", seed);

const makeDecision = (
  selectedIndex: number | null,
  probability: number,
): DecisionChoiceResult => ({
  selectedIndex,
  confidence:
    probability >= 0.9 ? "high" : probability >= 0.5 ? "medium" : "low",
  probability,
  ranked: selectedIndex !== null ? [{ index: selectedIndex, probability }] : [],
});

const basePorts = (
  overrides: IngredientResolverPorts = {},
): IngredientResolverPorts => {
  let createdCounter = 1;
  return {
    findExactIngredients: vi.fn(async () => [] as ExactIngredientMatch[]),
    findLexicalIngredients: vi.fn(
      async () => new Map<string, IngredientMergeCandidate[]>(),
    ),
    findSemanticIngredientIds: vi.fn(async () => [] as IngredientId[]),
    loadIngredientsByIds: vi.fn(
      async () => new Map<IngredientId, IngredientMergeCandidate>(),
    ),
    findOrCreateIngredient: vi.fn(async (name: string) => {
      const idx = String(createdCounter++);
      return {
        id: ingId(idx),
        shortcode: ingCode(`created-${name}-${idx}`),
      };
    }),
    appendAlias: vi.fn(async () => true),
    findExactRecipes: vi.fn(async () => [] as HouseholdRecipeMatch[]),
    findLexicalRecipes: vi.fn(
      async () => new Map<string, HouseholdRecipeMatch[]>(),
    ),
    lookupRecipeShortcodes: vi.fn(
      async () => new Map<RecipeId, RecipeShortcode>(),
    ),
    runDecisionChoices: vi.fn(async (args: readonly DecisionChoiceArgs[]) =>
      args.map(() => makeDecision(null, 0)),
    ),
    ...overrides,
  };
};

describe("buildCanonicalCreationName", () => {
  it("preserves SKU-bearing form without prep noise", () => {
    const saltedButter = wasm.parse_ingredient(
      "2 tbsp salted butter, softened",
    );
    expect(buildCanonicalCreationName(saltedButter.items[0]!)).toBe(
      "salted butter",
    );

    const cookedRice = wasm.parse_ingredient("2 cups cooked jasmine rice");
    expect(buildCanonicalCreationName(cookedRice.items[0]!)).toBe(
      "cooked jasmine rice",
    );

    const dicedOnion = wasm.parse_ingredient("1 cup finely diced yellow onion");
    expect(buildCanonicalCreationName(dicedOnion.items[0]!)).toBe(
      "yellow onion",
    );

    // Form provided separately from canonical_name gets prepended once.
    expect(
      buildCanonicalCreationName({
        name: "unsalted butter",
        canonical_name: "butter",
        form: "unsalted",
      }),
    ).toBe("unsalted butter");
  });
});

describe("resolveIngredientLinesBatch", () => {
  it("Stage 1: deterministically matches canonicalized names and aliases in ONE batched query at $0", async () => {
    const flourCode = ingCode("ap-flour");
    const scallionCode = ingCode("scallion");
    const exactRows: ExactIngredientMatch[] = [
      {
        id: ingId("10"),
        shortcode: flourCode,
        name: "All-Purpose Flour",
        aliases: [],
      },
      {
        id: ingId("11"),
        shortcode: scallionCode,
        name: "scallions",
        aliases: ["green onion"],
      },
    ];
    const findExactIngredients = vi.fn(async (names: readonly string[]) => {
      const keys = new Set(names.map((name) => name.toLowerCase()));
      return exactRows.filter((row) =>
        [row.name, ...row.aliases].some((name) => keys.has(name.toLowerCase())),
      );
    });
    const runDecisionChoices = vi.fn(async () => []);
    const ports = basePorts({ findExactIngredients, runDecisionChoices });

    const lines = [
      "1 cup AP flour, sifted",
      "2 green onion, thinly sliced",
    ].map((raw) => ({ raw, parsed: wasm.parse_ingredient(raw) }));

    const resolved = await resolveIngredientLinesBatch(lines, {
      db: fakeDb,
      enableAi: true,
      ports,
    });

    expect(findExactIngredients).toHaveBeenCalledExactlyOnceWith(
      expect.arrayContaining(["all-purpose flour", "green onion"]),
    );
    expect(runDecisionChoices).not.toHaveBeenCalled();
    expect(resolved).toEqual([
      {
        kind: "ingredient",
        ingredientId: flourCode,
        matchStage: "exact",
        options: [],
      },
      {
        kind: "ingredient",
        ingredientId: scallionCode,
        matchStage: "exact",
        options: [],
      },
    ]);
  });

  it("Stage 0: links cookbook refs[], sub_recipe_hint, exact household recipe titles, and ambiguous Jev sub-recipe matches (p >= 0.90)", async () => {
    const bookDoughId = recId("1");
    const bookDoughCode = recCode("book-dough");
    const salsaId = recId("2");
    const salsaCode = recCode("salsa-verde");
    const glazeId = recId("3");
    const glazeCode = recCode("citrus-glaze");

    const ports = basePorts({
      lookupRecipeShortcodes: vi.fn(
        async () => new Map([[bookDoughId, bookDoughCode]]),
      ),
      findExactRecipes: vi.fn(async () => [
        {
          id: salsaId,
          shortcode: salsaCode,
          name: "Salsa Verde",
          cookbookId: null,
        },
      ]),
      findLexicalRecipes: vi.fn(
        async () =>
          new Map<string, HouseholdRecipeMatch[]>([
            [
              "lemon glaze",
              [
                {
                  id: glazeId,
                  shortcode: glazeCode,
                  name: "Bright Citrus Glaze",
                  cookbookId: null,
                },
              ],
            ],
            [
              "mystery sauce",
              [
                {
                  id: glazeId,
                  shortcode: glazeCode,
                  name: "Bright Citrus Glaze",
                  cookbookId: null,
                },
              ],
            ],
          ]),
      ),
      runDecisionChoices: vi.fn<
        NonNullable<IngredientResolverPorts["runDecisionChoices"]>
      >(async (args) =>
        args.map((arg) => {
          if (arg.subject.includes("lemon glaze")) {
            return makeDecision(0, 0.95);
          }
          return makeDecision(0, 0.72); // below 0.90 -> rejected!
        }),
      ),
    });

    const lines = [
      {
        raw: "1 batch Pie Dough (page 42)",
        parsed: wasm.parse_ingredient("1 batch Pie Dough (page 42)"),
        cookbookRefs: [{ target_id: "r-dough", kind: "ingredient" }],
      },
      {
        raw: "1 cup salsa verde",
        parsed: wasm.parse_ingredient("1 cup salsa verde"),
      },
      {
        raw: "1/2 cup lemon glaze (page 99)",
        parsed: {
          ...wasm.parse_ingredient("1/2 cup lemon glaze"),
          sub_recipe_hint: {
            referenced_title: "lemon glaze",
            page: 99,
            method: "page_ref" as const,
          },
        },
      },
      {
        raw: "1/2 cup mystery sauce (page 100)",
        parsed: {
          ...wasm.parse_ingredient("1/2 cup mystery sauce"),
          sub_recipe_hint: {
            referenced_title: "mystery sauce",
            page: 100,
            method: "page_ref" as const,
          },
        },
      },
    ];

    const resolved = await resolveIngredientLinesBatch(lines, {
      db: fakeDb,
      enableAi: true,
      cookbookContext: {
        extractionNameById: new Map([["r-dough", "Flaky Pie Dough"]]),
        titleToId: new Map([["flaky pie dough", bookDoughId]]),
      },
      ports,
    });

    expect(resolved[0]).toMatchObject({
      kind: "recipe",
      recipeId: bookDoughCode,
      matchStage: "cookbook_ref",
    });
    expect(resolved[1]).toMatchObject({
      kind: "recipe",
      recipeId: salsaCode,
      matchStage: "household_exact",
    });
    expect(resolved[2]).toMatchObject({
      kind: "recipe",
      recipeId: glazeCode,
      matchStage: "household_ai",
    });
    // Low-confidence sub-recipe match (0.72 < 0.90) falls through to ingredient creation.
    expect(resolved[3]).toMatchObject({
      kind: "ingredient",
      matchStage: "created",
      createdName: "mystery sauce",
    });
  });

  it("checks the exact ingredient for a different explicit form after caching", async () => {
    const salted = {
      id: ingId("30"),
      shortcode: ingCode("salted"),
      name: "salted butter",
      aliases: [],
    };
    const unsalted = {
      id: ingId("31"),
      shortcode: ingCode("unsalted"),
      name: "unsalted butter",
      aliases: [],
    };
    const findExactIngredients = vi.fn(async () => [salted, unsalted]);
    const makeLine = (form: "salted" | "unsalted") => {
      const parsed = wasm.parse_ingredient("1 tbsp butter");
      return {
        raw: `1 tbsp ${form} butter`,
        parsed: {
          ...parsed,
          items: [
            {
              ...parsed.items[0]!,
              name: "butter",
              canonical_name: "butter",
              form,
            },
          ],
        },
      };
    };
    const options = {
      db: fakeDb,
      enableAi: false,
      ports: basePorts({ findExactIngredients }),
      sharedIngredientCache: new Map<string, IngredientShortcode>(),
    };
    const [first] = await resolveIngredientLinesBatch(
      [makeLine("salted")],
      options,
    );
    const [second] = await resolveIngredientLinesBatch(
      [makeLine("unsalted")],
      options,
    );
    expect(first).toMatchObject({ ingredientId: salted.shortcode });
    expect(second).toMatchObject({ ingredientId: unsalted.shortcode });
    expect(findExactIngredients).toHaveBeenCalledTimes(2);
  });

  it("uses an ingredient found lexically for another query as a semantic candidate", async () => {
    const candidate = {
      id: ingId("32"),
      shortcode: ingCode("coriander"),
      name: "cilantro",
      aliases: [],
      productCount: 1,
    };
    const loadIngredientsByIds = vi.fn(
      async () => new Map<IngredientId, IngredientMergeCandidate>(),
    );
    const lines = ["1 cup cilantro greens", "1 cup coriander leaves"].map(
      (raw) => ({ raw, parsed: wasm.parse_ingredient(raw) }),
    );
    const resolved = await resolveIngredientLinesBatch(lines, {
      db: fakeDb,
      enableAi: true,
      ports: basePorts({
        findLexicalIngredients: vi.fn(
          async (queries) => new Map([[queries[0]!, [candidate]]]),
        ),
        findSemanticIngredientIds: vi.fn(async (query) =>
          /coriander/.test(query) ? [candidate.id] : [],
        ),
        loadIngredientsByIds,
        runDecisionChoices: vi.fn(async (args) =>
          args.map(() => makeDecision(0, 0.98)),
        ),
      }),
    });
    expect(resolved[1]).toMatchObject({
      ingredientId: candidate.shortcode,
      matchStage: "ai_merge",
    });
    expect(loadIngredientsByIds).not.toHaveBeenCalled();
  });

  it("Stage 2: merges hybrid lexical+semantic candidates, auto-links >=0.90 with alias append, escalates 0.40..0.90 once to clef, and creates clean canonical names on <0.40 or none", async () => {
    const cilantroId = ingId("20");
    const cilantroCode = ingCode("cilantro");
    const powderedSugarId = ingId("21");
    const powderedSugarCode = ingCode("powdered-sugar");
    const brownSugarId = ingId("22");
    const brownSugarCode = ingCode("dark-brown-sugar");

    const appendAlias = vi.fn(async () => true);
    const findOrCreateIngredient = vi.fn(async (name: string) => ({
      id: ingId("99"),
      shortcode: ingCode(`new-${name}`),
    }));

    const decisionCalls: DecisionChoiceArgs[][] = [];
    const runDecisionChoices = vi.fn(
      async (args: readonly DecisionChoiceArgs[]) => {
        decisionCalls.push([...args]);
        return args.map((arg) => {
          // Escalated call uses VISION_DECISION_MODEL
          if (arg.decisionModel === VISION_DECISION_MODEL) {
            return makeDecision(0, 0.93);
          }
          if (arg.subject.includes("coriander leaf")) {
            return makeDecision(0, 0.96); // auto-link
          }
          if (arg.subject.includes("confectioners sugar")) {
            return makeDecision(0, 0.68); // escalate
          }
          if (arg.subject.includes("light brown sugar")) {
            return makeDecision(0, 0.25); // < 0.40 -> create new
          }
          return makeDecision(null, 0);
        });
      },
    );

    const ports = basePorts({
      findLexicalIngredients: vi.fn(
        async () =>
          new Map<string, IngredientMergeCandidate[]>([
            [
              "confectioners sugar",
              [
                {
                  id: powderedSugarId,
                  shortcode: powderedSugarCode,
                  name: "powdered sugar",
                  aliases: [],
                  productCount: 2,
                },
              ],
            ],
            [
              "light brown sugar",
              [
                {
                  id: brownSugarId,
                  shortcode: brownSugarCode,
                  name: "dark brown sugar",
                  aliases: [],
                  productCount: 1,
                },
              ],
            ],
          ]),
      ),
      // Semantic search surfaces cilantro even though lexical missed "coriander leaf"
      findSemanticIngredientIds: vi.fn(async (query: string) =>
        query.includes("coriander") ? [cilantroId] : [],
      ),
      loadIngredientsByIds: vi.fn(
        async () =>
          new Map<IngredientId, IngredientMergeCandidate>([
            [
              cilantroId,
              {
                id: cilantroId,
                shortcode: cilantroCode,
                name: "cilantro",
                aliases: [],
                productCount: 3,
              },
            ],
          ]),
      ),
      appendAlias,
      findOrCreateIngredient,
      runDecisionChoices,
    });

    const lines = [
      "1/4 cup coriander leaf, finely chopped",
      "1 cup confectioners sugar, sifted",
      "1/2 cup light brown sugar, packed",
      "1 cup finely diced yellow onion",
    ].map((raw) => ({ raw, parsed: wasm.parse_ingredient(raw) }));

    const resolved = await resolveIngredientLinesBatch(lines, {
      db: fakeDb,
      enableAi: true,
      ports,
    });

    expect(resolved[0]).toMatchObject({
      kind: "ingredient",
      ingredientId: cilantroCode,
      matchStage: "ai_merge",
    });
    expect(resolved[1]).toMatchObject({
      kind: "ingredient",
      ingredientId: powderedSugarCode,
      matchStage: "ai_merge_escalated",
    });
    expect(resolved[2]).toMatchObject({
      kind: "ingredient",
      matchStage: "created",
      createdName: "light brown sugar",
    });
    expect(resolved[3]).toMatchObject({
      kind: "ingredient",
      matchStage: "created",
      createdName: "yellow onion",
    });

    // Safe alias appended for both auto-linked and escalated merges.
    expect(appendAlias).toHaveBeenCalledWith(cilantroId, "coriander leaf");
    expect(appendAlias).toHaveBeenCalledWith(
      powderedSugarId,
      "confectioners sugar",
    );

    // Escalation call ran once with VISION_DECISION_MODEL for the borderline case.
    const escalatedCalls = decisionCalls.filter((batch) =>
      batch.some((arg) => arg.decisionModel === VISION_DECISION_MODEL),
    );
    expect(escalatedCalls).toHaveLength(1);
    expect(escalatedCalls[0]).toHaveLength(1);
    expect(escalatedCalls[0]?.[0]?.subject).toContain("confectioners sugar");

    // Clean canonical creation name used without prep noise ("finely diced" stripped).
    expect(findOrCreateIngredient).toHaveBeenCalledWith("yellow onion", []);
  });

  it("never passes pipe-delimited table metadata to appendAlias or findOrCreateIngredient", async () => {
    const ryeId = ingId("30");
    const ryeCode = ingCode("rye-flour");
    const appendAlias = vi.fn(async () => true);
    const findOrCreateIngredient = vi.fn(
      async (name: string, _aliases?: string[]) => ({
        id: ingId("98"),
        shortcode: ingCode(`new-${name}`),
      }),
    );
    const ports = basePorts({
      findLexicalIngredients: vi.fn(
        async () =>
          new Map<string, IngredientMergeCandidate[]>([
            [
              "rye flour",
              [
                {
                  id: ryeId,
                  shortcode: ryeCode,
                  name: "rye flour",
                  aliases: [],
                  productCount: 1,
                },
              ],
            ],
          ]),
      ),
      runDecisionChoices: vi.fn(async (args: readonly DecisionChoiceArgs[]) =>
        args.map((arg) =>
          arg.subject.includes("rye flour")
            ? makeDecision(0, 0.97)
            : makeDecision(null, 0),
        ),
      ),
      appendAlias,
      findOrCreateIngredient,
    });

    // Stale stored snapshots that still carry the extracted table columns.
    const staleLine = (raw: string, name: string, canonical: string) => {
      const parsed = wasm.parse_ingredient("1 cup water");
      return {
        raw,
        parsed: {
          ...parsed,
          raw,
          items: [{ name, canonical_name: canonical }],
        },
      };
    };
    const lines = [
      staleLine(
        "Whole-grain Kamut flour | BAKER’S %: 60%",
        "Whole-grain Kamut flour | BAKER’S %: 60%",
        "whole-grain kamut flour | baker’s %: 60%",
      ),
      staleLine("Dark rye | rye flour", "Dark rye | rye flour", "rye flour"),
      staleLine("Salt | pepper", "Salt | pepper", "salt"),
    ];

    const resolved = await resolveIngredientLinesBatch(lines, {
      db: fakeDb,
      enableAi: true,
      ports,
    });

    expect(resolved[0]).toMatchObject({
      kind: "ingredient",
      matchStage: "created",
      createdName: "whole-grain kamut flour",
    });
    expect(resolved[1]).toMatchObject({
      kind: "ingredient",
      ingredientId: ryeCode,
      matchStage: "ai_merge",
    });
    expect(appendAlias).not.toHaveBeenCalled();
    expect(findOrCreateIngredient.mock.calls).toEqual([
      ["whole-grain kamut flour", []],
      ["salt", []],
    ]);
  });

  it("resolves alternate options for items_relation === 'alternate' in the same batch", async () => {
    const buttermilkCode = ingCode("buttermilk");
    const yogurtCode = ingCode("plain-yogurt");
    const findExactIngredients = vi.fn(async () => [
      {
        id: ingId("30"),
        shortcode: buttermilkCode,
        name: "buttermilk",
        aliases: [],
      },
      {
        id: ingId("31"),
        shortcode: yogurtCode,
        name: "plain yogurt",
        aliases: [],
      },
    ]);
    const ports = basePorts({ findExactIngredients });

    const line = {
      raw: "1 cup buttermilk or plain yogurt",
      parsed: wasm.parse_ingredient("1 cup buttermilk or plain yogurt"),
    };
    expect(line.parsed.items_relation).toBe("alternate");

    const [resolved] = await resolveIngredientLinesBatch([line], {
      db: fakeDb,
      enableAi: false,
      ports,
    });

    expect(findExactIngredients).toHaveBeenCalledTimes(1);
    expect(resolved).toEqual({
      kind: "ingredient",
      ingredientId: buttermilkCode,
      matchStage: "exact",
      options: [{ type: "ingredient", ingredientId: yogurtCode }],
    });
  });

  it("auto-pairs a cookbook sub-recipe with an existing pantry ingredient without creating missing ones", async () => {
    const masalaRecipeId = recId("40");
    const masalaRecipeCode = recCode("masala-recipe");
    const sauceRecipeId = recId("41");
    const sauceRecipeCode = recCode("sauce-recipe");
    const pantryMasalaCode = ingCode("garam-masala");

    const findOrCreateIngredient = vi.fn(async () => ({
      id: ingId("99"),
      shortcode: ingCode("should-not-create"),
    }));
    const ports = basePorts({
      lookupRecipeShortcodes: vi.fn(
        async () =>
          new Map([
            [masalaRecipeId, masalaRecipeCode],
            [sauceRecipeId, sauceRecipeCode],
          ]),
      ),
      findExactIngredients: vi.fn(async () => [
        {
          id: ingId("42"),
          shortcode: pantryMasalaCode,
          name: "garam masala",
          aliases: [],
        },
      ]),
      findOrCreateIngredient,
    });

    const lines = [
      {
        raw: "1 tsp GARAM MASALA",
        parsed: wasm.parse_ingredient("1 tsp garam masala"),
        cookbookRefs: [{ target_id: "r-masala", kind: "ingredient" }],
      },
      {
        raw: "1 batch MAKHANI SAUCE",
        parsed: wasm.parse_ingredient("1 batch makhani sauce"),
        cookbookRefs: [{ target_id: "r-sauce", kind: "ingredient" }],
      },
    ];

    const resolved = await resolveIngredientLinesBatch(lines, {
      db: fakeDb,
      enableAi: false,
      cookbookContext: {
        extractionNameById: new Map([
          ["r-masala", "GARAM MASALA"],
          ["r-sauce", "MAKHANI SAUCE"],
        ]),
        titleToId: new Map([
          ["garam masala", masalaRecipeId],
          ["makhani sauce", sauceRecipeId],
        ]),
      },
      ports,
    });

    expect(findOrCreateIngredient).not.toHaveBeenCalled();
    expect(resolved[0]).toEqual({
      kind: "recipe",
      recipeId: masalaRecipeCode,
      matchStage: "cookbook_ref",
      options: [{ type: "ingredient", ingredientId: pantryMasalaCode }],
    });
    expect(resolved[1]).toEqual({
      kind: "recipe",
      recipeId: sauceRecipeCode,
      matchStage: "cookbook_ref",
      options: [],
    });
  });

  it("carries per-item quantity and amounts onto alternate options when present", async () => {
    const garlicCode = ingCode("garlic-bulbs");
    const gingerCode = ingCode("fresh-ginger");
    const ports = basePorts({
      findExactIngredients: vi.fn(async () => [
        {
          id: ingId("50"),
          shortcode: garlicCode,
          name: "garlic bulbs",
          aliases: [],
        },
        {
          id: ingId("51"),
          shortcode: gingerCode,
          name: "fresh root ginger",
          aliases: [],
        },
      ]),
    });

    const gingerQuantity = {
      kind: "measured" as const,
      value: {
        equivalents: [{ terms: [{ measure: { value: 180, unit: "g" } }] }],
      },
    };
    const [resolved] = await resolveIngredientLinesBatch(
      [
        {
          raw: "3 garlic bulbs or 180g fresh root ginger",
          parsed: {
            items: [
              { name: "garlic bulbs", canonical_name: "garlic bulbs" },
              {
                name: "fresh root ginger",
                canonical_name: "fresh root ginger",
                quantity: gingerQuantity,
              },
            ],
            items_relation: "alternate",
          },
        },
      ],
      { db: fakeDb, enableAi: false, ports },
    );

    expect(resolved).toEqual({
      kind: "ingredient",
      ingredientId: garlicCode,
      matchStage: "exact",
      options: [
        {
          type: "ingredient",
          ingredientId: gingerCode,
          amounts: [{ value: 180, unit: "g" }],
          quantity: gingerQuantity,
        },
      ],
    });
  });
});
