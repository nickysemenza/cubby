import { afterEach, expect, it, vi } from "vite-plus/test";

import type { Database } from "~/server/db/database";
import * as repositoryAccess from "~/server/db/repository-access.boundary";

import { listStandingRules } from "./standing-rules";

afterEach(() => {
  vi.restoreAllMocks();
});

it("omits a persisted rule with a valid but mismatched outcome domain", async () => {
  const timestamp = new Date("2026-01-01T00:00:00.000Z");
  const live = {
    shortcode: "RUL-T2356",
    label: "Synthetic stationery",
    domain: "purchase",
    status: "active",
    source: "member",
    priority: 100,
    match: { domain: "purchase", merchantPattern: "Stationery" },
    outcome: { domain: "purchase" },
    confidence: null,
    hitCount: 0,
    lastMatchedAt: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const corrupt = {
    ...live,
    shortcode: "RUL-T2357",
    outcome: { domain: "finance", kind: "purchase" },
  };
  const orderBy = vi.fn().mockResolvedValue([live, corrupt]);
  const query = {
    select: () => ({ from: () => ({ where: () => ({ orderBy }) }) }),
  };
  vi.spyOn(repositoryAccess, "repositoryQueries").mockReturnValue(
    query as unknown as ReturnType<typeof repositoryAccess.repositoryQueries>,
  );

  expect(
    (await listStandingRules({} as Database)).map((rule) => rule.shortcode),
  ).toEqual([live.shortcode]);
});
