import type { SimilarEntitiesOut } from "@cubby/schemas/search";
import { searchHitSchema } from "@cubby/schemas/search";
import { testEntityId, testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { createDatabase } from "~/server/db/database-runtime";

type RelatednessDependencies = NonNullable<
  Parameters<typeof getEntityRelatedness>[2]
>;
import { getEntityRelatedness } from "./relatedness.service";

const sourceId = testShortcode("recipe", "RCP-ABCD");
const scoreId = testShortcode("recipe", "score");
const hiddenId = testShortcode("recipe", "hidden");
const dependencyOnlyDatabase = createDatabase(() => {
  throw new Error("Relatedness unit dependencies must not resolve a database");
});

const searchHit = (id: string, title: string) =>
  searchHitSchema.parse({
    id,
    entityKind: "recipe",
    title,
    subtitle: null,
    typeHint: null,
    imageUrl: null,
    matchKind: "semantic",
    matchField: "title",
    matchReason: "test fixture",
    matchTerms: [],
  });

function dependenciesFor(
  overrides: Partial<RelatednessDependencies> = {},
): RelatednessDependencies {
  const dependencies: RelatednessDependencies = {
    resolveOrThrow: async (_db, entity) => testEntityId(entity, "source"),
    findSemanticNeighbours: async () => ({
      source: { entityKind: "recipe", entityId: sourceId },
      status: "ready",
      results: [],
    }),
    readScalarOverlaps: async () => [],
    hydrateSearchHitRefs: async () => [],
    readSearchDocumentContexts: async () => new Map(),
    rerankContexts: async () => null,
  };
  return { ...dependencies, ...overrides };
}

describe("getEntityRelatedness", () => {
  it("retains merged evidence for relevant matches and filters score-0 or below-threshold items", async () => {
    const dependencies = dependenciesFor({
      findSemanticNeighbours: async (): Promise<SimilarEntitiesOut> => ({
        source: { entityKind: "recipe", entityId: sourceId },
        status: "ready",
        results: [
          {
            similarity: 0.9,
            entity: searchHit(scoreId, "Scored recipe"),
          },
          {
            similarity: 0.05,
            entity: searchHit(
              testShortcode("recipe", "noise"),
              "Unrelated noise",
            ),
          },
        ],
      }),
      readScalarOverlaps: async () => [
        { entityId: testEntityId("recipe", "score"), values: ["useful"] },
        { entityId: testEntityId("recipe", "hidden"), values: ["old"] },
      ],
      hydrateSearchHitRefs: async () => [
        {
          ...searchHit(scoreId, "Scored recipe"),
          entityId: testEntityId("recipe", "score"),
        },
        {
          ...searchHit(hiddenId, "Tag-only recipe"),
          entityId: testEntityId("recipe", "hidden"),
        },
      ],
    });

    await expect(
      getEntityRelatedness(
        dependencyOnlyDatabase,
        { entity: "recipe", id: sourceId },
        dependencies,
      ),
    ).resolves.toMatchObject({
      status: "ready",
      items: [
        {
          shortcode: scoreId,
          score: 0.9,
          evidence: [{ signal: "Similar meaning" }, { signal: "Shared tag" }],
        },
      ],
    });
  });

  it("drops unrelated items whose reranker score falls below the similarity floor", async () => {
    const wokId = testShortcode("recipe", "wok");
    const flankId = testShortcode("recipe", "flank");
    const dependencies = dependenciesFor({
      resolveOrThrow: async (_db, entity, code) =>
        testEntityId(entity, code === sourceId ? "source" : code),
      findSemanticNeighbours: async (): Promise<SimilarEntitiesOut> => ({
        source: { entityKind: "recipe", entityId: sourceId },
        status: "ready",
        results: [
          { similarity: 0.85, entity: searchHit(wokId, "Carbon steel wok") },
          { similarity: 0.55, entity: searchHit(flankId, "Flank steak") },
        ],
      }),
      readSearchDocumentContexts: async () =>
        new Map([
          [
            `recipe:${testEntityId("recipe", "source")}`,
            {
              entityKind: "recipe" as const,
              entityId: testEntityId("recipe", "source"),
              title: "Cast iron wok",
              subtitle: null,
              body: "Cookware",
              imageText: "",
            },
          ],
          [
            `recipe:${testEntityId("recipe", wokId)}`,
            {
              entityKind: "recipe" as const,
              entityId: testEntityId("recipe", wokId),
              title: "Carbon steel wok",
              subtitle: null,
              body: "Cookware",
              imageText: "",
            },
          ],
          [
            `recipe:${testEntityId("recipe", flankId)}`,
            {
              entityKind: "recipe" as const,
              entityId: testEntityId("recipe", flankId),
              title: "Flank steak",
              subtitle: null,
              body: "Beef cut",
              imageText: "",
            },
          ],
        ]),
      rerankContexts: async () => [
        { index: 0, score: 0.91 },
        { index: 1, score: 0.01 },
      ],
    });

    const result = await getEntityRelatedness(
      dependencyOnlyDatabase,
      { entity: "recipe", id: sourceId },
      dependencies,
    );
    expect(result.items.map((item) => item.shortcode)).toEqual([wokId]);
  });
});
