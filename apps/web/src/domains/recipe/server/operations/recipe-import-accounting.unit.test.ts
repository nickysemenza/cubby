import type { CookbookExtraction } from "@cubby/schemas/cookbook";
import { testEntityId, testShortcode } from "@cubby/schemas/testing";
import { fromPartial } from "@total-typescript/shoehorn";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import { importCookbookWorkflow } from "./recipe-import.server";

const cookbookId = testEntityId("cookbook", "synthetic");
const runId = testEntityId("run", "synthetic");
const cookbook: CookbookExtraction = {
  contract: "cookbook-indexed-v1",
  source: {
    label: "book",
    sha256: "revision",
    title: "Synthetic cookbook",
    authors: [],
    identifiers: [],
    subjects: [],
  },
  chapters: [
    {
      id: "chapter",
      items: ["first", "second"].map((id) => ({
        id,
        kind: "recipe",
        title: id,
        name: id,
        meta: { description: [], equipment: [] },
        sections: [],
        photos: [],
        notes: [],
        span: { start: 0, end: 1, doc_path: "chapter.xhtml" },
      })),
    },
  ],
  edges: [],
};

type ImportPorts = NonNullable<Parameters<typeof importCookbookWorkflow>[3]>;
const ports = {
  resolveCookbook: async () => cookbookId,
  getCookbookSource: async () => ({
    id: cookbookId,
    name: "Synthetic cookbook",
    cookbook,
    report: null,
  }),
  actorWithRun: async (_db, actor) => ({ ...actor, runId }),
  getCookbookRecipeIdentities:
    vi.fn<ImportPorts["getCookbookRecipeIdentities"]>(),
  recipeIdsWithImages: vi.fn<ImportPorts["recipeIdsWithImages"]>(),
  upsertCookbookRecipeFromCookbook:
    vi.fn<ImportPorts["upsertCookbookRecipeFromCookbook"]>(),
  updateFileImportRunWorkProgress:
    vi.fn<ImportPorts["updateFileImportRunWorkProgress"]>(),
} satisfies ImportPorts;

const costing = vi.fn();
const importContext = fromPartial<AuthenticatedOperationContext>({
  db: {},
  actorContext: {},
  services: { recipeCosting: { dispatchRecompute: costing } },
});

const input = {
  cookbookId: testShortcode("cookbook", "synthetic"),
  recipeIds: ["first", "second"],
};
const first = {
  id: testEntityId("recipe", "first"),
  shortcode: testShortcode("recipe", "first"),
};
const second = {
  id: testEntityId("recipe", "second"),
  shortcode: testShortcode("recipe", "second"),
};

const runImport = (request: typeof input) =>
  importCookbookWorkflow(importContext, request, undefined, ports);

describe("cookbook import finalization", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    ports.getCookbookRecipeIdentities.mockResolvedValue([
      { id: first.id, name: "Soup", sourceRecipeId: null },
      { id: second.id, name: "soup", sourceRecipeId: null },
    ]);
    ports.recipeIdsWithImages.mockResolvedValue(new Set([first.id]));
    ports.upsertCookbookRecipeFromCookbook
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);
  });

  it("rejects duplicate recipe IDs anywhere in the extraction before starting a run", async () => {
    const chapter = cookbook.chapters[0]!;
    const duplicate = chapter.items[1]!;
    const actorWithRun = vi.fn(ports.actorWithRun);
    const stream = importCookbookWorkflow(
      importContext,
      { ...input, recipeIds: ["first"] },
      undefined,
      {
        ...ports,
        actorWithRun,
        getCookbookSource: async () => ({
          ...(await ports.getCookbookSource()),
          cookbook: {
            ...cookbook,
            chapters: [
              chapter,
              {
                ...chapter,
                id: "next-chapter",
                items: [{ ...duplicate, name: "Other recipe" }],
              },
            ],
          },
        }),
      },
    );
    await expect(stream.next()).rejects.toThrow('duplicate recipe ID "second"');
    expect(actorWithRun).not.toHaveBeenCalled();
    expect(ports.upsertCookbookRecipeFromCookbook).not.toHaveBeenCalled();
    expect(ports.updateFileImportRunWorkProgress).not.toHaveBeenCalled();
  });

  it("costs committed outcomes even when the stream closes before delivering them", async () => {
    const stream = runImport(input);
    await stream.next();
    expect(await stream.next()).toMatchObject({
      value: { type: "progress", done: 1, item: { ok: true, hasImage: true } },
    });
    await stream.return();
    expect(ports.recipeIdsWithImages).toHaveBeenCalledWith(importContext.db, [
      first.id,
      second.id,
    ]);
    expect(costing).toHaveBeenCalledWith([first.id, second.id], {
      source: "recipe.importCookbookStream",
    });
    expect(ports.updateFileImportRunWorkProgress).toHaveBeenLastCalledWith(
      importContext.db,
      runId,
      expect.objectContaining({ finished: true, processed: 2, failures: 0 }),
    );
  });

  it("counts a projection failure on the run and still costs the committed recipe", async () => {
    ports.upsertCookbookRecipeFromCookbook
      .mockReset()
      .mockResolvedValueOnce({ ...first, shortcode: "RCP-invalid" });
    const events = [];
    for await (const event of runImport({
      ...input,
      recipeIds: ["first"],
    }))
      events.push(event);
    expect(events.at(-1)).toEqual({
      type: "done",
      result: { succeeded: 0, failed: 1 },
    });
    expect(ports.updateFileImportRunWorkProgress).toHaveBeenLastCalledWith(
      importContext.db,
      runId,
      expect.objectContaining({ finished: true, processed: 1, failures: 1 }),
    );
    expect(costing).toHaveBeenCalledWith([first.id], {
      source: "recipe.importCookbookStream",
    });
  });

  it("waits for an in-flight progress write before writing the finished state", async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
    ports.updateFileImportRunWorkProgress
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(promise);
    const stream = runImport({
      ...input,
      recipeIds: ["first"],
    });
    try {
      await stream.next();
      now.mockReturnValue(20_000);
      await stream.next();
      const finishing = stream.next();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(ports.updateFileImportRunWorkProgress).toHaveBeenCalledTimes(2);
      resolve();
      await finishing;
      expect(ports.updateFileImportRunWorkProgress).toHaveBeenLastCalledWith(
        importContext.db,
        runId,
        expect.objectContaining({ finished: true }),
      );
    } finally {
      resolve();
      now.mockRestore();
      await stream.return();
    }
  });
});
