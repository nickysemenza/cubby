import { sha256Hex } from "@cubby/schemas/values/sha256";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import * as requestScope from "~/server/db/request-scope";

import {
  archiveBlobKey,
  publishArchiveJsonOnce,
  readArchiveJsonBlob,
} from "./archive-offload";
import { createMemoryR2Bucket } from "./memory-r2-bucket";

const payloadSchema = z.object({
  text: z.string(),
  count: z.number().int(),
});

describe("archive-offload", () => {
  it("builds safe keys and rejects traversal segments", () => {
    expect(archiveBlobKey("agent-turns", ["run-1", "abc123"])).toBe(
      "agent-turns/run-1/abc123.json.gz",
    );
    expect(archiveBlobKey("db-offload/audit-log", ["abc"], ".json.gz")).toBe(
      "db-offload/audit-log/abc.json.gz",
    );
    expect(() => archiveBlobKey("../escape", ["a"])).toThrow(/prefix/i);
    expect(() => archiveBlobKey("agent-turns", ["../escape"])).toThrow(
      /segment/i,
    );
    expect(() => archiveBlobKey("agent-turns", ["a/b"])).toThrow(/segment/i);
    expect(() => archiveBlobKey("agent-turns", [])).toThrow(/at least one/i);
  });

  it("releases the invocation DB pool across R2 reads and writes and verifies expected SHA-256", async () => {
    const { bucket } = createMemoryR2Bucket();
    const releaseSpy = vi.spyOn(requestScope, "withInvocationDbReleased");
    const key = archiveBlobKey("test-prefix", ["item-1"]);
    const value = { text: "hello", count: 1 };
    const expectedSha256 = await sha256Hex(JSON.stringify(value));

    const pubRes = await publishArchiveJsonOnce(bucket, {
      key,
      schema: payloadSchema,
      value,
    });
    expect(pubRes).toEqual({ status: "published", value });

    const readRes = await readArchiveJsonBlob(bucket, {
      key,
      schema: payloadSchema,
      expectedSha256,
    });
    expect(readRes).toEqual(
      expect.objectContaining({
        status: "hit",
        value,
      }),
    );

    const badHashRes = await readArchiveJsonBlob(bucket, {
      key,
      schema: payloadSchema,
      expectedSha256: "0".repeat(64),
    });
    expect(badHashRes.status).toBe("corrupt");

    expect(releaseSpy).toHaveBeenCalledTimes(3);
    releaseSpy.mockRestore();
  });

  it("enforces first-writer-wins publication and atomic corrupt-etag replacement", async () => {
    const { bucket, store } = createMemoryR2Bucket();
    const key = archiveBlobKey("test-prefix", ["race-1"]);

    const first = await publishArchiveJsonOnce(bucket, {
      key,
      schema: payloadSchema,
      value: { text: "first", count: 1 },
    });
    expect(first).toEqual({
      status: "published",
      value: { text: "first", count: 1 },
    });

    // Second concurrent producer loses conditional put and receives the winning stored value.
    const second = await publishArchiveJsonOnce(bucket, {
      key,
      schema: payloadSchema,
      value: { text: "second", count: 2 },
    });
    expect(second).toEqual({
      status: "winner",
      value: { text: "first", count: 1 },
    });

    // Corrupt stored bytes -> read detects corrupt with etag, conditional replace repairs it.
    const existing = store.get(key)!;
    store.set(key, {
      ...existing,
      bytes: new Uint8Array(new TextEncoder().encode("{broken")),
    });
    const corruptRead = await readArchiveJsonBlob(bucket, {
      key,
      schema: payloadSchema,
    });
    expect(corruptRead.status).toBe("corrupt");
    if (corruptRead.status !== "corrupt") throw new Error("expected corrupt");

    const repaired = await publishArchiveJsonOnce(bucket, {
      key,
      schema: payloadSchema,
      value: { text: "repaired", count: 3 },
      replaceEtag: corruptRead.etag,
    });
    expect(repaired).toEqual({
      status: "published",
      value: { text: "repaired", count: 3 },
    });

    // Stale corrupt etag cannot overwrite the already-repaired entry.
    const staleRepair = await publishArchiveJsonOnce(bucket, {
      key,
      schema: payloadSchema,
      value: { text: "stale", count: 4 },
      replaceEtag: corruptRead.etag,
    });
    expect(staleRepair).toEqual({
      status: "winner",
      value: { text: "repaired", count: 3 },
    });
  });

  it("converges on the stored winner when R2 put throws (e.g. HTTP 429 per-key write limit)", async () => {
    const { bucket } = createMemoryR2Bucket();
    const key = archiveBlobKey("test-prefix", ["throttled-race"]);

    const winner = await publishArchiveJsonOnce(bucket, {
      key,
      schema: payloadSchema,
      value: { text: "winner-A", count: 1 },
    });
    expect(winner).toEqual({
      status: "published",
      value: { text: "winner-A", count: 1 },
    });

    const onWriteError = vi.fn();
    vi.spyOn(bucket, "put").mockRejectedValueOnce(
      new Error("429 Too Many Requests: concurrent write to same key"),
    );

    const throttled = await publishArchiveJsonOnce(bucket, {
      key,
      schema: payloadSchema,
      value: { text: "loser-B", count: 2 },
      onWriteError,
    });
    expect(throttled).toEqual({
      status: "winner",
      value: { text: "winner-A", count: 1 },
    });
    expect(onWriteError).not.toHaveBeenCalled();
  });
});
