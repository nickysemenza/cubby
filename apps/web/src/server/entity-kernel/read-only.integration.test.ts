import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { BackgroundTaskMessage } from "@cubby/schemas/queue-messages";
import { fromPartial } from "@total-typescript/shoehorn";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { setCfEnv } from "~/server/cf-env";
import { upsertCookbook } from "~/server/domains/cookbook/repo/cookbook";
import { createInventoryEntry } from "~/server/domains/inventory/repo/crud";
import { createLedgerParty } from "~/server/domains/ledger-party/repo/ledger-party";
import { selectStaleRecipeIds } from "~/server/domains/recipe/repo/totals";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import {
  executeEntity,
  executeEntityAs,
  executeEntityMutationRead,
} from "~/server/entity-kernel/execute";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  captureBackgroundQueue,
  drainDerivedRefreshFrontier,
  drainRecipeRefreshJobs,
  drainStoredDerived,
  hasClaimableWork,
} from "~/server/testing/background-queue";
import {
  createLocationFixture,
  createProductIdentityFixture,
  makeCookbookExtraction,
  makeLocationInput,
  makeProductInput,
  makeRecipeInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

/**
 * A `lifecycle: "readOnly"` declaration (run) is served by the kernel for
 * get, list and search only; a cookbook is kernel-read and edit-only, with
 * no create. Failure modes: an entity missing from the kernel roster (its
 * bespoke reads survive), or a write reaching its repository because only the
 * MCP exposure — not the kernel — gates it.
 */
describe("kernel read-only boundaries", () => {
  const ctx = withTestDb();
  const context = () =>
    entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );

  const seedCookbook = async (name: string) =>
    (
      await upsertCookbook(
        ctx.db,
        {
          name,
          rawJson: makeCookbookExtraction(),
          author: ["Synthetic Author"],
          subjects: ["Baking"],
          sourceLabel: "synthetic.epub",
        },
        ctx.actor,
      )
    ).output.id;

  it("lists and reads a cookbook through the kernel", async () => {
    const id = await seedCookbook("Synthetic Loaves");
    await seedCookbook("Another Synthetic Book");
    await drainStoredDerived(ctx.db);

    const list = await executeEntity(context(), {
      action: "list",
      entity: "cookbook",
      filters: {},
      sort: [{ orderBy: "name", direction: "asc" }],
    });
    if (list.action !== "list") throw new Error("expected list");
    expect(list.items.map((row) => row.name)).toEqual([
      "Another Synthetic Book",
      "Synthetic Loaves",
    ]);
    expect(list.meta.totalCount).toBe(2);

    const detail = await executeEntity(context(), {
      action: "get",
      entity: "cookbook",
      id,
      missing: "error",
    });
    if (detail.action !== "get") throw new Error("expected get");
    expect(detail.item).toMatchObject({
      id,
      name: "Synthetic Loaves",
      author: ["Synthetic Author"],
    });
    if (!detail.item) throw new Error("expected cookbook");
    expect(fieldValueOf(detail.item.fields.recipeCount)).toBe(0);
  });

  it("refuses cookbook create and every write to a read-only entity", async () => {
    const id = await seedCookbook("Refused Writes");
    // Cookbooks are born from an EPUB import: no create command variant
    // exists, so the command schema refuses it before any repository.
    const create = {
      action: "create",
      entity: "cookbook",
      data: { name: "x" },
    };
    await expect(executeEntity(context(), create as never)).rejects.toThrow(
      /cookbook|invalid/i,
    );
    // Delete is one command shape for every kernel entity; the kernel itself
    // refuses it for a read-only declaration.
    await expect(
      executeEntity(context(), {
        action: "delete",
        entity: "run",
        ids: ["RUN-4K7M"],
      }),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });
    const detail = await executeEntity(context(), {
      action: "get",
      entity: "cookbook",
      id,
      missing: "error",
    });
    if (detail.action !== "get") throw new Error("expected get");
    expect(detail.item).toMatchObject({ name: "Refused Writes" });
  });
});

/**
 * Regression: the kernel's write transaction holds the row it is updating.
 * An adapter that reaches a service still bound to the request pool — the
 * recipe adapter's stale-marking `dispatchRecompute` — would then issue an
 * UPDATE on that same row from a second connection and wait on its own
 * transaction forever. The test database is a real pool, so a rebinding
 * regression shows up as a hang, not a wrong value.
 */
describe("entity kernel write transaction", () => {
  const ctx = withTestDb();
  const context = () =>
    entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );

  afterEach(() => setCfEnv(undefined));

  const recordingQueue = () => {
    const published: BackgroundTaskMessage[] = [];
    setCfEnv(
      fromPartial<Env>({
        BACKGROUND_QUEUE: {
          sendBatch: async (
            messages: Iterable<{ body: BackgroundTaskMessage }>,
          ) => {
            published.push(...[...messages].map((m) => m.body));
          },
        },
      }),
    );
    return published;
  };

  it(
    "updates a fresh recipe without deadlocking on its own stale mark, and wakes only for claimable work",
    { timeout: 10_000 },
    async () => {
      const published = recordingQueue();
      const created = await executeEntity(context(), {
        action: "create",
        entity: "recipe",
        data: makeRecipeInput({ name: "Kernel write tx" }),
      });
      if (created.action !== "create") throw new Error("expected create");
      const entityId = await resolveLiveShortcode(
        ctx.db,
        created.item.id,
        "recipe",
      );
      if (!entityId) throw new Error("created recipe did not resolve");
      // A fresh recipe is the case whose stale mark actually rewrites the row.
      await drainDerivedRefreshFrontier(ctx.db);
      expect(await selectStaleRecipeIds(ctx.db, [entityId])).toEqual([]);
      published.length = 0;

      await executeEntity(context(), {
        action: "update",
        entity: "recipe",
        id: parseShortcodeFor("recipe", created.item.id),
        data: { name: "Kernel write tx (renamed)" },
      });
      // Stale totals are the scheduled derived pass's work, not the runner's.
      expect(published.length > 0).toBe(await hasClaimableWork(ctx.db));

      await drainRecipeRefreshJobs(ctx.db, context().services.recipeCosting);
      expect(await selectStaleRecipeIds(ctx.db, [entityId])).toEqual([]);
    },
  );

  it("rolls a repository write back when its follow-up in the same write fails", async () => {
    const created = await executeEntity(context(), {
      action: "create",
      entity: "ingredient",
      data: {
        name: "Kernel-owned transaction",
        aliases: [],
        naKinds: [],
        usuallyOnHand: false,
      },
    });
    if (created.action !== "create") throw new Error("expected create");

    // The ingredient repository re-costs dependent recipes after its row
    // write, through the transaction-bound service the kernel hands it. A
    // failure there must undo the row write: the kernel, not the repository,
    // owns the one transaction both statements run in.
    const base = context();
    const failing = {
      ...base,
      services: {
        ...base.services,
        recipeCosting: fromPartial<typeof base.services.recipeCosting>({
          bindTo: () =>
            fromPartial<typeof base.services.recipeCosting>({
              recomputeForIngredient: async () => {
                throw new Error("synthetic recompute failure");
              },
            }),
        }),
      },
    };
    await expect(
      executeEntity(failing, {
        action: "update",
        entity: "ingredient",
        id: parseShortcodeFor("ingredient", created.item.id),
        data: { name: "Kernel-owned transaction (renamed)" },
      }),
    ).rejects.toThrow("synthetic recompute failure");

    const after = await executeEntity(context(), {
      action: "get",
      entity: "ingredient",
      id: created.item.id,
      missing: "error",
    });
    if (after.action !== "get") throw new Error("expected get");
    expect(after.item).toMatchObject({ name: "Kernel-owned transaction" });
  });
});

// An output read must not become a prerequisite for the mutation or its audit.
describe("summary mutation output demand", () => {
  const ctx = withTestDb("mcp");
  let queue: ReturnType<typeof captureBackgroundQueue>;
  beforeEach(() => {
    queue = captureBackgroundQueue();
  });
  afterEach(() => queue.restore());
  // Non-column scalars retain normalized receipts; inherited reads remain dynamic.
  it("retains linked Project URLs through unrelated saves and clearing", async () => {
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const subject = await createRepoEntity(ctx, "project");
    const url = "https://drive.google.com/drive/folders/synthetic-folder";
    const result = await executeEntityMutationRead(
      context,
      {
        action: "update",
        entity: "project",
        id: subject.output.id,
        data: { googleDriveFolderUrl: url },
      },
      ["id", "googleDriveFolderUrl"],
    );
    expect(result.item).toMatchObject({ googleDriveFolderUrl: url });
    const read = async () =>
      (
        await executeEntityAs(context, "get", {
          entity: "project",
          id: subject.output.id,
          missing: "error",
        })
      ).item;

    await executeEntityMutationRead(
      context,
      {
        action: "update",
        entity: "project",
        id: subject.output.id,
        data: { notes: "Synthetic unrelated edit" },
      },
      ["id"],
    );

    expect(await read()).toMatchObject({ googleDriveFolderUrl: url });
    await executeEntityMutationRead(
      context,
      {
        action: "update",
        entity: "project",
        id: subject.output.id,
        data: { googleDriveFolderUrl: null },
      },
      ["id"],
    );
    expect(await read()).toMatchObject({
      googleDriveFolderUrl: null,
    });
  });

  it("returns the survivor of a summary Inventory ownership merge", async () => {
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const owner = await createLedgerParty(
      ctx.db,
      { name: "Synthetic summary owner", kind: "member", notes: null },
      ctx.actor,
    );
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic summary ownership product" }),
      ctx.actor,
    );
    const location = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic summary ownership shelf" }),
      ctx.actor,
    );
    const original = await createInventoryEntry(
      ctx.db,
      {
        productId: product.entityId,
        locationId: location.entityId,
        amount: { value: 1, unit: "each" },
        ownershipMode: "inherit",
      },
      ctx.actor,
    );
    const survivor = await createInventoryEntry(
      ctx.db,
      {
        productId: product.entityId,
        locationId: location.entityId,
        amount: { value: 2, unit: "each" },
        ownershipMode: "explicit",
        ownerLedgerPartyId: owner.entityId,
      },
      ctx.actor,
    );

    const result = await executeEntityMutationRead(
      context,
      {
        action: "update",
        entity: "inventory",
        id: parseShortcodeFor("inventory", original.id),
        data: {
          ownershipMode: "explicit",
          ownerLedgerPartyId: owner.output.id,
        },
      },
      ["id"],
    );
    expect(result.item).toMatchObject({ id: survivor.id });
    const read = await executeEntityAs(context, "get", {
      entity: "inventory",
      id: survivor.id,
      missing: "error",
    });
    expect(read.item).toMatchObject({ id: survivor.id });
  });
});
