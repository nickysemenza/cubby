import {
  BACKGROUND_ACCOUNT_LIMIT_MAX,
  backgroundOverviewData,
  type BackgroundOverview,
  type BackgroundOverviewData,
  type CoordinatorSlotHolder,
  type StuckWorkItem,
} from "@cubby/schemas/background-overview";
import type { ActorContext } from "@cubby/schemas/context";
import {
  HOUSEHOLD_TIMEZONE,
  QUIET_HOURS_END,
  QUIET_HOURS_START,
} from "@cubby/schemas/values/client-constants";
import { countLabel } from "@cubby/schemas/values/pluralize";
import {
  SYSTEM_UPKEEP_GOAL_ID,
  WORK_GOAL_LABEL,
  type WorkGoalId,
} from "@cubby/schemas/values/work-goals";

import { readCronGate } from "~/domains/work/server/repo/read-cron-gate";
import { projectScheduledJobs } from "~/domains/work/server/repo/scheduled-jobs";
import { formatInstant } from "~/lib/date-format";
import { quietHoursEnd } from "~/lib/household-date";
import { afterResponse } from "~/server/cf-env";
import type { Database } from "~/server/db/database";
import { isDirectMember } from "~/server/lib/member-actor";
import { COORDINATOR_SLOT_POOL } from "~/server/machinery/cron-gate/client";
import type { CronGateStatus } from "~/server/machinery/cron-gate/rpc";
import { readLiveWithNightSnapshot } from "~/server/observability/snapshot-cache";
import {
  coordinatorMaxSlots,
  MAX_COORDINATOR_SLOTS,
} from "~/server/workflows/runs/run-step-executor";

import { buildOverviewGoals } from "./background-overview-goals";
import {
  backgroundOverviewSnapshotSchema,
  DEFAULT_ACCOUNT_LIMIT,
  loadBackgroundOverviewSnapshot,
  type BackgroundOverviewPorts,
  type BackgroundOverviewSnapshot,
} from "./background-overview-inputs";
import {
  blockedCronGates,
  memberGateKey,
  mergeLiveProviderGates,
  quietHoursSummary,
} from "./overview-shared";

const STUCK_ITEM_LIMIT = 25;

/**
 * Viewer-scoped retained snapshot key. The snapshot always stores rows up to
 * `BACKGROUND_ACCOUNT_LIMIT_MAX` and slices on read, so any caller limit hits
 * the same quiet-hours copy.
 */
export const overviewSnapshotKey = (viewer: ActorContext) =>
  `background-overview:${viewer.userId}:${isDirectMember(viewer) ? "direct" : "shared"}`;

const legacyOverviewSnapshotKey = (
  viewer: ActorContext,
  accountLimit: number,
) => `${overviewSnapshotKey(viewer)}:${accountLimit}`;

function goalForProvider(provider: string): WorkGoalId {
  if (provider === "shop" || provider.startsWith("shop:"))
    return "shop_order_history";
  if (provider === "parcel" || provider.startsWith("parcel:")) return "parcels";
  if (provider === "gmail" || provider.startsWith("gmail:"))
    return "read_new_mail";
  return SYSTEM_UPKEEP_GOAL_ID;
}

/**
 * A copy retained from the day cannot say what is running tonight. Keep only
 * the Runs that hold a coordinator slot right now, and drop the day's hourly
 * import rate.
 */
function withoutFinishedRuns(
  snapshot: BackgroundOverviewSnapshot,
  liveHolders: ReadonlySet<string>,
): BackgroundOverviewSnapshot {
  const activeItems = snapshot.activeItems.filter((item) =>
    liveHolders.has(snapshot.activeItemRunIds[item.runId] ?? ""),
  );
  const imports = activeItems.filter((i) => i.purpose === "mail_import");
  const { sources } = snapshot;
  return {
    ...snapshot,
    activeItems,
    activeMailImportKeys: [],
    shopBackfills: snapshot.shopBackfills.map((row) => ({
      ...row,
      runStatus: null,
    })),
    sources: sources && {
      ...sources,
      mailImportQueue: {
        ...sources.mailImportQueue,
        activeRuns: imports.length,
        lastHourCompletedRuns: 0,
        lastHourCompletedEmails: 0,
      },
      mailByMember: sources.mailByMember?.map((entry) => ({
        ...entry,
        queue: {
          ...entry.queue,
          activeRuns: imports.filter(
            (i) => i.memberShortcode === entry.ledgerPartyId,
          ).length,
        },
      })),
    },
  };
}

/**
 * Pure projection shared by daytime and quiet-hours reads. Reprojects all 13
 * goal states, blockers, next times, coordinator slot holders, provider gates,
 * and stuck items against the live `CronGateStatus` and current clock `now`.
 * An absent slot pool on a successful gate read projects as `0`, never
 * yesterday's count. `retained` marks a quiet-hours copy of the day's inputs.
 */
export function projectBackgroundOverview(
  inputs: BackgroundOverviewSnapshot,
  gate: CronGateStatus | null,
  now: Date,
  retained = false,
  accountLimit?: number,
): BackgroundOverviewData {
  const nowMs = now.getTime();
  const quietUntil =
    gate?.quietHoursUntilMs != null
      ? new Date(gate.quietHoursUntilMs)
      : quietHoursEnd(now);
  const quietActive = quietUntil !== null;
  const quietUntilIso = quietUntil?.toISOString() ?? null;
  const liveHolderIds = gate?.activeSlotHolders?.[COORDINATOR_SLOT_POOL] ?? [];
  const liveHolderSet = new Set(liveHolderIds);
  const snapshot = retained
    ? withoutFinishedRuns(inputs, liveHolderSet)
    : inputs;

  const jobs = projectScheduledJobs(snapshot.scheduledJobRuns, gate, now, {
    retained,
  });
  const jobByKey = new Map(jobs.jobs.map((j) => [j.key, j]));
  const providerGates = mergeLiveProviderGates(
    snapshot.sources?.providerGates ?? [],
    gate,
    snapshot.memberUserToShortcode,
    now,
  );

  // Absent coordinator slot pool on a successful gate read is 0, never yesterday's count.
  const liveUsed =
    gate === null ? null : (gate.activeSlots[COORDINATOR_SLOT_POOL] ?? 0);

  const holders: CoordinatorSlotHolder[] = liveHolderIds.map(
    (id) =>
      snapshot.slotHoldersById[id] ?? {
        runId: null,
        purpose: null,
        goalId: null,
        goalLabel: null,
        subject: null,
        memberShortcode: null,
      },
  );
  const activeItems = snapshot.activeItems.map((item) => {
    const runUuid = snapshot.activeItemRunIds[item.runId];
    return {
      ...item,
      holdsCoordinatorSlot: Boolean(runUuid && liveHolderSet.has(runUuid)),
    };
  });

  const blockedGateStuckItems: StuckWorkItem[] = blockedCronGates(
    gate,
    nowMs,
  ).map((entry) => {
    const goalId = goalForProvider(entry.provider);
    // Name the mailbox by its member, never by the raw account id.
    const gateKey = memberGateKey(
      entry.provider,
      snapshot.memberUserToShortcode,
    );
    return {
      kind: `provider:${gateKey}`,
      goalId,
      goalLabel: WORK_GOAL_LABEL[goalId],
      runId: null,
      subject:
        providerGates.find((g) => g.gateKey === gateKey)?.label ?? gateKey,
      reason:
        entry.status === "funding"
          ? "Waiting for AI funding"
          : "Waiting for provider rate limit",
      error: entry.blockedUntilMs
        ? `Blocked until ${formatInstant(entry.blockedUntilMs, "monthDayTime")}`
        : null,
      at: new Date(entry.updatedAtMs).toISOString(),
      controlledByViewer: snapshot.directMember,
      needsMemberAction: false,
    };
  });
  const stuckItems = [
    ...blockedGateStuckItems,
    ...snapshot.stuckRunItems,
  ].slice(0, STUCK_ITEM_LIMIT);

  const effectiveAccountLimit =
    accountLimit ?? inputs.accountLimit ?? DEFAULT_ACCOUNT_LIMIT;
  const goals = buildOverviewGoals({
    now,
    accountLimit: effectiveAccountLimit,
    snapshot,
    jobs,
    activeItems,
    quietActive,
    quietUntilIso,
    providerGates,
    jobByKey,
  });

  const oq = snapshot.openQuestions;
  const { chrome } = snapshot;

  const matchedActiveRunIds = new Set(
    activeItems
      .map((item) => snapshot.activeItemRunIds[item.runId])
      .filter((id): id is string => Boolean(id)),
  );
  // An occupied slot whose holder is unnamed or unknown makes the total unknown.
  const allLiveHoldersMatched =
    liveHolderIds.length === liveUsed &&
    liveHolderIds.every((id) => matchedActiveRunIds.has(id));

  return backgroundOverviewData.parse({
    inputComputedAt: snapshot.inputComputedAt,
    goals,
    activeNow: {
      total: !retained
        ? snapshot.activeTotal
        : gate && allLiveHoldersMatched
          ? activeItems.length
          : null,
      items: activeItems,
    },
    recentEvents: snapshot.recentEvents,
    stuck: {
      totalCount: blockedGateStuckItems.length + snapshot.stuckRunsTotal,
      otherMemberStuckWork: snapshot.otherMemberStuckWork,
      items: stuckItems,
    },
    sharedLimits: {
      coordinatorSlots: {
        max: MAX_COORDINATOR_SLOTS,
        mailImportAutoMax: coordinatorMaxSlots("mail_import", false),
        used: liveUsed,
        holders,
      },
      quietHours: {
        active: quietActive,
        startHour: QUIET_HOURS_START,
        endHour: QUIET_HOURS_END,
        timeZone: HOUSEHOLD_TIMEZONE,
        untilAt: quietUntilIso,
        summary: quietHoursSummary(quietActive, quietUntilIso),
      },
      providerGates,
      chrome: {
        ...chrome,
        summary:
          chrome.connectedBrowsers > 0
            ? `${countLabel(chrome.unattendedEnabledMembers, "member")} ${chrome.unattendedEnabledMembers === 1 ? "allows" : "allow"} unattended reads`
            : "No Chrome extension connected",
      },
      openQuestions: oq
        ? {
            ...oq,
            summary:
              oq.totalCount > 0
                ? `In ${countLabel(oq.clusterCount, "group", { formatted: true })}`
                : "No open questions",
          }
        : {
            totalCount: null,
            alertCount: null,
            clusterCount: null,
            summary: "Open question count unavailable",
          },
    },
    runsByHour: snapshot.runsByHour,
  });
}

/**
 * Household-wide background work overview composed from live bounded queries
 * plus shared stale-while-revalidate aggregate snapshots (Sources, Quality,
 * Pulse, whose `computedAt` timestamps are exposed per input).
 *
 * Computed live by day and served from the retained Durable Object snapshot
 * during quiet hours (`readLiveWithNightSnapshot`), reprojecting goal states,
 * blockers, next times, slot holders, provider gates, and stuck items live
 * from `CronGate` and `now`.
 */
export async function readBackgroundOverview(
  db: Database,
  viewer: ActorContext,
  ports: BackgroundOverviewPorts,
  options: {
    accountLimit?: number;
    forceRefresh?: boolean;
    readOnly?: boolean;
    now?: Date;
  } = {},
): Promise<BackgroundOverview> {
  const now = options.now ?? new Date();
  const accountLimit = options.accountLimit ?? DEFAULT_ACCOUNT_LIMIT;
  const { forceRefresh, readOnly } = options;
  const gateRead = readCronGate();
  let staleInputs = false;
  // Stale inputs refresh one at a time after the response, so a visit never
  // fills the connection pool that live reads share.
  const refreshes: (() => Promise<void>)[] = [];

  let snapshot = await readLiveWithNightSnapshot(
    overviewSnapshotKey(viewer),
    backgroundOverviewSnapshotSchema,
    async () => {
      try {
        return await loadBackgroundOverviewSnapshot(
          db,
          viewer,
          ports,
          gateRead,
          BACKGROUND_ACCOUNT_LIMIT_MAX,
          now,
          {
            forceRefresh,
            readOnly,
            onStaleInput: () => {
              staleInputs = true;
            },
            scheduleRefresh: readOnly
              ? undefined
              : async (run) => {
                  refreshes.push(run);
                },
          },
        );
      } finally {
        if (refreshes.length > 0)
          await afterResponse(async () => {
            for (const refresh of refreshes) await refresh();
          });
      }
    },
    { minWriteIntervalMs: forceRefresh ? 0 : undefined, readOnly },
  );

  // During quiet hours, fall back to any pre-existing per-limit retained key
  // for this same viewer so the first night after deploy never misses.
  if (snapshot.meta.nightMode && !snapshot.data) {
    const fallbackLimits = [
      ...new Set([
        accountLimit,
        BACKGROUND_ACCOUNT_LIMIT_MAX,
        DEFAULT_ACCOUNT_LIMIT,
      ]),
    ];
    for (const fallbackLimit of fallbackLimits) {
      const legacy = await readLiveWithNightSnapshot(
        legacyOverviewSnapshotKey(viewer, fallbackLimit),
        backgroundOverviewSnapshotSchema,
        async () => {
          throw new Error("Quiet-hours fallback must not query Postgres");
        },
        { readOnly },
      );
      if (legacy.data) {
        snapshot = legacy;
        break;
      }
    }
  }

  const gate = await gateRead;
  if (!snapshot.data) return { meta: snapshot.meta, data: null };

  const meta =
    !snapshot.meta.nightMode && staleInputs
      ? { ...snapshot.meta, stale: true }
      : snapshot.meta;

  return {
    meta,
    data: projectBackgroundOverview(
      snapshot.data,
      gate,
      now,
      snapshot.meta.nightMode,
      accountLimit,
    ),
  };
}
