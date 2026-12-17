import {
  dashboardLocalCounts,
  type DashboardCountsOut,
} from "@cubby/schemas/dashboard";

import { dashboardContract } from "~/domains/dashboard/dashboard.contract";
import { entityInspectorHealthContract } from "~/domains/dashboard/entity-inspector-health.contract";
import { getEntityCounts } from "~/domains/dashboard/server/repo/dashboard";
import type { USDAClient } from "~/server/clients/usda";
import type { Database } from "~/server/db";
import { DASHBOARD_COUNTS_SNAPSHOT_KEY } from "~/server/db/freshness/snapshot-keys";
import { countSearchCoverage } from "~/server/generic/search/repo/search-document";
import { createLogger } from "~/server/observability/log";
import { readWithNightSnapshot } from "~/server/observability/snapshot-cache";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import { throwIfOperationAborted } from "~/server/operation-runtime/operation.server";

const log = createLogger("dashboard.counts");

type DashboardContext = {
  db: Database;
  usdaClient: Pick<USDAClient, "getCounts">;
};

/**
 * Local totals from the `DatabaseFreshnessDO` snapshot: five minutes until a
 * counted entity changes (60-second cooldown), and served as-is during quiet
 * hours. A cold night cache still computes, so the totals are never absent.
 */
async function readLocalCounts(db: Database) {
  const { data } = await readWithNightSnapshot(
    DASHBOARD_COUNTS_SNAPSHOT_KEY,
    dashboardLocalCounts,
    () => getEntityCounts(db),
    false,
    false,
    db,
  );
  return data ?? getEntityCounts(db);
}

export async function getDashboardCounts({ db, usdaClient }: DashboardContext) {
  const [local, usda] = await Promise.all([
    readLocalCounts(db),
    usdaClient.getCounts().catch((error) => {
      // USDA is ancillary: local counts remain useful while a release loads.
      log.warn("USDA count unavailable; using 0", { error });
      return null;
    }),
  ]);
  // `getEntityCounts` validated the local counts; the operation contract
  // validates this result once more on the way out.
  return {
    ...local,
    usdaFoods: Object.values(usda?.foodsByDataType ?? {}).reduce(
      (total, foods) => total + foods,
      0,
    ),
    usdaFoodsAvailable: usda !== null,
  } satisfies DashboardCountsOut;
}

export const dashboardHandlers = implementOperationDomain(dashboardContract, {
  counts: (context) => getDashboardCounts(context),
});

export const entityInspectorHealthHandlers = implementOperationDomain(
  entityInspectorHealthContract,
  {
    inspectorHealth: {
      run: async (context) => {
        const [counts, search] = await Promise.all([
          getEntityCounts(context.db),
          countSearchCoverage(context.db),
        ]);
        throwIfOperationAborted(context.signal);
        return { counts, search };
      },
    },
  },
);
