import { describe, expect, it, vi } from "vite-plus/test";

import { runHealthPollInterval } from "./run-polling";

describe("runHealthPollInterval", () => {
  it("polls fast while progressing, slowly while parked and stops once ended", () => {
    expect(runHealthPollInterval({ verdict: "progressing" })).toBe(3_000);
    for (const verdict of ["waiting", "held", "stalled", "needs_you"] as const)
      expect(runHealthPollInterval({ verdict })).toBe(30_000);
    expect(runHealthPollInterval({ verdict: "ended" })).toBe(false);
    expect(runHealthPollInterval(undefined)).toBe(30_000);
  });

  it("reads again when a Shop retry is due, within the fast and slow bounds", () => {
    const now = Date.parse("2026-11-01T12:00:00Z");
    vi.spyOn(Date, "now").mockReturnValue(now);
    const waiting = (seconds: number) =>
      runHealthPollInterval({
        verdict: "waiting",
        waitingOn: {
          cause: "shop_rate_limited",
          until: new Date(now + seconds * 1_000).toISOString(),
          detail: "Waiting for Shop",
        },
      });
    expect(waiting(12)).toBe(12_000);
    expect(waiting(1)).toBe(3_000);
    expect(waiting(600)).toBe(30_000);
    vi.restoreAllMocks();
  });
});
