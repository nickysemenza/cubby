import {
  type HouseholdPulse,
  healthDigestData,
  householdPulseData,
  sourcesOverviewData,
  qualityOverviewData,
} from "@cubby/schemas/observability";

import {
  calendarFeedOrigin,
  externalCalendarFeedStateFor,
} from "~/domains/calendar/server/repo/client";
import { observabilityContract } from "~/domains/observability/observability.contract";
import {
  markActivitySeen,
  pulseKey,
  seenKey,
} from "~/domains/observability/server/repo/activity-digest";
import { readFinanceAnomalies } from "~/domains/observability/server/repo/finance-anomalies";
import { readHouseholdPulse } from "~/domains/observability/server/repo/household-pulse";
import { readQualityOverview } from "~/domains/observability/server/repo/quality";
import { readRecipeWaterfall } from "~/domains/observability/server/repo/recipe";
import { readRecordTrace } from "~/domains/observability/server/repo/record-trace";
import {
  computeSourceStatuses,
  readMemberHealthFacts,
} from "~/domains/observability/server/repo/source-freshness";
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
import { afterResponse } from "~/server/cf-env";
import { getDatabaseFreshnessPort } from "~/server/db/freshness/client";
import { loadQualityRubric } from "~/server/generic/data-quality/repo/hydrate";
import { externalAccountStub } from "~/server/generic/external-account/client";
import type { ExternalAccountQuotaStatus } from "~/server/generic/external-account/rpc";
import { withFieldExplanationSnapshot } from "~/server/generic/field-explanation/repo/field-explanation-evidence";
import { readAllProviderGates } from "~/server/machinery/cron-gate/read-all";
import { createLogger } from "~/server/observability/log";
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
const pulseLog = createLogger("observability-pulse");
const pulseRefreshing = new Set<string>();
const pulseFailedUntil = new Map<string, number>();
const PULSE_FRESH_MS = 300_000;
const PULSE_FAILURE_BACKOFF_MS = 60_000;
const pulseSnapshotSchema = householdPulseData.extend(
  healthDigestData.pick({
    activeRuns: true,
    stalledRuns: true,
    runsByHour: true,
  }).shape,
);

export async function memberPulse(
  ctx: AuthenticatedOperationContext,
  forceRefresh = false,
) {
  const compute = () =>
    readHouseholdPulse(
      ctx.auth.userId,
      () => ctx.db,
      async () => {
        const origin = calendarFeedOrigin(ctx.headers);
        const state = origin && (await externalCalendarFeedStateFor(origin));
        return state ? state.inspect() : null;
      },
      forceRefresh,
    );
  if (forceRefresh) return compute();

  // Prefer the cached snapshot with stale-while-revalidate during daytime so
  // telemetry readers (e.g. /system/runs) never block on a full recomputation.
  const now = new Date();
  const until = quietHoursEnd(now);
  if (until !== null) return compute();

  const port = getDatabaseFreshnessPort();
  if (!port) return compute();

  const key = pulseKey(ctx.auth.userId);
  const [snapshot, watermark] = await Promise.all([
    port.readObservabilitySnapshot(key),
    port.readObservabilitySnapshot(seenKey(ctx.auth.userId)),
  ]);
  if (snapshot?.version !== 1) return compute();

  let data: ReturnType<typeof pulseSnapshotSchema.parse>;
  try {
    const raw =
      typeof snapshot.payload === "string"
        ? JSON.parse(snapshot.payload)
        : snapshot.payload;
    data = pulseSnapshotSchema.parse(raw);
  } catch (error) {
    pulseLog.warn("Pulse snapshot failed schema parse", { key, error });
    return compute();
  }

  const stale =
    Boolean(snapshot.dirty) ||
    !(now.getTime() - Date.parse(snapshot.computedAt) < PULSE_FRESH_MS);
  if (
    stale &&
    !pulseRefreshing.has(key) &&
    now.getTime() >= (pulseFailedUntil.get(key) ?? 0)
  ) {
    pulseRefreshing.add(key);
    await afterResponse(async () => {
      try {
        await compute();
        pulseFailedUntil.delete(key);
      } catch (error) {
        pulseFailedUntil.set(key, Date.now() + PULSE_FAILURE_BACKOFF_MS);
        pulseLog.warn("Pulse snapshot refresh failed", { key, error });
      } finally {
        pulseRefreshing.delete(key);
      }
    });
  }

  if (
    watermark?.version === 1 &&
    watermark.computedAt > (data.handledDigest.sinceAt ?? "")
  ) {
    data = {
      ...data,
      handledDigest: {
        ...data.handledDigest,
        sinceAt: watermark.computedAt,
        items: data.handledDigest.items.map((item) => ({
          ...item,
          sinceLastSeenCount: 0,
        })),
      },
    };
  }

  return {
    meta: {
      computedAt: snapshot.computedAt,
      fromCache: true,
      nightMode: false,
      quietHoursActive: false,
      quietHoursUntil: null,
    },
    data,
  };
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
    sourcesOverview: async (ctx, input) => {
      const snapshot = await readWithNightSnapshot(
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
      );
      if (!snapshot.data) {
        return { ...snapshot, sourceStatuses: [] };
      }
      const party = await ctx.currentParty();
      const memberHealth = party
        ? await readMemberHealthFacts(ctx.db, party.id)
        : null;
      return {
        ...snapshot,
        sourceStatuses: computeSourceStatuses(
          snapshot.data.sources,
          memberHealth,
          new Date(),
        ),
      };
    },
    qualityRubric: async (ctx, input) => {
      const member = (await ctx.currentParty())?.id ?? null;
      return withFieldExplanationSnapshot(ctx.db, (db) =>
        loadQualityRubric(db, input, member),
      );
    },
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
        // Default to stale-while-revalidate so daytime reads return immediately
        // and refresh in the background unless callers explicitly opt out.
        // A manual refresh still overrides quiet hours.
        (input?.preferSnapshot ?? true) || Boolean(input?.forceRefresh),
        ctx.db,
      ),
    projectionFreshness: (ctx) => readProjectionFreshness(ctx.db),
  },
);
