import { describe, expect, it, vi } from "vite-plus/test";

import {
  PartialUpcBatchLookupError,
  UpcBatchDeferredError,
} from "~/domains/product/server/repo/upc-lookup-cache";
import type { Database } from "~/server/db";

import { UpcLookupService } from "./upc-lookup";

const found = {
  status: "found" as const,
  data: {
    name: "Synthetic item",
    manufacturer: null,
    brand: null,
    category: null,
    description: null,
    priceDollars: null,
    imageUrl: null,
    source: "upcitemdb" as const,
    sourceData: "{}",
  },
};

describe("UpcLookupService.lookupBatch", () => {
  it("reports deterministic deferral with completed results after the pass budget", async () => {
    const upstream = vi.fn(async () => found);
    const service = new UpcLookupService(
      {} as Database,
      upstream,
      async () => [],
    );

    const failure = service.lookupBatch(
      Array.from({ length: 26 }, (_, index) => `upc-${index}`),
    );
    await expect(failure).rejects.toBeInstanceOf(UpcBatchDeferredError);
    expect(upstream).toHaveBeenCalledTimes(25);
    await expect(failure).rejects.toMatchObject({
      completedUpcs: expect.arrayContaining(["upc-0", "upc-24"]),
      failedUpcs: ["upc-25"],
    });
    const deferred = (await failure.catch(
      (error) => error,
    )) as UpcBatchDeferredError;
    expect(deferred.completedUpcs).toHaveLength(25);
    expect(deferred.results).toHaveProperty("size", 25);
  });

  it("defers the remainder and keeps completed results on a provider rate limit", async () => {
    const rateLimit = Object.assign(
      new Error('UPCitemdb request failed (HTTP 429): {"code":"TOO_FAST"}'),
      { status: 429 },
    );
    const upstream = vi
      .fn()
      .mockResolvedValueOnce(found)
      .mockResolvedValueOnce({ status: "not_found" as const })
      .mockResolvedValueOnce({ status: "error" as const, error: rateLimit });
    const service = new UpcLookupService(
      {} as Database,
      upstream,
      async () => [],
    );

    const failure = service.lookupBatch(["upc-1", "upc-2", "upc-3", "upc-4"]);
    await expect(failure).rejects.toBeInstanceOf(UpcBatchDeferredError);
    await expect(failure).rejects.toMatchObject({
      cause: rateLimit,
      completedUpcs: ["upc-1", "upc-2"],
      failedUpcs: ["upc-3", "upc-4"],
    });
    expect(upstream).toHaveBeenCalledTimes(3);
  });

  it("keeps provider failures distinct from deterministic deferral", async () => {
    const upstream = vi
      .fn()
      .mockResolvedValueOnce(found)
      .mockResolvedValueOnce({
        status: "error" as const,
        error: new Error("synthetic provider outage"),
      });
    const service = new UpcLookupService(
      {} as Database,
      upstream,
      async () => [],
    );

    const failure = service.lookupBatch(["upc-1", "upc-2", "upc-3"]);
    await expect(failure).rejects.toBeInstanceOf(PartialUpcBatchLookupError);
    await expect(failure).rejects.toMatchObject({
      message: "synthetic provider outage",
      failedUpcs: ["upc-2", "upc-3"],
    });
  });
});

describe("UpcLookupService.lookup", () => {
  it("honors manual source exemption for aged checked misses without calling upstream", async () => {
    const upstream = vi.fn(async () => found);
    const oldManualMiss = {
      upc: "012345678905",
      name: null,
      manufacturer: null,
      brand: null,
      category: null,
      description: null,
      priceDollars: null,
      imageUrl: null,
      source: "manual",
      status: "ready",
      fetchedAt: new Date("2020-01-01T00:00:00.000Z"),
    };
    const service = new UpcLookupService({} as Database, upstream, async () => [
      oldManualMiss,
    ]);

    await expect(service.lookup("012345678905")).resolves.toBeNull();
    expect(upstream).not.toHaveBeenCalled();
  });
});
