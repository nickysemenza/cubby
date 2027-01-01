import {
  type HouseholdPulse,
  sourcesOverview,
  sourcesOverviewData,
  qualityOverviewData,
} from "@cubby/schemas/observability";
import { z } from "zod";

import {
  calendarFeedOrigin,
  externalCalendarFeedStateFor,
} from "~/domains/calendar/server/repo/client";
import { observabilityContract } from "~/domains/observability/observability.contract";
import { markActivitySeen } from "~/domains/observability/server/repo/activity-digest";
import { readBackgroundOverview } from "~/domains/observability/server/repo/background-overview";
import {
  mailboxSearchesSchema,
  readMailboxSearches,
} from "~/domains/observability/server/repo/background-overview-inputs";
import { readFinanceAnomalies } from "~/domains/observability/server/repo/finance-anomalies";
import { readHouseholdPulse } from "~/domains/observability/server/repo/household-pulse";
import { readQualityOverview } from "~/domains/observability/server/repo/quality";
import {
  emptyRecipeCoverageCounts,
  readRecipeWaterfall,
} from "~/domains/observability/server/repo/recipe";
import { readRecordTrace } from "~/domains/observability/server/repo/record-trace";
import {
  computeSourceStatuses,
  readMemberHealthFacts,
} from "~/domains/observability/server/repo/source-freshness";
import {
  readSourcesOverview,
  type ParcelAccountSnapshot,
} from "~/domains/observability/server/repo/sources";
import { readVendorAccountOverview } from "~/domains/observability/server/repo/vendor-account-overview";
import {
  PARCEL_QUOTAS,
  readParcelMeta,
} from "~/domains/shipment/server/service/parcel/client";
import { readProjectionFreshness } from "~/domains/work/server/repo/kernel-diagnostics";
import { quietHoursEnd } from "~/lib/household-date";
import { loadQualityRubric } from "~/server/generic/data-quality/repo/hydrate";
import { externalAccountStub } from "~/server/generic/external-account/client";
import type { ExternalAccountQuotaStatus } from "~/server/generic/external-account/rpc";
import { withFieldExplanationSnapshot } from "~/server/generic/field-explanation/repo/field-explanation-evidence";
import { isDirectMember } from "~/server/lib/member-actor";
import { readAllProviderGates } from "~/server/machinery/cron-gate/read-all";
import {
  readLiveWithNightSnapshot,
  readWithNightSnapshot,
  type ScheduleRefresh,
} from "~/server/observability/snapshot-cache";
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
async function inspectCalendarFeed(headers: Headers) {
  const origin = calendarFeedOrigin(headers);
  const state = origin && (await externalCalendarFeedStateFor(origin));
  return state ? state.inspect() : null;
}

const memberHealthSnapshot = z.object({
  health: sourcesOverview.shape.sourceStatuses
    .unwrap()
    .element.omit({ state: true })
    .extend({ key: z.literal("health") })
    .nullable(),
});

export function memberPulse(
  ctx: AuthenticatedOperationContext,
  forceRefresh = false,
  snapshotOptions?: Parameters<typeof readHouseholdPulse>[6],
) {
  // A cold Calendar Feed object may schedule a refresh during initialization.
  return readHouseholdPulse(
    ctx.auth.userId,
    () => ctx.db,
    () =>
      snapshotOptions?.readOnly
        ? Promise.resolve(null)
        : inspectCalendarFeed(ctx.headers),
    forceRefresh,
    !forceRefresh,
    isDirectMember(ctx.actorContext),
    snapshotOptions,
  );
}

function backgroundSnapshotResult<T>(snapshot: {
  data: T;
  meta: { computedAt: string | null; stale?: boolean };
}) {
  return {
    data: snapshot.data,
    computedAt: snapshot.meta.computedAt,
    stale: snapshot.meta.stale,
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
              readAllProviderGates(ctx.db, () =>
                inspectCalendarFeed(ctx.headers),
              ),
          }),
        input?.forceRefresh,
        true,
        ctx.db,
        { nightForceRefresh: false },
      );
      if (!snapshot.data) {
        return { ...snapshot, sourceStatuses: [] };
      }
      const memberHealthSnap = await readLiveWithNightSnapshot(
        `sources:health:${ctx.auth.userId}`,
        memberHealthSnapshot,
        async () => {
          const party = await ctx.currentParty();
          const health = party
            ? await readMemberHealthFacts(ctx.db, party.id)
            : null;
          return { health };
        },
      );
      return {
        ...snapshot,
        sourceStatuses: computeSourceStatuses(
          snapshot.data.sources,
          memberHealthSnap.data?.health ?? null,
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
          counts: emptyRecipeCoverageCounts(),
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
        // Quiet hours never wake Postgres, including on manual refresh.
        (input?.preferSnapshot ?? true) || Boolean(input?.forceRefresh),
        ctx.db,
        { nightForceRefresh: false },
      ),
    projectionFreshness: (ctx) => readProjectionFreshness(ctx.db),
    backgroundOverview: (ctx, input) => {
      const snapshotOptions = (scheduleRefresh?: ScheduleRefresh) => ({
        scheduleRefresh,
        keepLastGood: true,
        readOnly: input?.readOnly,
      });
      const snapshotPort =
        <T>(key: string, schema: z.ZodType<T>, read: () => Promise<T>) =>
        async (scheduleRefresh?: ScheduleRefresh) =>
          backgroundSnapshotResult(
            await readWithNightSnapshot(
              key,
              schema,
              read,
              input?.forceRefresh,
              true,
              ctx.db,
              {
                ...snapshotOptions(scheduleRefresh),
                nightForceRefresh: false,
              },
            ),
          );

      return readBackgroundOverview(
        ctx.db,
        ctx.actorContext,
        {
          readSources: snapshotPort("sources", sourcesOverviewData, () =>
            readSourcesOverview(ctx.db, {
              shopGate,
              parcelAccount,
              readProviderGates: () =>
                readAllProviderGates(
                  ctx.db,
                  input?.readOnly
                    ? undefined
                    : () => inspectCalendarFeed(ctx.headers),
                ),
            }),
          ),
          readQuality: snapshotPort("quality", qualityOverviewData, () =>
            readQualityOverview(ctx.db),
          ),
          readPulse: async (scheduleRefresh) =>
            backgroundSnapshotResult(
              await memberPulse(ctx, input?.forceRefresh, {
                ...snapshotOptions(scheduleRefresh),
                vitalsOnly: true,
              }),
            ),
          readMailSearches: snapshotPort(
            "mail-searches",
            mailboxSearchesSchema,
            () => readMailboxSearches(ctx.db),
          ),
          resolveParty: () => ctx.currentParty(),
        },
        input,
      );
    },
    vendorAccountOverview: (ctx, input) =>
      readVendorAccountOverview(
        ctx.db,
        ctx.actorContext,
        input.vendorAccountId,
      ),
  },
);
