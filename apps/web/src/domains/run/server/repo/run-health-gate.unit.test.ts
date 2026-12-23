import {
  AGENT_AUTHORIZATION_REQUIRED,
  AGENT_AUTHORIZATION_WAIT,
} from "@cubby/schemas/import-run-agent";
import { describe, expect, it } from "vite-plus/test";

import { buildRunHealth } from "./run-health";

describe("buildRunHealth externalGate enrichment", () => {
  it("fills waitingOn.until and flips verdict from held to waiting when an external gate carries blockedUntil", () => {
    const now = new Date("2026-01-15T20:00:00.000Z");
    const blockedUntil = "2026-01-15T23:59:00.000Z";

    const health = buildRunHealth(
      {
        passes: [
          {
            name: "run.execute",
            key: "run-1",
            stage: "waiting",
            cursor: null,
            claimToken: null,
            claimDeadline: null,
            availableAt: null,
            waitCause: "rate_limited",
            attempts: 1,
            maxAttempts: 5,
            durationHistory: [],
            lastError: null,
          },
        ],
        waitingOn: {
          cause: "rate_limited",
          until: null,
          detail: "run.execute",
        },
        stallReason: null,
      },
      {
        now,
        status: "running",
        failureCode: null,
        heartbeat: now,
        endedAt: null,
        progress: [],
        lastTool: undefined,
        cost: { micros: 0, tokensIn: 0, tokensOut: 0, byTier: {} },
        lastWatchdogNudgeAt: null,
        externalGate: {
          gateKey: "shop:MEM-0001",
          provider: "shop",
          label: "Shop · Synthetic",
          connected: true,
          status: "rate_limited",
          blockedUntil,
          streak: 4,
          upstream429Count: 4,
          localDeferralCount: 2,
          lastErrorDetail:
            "Shop account rate-limited search_orders (HTTP 429).",
          waitingRunCount: 1,
          updatedAt: now.toISOString(),
        },
      },
    );

    expect(health.verdict).toBe("waiting");
    expect(health.waitingOn).toEqual({
      cause: "rate_limited",
      until: blockedUntil,
      detail: "Shop account rate-limited search_orders (HTTP 429).",
    });
    expect(health.nextWakeAt).toBe(blockedUntil);
    expect(health.externalGate?.gateKey).toBe("shop:MEM-0001");
  });

  // Failure mode: a paused import borrowed its mailbox's rate limit and
  // promised a wake that only the member's permission can bring.
  it("keeps a Run paused for the agent permission waiting on the member", () => {
    const now = new Date("2026-01-15T20:00:00.000Z");
    const paused = (failureCode: string | null) =>
      buildRunHealth(
        { passes: [], waitingOn: null, stallReason: null },
        {
          now,
          status: "paused_auth",
          failureCode,
          heartbeat: null,
          endedAt: null,
          progress: [],
          lastTool: undefined,
          cost: { micros: 0, tokensIn: 0, tokensOut: 0, byTier: {} },
          lastWatchdogNudgeAt: null,
          externalGate: {
            gateKey: "gmail:MEM-0001",
            provider: "gmail",
            label: "Gmail · Synthetic",
            connected: true,
            status: "rate_limited",
            blockedUntil: "2026-01-15T23:59:00.000Z",
            streak: 1,
            upstream429Count: 1,
            localDeferralCount: 0,
            lastErrorDetail: "Synthetic mailbox limit",
            waitingRunCount: 0,
            updatedAt: now.toISOString(),
          },
        },
      );
    expect(paused(AGENT_AUTHORIZATION_REQUIRED)).toMatchObject({
      verdict: "held",
      waitingOn: {
        cause: "authorization",
        until: null,
        detail: AGENT_AUTHORIZATION_WAIT,
      },
      nextWakeAt: null,
    });
    expect(paused("gmail_reconnect_required").waitingOn).toBeNull();
  });
});
