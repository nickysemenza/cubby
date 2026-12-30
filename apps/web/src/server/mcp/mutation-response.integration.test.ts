import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { ingredientShortcode } from "@cubby/schemas/identifiers";
import type { BackgroundTaskMessage } from "@cubby/schemas/queue-messages";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, count, eq, isNull, sql } from "drizzle-orm";
import { buildEntity } from "tooling/factories/build";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { upsertCookbook } from "~/domains/cookbook/server/repo/cookbook";
import { findOrCreateIngredient } from "~/domains/ingredient/server/repo/crud";
import {
  addRecipeToMeal,
  createMealWithEntityId,
} from "~/domains/meal/server/repo/crud";
import { setCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import {
  auditLog,
  product,
  ingredient as ingredientTable,
} from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { entityBrowserMutationResultSchema } from "~/server/entity-kernel/contracts";
import { executeEntityMutationRead } from "~/server/entity-kernel/execute";
import {
  generatedMcpEntityMutationCreateResultSchema,
  generatedMcpEntityMutationUpdateResultSchema,
} from "~/server/generated/entity-bindings.gen";
import { ENTITY_KERNEL_OPERATIONS } from "~/server/generated/entity-kernel-runtime.gen";
import { createMcpServer } from "~/server/mcp/server";
import { drainDerivedRefreshFrontier } from "~/server/testing/background-queue";
import {
  callMcpTool,
  kernelRequestContext,
} from "~/server/testing/mcp-test-utils";
import {
  makeProductInput,
  makeRecipeInput,
  makeCookbookExtraction,
  ingredientRef,
  createRecipeFixture,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

const requireMutationSuccess = (
  result: Awaited<ReturnType<typeof callMcpTool>>,
) => {
  if (result.isError) throw new Error(JSON.stringify(result));
};

// Failure modes: a narrow mutation response loses coverage or identity fields,
// changes audit/search effects, or silently returns a different summary from
// the canonical full result. SQL counts remain independent AI-review evidence.
describe("mutation response demand", () => {
  const ctx = withTestDb("mcp");
  afterEach(() => setCfEnv(undefined));

  it("returns canonical nonempty Meals from recipe mutation MCP actions", async () => {
    const recipe = await createRecipeFixture(
      ctx.db,
      makeRecipeInput({ name: "Synthetic mutation soup" }),
      ctx.actor,
    );
    const meal = await createMealWithEntityId(
      ctx.db,
      buildEntity("meal", {
        date: "2026-10-01",
        name: "Synthetic recipe mutation meal",
        mealType: "dinner",
      }),
      ctx.actor,
    );
    const first = await addRecipeToMeal(
      ctx.db,
      meal.entityId,
      { recipeId: recipe.id, scale: 1, sortOrder: 0 },
      ctx.actor,
    );
    const second = await addRecipeToMeal(
      ctx.db,
      meal.entityId,
      { recipeId: recipe.id, scale: 2, sortOrder: 1 },
      ctx.actor,
    );
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const update = await callMcpTool(
      createMcpServer(),
      "nutrition",
      {
        action: "update_recipe",
        input: { id: first.mealRecipeId, scale: 3 },
      },
      kernelRequestContext(context),
      { entityKernel: context },
    );
    requireMutationSuccess(update);
    const updated = entityFieldEnvelopeSchemas.meal.list.parse(
      update.structuredContent,
    );
    expect(updated.id).toBe(meal.output.id);
    expect(updated.recipes.map((row) => [row.id, row.scale])).toEqual([
      [first.mealRecipeId, 3],
      [second.mealRecipeId, 2],
    ]);
    expect(fieldValueOf(updated.fields.mealType)).toBe("dinner");
    expect(updated.fields.mealType.current.assignment).toMatchObject({
      kind: "value",
      value: "dinner",
    });
    const legacyMealKeys = [
      "mealType",
      "mealKind",
      "recipeNames",
      "fieldResolutions",
      "derived",
    ] as const;
    for (const key of legacyMealKeys)
      expect(update.structuredContent).not.toHaveProperty(key);
    const remove = await callMcpTool(
      createMcpServer(),
      "nutrition",
      {
        action: "remove_recipe",
        input: { id: first.mealRecipeId },
      },
      kernelRequestContext(context),
      { entityKernel: context },
    );
    requireMutationSuccess(remove);
    const removed = entityFieldEnvelopeSchemas.meal.list.parse(
      remove.structuredContent,
    );
    expect(removed.recipes.map((row) => [row.id, row.scale])).toEqual([
      [second.mealRecipeId, 2],
    ]);
    expect(fieldValueOf(removed.fields.mealType)).toBe("dinner");
    for (const key of legacyMealKeys)
      expect(remove.structuredContent).not.toHaveProperty(key);
  });

  // Full and projected operations retain distinct output and input contracts.
  it("keeps full operations full and requires read demand before writing", async () => {
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const result = await ENTITY_KERNEL_OPERATIONS.product.create(context, {
      data: makeProductInput({ name: "Synthetic full operation demand" }),
    });
    expect(entityBrowserMutationResultSchema.parse(result)).toMatchObject({
      action: "create",
      item: { name: "Synthetic full operation demand" },
    });
    const name = "Synthetic absent read demand";
    await expect(
      ENTITY_KERNEL_OPERATIONS.product.createRead(
        context,
        fromPartial<
          Parameters<typeof ENTITY_KERNEL_OPERATIONS.product.createRead>[1]
        >({ data: makeProductInput({ name }) }),
      ),
    ).rejects.toThrow("expected array");
    expect(
      (
        await getDb(ctx.db)
          .select({ id: product.id })
          .from(product)
          .where(eq(product.name, name))
          .limit(1)
      )[0],
    ).toBeUndefined();
  });

  // Invalid demand must fail before a write, without claiming a committed Product.
  it("rejects unknown mutation fields before creating a Product", async () => {
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const name = "Synthetic invalid mutation demand";
    await expect(
      executeEntityMutationRead(
        context,
        {
          action: "create",
          entity: "product",
          data: makeProductInput({ name }),
        },
        ["syntheticUnknownField"],
      ),
    ).rejects.toThrow("Unknown mutation response field");
    expect(
      (
        await getDb(ctx.db)
          .select({ id: product.id })
          .from(product)
          .where(eq(product.name, name))
          .limit(1)
      )[0],
    ).toBeUndefined();
  });

  // Old stored links to deleted ingredients follow the canonical full reader.
  it("updates summary Products with historical deleted ingredient links", async () => {
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const ingredient = await findOrCreateIngredient(
      ctx.db,
      "Synthetic historical ingredient",
    );
    if (!ingredient) throw new Error("Synthetic ingredient missing");
    const created = await callMcpTool(
      createMcpServer(),
      "entity",
      {
        action: "create",
        input: {
          entity: "product",
          resultDetail: "summary",
          data: makeProductInput({
            name: "Synthetic historical ingredient product",
            ingredientId: ingredientShortcode.parse(ingredient.shortcode),
          }),
        },
      },
      kernelRequestContext(context),
      { entityKernel: context },
    );
    requireMutationSuccess(created);
    const id = generatedMcpEntityMutationCreateResultSchema.parse(
      created.structuredContent,
    ).item?.id;
    if (!id) throw new Error("Synthetic Product identity missing");
    await getDb(ctx.db)
      .update(ingredientTable)
      .set({ deletedAt: new Date() })
      .where(eq(ingredientTable.id, ingredient.id));
    const updated = await callMcpTool(
      createMcpServer(),
      "entity",
      {
        action: "update",
        input: {
          entity: "product",
          id,
          resultDetail: "summary",
          data: { name: "Synthetic renamed historical ingredient product" },
        },
      },
      kernelRequestContext(context),
      { entityKernel: context },
    );
    requireMutationSuccess(updated);
    expect(
      generatedMcpEntityMutationUpdateResultSchema.parse(
        updated.structuredContent,
      ).item?.name,
    ).toBe("Synthetic renamed historical ingredient product");
  });

  // Ingredient identity is needed by a side effect even when the response omits it.
  it("captures durable refresh after summary and full Product writes commit", async () => {
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    for (const resultDetail of ["summary", "full"] as const) {
      const ingredient = await findOrCreateIngredient(
        ctx.db,
        `Synthetic ${resultDetail} costing ingredient`,
      );
      if (!ingredient)
        throw new Error("Synthetic costing ingredient was not created");
      await createRecipeFixture(
        ctx.db,
        makeRecipeInput({
          name: `Synthetic ${resultDetail} costing recipe`,
          sections: [
            {
              name: "Synthetic section",
              ingredients: [
                ingredientRef(ingredient.shortcode, {
                  amounts: [{ value: 1, unit: "whole" }],
                }),
              ],
              instructions: [
                { instruction: "Combine the synthetic ingredients." },
              ],
            },
          ],
        }),
        ctx.actor,
      );
      const published: BackgroundTaskMessage[] = [];
      let expectedName = `Synthetic ${resultDetail} costing product`;
      setCfEnv(
        fromPartial<Env>({
          BACKGROUND_QUEUE: {
            send: async () => {},
            sendBatch: async (
              messages: Iterable<{ body: BackgroundTaskMessage }>,
            ) => {
              for (const { body } of messages) {
                // The queue consumer uses a fresh connection, outside the write transaction.
                const [visible] = await getDb(ctx.db)
                  .select({ name: product.name })
                  .from(product)
                  .where(eq(product.name, expectedName))
                  .limit(1);
                expect(visible?.name).toBe(expectedName);
                published.push(body);
              }
            },
          },
        }),
      );
      const created = await callMcpTool(
        createMcpServer(),
        "entity",
        {
          action: "create",
          input: {
            entity: "product",
            resultDetail,
            data: makeProductInput({
              name: expectedName,
              ingredientId: ingredientShortcode.parse(ingredient.shortcode),
              price: 2,
            }),
          },
        },
        kernelRequestContext(context),
        { entityKernel: context },
      );
      requireMutationSuccess(created);
      expect(published).toContainEqual(
        expect.objectContaining({ version: 4, kind: "field_fill" }),
      );
      const identity = generatedMcpEntityMutationCreateResultSchema.parse(
        created.structuredContent,
      ).item.id;
      if (!identity)
        throw new Error("Synthetic costing Product has no identity");
      published.length = 0;
      expectedName = `Synthetic ${resultDetail} renamed costing product`;
      const updated = await callMcpTool(
        createMcpServer(),
        "entity",
        {
          action: "update",
          input: {
            entity: "product",
            id: identity,
            data: { name: expectedName },
            resultDetail,
          },
        },
        kernelRequestContext(context),
        { entityKernel: context },
      );
      requireMutationSuccess(updated);
      expect(published).toContainEqual(
        expect.objectContaining({ version: 4, kind: "field_fill" }),
      );
    }
  });

  it("returns the same bounded receipts and preserves stored effects for Task, Plant and Product writes", async () => {
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const summaries = new Map<string, unknown>();
    for (const entity of ["task", "plant", "product"] as const) {
      for (const resultDetail of ["summary", "full"] as const) {
        const name = `Synthetic ${resultDetail} mutation projection ${entity}`;
        const created = await callMcpTool(
          createMcpServer(),
          "entity",
          {
            action: "create",
            input: {
              entity,
              resultDetail,
              data:
                entity === "task"
                  ? { name, trade: "other" }
                  : entity === "plant"
                    ? { name }
                    : makeProductInput({
                        name,
                        externalIds: [
                          {
                            source: "gtin",
                            kind: "gtin_14",
                            externalId:
                              resultDetail === "summary"
                                ? "02900000000018"
                                : "02900000000025",
                          },
                        ],
                      }),
            },
          },
          kernelRequestContext(context),
          { entityKernel: context },
        );
        requireMutationSuccess(created);
        const createdSummary =
          generatedMcpEntityMutationCreateResultSchema.parse(
            created.structuredContent,
          );
        const id = createdSummary.item?.id;
        if (!id) throw new Error("Synthetic create did not return an identity");
        const updatedName = `Synthetic ${resultDetail} renamed projection ${entity}`;
        const updated = await callMcpTool(
          createMcpServer(),
          "entity",
          {
            action: "update",
            input: {
              entity,
              id,
              data: { name: updatedName },
              resultDetail,
            },
          },
          kernelRequestContext(context),
          { entityKernel: context },
        );
        requireMutationSuccess(updated);
        const updatedSummary =
          generatedMcpEntityMutationUpdateResultSchema.parse(
            updated.structuredContent,
          );
        for (const [action, summary] of [
          ["create", createdSummary],
          ["update", updatedSummary],
        ] as const) {
          expect(summary.item).not.toHaveProperty("coverage");
          expect(summary.item).not.toHaveProperty("externalIds");
          summaries.set(
            `${entity}:${action}:${resultDetail}`,
            JSON.parse(
              JSON.stringify(summary)
                .replaceAll(id, "SYNTHETIC-ID")
                .replaceAll("Synthetic summary", "Synthetic")
                .replaceAll("Synthetic full", "Synthetic")
                .replaceAll("02900000000018", "SYNTHETIC-GTIN")
                .replaceAll("02900000000025", "SYNTHETIC-GTIN"),
            ),
          );
        }
        await drainDerivedRefreshFrontier(ctx.db);
        const stored = await getDb(ctx.db).execute(
          sql`SELECT document.title,
          (SELECT count(*)::int FROM "EntityExternalId" external
            WHERE external."entityId"=identity.id AND external."deletedAt" IS NULL) AS external_ids,
          (SELECT count(*)::int FROM "AuditLog" audit
            WHERE audit."entityKind"=identity.kind AND audit."entityId"=identity.id AND audit.provenance IS NULL) AS audits
          FROM "Entity" identity JOIN "SearchDocument" document
            ON document."entityKind"=identity.kind AND document."entityId"=identity.id
          WHERE identity.shortcode=${id} AND identity.kind=${entity}`,
          "objects",
        );
        expect(stored).toEqual([
          {
            title: updatedName,
            audits: 2,
            external_ids: entity === "product" ? 1 : 0,
          },
        ]);
      }
      for (const action of ["create", "update"])
        expect(summaries.get(`${entity}:${action}:summary`)).toEqual(
          summaries.get(`${entity}:${action}:full`),
        );
    }
  });

  it("keeps Cookbook identity and title-conflict checks in full and projected updates", async () => {
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const importBook = (name: string) =>
      upsertCookbook(
        ctx.db,
        {
          name,
          sourceLabel: `${name}.epub`,
          rawJson: makeCookbookExtraction([], { title: name }),
        },
        ctx.actor,
      );
    const takenTitle = "Synthetic occupied cookbook title";
    await importBook(takenTitle);
    const book = await importBook("Synthetic cookbook to edit");
    const server = createMcpServer();

    const updateFull = (name: string) =>
      callMcpTool(
        server,
        "entity",
        {
          action: "update",
          input: {
            entity: "cookbook",
            id: book.output.id,
            data: { name },
            resultDetail: "full",
          },
        },
        kernelRequestContext(context),
        { entityKernel: context },
      );
    const updateProjected = (name: string) =>
      executeEntityMutationRead(
        context,
        {
          action: "update",
          entity: "cookbook",
          id: book.output.id,
          data: { name },
        },
        ["id"],
      );

    const fullTitle = "Synthetic full cookbook title";
    const updated = await updateFull(fullTitle);
    requireMutationSuccess(updated);
    expect(
      generatedMcpEntityMutationUpdateResultSchema.parse(
        updated.structuredContent,
      ).item,
    ).toMatchObject({ id: book.output.id, name: fullTitle });
    const rejected = await updateFull(takenTitle);
    expect(rejected.isError).toBe(true);
    expect(JSON.stringify(rejected)).toContain("is already used by");

    expect(
      (await updateProjected("Synthetic projected cookbook title")).item,
    ).toEqual({ id: book.output.id });
    await expect(updateProjected(takenTitle)).rejects.toThrow(
      "is already used by",
    );
    expect(
      await getDb(ctx.db)
        .select({ edits: count() })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.entityKind, "cookbook"),
            eq(auditLog.entityId, book.entityId),
            eq(auditLog.action, "update"),
            isNull(auditLog.provenance),
          ),
        ),
    ).toEqual([{ edits: 2 }]);
  });
});
