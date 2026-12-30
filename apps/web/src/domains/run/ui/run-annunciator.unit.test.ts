import type { AgentConversationMessage } from "@cubby/schemas/agent-conversation";
import { shortcode } from "@cubby/schemas/identifiers";
import type { RunHealth } from "@cubby/schemas/run-health";
import { describe, expect, it } from "vite-plus/test";

import type { RunDetail } from "~/domains/run/run.contract";
import { syntheticEndedRunHealth } from "~/lib/test/run-health.fixtures";

import { buildAnnunciatorTiles, formatLiveTimer } from "./run-annunciator";

const NOW = Date.parse("2026-09-20T16:10:00.000Z");
const at = (seconds: number) => new Date(NOW + seconds * 1000).toISOString();

function makeRun(
  healthOverrides: Partial<RunHealth> = {},
  runOverrides: Partial<RunDetail> = {},
): RunDetail {
  return {
    publicId: shortcode("RUN-4K7M"),
    status: "running",
    purpose: "mail_import",
    trigger: "manual",
    startedAt: at(-300),
    endedAt: null,
    ordersSeen: 2,
    imported: 1,
    updated: 0,
    skipped: 0,
    failureCode: null,
    notes: null,
    retirementReason: null,
    parentRunId: null,
    cause: null,
    attempt: null,
    predecessorRunPublicId: null,
    successorRunPublicId: null,
    restartInputs: null,
    coordinatorModel: "synthetic-model",
    skillRevision: "purchase-import@test",
    runtimeRevision: "pi-durable@test",
    agentModelMs: 2_500,
    source: { kind: "fixture", vendorName: null },
    actor: { name: null, ledgerParty: null },
    vendorAccount: null,
    affectedPurchases: [],
    reportedWork: [],
    controllingMembers: [],
    health: {
      ...syntheticEndedRunHealth,
      verdict: "progressing",
      heartbeatAgeS: 10,
      lastProgressAgeS: 12,
      lease: { executor: "worker-a", deadline: at(60), expired: false },
      ...healthOverrides,
    },
    controlHistory: [],
    operations: [],
    preparedOrders: [],
    targets: [],
    dispatch: {
      eventId: "evt-1",
      state: "started",
      error: null,
      coordinatorStartedAt: at(-295),
    },
    progress: [],
    latestProgress: null,
    ...runOverrides,
  };
}

describe("buildAnnunciatorTiles", () => {
  it("keeps tiles quiet with no first-out on a nominal progressing run", () => {
    const result = buildAnnunciatorTiles({
      run: makeRun(),
      messages: [],
      now: NOW,
    });
    expect(result.staleHeartbeat).toBe(false);
    expect(result.tiles).toHaveLength(8);
    expect(result.tiles.filter((tile) => tile.firstOut)).toHaveLength(0);
    expect(result.tiles.find((t) => t.id === "state")?.severity).toBe("info");
    expect(result.tiles.find((t) => t.id === "heartbeat")?.severity).toBe(
      "quiet",
    );
  });

  it("distinguishes a timed step from a successful or retriable pass", () => {
    const result = buildAnnunciatorTiles({
      run: makeRun({
        debug: {
          passes: [
            {
              source: "step",
              key: "collect",
              label: "Collect",
              durationHistory: [{ at: at(-1), ms: 12 }],
              sampleCount: 1,
              lastDurationMs: 12,
              p50DurationMs: 12,
            },
          ],
        },
      }),
      messages: [],
      now: NOW,
    });
    expect(result.tiles.find((tile) => tile.id === "passes")).toMatchObject({
      label: "Steps",
      value: "1 timed",
      severity: "quiet",
    });
    expect(result.tiles.filter((tile) => tile.firstOut)).toEqual([]);
  });

  it("assigns ISA-18.2 first-out priority to a closed external gate over downstream lease/heartbeat faults", () => {
    const result = buildAnnunciatorTiles({
      run: makeRun({
        verdict: "stalled",
        heartbeatAgeS: 180,
        lease: { executor: "worker-a", deadline: at(-30), expired: true },
        externalGate: {
          gateKey: "shop:LPY-2345",
          provider: "shop",
          label: "Shop · Fixture",
          connected: true,
          status: "rate_limited",
          blockedUntil: at(45),
          streak: 2,
          upstream429Count: 2,
          localDeferralCount: 1,
          lastErrorDetail: "429",
          waitingRunCount: 1,
          updatedAt: at(-5),
        },
        debug: {
          passes: [
            {
              name: "sync",
              key: "k1",
              stage: "stuck",
              cursor: null,
              claimToken: null,
              claimDeadline: null,
              availableAt: at(45),
              waitCause: null,
              attempts: 3,
              maxAttempts: 3,
              durationHistory: [],
              lastError: "429",
            },
          ],
        },
      }),
      messages: [],
      now: NOW,
    });

    expect(result.tiles.filter((t) => t.firstOut).map((t) => t.id)).toEqual([
      "gate",
    ]);
    expect(result.tiles.find((t) => t.id === "gate")?.severity).toBe("fault");
  });

  it("cascades first-out priority: passes > lease > heartbeat", () => {
    const stuckPasses = buildAnnunciatorTiles({
      run: makeRun({
        heartbeatAgeS: 140,
        lease: { executor: "worker-a", deadline: at(-20), expired: true },
        debug: {
          passes: [
            {
              name: "extract",
              key: "k1",
              stage: "stuck",
              cursor: null,
              claimToken: null,
              claimDeadline: null,
              availableAt: at(30),
              waitCause: null,
              attempts: 4,
              maxAttempts: 4,
              durationHistory: [],
              lastError: "Timeout",
            },
          ],
        },
      }),
      messages: [],
      now: NOW,
    });
    expect(
      stuckPasses.tiles.filter((t) => t.firstOut).map((t) => t.id),
    ).toEqual(["passes"]);

    const expiredLease = buildAnnunciatorTiles({
      run: makeRun({
        heartbeatAgeS: 140,
        lease: { executor: "worker-a", deadline: at(-20), expired: true },
      }),
      messages: [],
      now: NOW,
    });
    expect(
      expiredLease.tiles.filter((t) => t.firstOut).map((t) => t.id),
    ).toEqual(["lease"]);

    const staleBeat = buildAnnunciatorTiles({
      run: makeRun({
        heartbeatAgeS: 120,
      }),
      messages: [],
      now: NOW,
    });
    expect(staleBeat.tiles.filter((t) => t.firstOut).map((t) => t.id)).toEqual([
      "heartbeat",
    ]);
    expect(staleBeat.staleHeartbeat).toBe(true);
  });

  it("computes context fill percentage and cache hit ratio from assistant turn metadata", () => {
    const messages: AgentConversationMessage[] = [
      {
        id: "m1",
        role: "assistant",
        purpose: "coordinator",
        display: "16:05",
        createdAt: at(-60),
        parts: [{ type: "text", text: "Checked order." }],
        metadata: {
          contextWindow: 200_000,
          usage: {
            inputTokens: 20_000,
            outputTokens: 500,
            cacheReadTokens: 80_000,
            cacheWriteTokens: 0,
          },
        },
      },
      {
        id: "m2",
        role: "assistant",
        purpose: "coordinator",
        display: "16:06",
        createdAt: at(-30),
        parts: [{ type: "text", text: "Updated purchase." }],
        metadata: {
          contextWindow: 200_000,
          usage: {
            inputTokens: 10_000,
            outputTokens: 400,
            cacheReadTokens: 170_000,
            cacheWriteTokens: 0,
          },
        },
      },
    ];

    const result = buildAnnunciatorTiles({
      run: makeRun(),
      messages,
      now: NOW,
    });
    const contextTile = result.tiles.find((t) => t.id === "context");
    expect(contextTile?.value).toBe("90%");
    expect(contextTile?.ratio).toBe(0.9);
    expect(contextTile?.severity).toBe("warning");
    expect(result.tiles.find((t) => t.id === "cost")?.detail).toBe(
      "89% cached",
    );
  });

  it("formats live thinking timers as M:SS", () => {
    expect(formatLiveTimer(0)).toBe("0:00");
    expect(formatLiveTimer(4_800)).toBe("0:04");
    expect(formatLiveTimer(125_000)).toBe("2:05");
  });
});
