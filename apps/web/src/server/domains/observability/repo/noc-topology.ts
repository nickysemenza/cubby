import type { CalendarFeedInspection } from "@cubby/schemas/calendar";
import { vendorShortcode as vendorShortcodeSchema } from "@cubby/schemas/identifiers";
import {
  nocTopologyData,
  type NocTopology,
  type NocTopologyInput,
} from "@cubby/schemas/observability";
import type { ProviderGateState } from "@cubby/schemas/provider-gate";
import {
  HOUSEHOLD_TIMEZONE,
  QUIET_HOURS_END,
  QUIET_HOURS_START,
} from "@cubby/shared/client-constants";

import type { Database } from "~/server/db/database";
import { readScheduledJobs } from "~/server/domains/work/repo/scheduled-jobs";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { readExecutionMetrics } from "~/server/observability/execution-metrics";
import { readWithNightSnapshot } from "~/server/observability/snapshot-cache";

import { readNocEvidence } from "./noc-evidence";
import { buildNocGraph } from "./noc-graph";
import { shopTimeline } from "./sources";

const hourMs = 3_600_000;
const windowHours = { "24h": 24, "7d": 168, "30d": 720 };
const pacificHour = new Intl.DateTimeFormat("en-US", {
  timeZone: HOUSEHOLD_TIMEZONE,
  hour: "2-digit",
  hourCycle: "h23",
});

function wakeTimeline(
  rows: Awaited<ReturnType<typeof readExecutionMetrics>>["neonTimeline"],
  now: Date,
) {
  const observed = new Map(rows.map((row) => [Date.parse(row.hour), row]));
  const latestHour = Math.floor(now.getTime() / hourMs) * hourMs;
  return Array.from({ length: 24 }, (_, index) => {
    const at = latestHour - (23 - index) * hourMs;
    const row = observed.get(at);
    const hourPacific = row?.pacificHour ?? Number(pacificHour.format(at));
    return {
      hourPacific,
      wakes: row?.wakeCount ?? 0,
      maxAcquireMs: row?.maxAcquireMs ?? 0,
      quietHour:
        hourPacific >= QUIET_HOURS_START || hourPacific < QUIET_HOURS_END,
      quietNoProgressClaims: row?.quietNoProgressClaims ?? 0,
      unexpectedQuietWake:
        (row?.quietRoutineWakes ?? 0) > 0 ||
        (row?.quietNoProgressClaims ?? 0) > 0,
    };
  });
}

export async function readNocTopology(
  input: NocTopologyInput,
  database: () => Database,
  shopGate: Parameters<typeof shopTimeline>[1],
  inspectCalendar: () => Promise<CalendarFeedInspection | null>,
  readFunding: (
    db: Database,
    now: Date,
  ) => Promise<{ runs: number; work: number }>,
  readProviderGates?: (db: Database) => Promise<ProviderGateState[]>,
): Promise<NocTopology> {
  const { window = "7d" } = input;
  // One canonical code keys the snapshot however a caller spelled it.
  const vendorShortcode =
    input.vendorId === undefined
      ? undefined
      : vendorShortcodeSchema.parse(input.vendorId);
  const key = [
    "noc",
    window,
    ...(vendorShortcode ? [vendorShortcode] : []),
  ].join(":");
  const snapshot = await readWithNightSnapshot(
    key,
    nocTopologyData,
    async () => {
      const now = new Date();
      const since =
        window === "all"
          ? undefined
          : new Date(
              now.getTime() - windowHours[window] * hourMs,
            ).toISOString();
      const db = database();
      // Resolved only on a fresh compute: night snapshots never touch Postgres.
      const vendorId = vendorShortcode
        ? await resolveOrThrow(db, "vendor", vendorShortcode)
        : undefined;
      const [
        evidence,
        shop,
        schedule,
        metrics,
        funding,
        calendar,
        providerGates,
      ] = await Promise.all([
        readNocEvidence(db, since, vendorId),
        shopTimeline(db, shopGate),
        readScheduledJobs(db),
        readExecutionMetrics(now),
        readFunding(db, now),
        inspectCalendar(),
        readProviderGates ? readProviderGates(db) : Promise.resolve([]),
      ]);
      return {
        ...buildNocGraph({
          evidence,
          shop,
          schedule,
          metrics,
          funding,
          calendar,
          input: { ...input, window, vendorId: vendorShortcode },
        }),
        availableVendors: evidence.availableVendors,
        neonState: "awake" as const,
        neonTimeline: wakeTimeline(metrics.neonTimeline, now),
        neonTimelineObserved: metrics.neonTimeline.length > 0,
        providerGates,
      };
    },
    input.forceRefresh,
  );
  // The daytime DB read is itself proof of activity. Once that evidence ages
  // out overnight, report inferred sleep without probing Neon for confirmation.
  const fresh =
    snapshot.meta.computedAt !== null &&
    Date.now() - Date.parse(snapshot.meta.computedAt) < 300_000;
  const data = snapshot.data;
  return {
    meta: { ...snapshot.meta, window, vendorId: vendorShortcode ?? null },
    data: data && {
      ...data,
      neonState: snapshot.meta.nightMode && !fresh ? "sleeping" : "awake",
    },
  };
}
