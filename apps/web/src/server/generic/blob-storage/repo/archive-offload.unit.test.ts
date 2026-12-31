import type { R2ObjectBody } from "@cloudflare/workers-types";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import * as requestScope from "~/server/db/request-scope";

import {
  ARCHIVE_POINTER_KEY,
  archiveBlobKey,
  archiveBlobPointerSchema,
  deleteArchiveKeys,
  hydrateArchivedJsonFields,
  makeArchivedFieldPointer,
  parseArchivedFieldPointer,
  publishArchiveJsonOnce,
  putAndVerifyArchiveJsonBlob,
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

describe("putAndVerifyArchiveJsonBlob + hydrateArchivedJsonFields", () => {
  const fieldSchema = z.strictObject({
    from: z.string().optional(),
    to: z.string(),
  });
  type FieldChange = z.infer<typeof fieldSchema>;
  const makeFallback = (pointer: {
    key: string;
    bytes: number;
  }): FieldChange => ({ to: `archived:${pointer.key}:${pointer.bytes}` });

  it("canonicalizes, gzips, verifies the read-back, and releases the invocation DB pool", async () => {
    const { bucket, store } = createMemoryR2Bucket();
    const releaseSpy = vi.spyOn(requestScope, "withInvocationDbReleased");
    const key = archiveBlobKey("audit-log-blobs", ["entity", "row", "aliases"]);
    const value = { from: ["b", "a"], to: ["c", "b", "a"] };

    const { pointer, existedBefore } = await putAndVerifyArchiveJsonBlob(
      bucket,
      { key, value },
    );
    expect(existedBefore).toBe(false);
    expect(pointer.key).toBe(key);
    expect(pointer.version).toBe(1);
    expect(pointer.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(pointer.bytes).toBeGreaterThan(0);

    // Canonicalization uses sorted keys over z.json() so the stored payload is
    // the canonical UTF-8 bytes whose length and SHA-256 match the pointer.
    const stored = store.get(key)!;
    expect(stored.httpMetadata).toEqual({
      contentType: "application/json",
      contentEncoding: "gzip",
    });
    expect(stored.customMetadata).toEqual({
      sha256: pointer.sha256,
      uncompressedBytes: String(pointer.bytes),
    });

    // Re-putting the same key reports existedBefore=true.
    const second = await putAndVerifyArchiveJsonBlob(bucket, { key, value });
    expect(second.existedBefore).toBe(true);

    expect(releaseSpy).toHaveBeenCalled();
    releaseSpy.mockRestore();
  });

  it("deduplicates unique pointer keys across a batch and makes zero R2 calls when no pointers are present", async () => {
    const { bucket } = createMemoryR2Bucket();
    const keyA = archiveBlobKey("audit-log-blobs", ["entity", "row-1", "f"]);
    const keyB = archiveBlobKey("audit-log-blobs", ["entity", "row-2", "f"]);

    const put1 = await putAndVerifyArchiveJsonBlob(bucket, {
      key: keyA,
      value: { from: "a", to: "b" },
    });
    const put2 = await putAndVerifyArchiveJsonBlob(bucket, {
      key: keyB,
      value: { from: "x", to: "y" },
    });

    const getSpy = vi.spyOn(bucket, "get");

    // Records without pointers skip R2 entirely.
    const passthrough = await hydrateArchivedJsonFields(
      [{ note: "plain" }, { other: 1 }],
      { bucket, fallback: makeFallback },
    );
    expect(passthrough).toEqual([{ note: "plain" }, { other: 1 }]);
    expect(getSpy).not.toHaveBeenCalled();

    const records = [
      {
        aliases: makeArchivedFieldPointer(put1.pointer),
        status: { from: "a", to: "b" },
      },
      {
        aliases: makeArchivedFieldPointer(put1.pointer),
        identityProof: makeArchivedFieldPointer(put2.pointer),
      },
      {
        status: { from: null, to: "ok" },
      },
    ];

    const hydrated = await hydrateArchivedJsonFields(records, {
      bucket,
      parseValue: (raw) => fieldSchema.parse(raw),
      fallback: makeFallback,
    });

    // One get per unique pointer key, not per record.
    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(hydrated[0]!.aliases).toEqual({ from: "a", to: "b" });
    expect(hydrated[1]!.aliases).toEqual({ from: "a", to: "b" });
    expect(hydrated[1]!.identityProof).toEqual({ from: "x", to: "y" });
    expect(hydrated[0]!.status).toEqual({ from: "a", to: "b" });
    expect(hydrated[2]).toEqual({ status: { from: null, to: "ok" } });

    getSpy.mockRestore();
  });

  it("falls back on missing, tampered, or domain-invalid stored blobs and when the bucket is unbound", async () => {
    const { bucket, store } = createMemoryR2Bucket();
    const presentKey = archiveBlobKey("audit-log-blobs", ["e", "r1", "f"]);
    const missingKey = archiveBlobKey("audit-log-blobs", ["e", "r2", "f"]);
    const tamperedKey = archiveBlobKey("audit-log-blobs", ["e", "r3", "f"]);
    const invalidKey = archiveBlobKey("audit-log-blobs", ["e", "r4", "f"]);

    const present = await putAndVerifyArchiveJsonBlob(bucket, {
      key: presentKey,
      value: { from: "p", to: "q" },
    });
    const tampered = await putAndVerifyArchiveJsonBlob(bucket, {
      key: tamperedKey,
      value: { from: "p", to: "q" },
    });
    const invalid = await putAndVerifyArchiveJsonBlob(bucket, {
      key: invalidKey,
      value: { not: "a-field-change" },
    });

    // Missing pointer: never put to R2, so `get` returns null.
    const missingPointer = {
      version: 1 as const,
      key: missingKey,
      sha256: "0".repeat(64),
      bytes: 123,
    };

    // Tamper the stored bytes so the SHA-256 and byte length checks both fail.
    const tamperedEntry = store.get(tamperedKey)!;
    tamperedEntry.bytes = new Uint8Array(
      new TextEncoder().encode('{"tampered":true}'),
    );

    const records = [
      { f: makeArchivedFieldPointer(present.pointer) },
      { f: makeArchivedFieldPointer(missingPointer) },
      { f: makeArchivedFieldPointer(tampered.pointer) },
      { f: makeArchivedFieldPointer(invalid.pointer) },
    ];

    const hydrated = await hydrateArchivedJsonFields(records, {
      bucket,
      parseValue: (raw) => fieldSchema.parse(raw),
      fallback: makeFallback,
    });

    expect(hydrated[0]!.f).toEqual({ from: "p", to: "q" });
    expect(hydrated[1]!.f).toEqual(makeFallback(missingPointer));
    expect(hydrated[2]!.f).toEqual(makeFallback(tampered.pointer));
    expect(hydrated[3]!.f).toEqual(makeFallback(invalid.pointer));

    // Unbound bucket: every pointer falls back without any R2 call.
    const fallbackOnly = await hydrateArchivedJsonFields(records, {
      bucket: null,
      parseValue: (raw) => fieldSchema.parse(raw),
      fallback: makeFallback,
    });
    expect(fallbackOnly[0]!.f).toEqual(makeFallback(present.pointer));
    expect(fallbackOnly[1]!.f).toEqual(makeFallback(missingPointer));
  });

  it("P2 #3: deletes a failed-attempt key from R2 when read-back verification fails with cleanupOnFailure", async () => {
    const { bucket, store } = createMemoryR2Bucket();
    const key = archiveBlobKey("audit-log-blobs", [
      "entity-x",
      "row-x",
      "aliases",
      "attempt-1",
    ]);

    const corruptedBody = (): R2ObjectBody => {
      const corruptedBytes = new TextEncoder().encode("corrupted-not-gzip");
      return fromPartial<R2ObjectBody>({
        key,
        size: corruptedBytes.byteLength,
        etag: "corrupt",
        arrayBuffer: async () => corruptedBytes.buffer,
      });
    };
    const getSpy = vi
      .spyOn(bucket, "get")
      .mockImplementation(async () => corruptedBody());
    const headSpy = vi.spyOn(bucket, "head");

    await expect(
      putAndVerifyArchiveJsonBlob(bucket, {
        key,
        value: { from: "a", to: "b" },
        onlyIf: { etagDoesNotMatch: "*" },
        cleanupOnFailure: true,
      }),
    ).rejects.toThrow(/verification/i);

    // Skips redundant `head` when `onlyIf: { etagDoesNotMatch: "*" }` is set.
    expect(headSpy).not.toHaveBeenCalled();
    // Orphan dropped from R2 before rethrow.
    expect(store.has(key)).toBe(false);

    getSpy.mockRestore();
    headSpy.mockRestore();
  });

  it("batch-deletes unreferenced keys via deleteArchiveKeys", async () => {
    const { bucket, store } = createMemoryR2Bucket();
    const k1 = archiveBlobKey("audit-log-blobs", ["e1", "r1", "aliases", "a1"]);
    const k2 = archiveBlobKey("audit-log-blobs", ["e1", "r1", "aliases", "a2"]);
    await putAndVerifyArchiveJsonBlob(bucket, {
      key: k1,
      value: { to: 1 },
      onlyIf: { etagDoesNotMatch: "*" },
    });
    await putAndVerifyArchiveJsonBlob(bucket, {
      key: k2,
      value: { to: 2 },
      onlyIf: { etagDoesNotMatch: "*" },
    });
    const deleteSpy = vi.spyOn(bucket, "delete");
    await deleteArchiveKeys(bucket, [k1, k2]);
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(store.size).toBe(0);
    deleteSpy.mockRestore();
  });

  it("P2 #3: preserves a pre-existing object on verification failure (only drops fresh orphans)", async () => {
    const { bucket, store } = createMemoryR2Bucket();
    const key = archiveBlobKey("audit-log-blobs", [
      "entity-x",
      "row-x",
      "aliases",
    ]);

    // Pre-seed with a valid object under this key.
    const first = await putAndVerifyArchiveJsonBlob(bucket, {
      key,
      value: { from: "a", to: "b" },
    });
    expect(first.pointer).toBeDefined();
    expect(store.has(key)).toBe(true);

    const corruptedBody = (): R2ObjectBody => {
      const corruptedBytes = new TextEncoder().encode("not-gzip");
      return fromPartial<R2ObjectBody>({
        key,
        size: corruptedBytes.byteLength,
        etag: "corrupt",
        arrayBuffer: async () => corruptedBytes.buffer,
      });
    };
    const getSpy = vi
      .spyOn(bucket, "get")
      .mockImplementation(async () => corruptedBody());

    // Second put without `onlyIf` succeeds but verification fails. Cleanup must
    // NOT delete the pre-existing object (existedBefore=true).
    await expect(
      putAndVerifyArchiveJsonBlob(bucket, {
        key,
        value: { from: "c", to: "d" },
        cleanupOnFailure: true,
      }),
    ).rejects.toThrow(/verification/i);
    expect(store.has(key)).toBe(true);

    getSpy.mockRestore();
  });

  it("P2 #4: verifies each pointer independently when two pointers share a key, calling R2 get only once", async () => {
    const { bucket } = createMemoryR2Bucket();
    const key = archiveBlobKey("audit-log-blobs", [
      "entity-y",
      "row-y",
      "aliases",
    ]);
    const { pointer } = await putAndVerifyArchiveJsonBlob(bucket, {
      key,
      value: { from: "a", to: "b" },
    });
    const mismatchedPointer = { ...pointer, sha256: "0".repeat(64) };

    const getSpy = vi.spyOn(bucket, "get");

    const hydrated = await hydrateArchivedJsonFields(
      [
        { f: makeArchivedFieldPointer(pointer) },
        { f: makeArchivedFieldPointer(mismatchedPointer) },
      ],
      {
        bucket,
        parseValue: (raw) => fieldSchema.parse(raw),
        fallback: makeFallback,
      },
    );

    // Deduplicated raw fetch: one get for the shared key.
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(hydrated[0]!.f).toEqual({ from: "a", to: "b" });
    expect(hydrated[1]!.f).toEqual(makeFallback(mismatchedPointer));

    getSpy.mockRestore();
  });

  it("P2 #4: verifies each pointer independently when a shared-key pointer has a mismatched bytes length", async () => {
    const { bucket } = createMemoryR2Bucket();
    const key = archiveBlobKey("audit-log-blobs", [
      "entity-z",
      "row-z",
      "aliases",
    ]);
    const { pointer } = await putAndVerifyArchiveJsonBlob(bucket, {
      key,
      value: { from: "a", to: "b" },
    });
    const wrongBytesPointer = { ...pointer, bytes: pointer.bytes + 1 };

    const hydrated = await hydrateArchivedJsonFields(
      [
        { f: makeArchivedFieldPointer(pointer) },
        { f: makeArchivedFieldPointer(wrongBytesPointer) },
      ],
      {
        bucket,
        parseValue: (raw) => fieldSchema.parse(raw),
        fallback: makeFallback,
      },
    );
    expect(hydrated[0]!.f).toEqual({ from: "a", to: "b" });
    expect(hydrated[1]!.f).toEqual(makeFallback(wrongBytesPointer));
  });

  it("P2 #4: hydrates an offloaded JSON null back as null (no `??` fallback clobber)", async () => {
    const { bucket } = createMemoryR2Bucket();
    const key = archiveBlobKey("audit-log-blobs", ["entity-n", "row-n", "f"]);
    const { pointer } = await putAndVerifyArchiveJsonBlob(bucket, {
      key,
      value: null,
    });

    const hydrated = await hydrateArchivedJsonFields<
      Record<string, unknown>,
      unknown
    >([{ f: makeArchivedFieldPointer(pointer) }], {
      bucket,
      parseValue: (raw) => raw,
      fallback: makeFallback,
    });

    expect(hydrated[0]!.f).toBeNull();
  });

  it("round-trips archive pointers through makeArchivedFieldPointer and parseArchivedFieldPointer", () => {
    const pointer = {
      version: 1 as const,
      key: "audit-log-blobs/e/r/f.json.gz",
      sha256: "a".repeat(64),
      bytes: 42,
    };
    expect(archiveBlobPointerSchema.safeParse(pointer).success).toBe(true);
    expect(
      archiveBlobPointerSchema.safeParse({ ...pointer, sha256: "zz" }).success,
    ).toBe(false);

    const wrapped = makeArchivedFieldPointer(pointer);
    expect(wrapped).toEqual({ [ARCHIVE_POINTER_KEY]: pointer });
    expect(parseArchivedFieldPointer(wrapped)).toEqual(pointer);
    expect(parseArchivedFieldPointer({ from: 1, to: 2 })).toBeNull();
    expect(parseArchivedFieldPointer(null)).toBeNull();
    expect(parseArchivedFieldPointer([pointer])).toBeNull();
    // Invalid sha256: safeParse rejects.
    expect(
      parseArchivedFieldPointer({
        [ARCHIVE_POINTER_KEY]: { ...pointer, sha256: "zz" },
      }),
    ).toBeNull();
  });
});
