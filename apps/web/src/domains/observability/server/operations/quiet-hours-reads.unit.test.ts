import { buildActorContext } from "@cubby/schemas/context";
import { testUserId } from "@cubby/schemas/testing";
import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { observabilityHandlers } from "~/domains/observability/server/operations/observability.server";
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

    const [sources, quality, jobs, work, status, diagnostics, pulse] =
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
});
