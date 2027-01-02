import { projectCreateInput } from "@cubby/schemas/entity-contracts/project";
import { taskCreateInput } from "@cubby/schemas/entity-contracts/task";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { expenseCreateInput } from "@cubby/schemas/project";
import type { SearchableEntity } from "@cubby/schemas/search";
import { testUserId } from "@cubby/schemas/testing";
import type { CreatableEntity, EntityOverrides } from "tooling/factories/build";
import { createEntity } from "tooling/factories/create";
import { fakerFromSeed, hashSeed } from "tooling/factories/faker";
import { buildKernelContext } from "tooling/scenarios/context";
import { TEST_USER_ID, withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  drainDerivedRefreshFrontier,
  captureBackgroundQueue,
} from "~/server/testing/background-queue";
let backgroundQueue: ReturnType<typeof captureBackgroundQueue>;
beforeEach(() => {
  backgroundQueue = captureBackgroundQueue();
});
afterEach(() => backgroundQueue.restore());

import { createExpense } from "~/domains/expense/server/repo/crud";
import { deleteProducts } from "~/domains/product/server/repo/crud";
import { createProject } from "~/domains/project/server/repo/crud";
import { createTask } from "~/domains/task/server/repo/crud";
import { mock } from "~/lib/test/mock-schema";
import type { Database } from "~/server/db";
import { executeEntity } from "~/server/entity-kernel/execute";
import { recordChange } from "~/server/generic/changes/repo/change";
import {
  getSearchDocumentDeletedAtForRef,
  seedSearchDocumentEmbedding,
} from "~/server/generic/embedding/repo/entity-embedding";
import {
  getSearchDocumentEmbeddingText,
  refreshSearchDocument,
} from "~/server/generic/search/repo/search-document";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  createProductFixture as createProduct,
  makeProductInput,
  renameFixtureRaw,
} from "~/server/testing/repo.fixtures";

/**
 * Seeds through the entity kernel (the browser's write path) and returns the
 * private id that side-effect events carry.
 */
function kernelSeeder(db: Database) {
  const faker = fakerFromSeed(hashSeed("mutation-side-effects"));
  const context = buildKernelContext(db, testUserId(TEST_USER_ID));
  return async <E extends CreatableEntity & ShortcodeEntity>(
    entity: E,
    overrides: EntityOverrides<E>,
  ) => {
    const created = await createEntity(context, entity, overrides, { faker });
    await drainDerivedRefreshFrontier(db);
    const id = await resolveLiveShortcode(db, created.id, entity);
    if (!id) throw new Error(`${entity} ${created.id} was not created`);
    return { code: created.id, id };
  };
}

const embeddingText = async (
  db: Database,
  entityKind: SearchableEntity,
  entityId: string,
) =>
  (await getSearchDocumentEmbeddingText(db, entityKind, entityId))
    ?.embeddingText ?? "";

describe("mutation side effects integration", () => {
  const ctx = withTestDb();

  it("project rename refreshes Task and Expense search projections in the background", async () => {
    const { output: project } = await createProject(
      ctx.db,
      mock(projectCreateInput, {
        overrides: { name: "Manifest Tracker Project" },
      }),
      ctx.actor,
    );
    const { entityId: taskId } = await createTask(
      ctx.db,
      mock(taskCreateInput, {
        overrides: {
          name: "Manifest Tracker Task",
          projectId: project.id,
          trade: "other",
        },
      }),
      ctx.actor,
    );
    const { entityId: expenseId } = await createExpense(
      ctx.db,
      mock(expenseCreateInput, {
        overrides: {
          lineKind: "principal",
          name: "Manifest Tracker Expense",
          date: "2026-01-02",
          projectId: project.id,
          trade: "other",
        },
      }),
      ctx.actor,
    );

    await drainDerivedRefreshFrontier(ctx.db);
    expect(await embeddingText(ctx.db, "task", taskId)).toContain(
      "Manifest Tracker Project",
    );
    expect(await embeddingText(ctx.db, "expense", expenseId)).toContain(
      "Manifest Tracker Project",
    );

    // Financial entities refresh search text without generating embeddings.
    await executeEntity(buildKernelContext(ctx.db, testUserId(TEST_USER_ID)), {
      action: "update",
      entity: "project",
      id: parseShortcodeFor("project", project.id),
      data: { name: "Manifest Tracker Project Renamed" },
    });
    await drainDerivedRefreshFrontier(ctx.db);

    expect(await embeddingText(ctx.db, "task", taskId)).toContain(
      "Manifest Tracker Project Renamed",
    );
    expect(await embeddingText(ctx.db, "expense", expenseId)).toContain(
      "Manifest Tracker Project Renamed",
    );
  });

  it("repo delete soft-deletes the entity's search embedding", async () => {
    const product = await createProduct(
      ctx.db,
      makeProductInput({ name: "Manifest deleted embedding" }),
      ctx.actor,
    );
    await refreshSearchDocument(ctx.db, "product", product.entityId);
    await seedSearchDocumentEmbedding(ctx.db, {
      entityKind: "product",
      entityId: product.entityId,
    });

    // Search-artifact cleanup lives in the repo delete cascade (not the
    // mutation side-effect), so it covers EVERY delete caller — including
    // direct repo deletes that skip runMutationSideEffects.
    await deleteProducts(ctx.db, [product.entityId], ctx.actor);

    const deletedAt = await getSearchDocumentDeletedAtForRef(ctx.db, {
      entityKind: "product",
      entityId: product.entityId,
    });
    expect(deletedAt).toBeInstanceOf(Date);
  });

  it("leaves derived projections unchanged until the background wave runs", async () => {
    const seed = kernelSeeder(ctx.db);
    const kit = await seed("product", { name: "Fanout kit" });
    await renameFixtureRaw(ctx.db, "product", kit.id, "Fanout bundle");
    await recordChange(ctx.db, { kind: "source", categories: ["product"] });

    expect(await embeddingText(ctx.db, "product", kit.id)).toContain(
      "Fanout kit",
    );
    await drainDerivedRefreshFrontier(ctx.db);
    expect(await embeddingText(ctx.db, "product", kit.id)).toContain(
      "Fanout bundle",
    );
  });
});
