import { testUserId } from "@cubby/schemas/testing";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createDatabase } from "~/server/db/database-runtime";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import * as snapshotCache from "~/server/observability/snapshot-cache";
import { createTestRequestContext } from "~/server/testing/request-context";

import { observabilityHandlers } from "./observability.server";

const database = createDatabase(() => {
  throw new Error("Unit test must not resolve a real database connection");
});

function createRequest() {
  const ctx = requireActor(
    createTestRequestContext(database, {
      auth: { userId: testUserId("obs-swr-user") },
    }),
  );
  return {
    principal: systemPrincipal(ctx),
    headers: new Headers(),
    signal: new AbortController().signal,
  };
}

const emptyCachedMeta = {
  nightMode: false,
  quietHoursActive: false,
  quietHoursUntil: null,
  computedAt: null,
  fromCache: true,
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("observabilityHandlers SWR defaults", () => {
  it("enables preferSnapshot by default for sourcesOverview and qualityOverview when forceRefresh is not set", async () => {
    const spy = vi
      .spyOn(snapshotCache, "readWithNightSnapshot")
      .mockResolvedValue({ data: null, meta: emptyCachedMeta });

    const sources = await observabilityHandlers.operations.sourcesOverview({
      data: undefined,
      request: createRequest(),
    });
    const quality = await observabilityHandlers.operations.qualityOverview({
      data: undefined,
      request: createRequest(),
    });

    expect(sources).toEqual({
      ok: true,
      data: {
        data: null,
        meta: emptyCachedMeta,
        sourceStatuses: [],
      },
    });
    expect(quality.ok).toBe(true);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[0]?.[0]).toBe("sources");
    expect(spy.mock.calls[0]?.[3]).toBeUndefined();
    expect(spy.mock.calls[0]?.[4]).toBe(true);
    expect(spy.mock.calls[1]?.[0]).toBe("quality");
    expect(spy.mock.calls[1]?.[3]).toBeUndefined();
    expect(spy.mock.calls[1]?.[4]).toBe(true);
  });

  it("honors explicit preferSnapshot: false on qualityOverview while keeping forceRefresh overriding quiet hours", async () => {
    const spy = vi
      .spyOn(snapshotCache, "readWithNightSnapshot")
      .mockResolvedValue({ data: null, meta: emptyCachedMeta });

    const optOut = await observabilityHandlers.operations.qualityOverview({
      data: { preferSnapshot: false },
      request: createRequest(),
    });
    const forced = await observabilityHandlers.operations.qualityOverview({
      data: { preferSnapshot: false, forceRefresh: true },
      request: createRequest(),
    });

    expect(optOut.ok).toBe(true);
    expect(forced.ok).toBe(true);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[0]?.[3]).toBeUndefined();
    expect(spy.mock.calls[0]?.[4]).toBe(false);
    expect(spy.mock.calls[1]?.[3]).toBe(true);
    expect(spy.mock.calls[1]?.[4]).toBe(true);
  });
});
