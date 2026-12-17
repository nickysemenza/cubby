import type { WebFetchAttemptInput } from "@cubby/schemas/web-fetch";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";

import type { WebFetchEgressDurableObject } from "./web-fetch-egress-durable-object";

const DAY_MS = 24 * 60 * 60_000;
const NOW = Date.parse("2026-03-04T12:00:00.000Z");

// Synthetic hosts and records only.
const attempt = (
  overrides: Partial<WebFetchAttemptInput> = {},
): WebFetchAttemptInput => ({
  caller: "tracking_page",
  entityType: "shipment",
  entityId: "00000000-0000-4000-8000-000000000001",
  runId: null,
  host: "track.example.test",
  requestedUrl: "https://track.example.test/p/…0001",
  finalUrl: null,
  redirects: [],
  tiers: [],
  outcome: "ok",
  httpStatus: 200,
  contentType: "text/html",
  durationMs: 120,
  browserMsUsed: null,
  title: null,
  contentPreview: "Synthetic preview",
  errorDetail: null,
  replayTarget: null,
  ...overrides,
});

const freshEgress = () =>
  env.WEB_FETCH_EGRESS.getByName(`test-${crypto.randomUUID()}`);

describe("web-fetch egress Durable Object", () => {
  it("caps automated Browser Run calls per day and lets a bypass through", async () => {
    await runInDurableObject(
      freshEgress(),
      (egress: WebFetchEgressDurableObject) => {
        for (let call = 0; call < 150; call += 1)
          expect(
            egress.checkAndReserveBrowserBudget({
              bypassBudget: false,
              now: NOW,
            }).allowed,
          ).toBe(true);
        const spent = egress.checkAndReserveBrowserBudget({
          bypassBudget: false,
          now: NOW,
        });
        expect(spent).toMatchObject({ allowed: false, calls: 150 });
        expect(
          egress.checkAndReserveBrowserBudget({ bypassBudget: true, now: NOW }),
        ).toMatchObject({ allowed: true, bypassed: true, calls: 151 });
        // The next UTC day starts a fresh budget.
        expect(
          egress.checkAndReserveBrowserBudget({
            bypassBudget: false,
            now: NOW + DAY_MS,
          }),
        ).toMatchObject({ allowed: true, calls: 1 });
      },
    );
  });

  it("stops automated calls once the day's browser time is spent", async () => {
    await runInDurableObject(
      freshEgress(),
      (egress: WebFetchEgressDurableObject) => {
        egress.recordAttempt(attempt({ browserMsUsed: 600_000 }), { now: NOW });
        expect(
          egress.checkAndReserveBrowserBudget({
            bypassBudget: false,
            now: NOW,
          }),
        ).toMatchObject({ allowed: false, browserMs: 600_000 });
      },
    );
  });

  it("groups retained fetches by UTC day and keeps budget usage independent of attempts", async () => {
    await runInDurableObject(
      freshEgress(),
      (egress: WebFetchEgressDurableObject) => {
        const midnight = Date.parse("2026-03-04T00:00:00.000Z");
        const yesterday = midnight - 1;
        egress.recordAttempt(
          attempt({ outcome: "error", httpStatus: 429, durationMs: 800 }),
          { now: yesterday },
        );
        egress.recordAttempt(attempt({ durationMs: 100 }), { now: yesterday });
        egress.checkAndReserveBrowserBudget({
          bypassBudget: false,
          now: yesterday,
        });
        egress.recordAttempt(attempt({ browserMsUsed: 240, durationMs: 30 }), {
          now: midnight,
        });
        egress.recordAttempt(
          attempt({ outcome: "timeout", httpStatus: null, durationMs: 250 }),
          { now: midnight },
        );

        expect(egress.getSummary(NOW)).toMatchObject({
          dailyOutcomes: [
            {
              day: "2026-03-03",
              byOutcome: [{ key: "ok", count: 1 }],
              rateLimitedCount: 1,
              durationMsP50: 100,
              durationMsP95: 800,
              durationMsP99: 800,
            },
            {
              day: "2026-03-04",
              byOutcome: [
                { key: "ok", count: 1 },
                { key: "timeout", count: 1 },
              ],
              rateLimitedCount: 0,
              durationMsP50: 30,
              durationMsP95: 250,
              durationMsP99: 250,
            },
          ],
          dailyBudget: [
            { day: "2026-03-03", calls: 1, browserMs: 0 },
            { day: "2026-03-04", calls: 0, browserMs: 240 },
          ],
        });
      },
    );
  });

  it("keeps the longest host cooldown and lets it lapse", async () => {
    await runInDurableObject(
      freshEgress(),
      (egress: WebFetchEgressDurableObject) => {
        const until = NOW + 15 * 60_000;
        egress.setHostCooldown({
          host: "Shop.Example.Test",
          untilMs: until,
          reason: "HTTP 429",
        });
        egress.setHostCooldown({
          host: "shop.example.test",
          untilMs: NOW + 60_000,
          reason: "HTTP 503",
        });
        expect(egress.getHostCooldown("shop.example.test", NOW)).toEqual({
          host: "shop.example.test",
          untilMs: until,
          reason: "HTTP 503",
        });
        expect(egress.getHostCooldown("shop.example.test", until + 1)).toBe(
          null,
        );
        expect(egress.getHostCooldown("other.example.test", NOW)).toBe(null);
      },
    );
  });

  it("prunes to a rolling 30 days and at most 5,000 attempts", async () => {
    await runInDurableObject(
      freshEgress(),
      (egress: WebFetchEgressDurableObject) => {
        const stale = egress.recordAttempt(attempt(), {
          now: NOW - 31 * DAY_MS,
        });
        expect(egress.getAttempt(stale.id)).not.toBeNull();
        const first = egress.recordAttempt(attempt({ outcome: "timeout" }), {
          now: NOW - 1,
        });
        // Older than 30 days: gone on the next write.
        expect(egress.getAttempt(stale.id)).toBeNull();
        for (let index = 0; index < 5_000; index += 1)
          egress.recordAttempt(
            attempt({ host: `h${index % 3}.example.test` }),
            {
              now: NOW + index,
            },
          );
        // The 5,001st newest falls off the row cap.
        expect(egress.getAttempt(first.id)).toBeNull();
        const summary = egress.getSummary(NOW);
        expect(summary.total).toBe(5_000);
        expect(summary.byOutcome).toEqual([{ key: "ok", count: 5_000 }]);
        const listed = egress.listAttempts({
          entityType: "shipment",
          entityId: "00000000-0000-4000-8000-000000000001",
          limit: 5,
        });
        expect(listed).toHaveLength(5);
        expect(listed[0]?.createdAt).toBe(new Date(NOW + 4_999).toISOString());
      },
    );
  });
});
