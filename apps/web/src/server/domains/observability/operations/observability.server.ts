import {
  sourcesOverviewData,
  qualityOverviewData,
} from "@cubby/schemas/observability";

import { observabilityContract } from "~/contracts/observability.contract";
import { readFundingWaits } from "~/server/ai/funding-wait";
import { getShopAccountNamespace } from "~/server/cf-env";
import {
  calendarFeedOrigin,
  externalCalendarFeedStateFor,
} from "~/server/domains/calendar/repo/client";
import { readNocTopology } from "~/server/domains/observability/repo/noc-topology";
import { readQualityOverview } from "~/server/domains/observability/repo/quality";
import { readSourcesOverview } from "~/server/domains/observability/repo/sources";
import { readWithNightSnapshot } from "~/server/observability/snapshot-cache";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
function shopGate(id: string) {
  const ns = getShopAccountNamespace();
  if (!ns) throw new Error("Shop observability is unavailable");
  return ns.getByName(id).gateState();
}
export const observabilityHandlers = implementOperationDomain(
  observabilityContract,
  {
    nocTopology: (ctx, input) =>
      readNocTopology(
        input,
        () => ctx.db,
        shopGate,
        async () => {
          const origin = calendarFeedOrigin(ctx.headers);
          const state = origin && (await externalCalendarFeedStateFor(origin));
          return state ? state.inspect() : null;
        },
        readFundingWaits,
      ),
    sourcesOverview: (ctx, input) =>
      readWithNightSnapshot(
        "sources",
        sourcesOverviewData,
        () => readSourcesOverview(ctx.db, shopGate),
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
