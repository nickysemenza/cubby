import { describe, expect, it } from "vite-plus/test";

import { WorkDeferredError } from "~/server/errors/work-errors";

import { evaluateLadderStepError, runSequentialLadder } from "./funded-ladder";
import { GatewayProviderStopError } from "./gateway-egress-client";

const fundingWaitAt = (ms: number, label: string) =>
  new WorkDeferredError(label, new Date(ms), "ai_funding_window");

describe("funded-ladder", () => {
  it("advances only on classified funding waits and keeps the earliest retry deadline", async () => {
    const earlier = fundingWaitAt(1_000, "earlier");
    const later = fundingWaitAt(5_000, "later");
    await expect(
      runSequentialLadder({
        rungs: ["first", "second"] as const,
        run: async (rung) => {
          throw rung === "first" ? later : earlier;
        },
      }),
    ).rejects.toBe(earlier);
  });

  it("preserves the primary funding wait when a fallback rung hits a configuration stop", async () => {
    const primaryWait = fundingWaitAt(2_000, "primary-exhausted");
    await expect(
      runSequentialLadder({
        rungs: ["first", "second"] as const,
        run: async (rung) => {
          if (rung === "first") throw primaryWait;
          throw new GatewayProviderStopError("configuration", 400, "No BYOK");
        },
      }),
    ).rejects.toBe(primaryWait);
  });

  it("stops immediately on non-funding errors and primary configuration stops", () => {
    const primaryConfig = new GatewayProviderStopError(
      "configuration",
      400,
      "No BYOK",
    );
    expect(
      evaluateLadderStepError({ error: primaryConfig, hasNextRung: true }),
    ).toEqual({ kind: "stop", error: primaryConfig });

    const networkError = new Error("Upstream 503");
    expect(
      evaluateLadderStepError({
        error: networkError,
        hasNextRung: true,
        priorWait: fundingWaitAt(1_000, "prior"),
      }),
    ).toEqual({ kind: "stop", error: networkError });
  });
});
