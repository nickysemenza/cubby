import {
  sourcesOverviewData,
  qualityOverviewData,
} from "@cubby/schemas/observability";

import { observabilityContract } from "~/contracts/observability.contract";
import { getShopAccountNamespace } from "~/server/cf-env";
import { readQualityOverview } from "~/server/domains/observability/repo/quality";
import { readSourcesOverview } from "~/server/domains/observability/repo/sources";
import { readWithNightSnapshot } from "~/server/observability/snapshot-cache";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
export const observabilityHandlers = implementOperationDomain(
  observabilityContract,
  {
    sourcesOverview: (ctx, input) =>
      readWithNightSnapshot(
        "sources",
        sourcesOverviewData,
        () =>
          readSourcesOverview(ctx.db, async (id) => {
            const ns = getShopAccountNamespace();
            if (!ns) throw new Error("Shop observability is unavailable");
            return ns.getByName(id).gateState();
          }),
        input?.forceRefresh,
      ),
    qualityOverview: (ctx, input) =>
      readWithNightSnapshot(
        "quality",
        qualityOverviewData,
        () => readQualityOverview(ctx.db),
        input?.forceRefresh,
      ),
  },
);
