import type { RecipeId } from "@cubby/schemas/identifiers";
import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  backgroundTaskMessageSchema,
  type BackgroundTaskMessage,
} from "@cubby/schemas/queue-messages";
import { releaseId, usdaReleaseObjectName } from "@cubby/usda/release";
import { fromPartial } from "@total-typescript/shoehorn";
import { sql } from "drizzle-orm";

import { setCfEnv } from "~/server/cf-env";
import { getUsdaReleaseEnv } from "~/server/cf-env";
import { USDAClient } from "~/server/clients/usda";
import type { Database } from "~/server/db";
import { entityStoredDerivedDeclarations } from "~/server/db/derived-declarations";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { productFoodCompute } from "~/server/domains/product/repo/read-facts";
import { RecipeCostingService } from "~/server/domains/recipe/repo/recipe-costing";
import { commitRecipeTotals } from "~/server/domains/recipe/repo/totals";
import type { UsdaReleaseRpc } from "~/server/domains/usda-release/operations/rpc";
import {
  type DerivedAdapter,
  type DerivedComputes,
  derivedSink,
  isDerivedSink,
} from "~/server/generic/derived/repo/compute";
import { requestDerivedRebuild } from "~/server/generic/derived/repo/rebuild";
import { runSnapshotPage } from "~/server/generic/derived/snapshot.fixtures";
import { prepareProductConversionCoverage } from "~/server/generic/problems/service/problems.service";
import { DatabaseFreshnessFake } from "~/server/testing/database-freshness";
import { HouseholdMachineryFake } from "~/server/testing/household-machinery";
import { derivedComputes } from "~/server/workflows/derived-computes";

/** Database-only journeys have no Worker binding; configured USDA fixtures retain their exact port. */
const fixtureUsda = () => {
  const env = getUsdaReleaseEnv();
  return new USDAClient(
    env?.USDA_RELEASE && env.USDA_ACTIVE_RELEASE
      ? env.USDA_RELEASE.getByName(
          usdaReleaseObjectName(releaseId.parse(env.USDA_ACTIVE_RELEASE)),
          { locationHint: "wnam" },
        )
      : fromPartial<UsdaReleaseRpc>({
          lookupBatch: async (lookups: readonly unknown[]) =>
            lookups.map(() => null),
          search: async () => ({ data: [], count: 0 }),
        }),
  );
};
const fixtureComputes: DerivedComputes = {
  ...derivedComputes,
  "product.food": (db, ids) =>
    productFoodCompute({
      findFoodsBatch: (lookups) => fixtureUsda().findFoodsBatch(lookups),
    })(db, ids),
  "product.conversionCoverage": derivedSink({
    prepare: (db, ids) =>
      prepareProductConversionCoverage(
        db,
        ids.map((id) => parseEntityId("product", id)),
        fixtureUsda(),
      ),
    publish: async (tx, ids, prepared) => {
      await prepared.publish(tx, ids);
    },
  }),
  "recipe.totals": derivedSink({
    prepare: (db, ids) =>
      new RecipeCostingService(db, {
        findFoodsBatch: (lookups) => fixtureUsda().findFoodsBatch(lookups),
      }).computeStoredTotals(ids.map((id) => parseEntityId("recipe", id))),
    publish: async (tx, ids, totals) => {
      await commitRecipeTotals(tx, {
        updates: ids.flatMap((id) => {
          const value = totals.get(id);
          return value
            ? [{ id: parseEntityId("recipe", id), totals: value }]
            : [];
        }),
        freshOnlyIds: [],
      });
    },
  }),
};

const frontierDrains = new WeakMap<Database, Promise<void>>();

/** Fixture seeding and the offline E2E pump settle every derived mark per handle. */
export function drainDerivedRefreshFrontier(
  db: Database,
  maxPages = 1_000,
  signal?: AbortSignal,
): Promise<void> {
  const existing = frontierDrains.get(db);
  if (existing) return existing;
  const pending = drainStoredDerived(
    db,
    maxPages,
    fixtureComputes,
    signal,
  ).finally(() => frontierDrains.delete(db));
  frontierDrains.set(db, pending);
  return pending;
}

/** Run the same bounded pass as the Worker; retained tickets are never a completion signal. */
export async function drainStoredDerived(
  db: Database,
  maxPages = 1_000,
  computes: DerivedComputes = fixtureComputes,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;
  // A partial cycle retains one owed restart. An unstarted cycle already covers these inputs.
  await requestDerivedRebuild(db, { force: false });
  for (let page = 0; page < maxPages; page++) {
    if (signal?.aborted) return;
    if (!(await runSnapshotPage(db, computes, { force: page === 0, signal })))
      return;
  }
  throw new Error(`Deterministic fixture rebuild exceeded ${maxPages} pages`);
}

/** A source edit during preparation may publish mixed-age output; the next pass repairs it. */
export async function drainDerivedPage(
  db: Database,
  {
    target,
    during,
    computes = fixtureComputes,
  }: {
    target?: string;
    during?: () => Promise<void>;
    computes?: DerivedComputes;
  } = {},
): Promise<void> {
  let pending = during;
  const selected = target
    ? entityStoredDerivedDeclarations().find((entry) => entry.target === target)
        ?.compute
    : undefined;
  const after = async <T>(key: string, read: Promise<T>) => {
    const result = await read;
    if (pending && (!selected || selected === key)) {
      const run = pending;
      pending = undefined;
      await run();
    }
    return result;
  };
  const observed = Object.fromEntries(
    Object.entries(computes).map(([key, adapter]): [string, DerivedAdapter] =>
      isDerivedSink(adapter)
        ? [
            key,
            {
              ...adapter,
              prepare: (db, ids) => after(key, adapter.prepare(db, ids)),
            },
          ]
        : [
            key,
            Object.assign(
              (db: Parameters<typeof adapter>[0], ids: readonly string[]) =>
                after(key, adapter(db, ids)),
              { preparationBatchSize: adapter.preparationBatchSize },
            ),
          ],
    ),
  );
  for (let page = 0; page < 1_000; page++) {
    const more = await runSnapshotPage(db, observed, { force: page === 0 });
    if (!pending) return;
    if (!more) break;
  }
  if (pending) throw new Error("The selected derived preparation did not run");
}

/** Settle derived marks with an optional recipe costing seam (a USDA fixture). */
export async function drainRecipeRefreshJobs(
  db: Database,
  costing?: import("~/server/domains/recipe/repo/recipe-costing").RecipeCostingService,
  maxPages = 1_000,
): Promise<void> {
  if (!costing) return drainStoredDerived(db, maxPages);
  const recipeSink = derivedSink({
    prepare: async (tx, ids) => {
      const totals = new Map<
        string,
        Awaited<
          ReturnType<
            Awaited<ReturnType<typeof costing.prepareRefresh>>["compute"]
          >
        >
      >();
      for (const id of ids)
        // SAFETY: the drain passes ids of `recipe.totals` marks only.
        totals.set(
          id,
          await (
            await costing.bindTo(tx).prepareRefresh(id as RecipeId)
          ).compute(),
        );
      return totals;
    },
    publish: async (tx, ids, totals) => {
      const updates = ids.flatMap((id) => {
        const value = totals.get(id);
        // SAFETY: the drain passes ids of `recipe.totals` marks only.
        return value ? [{ id: id as RecipeId, totals: value }] : [];
      });
      await commitRecipeTotals(tx, { updates, freshOnlyIds: [] });
    },
  });
  return drainStoredDerived(db, maxPages, {
    ...fixtureComputes,
    "recipe.totals": recipeSink,
  });
}

/** Permits wake the kernel; persisted Ask rows and HouseholdMachineryDO own work. */
export function captureBackgroundQueue() {
  const messages: BackgroundTaskMessage[] = [];
  const freshness = new DatabaseFreshnessFake();
  const machinery = new HouseholdMachineryFake();
  setCfEnv(
    fromPartial<Env>({
      BACKGROUND_QUEUE: {
        sendBatch: async (batch: Iterable<{ body: unknown }>) => {
          for (const { body } of batch)
            messages.push(backgroundTaskMessageSchema.parse(body));
        },
      },
      DB_FRESHNESS: freshness.namespace,
      HOUSEHOLD_MACHINERY: machinery.namespace,
    }),
  );
  return {
    messages,
    freshness,
    machinery,
    async drain(
      db: Database,
      options: { maxTasks?: number } = {},
    ): Promise<number> {
      const [{ runDispatchedPass, runProductionKernel }, { productionKernel }] =
        await Promise.all([
          import("~/server/kernel/api"),
          import("~/server/kernel/kernel"),
        ]);
      const { ran } = await runProductionKernel(db, {
        budgetMs: options.maxTasks ?? 20_000,
      });
      let total = ran;
      const { registry } = await productionKernel();
      for (let round = 0; round < 10; round++) {
        const due = machinery.claimDuePasses();
        if (!due.length) break;
        for (const target of due) {
          if (await runDispatchedPass(db, registry, target)) total++;
        }
      }
      messages.length = 0;
      return total;
    },
    restore: () => setCfEnv(undefined),
  };
}

export async function withTestRunExecution<T>(
  db: Database,
  runId: string,
  work: (generation: number) => Promise<T>,
  options: {
    generation?: number;
    memberRequested?: boolean;
    attempts?: number;
    isCancelled?: () => boolean;
  } = {},
): Promise<T> {
  const { withHostedRunExecution } =
    await import("~/server/machinery/run/fence");
  const rows = (
    await repositoryQueries(db).execute<{
      commitSeq: number | null;
      attempt: number | null;
    }>(
      sql`SELECT "commitSeq", (progress->>'attempt')::int AS attempt FROM "Run" WHERE id = ${runId}::uuid`,
    )
  ).rows;
  const row = rows[0];
  const generation = options.generation ?? Math.max(1, row?.attempt ?? 1);
  if (row && row.commitSeq === null) {
    await repositoryQueries(db).execute(
      sql`UPDATE "Run" SET "commitSeq" = 0, progress = coalesce(progress, '{}'::jsonb) || jsonb_build_object('attempt', ${generation}::int) WHERE id = ${runId}::uuid`,
    );
  }
  return withHostedRunExecution(
    {
      runId,
      generation,
      memberRequested: options.memberRequested ?? true,
      attempts: options.attempts ?? 0,
      isCancelled: options.isCancelled ?? (() => false),
    },
    () => work(generation),
  );
}

/**
 * Whether a runner claim would select any kernel work now or at a known time,
 * read with the claim statements' own predicates. A write sends a queue permit
 * exactly when it leaves such work (ADR 0029 section 7).
 */
export async function hasClaimableWork(db: Database): Promise<boolean> {
  const { productionKernel } = await import("~/server/kernel/kernel");
  const { kernelNextSql } = await import("~/server/kernel/runner");
  const { rows } = await repositoryQueries(db).execute<{
    claimable: boolean;
  }>(
    sql`SELECT (${await kernelNextSql((await productionKernel()).registry)}) IS NOT NULL AS claimable`,
  );
  return rows[0]?.claimable ?? false;
}
