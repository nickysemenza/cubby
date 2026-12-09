import type { CalendarFeedInspection } from "@cubby/schemas/calendar";
import type { UserId } from "@cubby/schemas/identifiers";
import {
  householdPulseData,
  healthDigestData,
} from "@cubby/schemas/observability";
import { HOUSEHOLD_TIMEZONE } from "@cubby/shared/client-constants";
import type { z } from "zod";

import type { Database } from "~/server/db/database";
import { getDatabaseFreshnessPort } from "~/server/db/freshness/client";
import { countOpenNeedsYouQuestions } from "~/server/domains/needs-you/repo/needs-you";
import {
  activityMember,
  outcomeItems,
  pulseKey,
  seenKey,
} from "~/server/domains/observability/repo/activity-digest";
import {
  pulseFacts,
  readVitals,
  readArrivals,
  readLatestPhoto,
} from "~/server/domains/observability/repo/pulse-evidence";
import { readWithNightSnapshot } from "~/server/observability/snapshot-cache";

const day = 86_400_000;
const retained = householdPulseData.extend(
  healthDigestData.pick({ activeRuns: true, stalledRuns: true }).shape,
);
type Pulse = z.infer<typeof retained>;
type Heartbeat = Pulse["sourceHeartbeats"][number];
const cadence = [
  ["gmail", "Gmail", "Daily", 1],
  ["inbound", "Forwarded mail", "When mail is forwarded", null],
  ["shop", "Shop", "Daily", 1],
  ["bank", "Bank feed", "Weekly", 7],
  ["caldav", "Calendar", "When the calendar changes", null],
] as const;
const localTime = new Intl.DateTimeFormat("en-US", {
  hour: "numeric",
  minute: "2-digit",
  timeZone: HOUSEHOLD_TIMEZONE,
});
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
  const n = data.arriving.length;
  const phrases = [
    quiet
      ? "Quiet hours, resumes at 7:00 AM"
      : (warning?.detail ??
        (data.needsYouCount
          ? data.needsYouCount +
            (data.needsYouCount === 1
              ? " item needs your attention"
              : " items need your attention")
          : "Caught up")),
  ];
  if (n)
    phrases.push(n + (n === 1 ? " package arriving" : " packages arriving"));
  if (!quiet && !warning && bank?.lastSeenAt)
    phrases.push("bank synced " + elapsed(bank.lastSeenAt, now) + " ago");
  if (data.retryingCount)
    phrases.push(
      data.retryingCount +
        (data.retryingCount === 1 ? " import" : " imports") +
        " retrying quietly",
    );
  const statusTone: Pulse["statusTone"] = quiet
    ? "quiet"
    : warning || data.needsYouCount
      ? "warn"
      : "ok";
  return { ...data, statusTone, caughtUpSentence: phrases.join(" · ") };
}
export async function readHouseholdPulse(
  user: UserId,
  database: () => Database,
  inspect: () => Promise<CalendarFeedInspection | null>,
  forceRefresh = false,
) {
  // The seen watermark is a Durable Object read independent of the snapshot.
  const watermarkRead = getDatabaseFreshnessPort()?.readObservabilitySnapshot(
    seenKey(user),
  );
  watermarkRead?.catch(() => {
    // SILENT: awaited below, where a failure surfaces; this only stops an unhandled rejection.
  });
  const snapshot = await readWithNightSnapshot(
    pulseKey(user),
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
      const [facts, vitals] = await Promise.all([
        pulseFacts(db, member.id, now),
        readVitals(db, now),
      ]);
      const [arriving, photoRun] = await Promise.all([
        readArrivals(db, member.id, now),
        readLatestPhoto(db, facts.photo),
      ]);
      const [items, needsYouCount] = await Promise.all([
        outcomeItems(db, start, member.since ?? start),
        countOpenNeedsYouQuestions(db, member.id).then((open) => open.count),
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
            localTime.format(Date.parse(refreshFailedAt!))
          : publishedAt
            ? "Published to CalDAV at " +
              localTime.format(Date.parse(publishedAt))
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
          retryingCount: facts.retryingCount,
          activeRuns: facts.activeRuns,
          stalledRuns: facts.stalledRuns,
          paidAiWeekCents: facts.paidAiWeekCents,
          handledDigest: { sinceAt: member.since, windowDays: 7, items },
          arriving,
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
