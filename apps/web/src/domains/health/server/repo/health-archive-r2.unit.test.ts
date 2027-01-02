import type { R2Bucket, R2ObjectBody } from "@cloudflare/workers-types";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vite-plus/test";

import { compareBrowseRowsDesc, matchesArchivedFilter } from "./archive";
import {
  UUID_BLOOM_K,
  compareSamplesDesc,
  createMemoryR2Bucket,
  padIsoMicros,
  streamArchiveSegmentRecords,
  streamMergeAndUploadHealthArchiveSegment,
  uuidBloomHashes,
  verifyArchiveObject,
  type ArchivedHealthSample,
} from "./health-archive-r2";

function makeSynthUuid(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
}

async function* yieldSyntheticSamplesDesc(
  count: number,
  offsetMs: number,
  uuidBase: number,
): AsyncGenerator<ArchivedHealthSample, void, void> {
  const baseMs = Date.UTC(2025, 0, 31, 23, 59, 59, 0);
  for (let i = 0; i < count; i++) {
    const ts = new Date(baseMs - i * 2_000 - offsetMs).toISOString();
    yield {
      uuid: makeSynthUuid(uuidBase + i),
      start: ts,
      end: ts,
      value: 60 + (i % 40),
      source: "Watch",
      unit: "count/min",
      envelope: "{}",
      parts: 0,
      flags: 0,
      label: null,
      extra: null,
    };
  }
}

describe("health-archive-r2 streaming merge & Bloom invariants", () => {
  it("keeps uuidBloomHashes (h1 + i * h2) strictly non-negative and within safe integer bounds for k = 22", () => {
    expect(UUID_BLOOM_K).toBe(22);
    const maxAllowed = 22 * 2 ** 31;
    expect(maxAllowed).toBeLessThan(Number.MAX_SAFE_INTEGER);
    for (let i = 0; i < 1_000; i++) {
      const [h1, h2] = uuidBloomHashes(makeSynthUuid(i + 1));
      expect(h1).toBeGreaterThanOrEqual(0);
      expect(h2).toBeGreaterThanOrEqual(1);
      expect(h2 % 2).toBe(1);
      const maxProbe = h1 + (UUID_BLOOM_K - 1) * h2;
      expect(maxProbe).toBeGreaterThanOrEqual(0);
      expect(maxProbe).toBeLessThanOrEqual(maxAllowed);
      expect(Number.isSafeInteger(maxProbe)).toBe(true);
    }
  });

  it("streams 200,000 interleaved rows through 2-way merge, bounded multipart upload, and streaming verifyArchiveObject without buffering full objects", async () => {
    const half = 100_000;
    const total = half * 2;
    const mem = createMemoryR2Bucket();
    const objectKey = "health/synth/1/2025-01/streaming-200k.ndjson.gz";

    const partBytes = 256 * 1024;

    // Source progress at each part upload is what bounds memory: a merge that
    // staged the whole month would pull every row before its first part. Heap
    // readings depend on GC timing, so they are not asserted.
    let pulled = 0;
    const counted = async function* (
      source: AsyncGenerator<ArchivedHealthSample, void, void>,
    ) {
      for await (const rec of source) {
        pulled++;
        yield rec;
      }
    };
    const hotStream = counted(yieldSyntheticSamplesDesc(half, 0, 1));
    const coldStream = counted(
      yieldSyntheticSamplesDesc(half, 1_000, 1_000_000),
    );

    const parts: { bytes: number; pulled: number }[] = [];
    const createUpload = mem.bucket.createMultipartUpload.bind(mem.bucket);
    mem.bucket.createMultipartUpload = async (key, options) => {
      const upload = await createUpload(key, options);
      const uploadPart = upload.uploadPart.bind(upload);
      upload.uploadPart = async (partNumber, value) => {
        parts.push({ bytes: (value as Uint8Array).byteLength, pulled });
        return uploadPart(partNumber, value);
      };
      return upload;
    };

    let beforeWriteCalls = 0;
    const encoded = await streamMergeAndUploadHealthArchiveSegment(
      hotStream,
      coldStream,
      total,
      {
        bucket: mem.bucket,
        objectKey,
        streamId: 1,
        monthKey: "2025-01",
        generation: 1,
        multipartPartBytes: partBytes,
        onBeforeR2Write: async () => {
          beforeWriteCalls++;
        },
      },
    );

    expect(beforeWriteCalls).toBe(1);
    expect(encoded.usedMultipart).toBe(true);
    expect(encoded.sampleCount).toBe(total);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts).toHaveLength(Math.ceil(encoded.byteSize / partBytes));
    expect(parts.slice(0, -1).map((part) => part.bytes)).toEqual(
      parts.slice(0, -1).map(() => partBytes),
    );
    expect(parts.at(-1)!.bytes).toBeLessThanOrEqual(partBytes);
    expect(parts[0]!.pulled).toBeLessThan(total / 2);
    expect(encoded.minStart).toBeInstanceOf(Date);
    expect(encoded.maxStart).toBeInstanceOf(Date);
    expect(encoded.uuidBloom.byteLength).toBe((total * 32) / 8);

    // Wrap bucket.get so arrayBuffer() throws — proving verifyArchiveObject
    // streams obj.body end-to-end without ever buffering the full compressed object.
    const streamingOnlyBucket = fromPartial<R2Bucket>({
      async get(key: string) {
        const obj = await mem.bucket.get(key);
        if (!obj) return null;
        return fromPartial<R2ObjectBody>({
          key: obj.key,
          size: obj.size,
          etag: obj.etag,
          body: obj.body,
          async arrayBuffer() {
            throw new Error(
              "verifyArchiveObject must stream obj.body, not call arrayBuffer()",
            );
          },
        });
      },
    });

    const { verification, records, isSortedDesc } = await verifyArchiveObject(
      streamingOnlyBucket,
      {
        segmentId: "streaming-200k",
        objectKey,
        byteSize: encoded.byteSize,
        sha256: encoded.sha256,
        sampleCount: encoded.sampleCount,
        minStart: encoded.minStart!,
        maxStart: encoded.maxStart!,
        minEnd: encoded.minEnd!,
        maxEnd: encoded.maxEnd!,
        erasedAt: null,
      },
      { collectRecords: false },
    );

    expect(verification.ok).toBe(true);
    expect(verification.errors).toEqual([]);
    expect(records).toEqual([]);
    expect(isSortedDesc).toBe(true);

    // Stream-scan to verify exact record count, strict descending order, and Bloom membership.
    let scanned = 0;
    let prevStart: string | null = null;
    let prevUuid: string | null = null;
    const sampledUuids: string[] = [];
    const found = await streamArchiveSegmentRecords(
      mem.bucket,
      objectKey,
      (rec) => {
        scanned++;
        if (prevStart !== null && prevUuid !== null) {
          const ordered =
            prevStart > rec.start ||
            (prevStart === rec.start && prevUuid > rec.uuid);
          if (!ordered) {
            throw new Error(
              `Out-of-order record at index ${scanned}: ${prevStart}/${prevUuid} before ${rec.start}/${rec.uuid}`,
            );
          }
        }
        prevStart = rec.start;
        prevUuid = rec.uuid;
        if (scanned % 25_000 === 0) {
          sampledUuids.push(rec.uuid);
        }
      },
    );
    expect(found).toBe(true);
    expect(scanned).toBe(total);
    expect(sampledUuids).toHaveLength(total / 25_000);

    const bitCount = encoded.uuidBloom.byteLength * 8;
    for (const uuid of sampledUuids) {
      const [h1, h2] = uuidBloomHashes(uuid);
      for (let k = 0; k < UUID_BLOOM_K; k++) {
        const pos = (h1 + k * h2) % bitCount;
        expect((encoded.uuidBloom[pos >> 3]! >> (pos & 7)) & 1).toBe(1);
      }
    }
  });

  it("propagates uploadPart rejection immediately without hanging and aborts the multipart upload", async () => {
    let abortCalls = 0;
    let uploadPartCalls = 0;
    const failingBucket = fromPartial<R2Bucket>({
      async createMultipartUpload(key: string) {
        return fromPartial({
          key,
          uploadId: "fail-mpu-1",
          async uploadPart() {
            uploadPartCalls++;
            throw new Error("Simulated R2 uploadPart failure");
          },
          async abort() {
            abortCalls++;
          },
          async complete() {
            throw new Error(
              "complete() must not be called after uploadPart fails",
            );
          },
        });
      },
    });

    await expect(
      streamMergeAndUploadHealthArchiveSegment(
        yieldSyntheticSamplesDesc(50_000, 0, 1),
        null,
        50_000,
        {
          bucket: failingBucket,
          objectKey: "health/synth/1/2025-01/failing-mpu.ndjson.gz",
          streamId: 1,
          monthKey: "2025-01",
          generation: 1,
          multipartPartBytes: 64 * 1024,
          onBeforeR2Write: async () => {},
        },
      ),
    ).rejects.toThrow("Simulated R2 uploadPart failure");
    expect(uploadPartCalls).toBe(1);
    expect(abortCalls).toBe(1);
  });

  it("normalizes 3-digit R2 timestamps and 6-digit hot timestamps to fixed microseconds before ordering and cursor checks", () => {
    expect(padIsoMicros("2026-05-01T12:00:00Z")).toBe(
      "2026-05-01T12:00:00.000000Z",
    );
    expect(padIsoMicros("2026-05-01T12:00:00.123Z")).toBe(
      "2026-05-01T12:00:00.123000Z",
    );
    expect(padIsoMicros("2026-05-01T12:00:00.123456Z")).toBe(
      "2026-05-01T12:00:00.123456Z",
    );

    const archived3Digit = {
      uuid: makeSynthUuid(1),
      start: "2026-05-01T12:00:00.123Z",
    };
    const hot6Digit = {
      uuid: makeSynthUuid(2),
      start: "2026-05-01T12:00:00.123456Z",
    };
    // Raw ASCII compares 'Z' (90) > '4' (52), so without padding archived3Digit
    // would wrongly sort ahead of hot6Digit.
    expect(archived3Digit.start > hot6Digit.start).toBe(true);
    expect(compareSamplesDesc(hot6Digit, archived3Digit)).toBeLessThan(0);
    expect(compareBrowseRowsDesc(hot6Digit, archived3Digit)).toBeLessThan(0);

    const sample: ArchivedHealthSample = {
      uuid: makeSynthUuid(1),
      start: "2026-05-01T12:00:00.123Z",
      end: "2026-05-01T12:00:00.123Z",
      value: 70,
      source: "Watch",
      unit: "count/min",
      envelope: "{}",
      parts: 0,
      flags: 0,
      label: null,
      extra: null,
    };
    // Cursor at .123456Z must NOT exclude an older archived record at .123Z (.123000Z).
    expect(
      matchesArchivedFilter(sample, {
        overlap: false,
        fromMs: undefined,
        beforeMs: undefined,
        labelSet: undefined,
        cursor: {
          start: "2026-05-01T12:00:00.123456Z",
          uuid: makeSynthUuid(2),
        },
      }),
    ).toBe(true);
    // Cursor at .123000Z with the same uuid must exclude the record at .123Z.
    expect(
      matchesArchivedFilter(sample, {
        overlap: false,
        fromMs: undefined,
        beforeMs: undefined,
        labelSet: undefined,
        cursor: {
          start: "2026-05-01T12:00:00.123000Z",
          uuid: makeSynthUuid(1),
        },
      }),
    ).toBe(false);
  });
});
