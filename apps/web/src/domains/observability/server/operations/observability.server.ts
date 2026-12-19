import {
  type HouseholdPulse,
  sourcesOverviewData,
  qualityOverviewData,
} from "@cubby/schemas/observability";

import {
  calendarFeedOrigin,
  externalCalendarFeedStateFor,
} from "~/domains/calendar/server/repo/client";
import { observabilityContract } from "~/domains/observability/observability.contract";
import { markActivitySeen } from "~/domains/observability/server/repo/activity-digest";
import { readFinanceAnomalies } from "~/domains/observability/server/repo/finance-anomalies";
import { readHouseholdPulse } from "~/domains/observability/server/repo/household-pulse";
import { readQualityOverview } from "~/domains/observability/server/repo/quality";
import { readQualityComparison } from "~/domains/observability/server/repo/quality-comparison";
import { readRecipeWaterfall } from "~/domains/observability/server/repo/recipe";
import { readRecordTrace } from "~/domains/observability/server/repo/record-trace";
import {
  readSourcesOverview,
  type ParcelAccountSnapshot,
} from "~/domains/observability/server/repo/sources";
import {
  PARCEL_QUOTAS,
  readParcelMeta,
} from "~/domains/shipment/server/service/parcel/client";
import { readProjectionFreshness } from "~/domains/work/server/repo/kernel-diagnostics";
import { quietHoursEnd } from "~/lib/household-date";
import { externalAccountStub } from "~/server/generic/external-account/client";
import type { ExternalAccountQuotaStatus } from "~/server/generic/external-account/rpc";
import { readAllProviderGates } from "~/server/machinery/cron-gate/read-all";
import { readWithNightSnapshot } from "~/server/observability/snapshot-cache";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";
function shopGate(id: string) {
  const account = externalAccountStub("shop", id);
  if (!account) throw new Error("Shop observability is unavailable");
  return account.gateState();
}
async function parcelAccount(
  id: string,
): Promise<ParcelAccountSnapshot | null> {
  const account = externalAccountStub("parcel", id);
  if (!account) return null;
  const state = await account.getAccountState();
  if (state.provider !== "parcel" || !state.connected) return null;
  const [gate, quotas] = await Promise.all([
    account.gateState(),
    account.getQuotaStatus(PARCEL_QUOTAS),
  ]);
  const meta = readParcelMeta(state);
  return {
    connected: true,
    retryAt: gate.retryAt,
    upstream429Count: gate.upstream429Count,
    localDeferralCount: gate.localDeferralCount,
    recentDeliveryCount: meta.recentDeliveryCount ?? null,
    capReachedAt:
      meta.capReachedAtMs == null
        ? null
        : new Date(meta.capReachedAtMs).toISOString(),
    quotas: quotas.map((quota: ExternalAccountQuotaStatus) => ({
      bucketKey: quota.bucketKey,
      used: quota.used,
      limit: quota.limit,
    })),
  };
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
    financeAnomalies: (ctx, input) =>
      readFinanceAnomalies(ctx.db, new Date(), input),
    recordTrace: async (ctx, input) =>
      readRecordTrace(ctx.db, input.id, (await ctx.currentParty())?.id ?? null),
    sourcesOverview: (ctx, input) =>
      readWithNightSnapshot(
        "sources",
        sourcesOverviewData,
        () =>
          readSourcesOverview(ctx.db, {
            shopGate,
            parcelAccount,
            readProviderGates: () =>
              readAllProviderGates(ctx.db, async () => {
                const origin = calendarFeedOrigin(ctx.headers);
                const state =
                  origin && (await externalCalendarFeedStateFor(origin));
                return state ? state.inspect() : null;
              }),
          }),
        input?.forceRefresh,
        true,
        ctx.db,
      ),
    qualityComparison: (ctx, input) => readQualityComparison(ctx.db, input),
    recipeCoverage: async (ctx, input) => {
      if (quietHoursEnd(new Date())) {
        return {
          counts: {
            totalLines: 0,
            linkedIngredient: 0,
            linkedProduct: 0,
            hasNutrition: 0,
            hasUnitConversion: 0,
            hasUsablePrice: 0,
          },
          nextAfter: null,
          skippedQuietHours: true,
        };
      }
      return readRecipeWaterfall(ctx.db, input.after);
    },
    qualityOverview: (ctx, input) =>
      readWithNightSnapshot(
        "quality",
        qualityOverviewData,
        () => readQualityOverview(ctx.db),
        input?.forceRefresh,
        // Only explicit snapshot consumers accept stale daytime data.
        // A manual refresh still overrides quiet hours.
        input?.preferSnapshot || input?.forceRefresh,
        ctx.db,
      ),
    projectionFreshness: (ctx) => readProjectionFreshness(ctx.db),
  },
);
