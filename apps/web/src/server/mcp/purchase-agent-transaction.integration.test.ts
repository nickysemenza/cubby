import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { BackgroundTaskMessage } from "@cubby/schemas/queue-messages";
import { fromPartial } from "@total-typescript/shoehorn";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setCfEnv } from "~/server/cf-env";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { findOrCreateIngredient } from "~/server/domains/ingredient/repo/crud";
import { createRecipe } from "~/server/domains/recipe/repo/crud";
import { selectStaleRecipeIds } from "~/server/domains/recipe/repo/totals";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import {
  findPgError,
  translateDatabaseWriteFailure,
  withDatabaseWriteOutcome,
} from "~/server/errors/db-errors";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { requireActor } from "~/server/http/request-context";
import { householdWrite } from "~/server/kernel/gate";
import { inPurchaseAgentTransaction } from "~/server/mcp/purchase-agent-protocol";
import { drainRecipeRefreshJobs } from "~/server/testing/background-queue";
import { mcpTestPrincipal } from "~/server/testing/mcp-test-utils";
import {
  createImageFixture,
  ingredientRef,
  insertEntityAttachments,
  makeRecipeInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

/**
 * The purchase agent runs an approved tool inside ONE MCP transaction
 * (`inPurchaseAgentTransaction`); the kernel's own write units nest in it as
 * savepoints. Two regressions guarded here:
 *
 * - a service still bound to the request pool (recipe costing's stale mark)
 *   UPDATEs a Recipe row the MCP transaction already locked and waits on it
 *   forever — the test database is a real pool, so that shows up as a hang;
 * - a nested unit's queue publications and R2 deletes ran at the savepoint,
 *   before the real commit, so a rolled-back agent call still woke consumers
 *   and destroyed bytes for rows that survived.
 */
describe("purchase-agent transaction", () => {
  const ctx = withTestDb();
  const published: string[] = [];
  /** Object paths R2 was asked to DELETE (the S3 API goes through `fetch`). */
  const storageDeletes: string[] = [];

  beforeEach(() => {
    published.length = 0;
    storageDeletes.length = 0;
    const realFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.method !== "DELETE") return realFetch(input, init);
        storageDeletes.push(new URL(request.url).pathname);
        return new Response(null, { status: 204 });
      },
    );
    setCfEnv(
      fromPartial<Env>({
        BACKGROUND_QUEUE: {
          send: async () => {},
          sendBatch: async (
            messages: Iterable<{ body: BackgroundTaskMessage }>,
          ) => {
            for (const message of messages)
              published.push(message.body.queueType);
          },
        },
      }),
    );
  });
  afterEach(() => {
    setCfEnv(undefined);
    vi.unstubAllGlobals();
  });

  const requestContext = () =>
    requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
  const inTransaction = <T>(
    run: (transactional: ReturnType<typeof mcpTestPrincipal>) => Promise<T>,
  ) => inPurchaseAgentTransaction(mcpTestPrincipal(requestContext()), run);

  it(
    "returns retryable busy before a delegated write has started",
    { timeout: 30_000 },
    async () => {
      const locked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const holder = withTransactionDatabase(ctx.db, async (tx) => {
        await getDb(tx).execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended('cubby:household-write',0))`,
        );
        locked.resolve();
        await release.promise;
      });
      await Promise.race([locked.promise, holder]);
      const publish = vi.fn(async () => true);
      try {
        await expect(
          withDatabaseWriteOutcome(async () => {
            await withTransactionDatabase(ctx.db, async (tx) => {
              await getDb(tx).execute(sql`SELECT 1`);
            });
            return inTransaction(publish);
          }),
        ).rejects.toMatchObject({
          reason: "DATABASE_WRITE_BUSY",
        });
        expect(publish).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        await holder;
      }
      expect(await inTransaction(publish)).toBe(true);
      expect(publish).toHaveBeenCalledOnce();

      const scopedWrite = <T>(
        work: (tx: Parameters<typeof withTransactionDatabase>[0]) => Promise<T>,
      ) =>
        inPurchaseAgentTransaction(
          mcpTestPrincipal(requestContext()),
          (_principal, tx) => work(tx),
        );
      const ingredient = await findOrCreateIngredient(
        ctx.db,
        "gate test ingredient",
      );
      let lockState: string | undefined;
      await expect(
        withDatabaseWriteOutcome(async () => {
          await repositoryQueries(ctx.db).execute(sql`
            WITH changed AS (
              UPDATE "Ingredient" SET name = 'committed gate test ingredient'
              WHERE id = ${ingredient.id}
              RETURNING id
            )
            SELECT id FROM changed
          `);
          await withTransactionDatabase(ctx.db, async (holder) => {
            await getDb(holder).execute(
              sql`SELECT pg_advisory_xact_lock(hashtextextended('cubby:household-write',0))`,
            );
            await householdWrite(ctx.db, publish).catch((error: unknown) => {
              lockState = findPgError(error)?.code;
              throw translateDatabaseWriteFailure(error) ?? error;
            });
          });
        }),
      ).rejects.toMatchObject({
        reason: "DATABASE_WRITE_OUTCOME_UNCERTAIN",
      });
      expect(lockState).toBe("55P03");

      const limits = await scopedWrite(async (tx) => {
        const { rows } = await repositoryQueries(tx).execute<{
          mode: string;
          budget: number;
        }>(sql`SELECT current_setting('cubby.write_limits') AS mode,
          extract(epoch FROM current_setting('transaction_timeout')::interval)::float8 AS budget`);
        return rows[0]!;
      });
      expect(limits.mode).toBe("queued");
      expect(limits.budget).toBeGreaterThan(0);
      expect(limits.budget).toBeLessThanOrEqual(1.5);
      await expect(
        scopedWrite(async (tx) => {
          await getDb(tx).execute(sql`SET LOCAL statement_timeout = '25ms'`);
          await getDb(tx).execute(sql`SELECT pg_sleep(0.1)`);
        }),
      ).rejects.toMatchObject({ reason: "DATABASE_WRITE_BUDGET_EXCEEDED" });
    },
  );
  const seedAliasRecipe = async () => {
    const keeper = await findOrCreateIngredient(ctx.db, "agent keeper flour");
    const alias = await findOrCreateIngredient(ctx.db, "agent alias flour");
    const recipe = await createRecipe(
      ctx.db,
      makeRecipeInput({
        name: "Agent merge recipe",
        sections: [
          {
            instructions: [{ instruction: "Mix" }],
            ingredients: [
              ingredientRef(alias.shortcode, {
                amounts: [{ value: 1, unit: "cup" }],
              }),
            ],
          },
        ],
      }),
      ctx.actor,
    );
    const recipeId = await resolveLiveShortcode(ctx.db, recipe.id, "recipe");
    if (!recipeId) throw new Error("seeded recipe did not resolve");
    // A fresh recipe is the case whose stale mark rewrites the locked row.
    await requestContext().services.recipeCosting.recomputeQueued([recipeId]);
    await drainRecipeRefreshJobs(
      ctx.db,
      requestContext().services.recipeCosting,
    );
    expect(await selectStaleRecipeIds(ctx.db, [recipeId])).toEqual([]);
    published.length = 0;
    return { keeper, alias, recipeId };
  };

  it(
    "binds recipe costing to the transaction holding the recipe lock",
    { timeout: 15_000 },
    async () => {
      const { keeper, alias, recipeId } = await seedAliasRecipe();

      await inTransaction(async (transactional) => {
        await executeEntity(
          entityKernelContextSchema.parse(transactional.context),
          {
            action: "merge",
            entity: "ingredient",
            data: { keepId: keeper.shortcode, mergeIds: [alias.shortcode] },
          },
        );
        expect(published).toEqual([]);
      });

      expect(await selectStaleRecipeIds(ctx.db, [recipeId])).toEqual([
        recipeId,
      ]);
      expect(
        await resolveLiveShortcode(ctx.db, alias.shortcode, "ingredient"),
      ).toBeNull();
    },
  );

  it(
    "defers publication and storage deletion until the outer transaction commits",
    { timeout: 15_000 },
    async () => {
      const { keeper, alias, recipeId } = await seedAliasRecipe();
      const created = await executeEntity(
        entityKernelContextSchema.parse(requestContext()),
        {
          action: "create",
          entity: "location",
          data: { name: "Agent rollback shelf", type: "area", aliases: [] },
        },
      );
      if (created.action !== "create") throw new Error("expected create");
      const locationId = await resolveLiveShortcode(
        ctx.db,
        created.item.id,
        "location",
      );
      if (!locationId) throw new Error("created location did not resolve");
      const photo = await createImageFixture(ctx.db, "agent-rollback-shelf");
      await insertEntityAttachments(ctx.db, {
        entityId: locationId,
        imageId: photo.id,
      });
      published.length = 0;
      storageDeletes.length = 0;

      await expect(
        inTransaction(async (transactional) => {
          const kernel = entityKernelContextSchema.parse(transactional.context);
          await executeEntity(kernel, {
            action: "merge",
            entity: "ingredient",
            data: { keepId: keeper.shortcode, mergeIds: [alias.shortcode] },
          });
          await executeEntity(kernel, {
            action: "delete",
            entity: "location",
            ids: [parseShortcodeFor("location", created.item.id)],
          });
          throw new Error("synthetic agent failure after the writes");
        }),
      ).rejects.toThrow("synthetic agent failure after the writes");

      expect(published).toEqual([]);
      expect(storageDeletes).toEqual([]);
      expect(await selectStaleRecipeIds(ctx.db, [recipeId])).toEqual([]);
      expect(
        await resolveLiveShortcode(ctx.db, alias.shortcode, "ingredient"),
      ).not.toBeNull();
      expect(
        await resolveLiveShortcode(ctx.db, created.item.id, "location"),
      ).not.toBeNull();

      // The same delete committed outside the agent transaction does drop
      // the orphaned object — the assertion above is not vacuous.
      await executeEntity(entityKernelContextSchema.parse(requestContext()), {
        action: "delete",
        entity: "location",
        ids: [parseShortcodeFor("location", created.item.id)],
      });
      expect(
        storageDeletes.map((path) => path.endsWith(`/${photo.key}`)),
      ).toEqual([true]);
    },
  );
});
