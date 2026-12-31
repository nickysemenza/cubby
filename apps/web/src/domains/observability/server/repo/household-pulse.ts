import type { CalendarFeedInspection } from "@cubby/schemas/calendar-feed-inspection";
import type { UserId } from "@cubby/schemas/identifiers";
import {
  householdPulseData,
  healthDigestData,
} from "@cubby/schemas/observability";
import { QUIET_HOURS_END } from "@cubby/schemas/values/client-constants";
import { countLabel } from "@cubby/schemas/values/pluralize";
import type { z } from "zod";

import { countOpenNeedsYouQuestions } from "~/domains/needs-you/server/repo/needs-you";
import {
  activityMember,
  outcomeItems,
  pulseKey,
  seenKey,
} from "~/domains/observability/server/repo/activity-digest";
import {
  pulseFacts,
  readVitals,
  readArrivals,
  readLatestPhoto,
} from "~/domains/observability/server/repo/pulse-evidence";
import { formatInstant } from "~/lib/date-format";
import { hourLabel } from "~/lib/household-schedule";
import { settleAll } from "~/lib/settle-all";
import type { Database } from "~/server/db/database";
import { getDatabaseFreshnessPort } from "~/server/db/freshness/client";
import { readWithNightSnapshot } from "~/server/observability/snapshot-cache";

const day = 86_400_000;
const retained = householdPulseData.extend(
  healthDigestData.pick({
    activeRuns: true,
    stalledRuns: true,
    runsByHour: true,
  }).shape,
);
type Pulse = z.infer<typeof retained>;
type Heartbeat = Pulse["sourceHeartbeats"][number];
const cadence = [
  ["gmail", "Gmail", "Daily", 1],
  ["shop", "Shop", "Daily", 1],
  ["bank", "Bank feed", "Weekly", 7],
  ["caldav", "Calendar", "When the calendar changes", null],
] as const;
function elapsed(at: string, now: number) {
  const hours = Math.max(0, Math.floor((now - Date.parse(at)) / 3_600_000));
  if (hours < 1) return "less than an hour";
  if (hours < 24) return hours + "h";
  const days = Math.floor(hours / 24);
  return days + (days === 1 ? " day" : " days");
}
function heartbeats(
  times: Record<Heartbeat["key"], string | null>,
  now: number,
): Heartbeat[] {
  return cadence.map(([key, label, expectedCadence, days]) => {
    const lastSeenAt = times[key];
    if (!lastSeenAt)
      return {
        key,
        label,
        expectedCadence,
        lastSeenAt,
        status: "never",
        detail: "No observation recorded",
      };
    const age = elapsed(lastSeenAt, now);
    const late = days !== null && now - Date.parse(lastSeenAt) > days * day;
    return {
      key,
      label,
      expectedCadence,
      lastSeenAt,
      status: late ? "quiet" : "healthy",
      detail: late ? label + " quiet " + age : "Last observed " + age + " ago",
    };
  });
}
function describe(data: Pulse, quiet: boolean, now: number) {
  const warning =
    data.sourceHeartbeats.find(
      (source) => source.status === "quiet" && source.key === "bank",
    ) ?? data.sourceHeartbeats.find((source) => source.status === "quiet");
  const bank = data.sourceHeartbeats.find((source) => source.key === "bank");
  const n = data.arriving.filter((arrival) => arrival.mine).length;
  const questionStatus =
    data.pausedWorkCount === null
      ? "Question count unavailable"
      : data.needsYouCount
        ? countLabel(data.needsYouCount, "open question", { formatted: true })
        : "No open questions";
  const phrases = [
    quiet
      ? `Quiet hours, resumes at ${hourLabel(QUIET_HOURS_END)}`
      : questionStatus,
  ];
  if (!quiet && warning) phrases.push(warning.detail);
  if (n)
    phrases.push(n + (n === 1 ? " package arriving" : " packages arriving"));
  if (!quiet && !warning && bank?.lastSeenAt)
    phrases.push("bank synced " + elapsed(bank.lastSeenAt, now) + " ago");
  if (data.pausedWorkCount)
    phrases.push(
      countLabel(data.pausedWorkCount, "paused work item", { formatted: true }),
    );
  if (data.blockedProviderCount === null)
    phrases.push("Provider status unavailable");
  else if (data.blockedProviderCount)
    phrases.push(
      countLabel(data.blockedProviderCount, "blocked provider", {
        formatted: true,
      }),
    );
  if (data.pausedWorkCount !== null && data.retryingCount)
    phrases.push(
      countLabel(data.retryingCount, "scheduled retry", { formatted: true }),
    );
  const statusTone: Pulse["statusTone"] = quiet
    ? "quiet"
    : warning ||
        data.needsYouCount ||
        data.pausedWorkCount ||
        data.blockedProviderCount !== 0
      ? "warn"
      : "ok";
  return { ...data, statusTone, caughtUpSentence: phrases.join(" · ") };
}
/**
 * One user's direct sessions and delegated agents count different questions, so
 * each scope keeps its own snapshot. Marking activity seen dirties only the
 * member's; the seen watermark below covers the shared one.
 */
const pulseSnapshotKey = (user: UserId, directMember: boolean) =>
  directMember ? pulseKey(user) : pulseKey(user) + ":shared";
export async function readHouseholdPulse(
  user: UserId,
  database: () => Database,
  inspect: () => Promise<CalendarFeedInspection | null>,
  forceRefresh = false,
  preferSnapshot = false,
  directMember = true,
  snapshotOptions?: Parameters<typeof readWithNightSnapshot>[6] & {
    /** Skips the seen watermark, which only the handled digest needs. */
    readonly vitalsOnly?: boolean;
  },
) {
  // The seen watermark is a Durable Object read independent of the snapshot.
  const watermarkRead = snapshotOptions?.vitalsOnly
    ? undefined
    : getDatabaseFreshnessPort()?.readObservabilitySnapshot(seenKey(user));
  watermarkRead?.catch(() => {
    // SILENT: awaited below, where a failure surfaces; this only stops an unhandled rejection.
  });
  const snapshot = await readWithNightSnapshot(
    pulseSnapshotKey(user, directMember),
    retained,
    async () => {
      const db = database();
      const now = new Date();
      const member = await activityMember(db, user);
      const start = new Date(now.getTime() - 7 * day).toISOString();
      // Postgres reads share a two-connection pool: start the calendar
      // inspection beside them and keep the database burst to pairs.
      const calendarRead = inspect();
      calendarRead.catch(() => {
        // SILENT: awaited below, where a failure surfaces; this only stops an unhandled rejection.
      });
      const [facts, vitals] = await settleAll([
        pulseFacts(db, member.id, user, now),
        readVitals(db, now),
      ]);
      const [arrivals, photoRun] = await settleAll([
        readArrivals(db, member.party, now),
        readLatestPhoto(db, facts.photo),
      ]);
      const [items, needsYouCount] = await settleAll([
        outcomeItems(db, start, member.since ?? start),
        countOpenNeedsYouQuestions(
          db,
          directMember ? member.id : null,
          null,
          directMember,
        ).then((open) => open.totalCount),
      ]);
      const calendar = await calendarRead;
      const calendarConnected = Boolean(
        calendar && (calendar.tokenConfigured || calendar.caldav?.ready),
      );
      const publishedAt = calendarConnected
        ? (calendar?.snapshot?.generatedAt ?? null)
        : null;
      const refreshFailedAt = calendar?.caldav?.refreshFailedAt ?? null;
      const refreshFailed = Boolean(
        refreshFailedAt && (!publishedAt || refreshFailedAt > publishedAt),
      );
      const calendarFeed = {
        publishedAt,
        changeSeq: calendar?.snapshot?.changeSeq ?? null,
        statusLabel: refreshFailed
          ? "CalDAV refresh failed at " +
            formatInstant(refreshFailedAt!, "clock")
          : publishedAt
            ? "Published to CalDAV at " + formatInstant(publishedAt, "clock")
            : "No CalDAV publication recorded",
      };
      const sourceHeartbeats = heartbeats(
        { ...facts, caldav: publishedAt },
        now.getTime(),
      ).map((heartbeat): Heartbeat => {
        if (heartbeat.key !== "caldav" || !refreshFailed) return heartbeat;
        return {
          ...heartbeat,
          status: "quiet",
          detail:
            "Calendar refresh failed " +
            elapsed(refreshFailedAt!, now.getTime()) +
            " ago",
        };
      });
      return describe(
        {
          statusTone: "ok",
          caughtUpSentence: "",
          needsYouCount,
          pausedWorkCount: facts.pausedWorkCount,
          blockedProviderCount: facts.blockedProviderCount,
          retryingCount: facts.retryingCount,
          activeRuns: facts.activeRuns,
          stalledRuns: facts.stalledRuns,
          runsByHour: facts.runsByHour,
          paidAiWeekCents: facts.paidAiWeekCents,
          handledDigest: { sinceAt: member.since, windowDays: 7, items },
          arriving: arrivals.arriving,
          householdDeliveredToday: arrivals.householdDeliveredToday,
          vitals,
          sourceHeartbeats,
          whereIsMyUpdate: {
            photoRun,
            calendarFeed,
          },
        },
        false,
        now.getTime(),
      );
    },
    forceRefresh,
    preferSnapshot,
    undefined,
    { ...snapshotOptions, nightForceRefresh: false },
  );
  if (!snapshot.data) return snapshot;
  const data = describe(snapshot.data, snapshot.meta.nightMode, Date.now());
  const watermark = await watermarkRead;
  if (
    watermark?.version === 1 &&
    watermark.computedAt > (data.handledDigest.sinceAt ?? "")
  ) {
    // A mark committed after this read began covers the retained receipts.
    data.handledDigest = {
      ...data.handledDigest,
      sinceAt: watermark.computedAt,
      items: data.handledDigest.items.map((item) => ({
        ...item,
        sinceLastSeenCount: 0,
      })),
    };
  }
  return { meta: snapshot.meta, data };
}
