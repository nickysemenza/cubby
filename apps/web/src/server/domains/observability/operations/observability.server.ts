import {
  type HouseholdPulse,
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
import { markActivitySeen } from "~/server/domains/observability/repo/activity-digest";
import { readFinanceAnomalies } from "~/server/domains/observability/repo/finance-anomalies";
import { readHouseholdPulse } from "~/server/domains/observability/repo/household-pulse";
import { readNocTopology } from "~/server/domains/observability/repo/noc-topology";
import { readQualityOverview } from "~/server/domains/observability/repo/quality";
import { readRecordTrace } from "~/server/domains/observability/repo/record-trace";
import { readSourcesOverview } from "~/server/domains/observability/repo/sources";
import { readAllProviderGates } from "~/server/machinery/provider-gate/read-all";
import { readWithNightSnapshot } from "~/server/observability/snapshot-cache";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";
function shopGate(id: string) {
  const ns = getShopAccountNamespace();
  if (!ns) throw new Error("Shop observability is unavailable");
  return ns.getByName(id).gateState();
}
export function memberPulse(
  ctx: AuthenticatedOperationContext,
  forceRefresh = false,
) {
  return readHouseholdPulse(
    ctx.auth.userId,
    () => ctx.db,
    async () => {
      const origin = calendarFeedOrigin(ctx.headers);
      const state = origin && (await externalCalendarFeedStateFor(origin));
      return state ? state.inspect() : null;
    },
    forceRefresh,
  );
}
export const observabilityHandlers = implementOperationDomain(
  observabilityContract,
  {
    householdPulse: (ctx, input): Promise<HouseholdPulse> =>
      memberPulse(ctx, input?.forceRefresh),
    markActivitySeen: (ctx) => markActivitySeen(ctx.db, ctx.auth.userId),
    financeAnomalies: (ctx) => readFinanceAnomalies(ctx.db),
    recordTrace: async (ctx, input) =>
      readRecordTrace(ctx.db, input.id, (await ctx.currentParty())?.id ?? null),
    nocTopology: (ctx, input) => {
      const inspectCalendar = async () => {
        const origin = calendarFeedOrigin(ctx.headers);
        const state = origin && (await externalCalendarFeedStateFor(origin));
        return state ? state.inspect() : null;
      };
      return readNocTopology(
        input,
        () => ctx.db,
        shopGate,
        inspectCalendar,
        readFundingWaits,
        (db) => readAllProviderGates(db, inspectCalendar),
      );
    },
    sourcesOverview: (ctx, input) =>
      readWithNightSnapshot(
        "sources",
        sourcesOverviewData,
        () =>
          readSourcesOverview(ctx.db, shopGate, () =>
            readAllProviderGates(ctx.db, async () => {
              const origin = calendarFeedOrigin(ctx.headers);
              const state =
                origin && (await externalCalendarFeedStateFor(origin));
              return state ? state.inspect() : null;
            }),
          ),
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
