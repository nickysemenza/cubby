import type { RecipeId } from "@cubby/schemas/identifiers";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";

import { productFoodCompute } from "~/domains/product/server/repo/read-facts";
import { RecipeCostingService } from "~/domains/recipe/server/repo/recipe-costing";
import { commitRecipeTotals } from "~/domains/recipe/server/repo/totals";
import {
  releaseId,
  usdaReleaseObjectName,
} from "~/domains/usda-release/release";
import type { UsdaReleaseRpc } from "~/domains/usda-release/server/operations/rpc";
import { getUsdaReleaseEnv } from "~/server/cf-env";
import { USDAClient } from "~/server/clients/usda";
import type { Database } from "~/server/db";
import { entityStoredDerivedDeclarations } from "~/server/db/derived-declarations";
import {
  type DerivedAdapter,
  type DerivedComputes,
  derivedSink,
  isDerivedSink,
} from "~/server/generic/derived/repo/compute";
import { requestDerivedRebuild } from "~/server/generic/derived/repo/rebuild";
import { drainDerivedWrites } from "~/server/generic/derived/service/drain";
import { runSnapshotPage } from "~/server/generic/derived/snapshot.fixtures";
import { prepareProductConversionCoverage } from "~/server/generic/problems/service/problems.service";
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
export const fixtureComputes: DerivedComputes = {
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

/** Settle captured writes in a database-only test with no worker bindings. */
export async function drainFixtureDerivedWrites(db: Database): Promise<void> {
  for (let batch = 0; batch < 20; batch++) {
    const outcome = await drainDerivedWrites(db, fixtureComputes);
    if (outcome.failure)
      throw outcome.failure instanceof Error
        ? outcome.failure
        : new Error("Derived write drain failed", { cause: outcome.failure });
    if (outcome.skipped || outcome.broad.length) {
      throw new Error(
        `Expected an incremental derived refresh: ${JSON.stringify(outcome)}`,
      );
    }
    if (!outcome.more) return;
  }
  throw new Error("Captured derived writes exceeded 20 drains");
}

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
    if (!(await runSnapshotPage(db, computes, { force: page === 0, signal }))) {
      // Settle the captured writes too, as the daily rebuild's drain does.
      for (let drain = 0; drain < maxPages; drain++) {
        const outcome = await drainDerivedWrites(db, computes);
        if ("failure" in outcome) throw outcome.failure;
        if (outcome.skipped)
          throw new Error("Captured derived write drain was skipped");
        if (!outcome.more) return;
      }
      throw new Error(`Captured derived writes exceeded ${maxPages} drains`);
    }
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
  costing?: import("~/domains/recipe/server/repo/recipe-costing").RecipeCostingService,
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
