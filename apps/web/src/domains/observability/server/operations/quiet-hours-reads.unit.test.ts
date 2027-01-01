import {
  BACKGROUND_ACCOUNT_LIMIT_MAX,
  countProgress,
  cursorProgress,
  fractionProgress,
  freshnessProgress,
  goalProgressSchema,
} from "@cubby/schemas/background-overview";
import { buildActorContext } from "@cubby/schemas/context";
import { testUserId } from "@cubby/schemas/testing";
import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { observabilityHandlers } from "~/domains/observability/server/operations/observability.server";
import {
  overviewSnapshotKey,
  projectBackgroundOverview,
} from "~/domains/observability/server/repo/background-overview";
import {
  backgroundOverviewSnapshotSchema,
  type BackgroundOverviewSnapshot,
} from "~/domains/observability/server/repo/background-overview-inputs";
import { machineryHandlers } from "~/domains/work/server/operations/machinery.server";
import { workQueueHandlers } from "~/domains/work/server/operations/work-queue.server";
import * as readCronGateModule from "~/domains/work/server/repo/read-cron-gate";
import { browserOperationPath } from "~/lib/browser-operation-path";
import { NIGHT_SNAPSHOT_READ_OPERATIONS } from "~/lib/night-snapshot-operations";
import { setCfEnv } from "~/server/cf-env";
import { createDatabase } from "~/server/db/database-runtime";
import {
  createAuthenticator,
  systemPrincipal,
} from "~/server/http/authenticate";
import { sessionTokenHash } from "~/server/http/doorbell-session-cache";
import { requireActor } from "~/server/http/request-context";
import { COORDINATOR_SLOT_POOL } from "~/server/machinery/cron-gate/client";
import type { CronGateStatus } from "~/server/machinery/cron-gate/rpc";
import { createOperationDispatch } from "~/server/operation-runtime/operation-dispatch.server";
import { DatabaseFreshnessFake } from "~/server/testing/database-freshness";
import { createTestRequestContext } from "~/server/testing/request-context";

/** 2026-12-05T07:30:00Z = 2026-12-04 23:30 PT (quiet hours active until 15:00Z). */
const NIGHT_INSTANT = new Date("2026-12-05T07:30:00Z");
const QUIET_UNTIL_MS = Date.parse("2026-12-05T15:00:00Z");

const throwingDb = createDatabase(() => {
  throw new Error("Quiet-hours read must not touch Postgres");
});

function makeCronGateStatus(
  overrides: Partial<CronGateStatus> = {},
): CronGateStatus {
  return {
    nowMs: NIGHT_INSTANT.getTime(),
    quietHoursUntilMs: QUIET_UNTIL_MS,
    gates: [],
    jobs: [],
    activeSlots: {},
    sweeps: [],
    ...overrides,
  };
}

function unwrapOk<T>(
  result: { ok: true; data: T } | { ok: false; error: unknown },
): T {
  if (!result.ok) {
    throw new Error(
      `Expected ok operation result: ${JSON.stringify(result.error)}`,
    );
  }
  return result.data;
}

function makeRequest(
  userTag: string,
  options?: { agentId?: string; currentPartyThrows?: boolean },
) {
  const uid = testUserId(userTag);
  const base = createTestRequestContext(throwingDb, {
    auth: { userId: uid },
  });
  const ctx = requireActor({
    ...base,
    actorContext: options?.agentId
      ? buildActorContext(uid, "mcp", { agentId: options.agentId })
      : base.actorContext,
    currentParty: async () => {
      if (options?.currentPartyThrows !== false) {
        throw new Error("Quiet-hours read must not query LedgerParty");
      }
      return null;
    },
  });
  return {
    principal: systemPrincipal(ctx),
    headers: new Headers(),
    signal: new AbortController().signal,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  setCfEnv(undefined);
});

describe("quiet-hours zero-Postgres reads", () => {
  it("never touches Postgres at night across sources, quality, scheduledJobs, backgroundWork, status, and pulse (including forceRefresh)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NIGHT_INSTANT);
    const owner = new DatabaseFreshnessFake();
    setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));
    vi.spyOn(readCronGateModule, "readCronGate").mockResolvedValue(
      makeCronGateStatus({
        gates: [
          {
            provider: "shop",
            status: "rate_limited",
            streak: 2,
            blockedUntilMs: QUIET_UNTIL_MS,
            upstream429Count: 3,
            updatedAtMs: NIGHT_INSTANT.getTime() - 60_000,
          },
        ],
      }),
    );

    const req = makeRequest("quiet-user");

    // Seed a warm `sources` household snapshot so `sourcesOverview` reaches
    // the member-health path and must still stay off Postgres.
    const computedAt = "2026-12-05T06:50:00.000Z";
    await owner.writeObservabilitySnapshot(
      "sources",
      1,
      JSON.stringify({
        sources: [
          {
            key: "gmail",
            lastReportedAt: computedAt,
            lastSuccessfulCheckAt: computedAt,
            lastNewEvidenceAt: computedAt,
            connected: true,
          },
        ],
        globalEmailFunnel: {
          known: 10,
          related: 5,
          disregarded: 5,
          previewReady: 0,
          accepted: 4,
          linked: 4,
          failed: 0,
          bodyDropped: 0,
          previewSkipped: 0,
          pending: 1,
          unsettled: 0,
          approximateInboxNote: "synthetic",
        },
        mailImportQueue: {
          readyToImport: 1,
          waitingClassification: 0,
          researching: 0,
          activeRuns: 0,
          maxActiveRuns: 4,
          oldestReadyReceivedAt: null,
          newestReadyReceivedAt: null,
          lastHourCompletedRuns: 0,
          lastHourCompletedEmails: 0,
          lastHourAvgEmailsPerRun: null,
          lastHourMedianDurationSec: null,
        },
        coverageCalendar: [],
        shopTimeline: {
          connectedMembers: 1,
          activeRetryAt: null,
          totalUpstream429s: 0,
          totalLocalDeferrals: 0,
          recentWindows: [],
        },
        parcelTimeline: {
          connectedMembers: 0,
          unavailableAccounts: 0,
          activeRetryAt: null,
          totalUpstream429s: 0,
          totalLocalDeferrals: 0,
          capWarningAccounts: [],
          activeQuota: { readUsed: 0, readLimit: 0, addUsed: 0, addLimit: 0 },
          recentReceipts: [],
        },
        googleCalendarTimeline: {
          connectedAccounts: 0,
          enabledCalendars: 0,
          failingCalendars: 0,
          authRequiredCalendars: 0,
          lastSuccessAt: null,
          recentReceipts: [],
        },
        messageIntakeTimeline: {
          last7Days: {
            total: 0,
            queued: 0,
            recorded: 0,
            duplicate: 0,
            unmatched: 0,
            ignored: 0,
            failed: 0,
          },
          last30Days: {
            total: 0,
            queued: 0,
            recorded: 0,
            duplicate: 0,
            unmatched: 0,
            ignored: 0,
            failed: 0,
          },
          recent: [],
        },
        providerGates: [],
        purchaseConvergence: {
          total: 0,
          threeWayMatched: 0,
          twoWayMatched: 0,
          singleSource: 0,
          shippingNotExpected: 0,
          missingEvidence: 0,
          recent: [],
        },
        orderRecoveryInbox: [],
        bankBalanceSheet: {
          declaredRows: 0,
          retainedMemberships: 0,
          uniqueOccurrences: 0,
          acceptedTransactions: 0,
          allocatedPurchases: 0,
          heldOrReviewCount: 0,
          unmatchedCount: 0,
        },
        attachmentSearch: {
          totalImages: 0,
          photoVectorsReady: 0,
          photoVectorsPending: 0,
          photoVectorsBackingOff: 0,
          photoVectorsParked: 0,
          pdfTotal: 0,
          pdfMarkdownCached: 0,
          textVectorsReady: 0,
          textVectorsStale: 0,
          textVectorsMissing: 0,
        },
      }),
      computedAt,
    );

    const [sources, quality, jobs, work, status, diagnostics, pulse, overview] =
      await Promise.all([
        observabilityHandlers.operations.sourcesOverview({
          data: { forceRefresh: true },
          request: req,
        }),
        observabilityHandlers.operations.qualityOverview({
          data: { forceRefresh: true, preferSnapshot: false },
          request: req,
        }),
        machineryHandlers.operations.scheduledJobs({
          data: {},
          request: req,
        }),
        machineryHandlers.operations.backgroundWork({
          data: {},
          request: req,
        }),
        workQueueHandlers.operations.status({
          data: {},
          request: req,
        }),
        workQueueHandlers.operations.diagnostics({
          data: {},
          request: req,
        }),
        observabilityHandlers.operations.householdPulse({
          data: { forceRefresh: true },
          request: req,
        }),
        observabilityHandlers.operations.backgroundOverview({
          data: { forceRefresh: true },
          request: req,
        }),
      ]);

    const sourcesData = unwrapOk(sources);
    expect(sourcesData.meta.nightMode).toBe(true);
    expect(sourcesData.meta.fromCache).toBe(true);
    expect(sourcesData.sourceStatuses.map((s) => s.key)).toEqual(["gmail"]);

    const qualityData = unwrapOk(quality);
    expect(qualityData.data).toBeNull();
    expect(qualityData.meta.nightMode).toBe(true);

    const jobsData = unwrapOk(jobs);
    expect(jobsData.quietHours.active).toBe(true);
    expect(jobsData.runsAvailable).toBe(false);
    expect(jobsData.jobs.some((j) => j.canRunNow)).toBe(true);
    for (const key of ["daily-maintenance", "mailbox-discovery", "shop-sync"]) {
      expect(
        jobsData.jobs.find((j) => j.key === key)?.outcome,
        `cold night outcome for ${key}`,
      ).toBe("unobserved");
    }

    const workData = unwrapOk(work);
    expect(workData.sources?.runsAvailable).toBe(false);
    expect(workData.sources?.passesAvailable).toBe(true);
    expect(workData.groups.some((g) => g.label === "shop provider")).toBe(true);

    const statusData = unwrapOk(status);
    expect(statusData.quietHoursActive).toBe(true);
    expect(statusData.sources.runsAvailable).toBe(false);
    expect(statusData.sources.providersAvailable).toBe(true);
    expect(statusData.stuckCount).toBe(1);

    const diagnosticsData = unwrapOk(diagnostics);
    expect(diagnosticsData.quietHoursActive).toBe(true);
    expect(diagnosticsData.sources.runsAvailable).toBe(false);
    expect(diagnosticsData.sources.providersAvailable).toBe(true);
    expect(
      diagnosticsData.failures.some((f) => f.kind === "provider:shop"),
    ).toBe(true);

    const pulseData = unwrapOk(pulse);
    expect(pulseData.meta.nightMode).toBe(true);

    const overviewData = unwrapOk(overview);
    expect(overviewData.data).toBeNull();
    expect(overviewData.meta.nightMode).toBe(true);
    expect(overviewData.meta.fromCache).toBe(true);
  });

  it("projects Run now at night from retained viewer-scoped Background Work inputs and live CronGate", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NIGHT_INSTANT);
    const owner = new DatabaseFreshnessFake();
    setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));
    vi.spyOn(readCronGateModule, "readCronGate").mockResolvedValue(
      makeCronGateStatus(),
    );

    const memberA = testUserId("member-a");
    const memberB = testUserId("member-b");
    const cachedAt = "2026-12-05T06:55:00.000Z";

    // Retained during daytime (22:55 PT) when the routine Run was active and not yet quiet-held.
    await owner.writeObservabilitySnapshot(
      `background-work:${memberA}:direct`,
      1,
      JSON.stringify({
        viewerCanRunNow: true,
        runs: [
          {
            id: "00000000-0000-4000-8000-000000000001",
            shortcode: "RUN-SYNT1",
            status: "running",
            purpose: "mail_import",
            failureCode: null,
            waitingUntil: null,
            deferredUntil: null,
            memberRequestedAt: null,
            routine: true,
            ownedByViewer: true,
            controlledByViewer: true,
          },
        ],
        runsTruncated: false,
        imagesWaitingForDevice: 3,
      }),
      cachedAt,
    );

    const viewAData = unwrapOk(
      await machineryHandlers.operations.backgroundWork({
        data: {},
        request: makeRequest("member-a"),
      }),
    );
    expect(viewAData.observedAt).toBe(cachedAt);
    expect(viewAData.sources?.runsAvailable).toBe(true);
    expect(viewAData.imagesWaitingForDevice).toBe(3);
    expect(viewAData.groups).toHaveLength(1);
    expect(viewAData.groups[0]).toMatchObject({
      state: "waiting",
      reason: "Waiting for quiet hours to end",
      canRunNowCount: 1,
    });
    expect(viewAData.groups[0]?.samples[0]?.canRunNow).toBe(true);

    // Member B and delegated agent do not read Member A's cached snapshot.
    const viewBData = unwrapOk(
      await machineryHandlers.operations.backgroundWork({
        data: {},
        request: makeRequest("member-b"),
      }),
    );
    expect(viewBData.groups).toEqual([]);
    expect(viewBData.sources?.runsAvailable).toBe(false);

    const delegatedAData = unwrapOk(
      await machineryHandlers.operations.backgroundWork({
        data: {},
        request: makeRequest("member-a", { agentId: "pi:synthetic-model" }),
      }),
    );
    expect(delegatedAData.groups).toEqual([]);
    expect(delegatedAData.sources?.runsAvailable).toBe(false);

    expect(memberA).not.toBe(memberB);
  });

  it("scopes sidebar workQueue.status snapshots by user and direct-vs-shared access at night", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NIGHT_INSTANT);
    const owner = new DatabaseFreshnessFake();
    setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));
    vi.spyOn(readCronGateModule, "readCronGate").mockResolvedValue(
      makeCronGateStatus(),
    );

    const memberA = testUserId("sidebar-a");
    const memberB = testUserId("sidebar-b");
    const cachedAt = "2026-12-05T06:55:00.000Z";
    const baseRunHealth = {
      runGroups: [],
      lastFinishedAt: cachedAt,
      oldestImmediateHeartbeatAt: null,
      oldestRoutineHeartbeatAt: "2026-12-05T06:40:00.000Z",
      activeCount: 1,
    };

    await owner.writeObservabilitySnapshot(
      `work-status:${memberA}:direct`,
      1,
      JSON.stringify({
        runHealth: {
          ...baseRunHealth,
          // Immediate heartbeat was fresh at 06:55Z, but at 07:30Z (>5m later) it is behind.
          oldestImmediateHeartbeatAt: "2026-12-05T06:54:00.000Z",
        },
        alertCount: 2,
        needsYouCount: 7,
      }),
      cachedAt,
    );
    await owner.writeObservabilitySnapshot(
      `work-status:${memberA}:shared`,
      1,
      JSON.stringify({
        // Routine heartbeat from 06:40Z is paused during quiet hours, so behind is false.
        runHealth: baseRunHealth,
        alertCount: 0,
        needsYouCount: 3,
      }),
      cachedAt,
    );
    await owner.writeObservabilitySnapshot(
      `work-status:${memberB}:direct`,
      1,
      JSON.stringify({
        runHealth: baseRunHealth,
        alertCount: 1,
        needsYouCount: 4,
      }),
      cachedAt,
    );

    const [directA, sharedA, directB] = await Promise.all([
      workQueueHandlers.operations.status({
        data: {},
        request: makeRequest("sidebar-a"),
      }),
      workQueueHandlers.operations.status({
        data: {},
        request: makeRequest("sidebar-a", { agentId: "pi:synthetic-model" }),
      }),
      workQueueHandlers.operations.status({
        data: {},
        request: makeRequest("sidebar-b"),
      }),
    ]);

    const directAData = unwrapOk(directA);
    const sharedAData = unwrapOk(sharedA);
    const directBData = unwrapOk(directB);
    expect(directAData.readAt).toBe(cachedAt);
    expect(directAData.behind).toBe(true);
    expect(directAData.alertCount).toBe(2);
    expect(directAData.needsYouCount).toBe(7);
    expect(sharedAData.readAt).toBe(cachedAt);
    expect(sharedAData.behind).toBe(false);
    expect(sharedAData.alertCount).toBe(0);
    expect(sharedAData.needsYouCount).toBe(3);
    expect(directBData.alertCount).toBe(1);
    expect(directBData.needsYouCount).toBe(4);
  });

  it("routes all quiet-hours snapshot operations through cache-only authentication without waking Postgres", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NIGHT_INSTANT);
    const owner = new DatabaseFreshnessFake();
    setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));

    const token = "night-token.signature";
    await owner.putCachedDoorbellSession({
      userId: testUserId("auth-night"),
      sessionId: "sess-night",
      tokenHash: await sessionTokenHash(token),
      expiresAtMs: null,
      cachedUntilMs: NIGHT_INSTANT.getTime() + 600_000,
    });

    const getSession = vi.fn(() => {
      throw new Error("Night auth must not call getSession");
    });
    const verifyApiKey = vi.fn(() => {
      throw new Error("Night auth must not call verifyApiKey");
    });
    const auth = createAuthenticator({
      getSession,
      verifyApiKey,
      verifyMcpToken: vi.fn(async () => null),
      context: async ({ headers, actor }) => {
        expect(headers.has("x-cubby-device")).toBe(false);
        return requireActor(
          createTestRequestContext(throwingDb, {
            auth: { userId: actor.userId },
          }),
        );
      },
      delegationHolds: async () => false,
    });

    const dispatch = createOperationDispatch({
      authenticate: auth,
      loadOperationHandler: async () => async () => ({
        ok: true,
        data: { ok: true },
      }),
    });

    for (const op of NIGHT_SNAPSHOT_READ_OPERATIONS) {
      const response = await dispatch.handleOperationRequest(
        new Request(`https://cubby.example${browserOperationPath(op)}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-cubby-surface": "browser",
            "x-cubby-device": "synthetic-install",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ operation: op, input: {} }),
        }),
      );
      expect(response.status).toBe(200);
    }

    expect(getSession).not.toHaveBeenCalled();
    expect(verifyApiKey).not.toHaveBeenCalled();
  });

  it("does not let retained running Runs override newer CronGate observations or disable Run now at night, while keeping settled history", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NIGHT_INSTANT);
    const owner = new DatabaseFreshnessFake();
    setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));
    const startedMs = NIGHT_INSTANT.getTime() - 40 * 60_000;
    const finishedMs = NIGHT_INSTANT.getTime() - 35 * 60_000;
    vi.spyOn(readCronGateModule, "readCronGate").mockResolvedValue(
      makeCronGateStatus({
        jobs: [
          {
            jobKey: "mailbox-discovery",
            lastSlot: "2026-12-04",
            lastStatus: "ok",
            lastStartedAtMs: startedMs,
            lastFinishedAtMs: finishedMs,
            lastError: null,
            updatedAtMs: finishedMs,
          },
          {
            jobKey: "daily-maintenance",
            lastSlot: "2026-12-04",
            lastStatus: "ok",
            lastStartedAtMs: startedMs,
            lastFinishedAtMs: finishedMs,
            lastError: null,
            updatedAtMs: finishedMs,
          },
        ],
      }),
    );

    await owner.writeObservabilitySnapshot(
      "scheduled-jobs:runs",
      1,
      JSON.stringify({
        runs: [
          {
            purpose: "mail_discovery",
            shortcode: "RUN-SYNB2",
            status: "running",
            livePhase: "listing",
            liveDetail: "daytime detail",
            startedAt: new Date(startedMs).toISOString(),
            endedAt: null,
            failureCode: null,
            dispatchError: null,
            waitingUntil: null,
            durationMs: null,
          },
          {
            purpose: "mail_discovery",
            shortcode: "RUN-SYNA2",
            status: "completed",
            livePhase: null,
            liveDetail: null,
            startedAt: new Date(startedMs - 3_600_000).toISOString(),
            endedAt: new Date(startedMs - 3_599_000).toISOString(),
            failureCode: null,
            dispatchError: null,
            waitingUntil: null,
            durationMs: 1000,
          },
          {
            purpose: "maintenance",
            shortcode: "RUN-MNTB2",
            status: "running",
            livePhase: "sweeping",
            liveDetail: "daytime sweep",
            startedAt: new Date(startedMs).toISOString(),
            endedAt: null,
            failureCode: null,
            dispatchError: null,
            waitingUntil: null,
            durationMs: null,
          },
          {
            purpose: "maintenance",
            shortcode: "RUN-MNTA2",
            status: "completed",
            livePhase: null,
            liveDetail: null,
            startedAt: new Date(startedMs - 86_400_000).toISOString(),
            endedAt: new Date(startedMs - 86_398_000).toISOString(),
            failureCode: null,
            dispatchError: null,
            waitingUntil: null,
            durationMs: 2000,
          },
        ],
      }),
      "2026-12-05T06:55:00.000Z",
    );

    const jobsData = unwrapOk(
      await machineryHandlers.operations.scheduledJobs({
        data: {},
        request: makeRequest("night-runs"),
      }),
    );
    expect(jobsData.runsAvailable).toBe(true);
    const mailJob = jobsData.jobs.find((j) => j.key === "mailbox-discovery");
    expect(mailJob).toMatchObject({
      outcome: "done",
      canRunNow: true,
      progress: null,
      history: {
        basis: "run",
        settled: 1,
        failed: 0,
        samples: [{ outcome: "done", durationMs: 1000 }],
      },
    });
    const maintJob = jobsData.jobs.find((j) => j.key === "daily-maintenance");
    expect(maintJob).toMatchObject({
      outcome: "done",
      canRunNow: true,
      progress: null,
      history: {
        basis: "run",
        settled: 1,
        failed: 0,
        samples: [{ outcome: "done", durationMs: 2000 }],
      },
    });
    expect(jobsData.maintenance).toMatchObject({
      runId: "RUN-MNTA2",
      status: "completed",
    });

    // A gate success from before the retained Run began, or a placeholder with
    // no status, cannot settle that Run.
    for (const stale of [
      { lastStatus: "ok" as const, updatedAtMs: startedMs - 60_000 },
      { lastStatus: null, updatedAtMs: finishedMs },
    ]) {
      vi.spyOn(readCronGateModule, "readCronGate").mockResolvedValue(
        makeCronGateStatus({
          jobs: [
            {
              jobKey: "daily-maintenance",
              lastSlot: null,
              lastStartedAtMs: null,
              lastFinishedAtMs: null,
              lastError: null,
              ...stale,
            },
          ],
        }),
      );
      const staleJobs = unwrapOk(
        await machineryHandlers.operations.scheduledJobs({
          data: {},
          request: makeRequest("night-runs"),
        }),
      );
      expect(
        staleJobs.jobs.find((j) => j.key === "daily-maintenance")?.outcome,
      ).toBe("unobserved");
    }
  });

  it("computes member Health live by day in sourcesOverview instead of serving stale SWR snapshots", async () => {
    const DAY_INSTANT = new Date("2026-12-04T19:00:00Z"); // 11:00 PT (daytime)
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(DAY_INSTANT);
    const owner = new DatabaseFreshnessFake();
    setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));
    const uid = testUserId("day-health");
    const cachedAt = "2026-12-04T18:59:00.000Z";

    // Seed warm household `sources` snapshot and a stale member Health DO copy.
    await owner.writeObservabilitySnapshot(
      "sources",
      1,
      JSON.stringify({
        sources: [],
        globalEmailFunnel: {
          known: 0,
          related: 0,
          disregarded: 0,
          previewReady: 0,
          accepted: 0,
          linked: 0,
          failed: 0,
          bodyDropped: 0,
          previewSkipped: 0,
          pending: 0,
          unsettled: 0,
          approximateInboxNote: "synthetic",
        },
        mailImportQueue: {
          readyToImport: 0,
          waitingClassification: 0,
          researching: 0,
          activeRuns: 0,
          maxActiveRuns: 4,
          oldestReadyReceivedAt: null,
          newestReadyReceivedAt: null,
          lastHourCompletedRuns: 0,
          lastHourCompletedEmails: 0,
          lastHourAvgEmailsPerRun: null,
          lastHourMedianDurationSec: null,
        },
        coverageCalendar: [],
        shopTimeline: {
          connectedMembers: 0,
          activeRetryAt: null,
          totalUpstream429s: 0,
          totalLocalDeferrals: 0,
          recentWindows: [],
        },
        parcelTimeline: {
          connectedMembers: 0,
          unavailableAccounts: 0,
          activeRetryAt: null,
          totalUpstream429s: 0,
          totalLocalDeferrals: 0,
          capWarningAccounts: [],
          activeQuota: { readUsed: 0, readLimit: 0, addUsed: 0, addLimit: 0 },
          recentReceipts: [],
        },
        googleCalendarTimeline: {
          connectedAccounts: 0,
          enabledCalendars: 0,
          failingCalendars: 0,
          authRequiredCalendars: 0,
          lastSuccessAt: null,
          recentReceipts: [],
        },
        messageIntakeTimeline: {
          last7Days: {
            total: 0,
            queued: 0,
            recorded: 0,
            duplicate: 0,
            unmatched: 0,
            ignored: 0,
            failed: 0,
          },
          last30Days: {
            total: 0,
            queued: 0,
            recorded: 0,
            duplicate: 0,
            unmatched: 0,
            ignored: 0,
            failed: 0,
          },
          recent: [],
        },
        providerGates: [],
        purchaseConvergence: {
          total: 0,
          threeWayMatched: 0,
          twoWayMatched: 0,
          singleSource: 0,
          shippingNotExpected: 0,
          missingEvidence: 0,
          recent: [],
        },
        orderRecoveryInbox: [],
        bankBalanceSheet: {
          declaredRows: 0,
          retainedMemberships: 0,
          uniqueOccurrences: 0,
          acceptedTransactions: 0,
          allocatedPurchases: 0,
          heldOrReviewCount: 0,
          unmatchedCount: 0,
        },
        attachmentSearch: {
          totalImages: 0,
          photoVectorsReady: 0,
          photoVectorsPending: 0,
          photoVectorsBackingOff: 0,
          photoVectorsParked: 0,
          pdfTotal: 0,
          pdfMarkdownCached: 0,
          textVectorsReady: 0,
          textVectorsStale: 0,
          textVectorsMissing: 0,
        },
      }),
      cachedAt,
    );
    await owner.writeObservabilitySnapshot(
      `sources:health:${uid}`,
      1,
      JSON.stringify({
        health: {
          key: "health",
          lastReportedAt: cachedAt,
          lastSuccessfulCheckAt: cachedAt,
          lastNewEvidenceAt: cachedAt,
          connected: true,
        },
      }),
      cachedAt,
    );

    const currentParty = vi.fn(async () => null);
    const base = createTestRequestContext(throwingDb, {
      auth: { userId: uid },
    });
    const req = {
      principal: systemPrincipal(requireActor({ ...base, currentParty })),
      headers: new Headers(),
      signal: new AbortController().signal,
    };

    const result = unwrapOk(
      await observabilityHandlers.operations.sourcesOverview({
        data: {},
        request: req,
      }),
    );
    // Daytime member Health computes live (calling currentParty) instead of serving the cached DO copy.
    expect(currentParty).toHaveBeenCalledTimes(1);
    expect(result.sourceStatuses).toEqual([]);
  });

  it("enforces goalProgressSchema discriminated union invariants so percentages only exist on fractions", () => {
    const frac = goalProgressSchema.parse(fractionProgress(3, 10, "searches"));
    expect(frac).toMatchObject({
      kind: "fraction",
      done: 3,
      total: 10,
      percent: 30,
    });

    const emptyFrac = goalProgressSchema.parse(
      fractionProgress(0, 0, "searches"),
    );
    expect(emptyFrac).toMatchObject({
      kind: "fraction",
      done: 0,
      total: 0,
      percent: null,
    });

    const cursor = goalProgressSchema.parse(
      cursorProgress(
        "2025-09-12T00:00:00.000Z",
        "2025-09-12",
        "Back to Sep 12, 2025",
      ),
    );
    expect(cursor.kind).toBe("cursor");
    expect("percent" in cursor).toBe(false);

    const fresh = goalProgressSchema.parse(
      freshnessProgress("2026-12-04T22:30:00.000Z", "Checked 22:30"),
    );
    expect(fresh.kind).toBe("freshness");
    expect("percent" in fresh).toBe(false);

    const sharedCount = goalProgressSchema.parse(
      countProgress(42, "unlinked emails", { shared: true }),
    );
    expect(sharedCount).toMatchObject({
      kind: "count",
      value: 42,
      shared: true,
    });
    expect("percent" in sharedCount).toBe(false);
  });

  it("reports unknown (never done, Caught up, or fabricated zero) when overview inputs or the gate are unavailable", () => {
    const emptyRunsByHour = Array.from({ length: 24 }, (_, i) => ({
      hourStart: new Date(
        NIGHT_INSTANT.getTime() - (23 - i) * 3_600_000,
      ).toISOString(),
      count: 0,
      quiet: false,
      partial: i === 23,
    }));
    const emptySnapshot: BackgroundOverviewSnapshot =
      backgroundOverviewSnapshotSchema.parse({
        directMember: true,
        accountLimit: 10,
        historyEnabledAt: null,
        inputComputedAt: {
          sources: null,
          quality: null,
          pulse: null,
          mailSearches: null,
        },
        memberUserToShortcode: {},
        memberNameByCode: {},
        mailboxes: [],
        shopBackfills: [],
        scheduledJobRuns: [],
        sources: null,
        quality: null,
        recipesMissingNutritionCount: null,
        activeParcelsCount: null,
        paymentMatchStats: null,
        activeTotal: 0,
        activeItems: [],
        activeItemRunIds: {},
        activeMailImportKeys: [],
        slotHoldersById: {},
        recentEvents: [],
        browserFailedEvents: [],
        latestProductBrowserSuccessAt: null,
        stuckRunItems: [],
        stuckRunsTotal: 0,
        otherMemberStuckWork: false,
        chrome: {
          connectedBrowsers: 0,
          activeGrants: 0,
          lastSeenAt: null,
          unattendedEnabledMembers: 0,
        },
        openQuestions: null,
        itemizationAccountRows: [],
        productAccountRows: [],
        mailAccountRows: [],
        runsByHour: emptyRunsByHour,
      });

    const projected = projectBackgroundOverview(
      emptySnapshot,
      null,
      NIGHT_INSTANT,
    );
    expect(projected.sharedLimits.coordinatorSlots.used).toBeNull();
    expect(projected.sharedLimits.openQuestions.totalCount).toBeNull();
    expect(projected.sharedLimits.openQuestions.alertCount).toBeNull();
    expect(projected.sharedLimits.openQuestions.clusterCount).toBeNull();

    const byId = new Map(projected.goals.map((g) => [g.id, g]));
    // Only find_old_order_email has its explicit switch (`historyEnabledAt: null` -> "off");
    // every goal whose input (sources, quality, pulse, gate, counts) is missing MUST be "unknown".
    expect(byId.get("find_old_order_email")?.state).toBe("off");
    for (const id of [
      "read_new_mail",
      "sort_retained_mail",
      "import_order_email",
      "shop_order_history",
      "itemize_purchases",
      "match_payments",
      "research_products",
      "nutrition",
      "parcels",
      "photos_and_search",
      "questions_for_you",
      "system_upkeep",
    ] as const) {
      expect(byId.get(id)?.state, `goal ${id}`).toBe("unknown");
      expect(byId.get(id)?.stateLabel, `goal ${id} label`).not.toBe(
        "Caught up",
      );
    }
  });

  it("reprojects night overview goals, member Gmail gates, absent slot pool as 0, and stuck items from live CronGate and clock", () => {
    const memberUserId = testUserId("night-proj");
    const memberCode = "LPY-NGHT2";
    const runUuid = "50000000-0000-4000-8000-000000000001";
    const runCode = "RUN-NGHT2";
    const gmailBlockedUntilMs = NIGHT_INSTANT.getTime() + 45 * 60_000;
    const expiredShopRetryIso = new Date(
      NIGHT_INSTANT.getTime() - 10 * 60_000,
    ).toISOString();
    const emptyRunsByHour = Array.from({ length: 24 }, (_, i) => ({
      hourStart: new Date(
        NIGHT_INSTANT.getTime() - (23 - i) * 3_600_000,
      ).toISOString(),
      count: 0,
      quiet: false,
      partial: i === 23,
    }));

    const daytimeSnapshot: BackgroundOverviewSnapshot =
      backgroundOverviewSnapshotSchema.parse({
        directMember: true,
        accountLimit: 10,
        historyEnabledAt: null,
        inputComputedAt: {
          sources: "2026-12-05T06:50:00.000Z",
          quality: "2026-12-05T06:45:00.000Z",
          pulse: "2026-12-05T06:52:00.000Z",
          mailSearches: "2026-12-05T06:51:00.000Z",
        },
        memberUserToShortcode: { [memberUserId]: memberCode },
        memberNameByCode: { [memberCode]: "Member Night" },
        mailboxes: [
          {
            memberShortcode: memberCode,
            memberName: "Member Night",
            mailboxOrdinal: 1,
            lastPolledAt: "2026-12-05T06:40:00.000Z",
            searchesCompleted: 2,
            searchesTotal: 5,
          },
        ],
        shopBackfills: [],
        scheduledJobRuns: [
          {
            purpose: "mail_discovery",
            shortcode: "RUN-NGHT3",
            status: "running",
            livePhase: "listing",
            liveDetail: "daytime crawl",
            startedAt: "2026-12-05T06:30:00.000Z",
            endedAt: null,
            failureCode: null,
            dispatchError: null,
            waitingUntil: null,
            durationMs: null,
          },
        ],
        sources: {
          sources: [],
          globalEmailFunnel: {
            known: 10,
            related: 5,
            disregarded: 5,
            previewReady: 0,
            accepted: 5,
            linked: 5,
            failed: 0,
            bodyDropped: 0,
            previewSkipped: 0,
            pending: 0,
            unsettled: 0,
            approximateInboxNote: "",
          },
          mailImportQueue: {
            waitingClassification: 0,
            readyToImport: 0,
            researching: 0,
            activeRuns: 0,
            maxActiveRuns: 4,
            oldestReadyReceivedAt: null,
            newestReadyReceivedAt: null,
            lastHourCompletedRuns: 0,
            lastHourCompletedEmails: 0,
            lastHourAvgEmailsPerRun: null,
            lastHourMedianDurationSec: null,
          },
          mailByMember: [],
          shopTimeline: {
            connectedMembers: 1,
            activeRetryAt: expiredShopRetryIso,
            totalUpstream429s: 0,
            totalLocalDeferrals: 0,
            recentWindows: [],
          },
          bankBalanceSheet: {
            declaredRows: 0,
            retainedMemberships: 0,
            uniqueOccurrences: 0,
            acceptedTransactions: 0,
            allocatedPurchases: 0,
            heldOrReviewCount: 0,
            unmatchedCount: 0,
          },
          orderRecoveryInbox: [],
          attachmentSearch: {
            totalImages: 0,
            photoVectorsReady: 0,
            photoVectorsPending: 0,
            photoVectorsBackingOff: 0,
            photoVectorsParked: 0,
            pdfTotal: 0,
            pdfMarkdownCached: 0,
            textVectorsReady: 0,
            textVectorsStale: 0,
            textVectorsMissing: 0,
          },
          providerGates: [
            {
              gateKey: `gmail:${memberCode}`,
              provider: "gmail",
              label: "Member Night · Gmail",
              connected: true,
              status: "open",
              blockedUntil: null,
              streak: 0,
              upstream429Count: 0,
              localDeferralCount: 0,
              lastErrorDetail: null,
              waitingRunCount: 0,
              updatedAt: null,
            },
            {
              gateKey: "shop",
              provider: "shop",
              label: "Shop",
              connected: true,
              status: "rate_limited",
              blockedUntil: expiredShopRetryIso,
              streak: 2,
              upstream429Count: 2,
              localDeferralCount: 0,
              lastErrorDetail: null,
              waitingRunCount: 0,
              updatedAt: null,
            },
          ],
        },
        quality: {
          entityScorecard: [
            {
              entityType: "product",
              label: "Product",
              totalRecords: 3,
              satisfied: 10,
              open: 4,
              excepted: 0,
              notApplicable: 0,
              unassessed: 0,
              completeRecords: 2,
              unavailableRecords: 0,
              completenessPct: 71,
              blockers: {
                researchGaps: 4,
                needsYou: 0,
                waitingEvidence: 2,
                terminalExempt: 0,
                diagnosticGaps: 0,
              },
              checkCounts: {},
            },
          ],
        },
        recipesMissingNutritionCount: null,
        activeParcelsCount: 0,
        paymentMatchStats: {
          totalPurchaseCharges: 0,
          matchedPurchaseCharges: 0,
          unmatchedPurchaseCharges: 0,
        },
        activeTotal: 1,
        activeItems: [
          {
            runId: runCode as never,
            purpose: "mail_import",
            goalId: "import_order_email",
            goalLabel: "Import order email",
            subject: "Daytime run",
            reason: null,
            startedAt: expiredShopRetryIso,
            memberShortcode: memberCode as never,
            vendorAccountId: null,
            vendorId: null,
            holdsCoordinatorSlot: true,
            stalled: false,
          },
        ],
        activeItemRunIds: { [runCode]: runUuid },
        activeMailImportKeys: [],
        slotHoldersById: {
          [runUuid]: {
            runId: runCode as never,
            purpose: "mail_import",
            goalId: "import_order_email",
            goalLabel: "Import order email",
            subject: "Daytime run",
            memberShortcode: memberCode as never,
          },
        },
        recentEvents: [],
        browserFailedEvents: [],
        latestProductBrowserSuccessAt: null,
        stuckRunItems: [],
        stuckRunsTotal: 0,
        otherMemberStuckWork: false,
        chrome: {
          connectedBrowsers: 0,
          activeGrants: 0,
          lastSeenAt: null,
          unattendedEnabledMembers: 0,
        },
        openQuestions: { totalCount: 0, alertCount: 0, clusterCount: 0 },
        itemizationAccountRows: [],
        productAccountRows: [
          {
            vendorAccountShortcode: "VACCT-NGHT2",
            vendorShortcode: "VEN-NGHT2",
            vendorName: "Synthetic Store",
            memberShortcode: memberCode,
            memberName: "Member Night",
            done: 2,
            total: 3,
            openCount: 1,
            countsShared: false,
            totalAccounts: 1,
          },
        ],
        mailAccountRows: [],
        runsByHour: emptyRunsByHour,
      });

    // Live CronGate at night: absent slot pool (must project as 0, not yesterday's 1!),
    // member-specific gmail:<userId> rate limit active, daytime shop block expired,
    // and live CronGate says mailbox-discovery finished ok (must override retained running Run).
    const liveGate = makeCronGateStatus({
      activeSlots: {},
      activeSlotHolders: {},
      jobs: [
        {
          jobKey: "mailbox-discovery",
          lastSlot: "2026-12-04",
          lastStatus: "ok",
          lastStartedAtMs: NIGHT_INSTANT.getTime() - 40 * 60_000,
          lastFinishedAtMs: NIGHT_INSTANT.getTime() - 35 * 60_000,
          lastError: null,
          updatedAtMs: NIGHT_INSTANT.getTime() - 35 * 60_000,
        },
      ],
      gates: [
        {
          provider: `gmail:${memberUserId}`,
          status: "rate_limited",
          blockedUntilMs: gmailBlockedUntilMs,
          streak: 1,
          upstream429Count: 1,
          updatedAtMs: NIGHT_INSTANT.getTime(),
        },
      ],
    });

    const projected = projectBackgroundOverview(
      daytimeSnapshot,
      liveGate,
      NIGHT_INSTANT,
      true,
    );

    expect(projected.inputComputedAt).toEqual({
      sources: "2026-12-05T06:50:00.000Z",
      quality: "2026-12-05T06:45:00.000Z",
      pulse: "2026-12-05T06:52:00.000Z",
      mailSearches: "2026-12-05T06:51:00.000Z",
    });

    // Gmail source ids use member shortcode + opaque ordinal (never raw account id).
    expect(
      projected.goals
        .find((g) => g.id === "find_old_order_email")
        ?.sources.map((s) => s.id),
    ).toEqual([`find-old-mail:${memberCode}:1`]);
    expect(
      projected.goals
        .find((g) => g.id === "read_new_mail")
        ?.sources.map((s) => s.id),
    ).toEqual([`read-new-mail:${memberCode}:1`]);

    // Distinct incomplete products count (3 - 2 = 1), never sum of check gaps (4 + 2 = 6).
    expect(
      projected.goals.find((g) => g.id === "research_products")?.sources[0]
        ?.progress,
    ).toMatchObject({ kind: "count", value: 1, unit: "incomplete product" });

    // Absent coordinator slot pool -> 0 (not yesterday's 1), and the day's finished Run is not still "running".
    expect(projected.sharedLimits.coordinatorSlots.used).toBe(0);
    expect(projected.sharedLimits.coordinatorSlots.holders).toEqual([]);
    expect(projected.activeNow).toEqual({ total: 0, items: [] });
    // An unknown live slot holder at night makes activeNow.total null (never 0).
    const unknownHolderProjection = projectBackgroundOverview(
      daytimeSnapshot,
      {
        ...liveGate,
        activeSlots: { [COORDINATOR_SLOT_POOL]: 1 },
        activeSlotHolders: {
          [COORDINATOR_SLOT_POOL]: ["90000000-0000-4000-8000-000000000099"],
        },
      },
      NIGHT_INSTANT,
      true,
    );
    expect(unknownHolderProjection.activeNow.total).toBeNull();
    // An occupied slot with no holder ids is unknown too, never zero.
    expect(
      projectBackgroundOverview(
        daytimeSnapshot,
        {
          ...liveGate,
          activeSlots: { [COORDINATOR_SLOT_POOL]: 1 },
          activeSlotHolders: undefined,
        },
        NIGHT_INSTANT,
        true,
      ).activeNow.total,
    ).toBeNull();
    // Retained running mail_discovery Run does NOT project read_new_mail as running when CronGate says ok.
    const noGmailGate = { ...liveGate, gates: [] };
    expect(
      projectBackgroundOverview(
        daytimeSnapshot,
        noGmailGate,
        NIGHT_INSTANT,
        true,
      ).goals.find((g) => g.id === "read_new_mail")?.state,
    ).toBe("waiting");
    const importGoal = (
      gate: Parameters<typeof projectBackgroundOverview>[1],
    ) =>
      projectBackgroundOverview(
        daytimeSnapshot,
        gate,
        NIGHT_INSTANT,
        true,
      ).goals.find((g) => g.id === "import_order_email")?.state;
    expect(importGoal(liveGate)).toBe("done");
    // The same Run still holding its slot tonight is running.
    expect(
      importGoal({
        ...liveGate,
        activeSlots: { [COORDINATOR_SLOT_POOL]: 1 },
        activeSlotHolders: { [COORDINATOR_SLOT_POOL]: [runUuid] },
      }),
    ).toBe("running");

    // Member-specific gmail:<userId> matched gmail:<memberShortcode> -> read_new_mail paused + stuck item added.
    const gmailGate = projected.sharedLimits.providerGates.find(
      (g) => g.gateKey === `gmail:${memberCode}`,
    );
    expect(gmailGate?.status).toBe("rate_limited");
    expect(gmailGate?.blockedUntil).toBe(
      new Date(gmailBlockedUntilMs).toISOString(),
    );
    const readNewMail = projected.goals.find((g) => g.id === "read_new_mail")!;
    expect(readNewMail.state).toBe("paused");
    expect(readNewMail.nextAt).toBe(
      new Date(gmailBlockedUntilMs).toISOString(),
    );
    expect(
      projected.stuck.items.some(
        (s) =>
          s.kind === `provider:gmail:${memberCode}` &&
          s.subject === "Member Night · Gmail",
      ),
    ).toBe(true);

    // Expired daytime shop gate cleared to open; quiet hours reprojected against NIGHT_INSTANT.
    const shopGate = projected.sharedLimits.providerGates.find(
      (g) => g.gateKey === "shop",
    );
    expect(shopGate?.status).toBe("open");
    expect(projected.sharedLimits.quietHours.active).toBe(true);
    expect(projected.sharedLimits.quietHours.untilAt).toBe(
      new Date(QUIET_UNTIL_MS).toISOString(),
    );
  });

  it("shares one quiet-hours snapshot across accountLimit values, slices on read, and parses legacy snapshots safely", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NIGHT_INSTANT);
    const owner = new DatabaseFreshnessFake();
    setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));
    vi.spyOn(readCronGateModule, "readCronGate").mockResolvedValue(
      makeCronGateStatus(),
    );

    const req = makeRequest("night-limit");
    const uid = testUserId("night-limit");
    const actor = buildActorContext(uid, "web");
    const cachedAt = "2026-12-05T06:55:00.000Z";
    const emptyRunsByHour = Array.from({ length: 24 }, (_, i) => ({
      hourStart: new Date(
        NIGHT_INSTANT.getTime() - (23 - i) * 3_600_000,
      ).toISOString(),
      count: 0,
      quiet: false,
      partial: i === 23,
    }));
    const baseSources = {
      sources: [],
      globalEmailFunnel: {
        known: 0,
        related: 0,
        disregarded: 0,
        previewReady: 0,
        accepted: 0,
        linked: 0,
        failed: 0,
        bodyDropped: 0,
        previewSkipped: 0,
        pending: 0,
        unsettled: 0,
        approximateInboxNote: "",
      },
      mailImportQueue: {
        waitingClassification: 0,
        readyToImport: 0,
        researching: 0,
        activeRuns: 0,
        maxActiveRuns: 4,
        oldestReadyReceivedAt: null,
        newestReadyReceivedAt: null,
        lastHourCompletedRuns: 0,
        lastHourCompletedEmails: 0,
        lastHourAvgEmailsPerRun: null,
        lastHourMedianDurationSec: null,
      },
      mailByMember: [],
      shopTimeline: {
        connectedMembers: 0,
        activeRetryAt: null,
        totalUpstream429s: 0,
        totalLocalDeferrals: 0,
        recentWindows: [],
      },
      bankBalanceSheet: {
        declaredRows: 0,
        retainedMemberships: 0,
        uniqueOccurrences: 0,
        acceptedTransactions: 0,
        allocatedPurchases: 0,
        heldOrReviewCount: 0,
        unmatchedCount: 0,
      },
      orderRecoveryInbox: [],
      attachmentSearch: {
        totalImages: 0,
        photoVectorsReady: 0,
        photoVectorsPending: 0,
        photoVectorsBackingOff: 0,
        photoVectorsParked: 0,
        pdfTotal: 0,
        pdfMarkdownCached: 0,
        textVectorsReady: 0,
        textVectorsStale: 0,
        textVectorsMissing: 0,
      },
      providerGates: [],
    };
    const basePayload = {
      directMember: true,
      accountLimit: 10,
      historyEnabledAt: null,
      inputComputedAt: {
        sources: cachedAt,
        quality: null,
        pulse: null,
        mailSearches: null,
      },
      memberUserToShortcode: {},
      memberNameByCode: {},
      mailboxes: [],
      shopBackfills: [],
      scheduledJobRuns: [],
      sources: baseSources,
      quality: null,
      recipesMissingNutritionCount: null,
      activeParcelsCount: 0,
      paymentMatchStats: {
        totalPurchaseCharges: 15,
        matchedPurchaseCharges: 0,
        unmatchedPurchaseCharges: 15,
      },
      activeTotal: 0,
      activeItems: [],
      activeItemRunIds: {},
      activeMailImportKeys: [],
      slotHoldersById: {},
      recentEvents: [],
      browserFailedEvents: [],
      latestProductBrowserSuccessAt: null,
      stuckRunItems: [],
      stuckRunsTotal: 0,
      otherMemberStuckWork: false,
      chrome: {
        connectedBrowsers: 0,
        activeGrants: 0,
        lastSeenAt: null,
        unattendedEnabledMembers: 0,
      },
      openQuestions: { totalCount: 0, alertCount: 0, clusterCount: 0 },
      itemizationAccountRows: [],
      productAccountRows: [],
      mailAccountRows: [],
      runsByHour: emptyRunsByHour,
    };

    // 1. Legacy per-limit snapshot (without any new fields) under `:10` still
    // serves a night read requesting `BACKGROUND_ACCOUNT_LIMIT_MAX` safely.
    await owner.writeObservabilitySnapshot(
      `${overviewSnapshotKey(actor)}:10`,
      1,
      JSON.stringify(basePayload),
      cachedAt,
    );
    const legacyRead = unwrapOk(
      await observabilityHandlers.operations.backgroundOverview({
        data: { accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX },
        request: req,
      }),
    );
    expect(legacyRead.meta.nightMode).toBe(true);
    expect(legacyRead.data).not.toBeNull();
    expect(
      legacyRead.data!.goals.find((g) => g.id === "match_payments")?.progress,
    ).toMatchObject({ kind: "fraction", done: 0, total: 15 });

    // 2. Unified key stores full rows and slices cleanly per caller limit.
    const merchants = Array.from({ length: 15 }, (_, idx) => ({
      merchant: `Synthetic Merchant ${idx + 1}`,
      vendorShortcode: null,
      vendorName: null,
      memberShortcode: null,
      charges: 1,
      totalCents: (15 - idx) * 100,
    }));
    await owner.writeObservabilitySnapshot(
      overviewSnapshotKey(actor),
      1,
      JSON.stringify({
        ...basePayload,
        accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX,
        paymentMerchantRows: merchants,
        paymentMerchantsTotal: merchants.length,
      }),
      cachedAt,
    );

    const fullNight = unwrapOk(
      await observabilityHandlers.operations.backgroundOverview({
        data: { accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX },
        request: req,
      }),
    );
    const fullPayments = fullNight.data!.goals.find(
      (g) => g.id === "match_payments",
    )!;
    expect(fullPayments.sources[0]?.accounts).toHaveLength(15);
    expect(fullPayments.sources[0]?.accountsTotal).toBe(15);
    expect(fullPayments.sources[0]?.accountsTruncated).toBe(false);

    const defaultNight = unwrapOk(
      await observabilityHandlers.operations.backgroundOverview({
        data: {},
        request: req,
      }),
    );
    const defaultPayments = defaultNight.data!.goals.find(
      (g) => g.id === "match_payments",
    )!;
    expect(defaultPayments.sources[0]?.accounts).toHaveLength(10);
    expect(defaultPayments.sources[0]?.accountsTotal).toBe(15);
    expect(defaultPayments.sources[0]?.accountsTruncated).toBe(true);
  });

  it("uses live itemization/product totals over stale quality, preserves unknown on failed read, projects itemize row status, flags malformed mail coverage, and reports upkeep failure text once", () => {
    const emptyRunsByHour = Array.from({ length: 24 }, (_, i) => ({
      hourStart: new Date(
        NIGHT_INSTANT.getTime() - (23 - i) * 3_600_000,
      ).toISOString(),
      count: 0,
      quiet: false,
      partial: i === 23,
    }));
    const memberCode = "LPY-FX222";
    const baseSnapshot = {
      directMember: true,
      viewerPartyShortcode: memberCode,
      accountLimit: 10,
      historyEnabledAt: "2026-12-01T00:00:00.000Z",
      inputComputedAt: {
        sources: "2026-12-05T06:50:00.000Z",
        quality: "2026-12-05T06:45:00.000Z",
        pulse: "2026-12-05T06:52:00.000Z",
        mailSearches: "2026-12-05T06:51:00.000Z",
      },
      memberUserToShortcode: {},
      memberNameByCode: { [memberCode]: "Member Fix" },
      mailboxes: [
        {
          memberShortcode: memberCode,
          memberName: "Member Fix",
          mailboxOrdinal: 1,
          lastPolledAt: "2026-12-05T06:40:00.000Z",
          searchesCompleted: 0,
          searchesTotal: 0,
          coverageInvalid: true,
        },
      ],
      shopBackfills: [],
      scheduledJobRuns: [],
      sources: null,
      quality: {
        entityScorecard: [
          {
            entityType: "purchase" as const,
            label: "Purchase",
            totalRecords: 10,
            open: 5,
            satisfied: 5,
            excepted: 0,
            notApplicable: 0,
            unassessed: 2,
            completeRecords: 5,
            unavailableRecords: 0,
            completenessPct: 50,
            blockers: {
              researchGaps: 0,
              needsYou: 0,
              waitingEvidence: 0,
              diagnosticGaps: 0,
              terminalExempt: 0,
            },
            checkCounts: {
              // Stale cached scorecard says 5 open out of 10.
              purchase_itemization: { open: 5, applicable: 10 },
            },
          },
          {
            entityType: "product" as const,
            label: "Product",
            totalRecords: 20,
            open: 10,
            satisfied: 10,
            excepted: 0,
            notApplicable: 0,
            unassessed: 3,
            completeRecords: 10,
            unavailableRecords: 0,
            completenessPct: 50,
            blockers: {
              researchGaps: 4,
              needsYou: 0,
              waitingEvidence: 1,
              diagnosticGaps: 0,
              terminalExempt: 0,
            },
            checkCounts: {},
          },
        ],
      },
      recipesMissingNutritionCount: null,
      activeParcelsCount: null,
      paymentMatchStats: null,
      activeTotal: 2,
      activeItems: [
        {
          runId: "RUN-AC222" as const,
          purpose: "purchase_repair" as const,
          goalId: "itemize_purchases" as const,
          goalLabel: "Itemize purchases",
          subject: "Store Running",
          reason: "Repairing",
          startedAt: "2026-12-05T06:55:00.000Z",
          memberShortcode: memberCode as `LPY-${string}`,
          vendorAccountId: "VACCT-RN222" as const,
          vendorId: "VEN-RN222" as const,
          holdsCoordinatorSlot: true,
          stalled: false,
        },
        {
          runId: "RUN-ST222" as const,
          purpose: "purchase_repair" as const,
          goalId: "itemize_purchases" as const,
          goalLabel: "Itemize purchases",
          subject: "Store Stalled",
          reason: "Repairing",
          startedAt: "2026-12-05T06:00:00.000Z",
          memberShortcode: memberCode as `LPY-${string}`,
          vendorAccountId: "VACCT-ST222" as const,
          vendorId: "VEN-ST222" as const,
          holdsCoordinatorSlot: true,
          stalled: true,
        },
      ],
      activeItemRunIds: {
        "RUN-AC222": "50000000-0000-4000-8000-000000000011",
        "RUN-ST222": "50000000-0000-4000-8000-000000000012",
      },
      activeMailImportKeys: [],
      slotHoldersById: {},
      recentEvents: [],
      browserFailedEvents: [],
      latestProductBrowserSuccessAt: null,
      stuckRunItems: [],
      stuckRunsTotal: 0,
      otherMemberStuckWork: false,
      chrome: {
        connectedBrowsers: 1,
        activeGrants: 1,
        lastSeenAt: "2026-12-05T06:55:00.000Z",
        unattendedEnabledMembers: 1,
      },
      openQuestions: null,
      itemizationAccountRows: [
        {
          vendorAccountShortcode: "VACCT-RN222",
          vendorShortcode: "VEN-RN222",
          vendorName: "Store Running",
          memberShortcode: memberCode,
          memberName: "Member Fix",
          done: 3,
          total: 4,
          openCount: 1,
          countsShared: false,
          totalAccounts: 4,
          latestRepairFailed: true,
        },
        {
          vendorAccountShortcode: "VACCT-ST222",
          vendorShortcode: "VEN-ST222",
          vendorName: "Store Stalled",
          memberShortcode: memberCode,
          memberName: "Member Fix",
          done: 2,
          total: 3,
          openCount: 1,
          countsShared: false,
          totalAccounts: 4,
          latestRepairFailed: false,
        },
        {
          vendorAccountShortcode: "VACCT-FD222",
          vendorShortcode: "VEN-FD222",
          vendorName: "Store Failed",
          memberShortcode: memberCode,
          memberName: "Member Fix",
          done: 1,
          total: 2,
          openCount: 1,
          countsShared: false,
          totalAccounts: 4,
          latestRepairFailed: true,
        },
        {
          vendorAccountShortcode: "VACCT-WT222",
          vendorShortcode: "VEN-WT222",
          vendorName: "Store Waiting",
          memberShortcode: memberCode,
          memberName: "Member Fix",
          done: 0,
          total: 1,
          openCount: 1,
          countsShared: false,
          totalAccounts: 4,
          latestRepairFailed: false,
        },
      ],
      itemizationOverlap: { inSeveralRows: 0, extraRowCount: 0, inNoRow: 0 },
      itemizationTotals: { done: 8, total: 12, open: 4 },
      productAccountRows: [],
      productOverlap: { inSeveralRows: 0, extraRowCount: 0, inNoRow: 0 },
      productTotals: { done: 20, total: 20, open: 0 },
      mailAccountRows: [],
      runsByHour: emptyRunsByHour,
    };

    const gateWithUpkeepFailure = makeCronGateStatus({
      activeSlots: {},
      activeSlotHolders: {},
      jobs: [
        {
          jobKey: "daily-maintenance",
          lastSlot: "2026-12-04",
          lastStatus: "error",
          lastStartedAtMs: NIGHT_INSTANT.getTime() - 60_000,
          lastFinishedAtMs: NIGHT_INSTANT.getTime() - 30_000,
          lastError: "Synthetic upkeep failure message",
          updatedAtMs: NIGHT_INSTANT.getTime() - 30_000,
        },
      ],
      gates: [],
    });

    const projected = projectBackgroundOverview(
      backgroundOverviewSnapshotSchema.parse(baseSnapshot),
      gateWithUpkeepFailure,
      NIGHT_INSTANT,
    );

    // Fix 1: Live totals (8/12, 4 open) override stale quality scorecard (5/10, 5 open),
    // while scorecard-only unassessed detail is retained.
    const itemize = projected.goals.find((g) => g.id === "itemize_purchases")!;
    expect(itemize.progress).toMatchObject({
      kind: "fraction",
      done: 8,
      total: 12,
    });
    expect(itemize.progress.detail).toContain("4 still need items");
    expect(itemize.progress.detail).toContain("2 unassessed");
    expect(itemize.reason).toContain("4 of 12");
    expect(itemize.sources[0]?.progress).toMatchObject({
      kind: "fraction",
      done: 8,
      total: 12,
    });

    // Live product totals (20/20, 0 open) mark research_products done despite stale scorecard (10/20).
    const research = projected.goals.find((g) => g.id === "research_products")!;
    expect(research.progress).toMatchObject({
      kind: "fraction",
      done: 20,
      total: 20,
    });
    expect(research.state).toBe("done");
    expect(research.sources).toEqual([]);

    // Fix 3: Itemize row statuses project running -> Repairing, stalled -> paused/Stalled,
    // latestRepairFailed -> failed/Failed, else waiting.
    const itemizeById = new Map<
      string,
      (typeof itemize.sources)[0]["accounts"][number]
    >(itemize.sources[0]!.accounts.map((a) => [String(a.vendorAccountId), a]));
    expect(itemizeById.get("VACCT-RN222")).toMatchObject({
      state: "running",
      stateLabel: "Repairing",
    });
    expect(itemizeById.get("VACCT-ST222")).toMatchObject({
      state: "paused",
      stateLabel: "Stalled",
    });
    expect(itemizeById.get("VACCT-FD222")).toMatchObject({
      state: "failed",
      stateLabel: "Failed",
    });
    expect(itemizeById.get("VACCT-WT222")).toMatchObject({
      state: "waiting",
      stateLabel: "1 left",
    });

    // Fix 7: Malformed mailbox coverage shows find_old_order_email as unavailable (unknown), not zero.
    const oldMail = projected.goals.find(
      (g) => g.id === "find_old_order_email",
    )!;
    expect(oldMail.state).toBe("unknown");
    expect(oldMail.progress).toMatchObject({
      kind: "freshness",
      label: "Unavailable",
    });

    // Fix 9: System upkeep puts failure text once, in the goal blocker only.
    const upkeep = projected.goals.find((g) => g.id === "system_upkeep")!;
    expect(upkeep.state).toBe("failed");
    expect(upkeep.blocker?.summary).toContain(
      "Synthetic upkeep failure message",
    );
    expect(upkeep.reason).not.toContain("Synthetic upkeep failure message");
    expect(upkeep.sources.every((s) => s.blocker === null)).toBe(true);

    // Fix 1 (failed read -> unknown): explicit null live totals yield unknown even when quality scorecard exists.
    const failedLiveRead = projectBackgroundOverview(
      backgroundOverviewSnapshotSchema.parse({
        ...baseSnapshot,
        itemizationTotals: null,
        productTotals: null,
      }),
      gateWithUpkeepFailure,
      NIGHT_INSTANT,
    );
    expect(
      failedLiveRead.goals.find((g) => g.id === "itemize_purchases")?.state,
    ).toBe("unknown");
    expect(
      failedLiveRead.goals.find((g) => g.id === "research_products")?.state,
    ).toBe("unknown");

    // Consistency with saved counts: live running runs override 0-open saved counts
    // so no goal or source renders as "done"/"Caught up" while work is actively running.
    const liveRunOverSavedZero = projectBackgroundOverview(
      backgroundOverviewSnapshotSchema.parse({
        ...baseSnapshot,
        sources: {
          sources: [],
          globalEmailFunnel: {
            known: 10,
            related: 10,
            disregarded: 0,
            previewReady: 0,
            accepted: 10,
            linked: 10,
            failed: 0,
            bodyDropped: 0,
            previewSkipped: 0,
            pending: 0,
            unsettled: 0,
            approximateInboxNote: "",
          },
          mailImportQueue: {
            waitingClassification: 0,
            readyToImport: 0,
            researching: 0,
            activeRuns: 0,
            maxActiveRuns: 4,
            oldestReadyReceivedAt: null,
            newestReadyReceivedAt: null,
            lastHourCompletedRuns: 0,
            lastHourCompletedEmails: 0,
            lastHourAvgEmailsPerRun: null,
            lastHourMedianDurationSec: null,
          },
          mailByMember: [],
          shopTimeline: {
            connectedMembers: 0,
            activeRetryAt: null,
            totalUpstream429s: 0,
            totalLocalDeferrals: 0,
            recentWindows: [],
          },
          bankBalanceSheet: {
            declaredRows: 0,
            retainedMemberships: 0,
            uniqueOccurrences: 0,
            acceptedTransactions: 0,
            allocatedPurchases: 0,
            heldOrReviewCount: 0,
            unmatchedCount: 0,
          },
          orderRecoveryInbox: [],
          attachmentSearch: {
            totalImages: 0,
            photoVectorsReady: 0,
            photoVectorsPending: 0,
            photoVectorsBackingOff: 0,
            photoVectorsParked: 0,
            pdfTotal: 0,
            pdfMarkdownCached: 0,
            textVectorsReady: 0,
            textVectorsStale: 0,
            textVectorsMissing: 0,
          },
          providerGates: [],
        },
        itemizationTotals: { done: 10, total: 10, open: 0 },
        productTotals: { done: 20, total: 20, open: 0 },
        paymentMatchStats: {
          totalPurchaseCharges: 5,
          matchedPurchaseCharges: 5,
          unmatchedPurchaseCharges: 0,
        },
        activeTotal: 3,
        activeItems: [
          {
            runId: "RUN-RM222",
            purpose: "purchase_repair",
            goalId: "itemize_purchases",
            goalLabel: "Itemize purchases",
            subject: "Repairing synthetic account",
            reason: null,
            startedAt: "2026-12-05T06:59:00.000Z",
            memberShortcode: "LPY-2222",
            vendorAccountId: "VACCT-RN222",
            vendorId: "VEN-RN222",
            holdsCoordinatorSlot: true,
            stalled: false,
          },
          {
            runId: "RUN-RM333",
            purpose: "product_enrichment",
            goalId: "research_products",
            goalLabel: "Research products",
            subject: "Researching synthetic product",
            reason: null,
            startedAt: "2026-12-05T06:59:00.000Z",
            memberShortcode: "LPY-2222",
            vendorAccountId: null,
            vendorId: null,
            holdsCoordinatorSlot: true,
            stalled: false,
          },
          {
            runId: "RUN-RM444",
            purpose: "mail_import",
            goalId: "import_order_email",
            goalLabel: "Import order email",
            subject: "Importing synthetic mail",
            reason: null,
            startedAt: "2026-12-05T06:59:00.000Z",
            memberShortcode: "LPY-2222",
            vendorAccountId: null,
            vendorId: null,
            holdsCoordinatorSlot: true,
            stalled: false,
          },
        ],
        activeItemRunIds: {
          "RUN-RM222": "00000000-0000-4000-8000-000000000101",
          "RUN-RM333": "00000000-0000-4000-8000-000000000102",
          "RUN-RM444": "00000000-0000-4000-8000-000000000103",
        },
        browserFailedEvents: [
          {
            id: "browser:old-fail",
            kind: "browser_read_failed",
            at: "2026-12-05T06:40:00.000Z",
            goalId: "research_products",
            goalLabel: "Research products",
            subject: "Old failure",
            reason: null,
            outcome: "Timed out",
            status: "failed",
            error: "Timed out",
            durationMs: 1000,
            runId: "RUN-RM333",
            predecessorRunId: null,
            parentRunId: null,
            vendorAccountId: null,
            vendorId: null,
            memberShortcode: "LPY-2222",
            redirectOrigin: null,
          },
        ],
      }),
      gateWithUpkeepFailure,
      NIGHT_INSTANT,
    );
    const liveItemize = liveRunOverSavedZero.goals.find(
      (g) => g.id === "itemize_purchases",
    )!;
    expect(liveItemize.state).toBe("running");
    expect(liveItemize.reason).not.toContain(
      "All checked purchases are itemized",
    );
    expect(liveItemize.sources[0]?.state).toBe("running");

    const liveResearch = liveRunOverSavedZero.goals.find(
      (g) => g.id === "research_products",
    )!;
    expect(liveResearch.state).toBe("running");
    expect(liveResearch.stateLabel).toBe("Running");
    expect(liveResearch.reason).not.toContain("All products are complete");

    const liveImport = liveRunOverSavedZero.goals.find(
      (g) => g.id === "import_order_email",
    )!;
    expect(liveImport.state).toBe("running");
    expect(liveImport.reason).not.toContain("No saved order emails waiting");
  });

  it("serves backgroundOverview during quiet hours from the retained DO snapshot even with forceRefresh and never wakes Postgres", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NIGHT_INSTANT);
    const owner = new DatabaseFreshnessFake();
    setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));
    vi.spyOn(readCronGateModule, "readCronGate").mockResolvedValue(
      makeCronGateStatus(),
    );
    const userId = testUserId("bg-night-force");
    const actor = buildActorContext(userId, "web");
    const req = makeRequest("bg-night-force");
    const cachedAt = "2026-12-05T06:55:00.000Z";
    const emptyRunsByHour = Array.from({ length: 24 }, (_, idx) => ({
      hourStart: new Date(Date.UTC(2026, 11, 4, 8 + idx, 0, 0)).toISOString(),
      count: 0,
      quiet: false,
      partial: idx === 23,
    }));
    await owner.writeObservabilitySnapshot(
      overviewSnapshotKey(actor),
      1,
      JSON.stringify({
        directMember: true,
        accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX,
        historyEnabledAt: null,
        inputComputedAt: {
          sources: cachedAt,
          quality: cachedAt,
          pulse: cachedAt,
          mailSearches: cachedAt,
          mailAccounts: cachedAt,
          itemizationAccounts: cachedAt,
          productAccounts: cachedAt,
          paymentMatch: cachedAt,
          activeParcels: cachedAt,
        },
        memberUserToShortcode: {},
        memberNameByCode: {},
        mailboxes: [],
        shopBackfills: [],
        scheduledJobRuns: [],
        sources: null,
        quality: null,
        recipesMissingNutritionCount: null,
        activeParcelsCount: 0,
        paymentMatchStats: {
          totalPurchaseCharges: 4,
          matchedPurchaseCharges: 2,
          unmatchedPurchaseCharges: 2,
        },
        activeTotal: 0,
        activeItems: [],
        activeItemRunIds: {},
        activeMailImportKeys: [],
        slotHoldersById: {},
        recentEvents: [],
        browserFailedEvents: [],
        latestProductBrowserSuccessAt: null,
        stuckRunItems: [],
        stuckRunsTotal: 0,
        otherMemberStuckWork: false,
        chrome: {
          connectedBrowsers: 0,
          activeGrants: 0,
          lastSeenAt: null,
          unattendedEnabledMembers: 0,
        },
        openQuestions: { totalCount: 0, alertCount: 0, clusterCount: 0 },
        itemizationAccountRows: [],
        productAccountRows: [],
        mailAccountRows: [],
        runsByHour: emptyRunsByHour,
      }),
      cachedAt,
    );

    const forcedNight = unwrapOk(
      await observabilityHandlers.operations.backgroundOverview({
        data: {
          forceRefresh: true,
          accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX,
        },
        request: req,
      }),
    );
    expect(forcedNight.meta.nightMode).toBe(true);
    expect(forcedNight.meta.fromCache).toBe(true);
    expect(forcedNight.data).not.toBeNull();
    expect(forcedNight.data!.inputComputedAt.mailAccounts).toBe(cachedAt);
    const workNight = unwrapOk(
      await observabilityHandlers.operations.backgroundOverview({
        data: {
          forceRefresh: true,
          accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX,
          readOnly: true,
        },
        request: req,
      }),
    );
    expect(workNight).toEqual(forcedNight);
  });
});
