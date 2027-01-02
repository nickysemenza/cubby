import { deflateSync } from "node:zlib";

import type { R2ObjectBody } from "@cloudflare/workers-types";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";

import { MAX_IMAGES_BINDING_INPUT_BYTES } from "~/domains/image/server/repo/analysis-rendition";
import type { ImageMetadataExtractionRow } from "~/domains/image/server/repo/image";
import type { Database } from "~/server/db";

import {
  extractAndStoreImageMetadata,
  type ExtractImageMetadataPorts,
} from "./image-metadata-extraction.service";
import {
  backfillMissingPhotoHash,
  computeWorkerPhotoHash,
  computeWorkerPhotoHashForSource,
  measurePhotoHashParity,
  PHOTO_HASH_MAX_RAW_FALLBACK_BYTES,
  PHOTO_HASH_TRANSFORM_EDGE,
  PHOTO_HASH_TRANSFORM_MAX_OUTPUT_BYTES,
  PHOTO_HASH_TRANSFORM_QUALITY,
  photoHashHammingDistance,
} from "./photo-hash.service";

const NO_IMAGES_BINDING = () => undefined;

const IMAGE_ID = parseEntityId("image", "00000000-0000-4000-8000-000000000101");

const crc32 = (bytes: Uint8Array) => {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return ~crc >>> 0;
};

const pngChunk = (type: string, data: Uint8Array) => {
  const body = new Uint8Array([...new TextEncoder().encode(type), ...data]);
  const chunk = new DataView(new ArrayBuffer(body.length + 8));
  chunk.setUint32(0, data.length);
  new Uint8Array(chunk.buffer).set(body, 4);
  chunk.setUint32(body.length + 4, crc32(body));
  return new Uint8Array(chunk.buffer);
};

/** Synthetic deterministic RGB PNG with a left-to-right / top-to-bottom gradient. */
const syntheticGradientPng = (
  width: number,
  height: number,
  mirrorX = false,
): Uint8Array<ArrayBuffer> => {
  const header = new DataView(new ArrayBuffer(13));
  header.setUint32(0, width);
  header.setUint32(4, height);
  header.setUint8(8, 8);
  header.setUint8(9, 2);
  const stride = width * 3 + 1;
  const rows = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    rows[y * stride] = 0;
    for (let x = 0; x < width; x++) {
      const sx = mirrorX ? width - 1 - x : x;
      const offset = y * stride + 1 + x * 3;
      rows[offset] = Math.round((sx / Math.max(1, width - 1)) * 255);
      rows[offset + 1] = Math.round((y / Math.max(1, height - 1)) * 255);
      rows[offset + 2] = (sx * 7 + y * 13) & 0xff;
    }
  }
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...pngChunk("IHDR", new Uint8Array(header.buffer)),
    ...pngChunk("IDAT", deflateSync(rows)),
    ...pngChunk("IEND", new Uint8Array()),
  ]);
};

/** Minimal HEIC ISO BMFF header (`ftypheic`) that `cubby-media` cannot decode natively. */
const HEIC_MAGIC_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0x00,
  0x00, 0x00, 0x00, 0x6d, 0x69, 0x66, 0x31, 0x68, 0x65, 0x69, 0x63,
]);

/** Synthetic PNG header declaring 4000×2000 (8 MP > 6 MP Worker pixel budget). */
const oversizedDimensionsPng = () => {
  const header = new DataView(new ArrayBuffer(13));
  header.setUint32(0, 4000);
  header.setUint32(4, 2000);
  header.setUint8(8, 8);
  header.setUint8(9, 2);
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...pngChunk("IHDR", new Uint8Array(header.buffer)),
    ...pngChunk("IDAT", deflateSync(new Uint8Array([0]))),
    ...pngChunk("IEND", new Uint8Array()),
  ]);
};

const SAMPLE_PNG = syntheticGradientPng(64, 48);
const MIRRORED_PNG = syntheticGradientPng(64, 48, true);

describe("photoHashHammingDistance", () => {
  it("computes exact 64-bit Hamming distances including bit 63", () => {
    expect(
      photoHashHammingDistance("0123456789abcdef", "0123456789abcdef"),
    ).toBe(0);
    expect(
      photoHashHammingDistance("0000000000000000", "0000000000000001"),
    ).toBe(1);
    expect(
      photoHashHammingDistance("0000000000000000", "8000000000000000"),
    ).toBe(1);
    expect(
      photoHashHammingDistance("0000000000000000", "ffffffffffffffff"),
    ).toBe(64);
    expect(
      photoHashHammingDistance("0123456789abcdef", "0123456789abcde0"),
    ).toBe(4);
  });

  it("returns null for non-canonical or malformed hash strings", () => {
    expect(
      photoHashHammingDistance("0123456789ABCDEF", "0123456789abcdef"),
    ).toBeNull();
    expect(photoHashHammingDistance("short", "0123456789abcdef")).toBeNull();
    expect(
      photoHashHammingDistance("0123456789abcdef", "zzzzzzzzzzzzzzzz"),
    ).toBeNull();
  });
});

describe("computeWorkerPhotoHash", () => {
  it("computes a deterministic canonical rev-1 perceptual hash via cubby-media WASM", async () => {
    const first = await computeWorkerPhotoHash(SAMPLE_PNG);
    const repeat = await computeWorkerPhotoHash(SAMPLE_PNG);
    const mirrored = await computeWorkerPhotoHash(MIRRORED_PNG);

    expect(first).not.toBeNull();
    expect(first?.algorithmRevision).toBe(1);
    expect(first?.hash).toMatch(/^[0-9a-f]{16}$/);
    expect(repeat).toEqual(first);
    expect(mirrored).not.toBeNull();
    expect(
      photoHashHammingDistance(first!.hash, mirrored!.hash),
    ).toBeGreaterThan(0);
  });

  it("returns null without invoking WASM on empty or oversized (>6 MiB) inputs", async () => {
    const hashFn = vi.fn();
    expect(await computeWorkerPhotoHash(new Uint8Array(), hashFn)).toBeNull();
    expect(
      await computeWorkerPhotoHash(
        new Uint8Array(PHOTO_HASH_MAX_RAW_FALLBACK_BYTES + 1),
        hashFn,
      ),
    ).toBeNull();
    expect(hashFn).not.toHaveBeenCalled();
  });

  it("returns null cleanly on HEIC, corrupt, or pixel-budget-exceeding bytes", async () => {
    expect(await computeWorkerPhotoHash(HEIC_MAGIC_BYTES)).toBeNull();
    expect(
      await computeWorkerPhotoHash(new Uint8Array([0xff, 0xd8, 0x00, 0x01])),
    ).toBeNull();
    expect(await computeWorkerPhotoHash(oversizedDimensionsPng())).toBeNull();
  });
});

describe("computeWorkerPhotoHashForSource and backfillMissingPhotoHash", () => {
  it("transforms via env.IMAGES (256px scale-down JPEG q80) and persists when perceptualHash is missing", async () => {
    const expectedHash = (await computeWorkerPhotoHash(SAMPLE_PNG))!.hash;
    const output = vi.fn(async () => ({
      response: () => new Response(SAMPLE_PNG, { status: 200 }),
    }));
    const transform = vi.fn(() => ({ output }));
    const input = vi.fn(() => ({ transform }));
    const images = fromPartial<Env["IMAGES"]>({ input });
    const readMediaObject = vi.fn(async () =>
      fromPartial<R2ObjectBody>({
        size: HEIC_MAGIC_BYTES.byteLength,
        body: new Response(HEIC_MAGIC_BYTES).body!,
      }),
    );
    const readStoredObject = vi.fn();
    const setImagePerceptualHashIfMissing = vi.fn(async () => true);

    const outcome = await backfillMissingPhotoHash(
      fromPartial<Database>({}),
      {
        id: IMAGE_ID,
        key: "cubby/images/sample.heic",
        contentType: "image/heic",
        perceptualHash: null,
      },
      {
        images,
        readMediaObject,
        readStoredObject,
        setImagePerceptualHashIfMissing,
      },
    );

    expect(outcome).toEqual({
      status: "persisted",
      hash: expectedHash,
      source: "images_binding",
    });
    expect(readMediaObject).toHaveBeenCalledWith("cubby/images/sample.heic");
    expect(transform).toHaveBeenCalledWith({
      width: PHOTO_HASH_TRANSFORM_EDGE,
      height: PHOTO_HASH_TRANSFORM_EDGE,
      fit: "scale-down",
    });
    expect(output).toHaveBeenCalledWith({
      format: "image/jpeg",
      quality: PHOTO_HASH_TRANSFORM_QUALITY,
    });
    expect(readStoredObject).not.toHaveBeenCalled();
    expect(setImagePerceptualHashIfMissing).toHaveBeenCalledWith(
      expect.anything(),
      IMAGE_ID,
      expectedHash,
    );
  });

  it("falls back cleanly to raw R2 bytes for JPEG/PNG/WebP/GIF when env.IMAGES is unavailable", async () => {
    const expectedHash = (await computeWorkerPhotoHash(SAMPLE_PNG))!.hash;
    const readMediaObject = vi.fn();
    const readStoredObject = vi.fn(
      async () => new Response(SAMPLE_PNG, { status: 200 }),
    );
    const setImagePerceptualHashIfMissing = vi.fn(async () => true);

    const outcome = await backfillMissingPhotoHash(
      fromPartial<Database>({}),
      {
        id: IMAGE_ID,
        key: "cubby/images/local.png",
        contentType: "image/png",
        perceptualHash: null,
      },
      {
        getImages: NO_IMAGES_BINDING,
        readMediaObject,
        readStoredObject,
        setImagePerceptualHashIfMissing,
      },
    );

    expect(outcome).toEqual({
      status: "persisted",
      hash: expectedHash,
      source: "raw_fallback",
    });
    expect(readMediaObject).not.toHaveBeenCalled();
    expect(readStoredObject).toHaveBeenCalledWith("cubby/images/local.png");
    expect(setImagePerceptualHashIfMissing).toHaveBeenCalledWith(
      expect.anything(),
      IMAGE_ID,
      expectedHash,
    );
  });

  it("skips HEIC, AVIF, and PDFs without reading R2 when env.IMAGES is unavailable", async () => {
    const readStoredObject = vi.fn();
    const hashBytes = vi.fn();

    for (const contentType of [
      "image/heic",
      "image/heif",
      "image/avif",
      "application/pdf",
    ]) {
      const result = await computeWorkerPhotoHashForSource(
        { key: "cubby/images/unsupported", contentType },
        { getImages: NO_IMAGES_BINDING, readStoredObject, hashBytes },
      );
      expect(result).toBeNull();
    }

    expect(readStoredObject).not.toHaveBeenCalled();
    expect(hashBytes).not.toHaveBeenCalled();
  });

  it("skips raw fallback objects advertising content-length above 6 MiB before buffering", async () => {
    const pull = vi.fn();
    const cancel = vi.fn();
    const readStoredObject = vi.fn(
      async () =>
        new Response(
          new ReadableStream({ pull, cancel }, { highWaterMark: 0 }),
          {
            status: 200,
            headers: {
              "content-length": String(PHOTO_HASH_MAX_RAW_FALLBACK_BYTES + 1),
            },
          },
        ),
    );

    const result = await computeWorkerPhotoHashForSource(
      { key: "cubby/images/huge.jpg", contentType: "image/jpeg" },
      { getImages: NO_IMAGES_BINDING, readStoredObject },
    );

    expect(result).toBeNull();
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("cancels oversized (>20 MiB) R2 streams before calling env.IMAGES", async () => {
    const cancel = vi.fn();
    const input = vi.fn();
    const images = fromPartial<Env["IMAGES"]>({ input });
    const readMediaObject = vi.fn(async () =>
      fromPartial<R2ObjectBody>({
        size: MAX_IMAGES_BINDING_INPUT_BYTES + 1,
        body: new ReadableStream({ cancel }, { highWaterMark: 0 }),
      }),
    );

    const result = await computeWorkerPhotoHashForSource(
      { key: "cubby/images/giant.jpg", contentType: "image/jpeg" },
      { images, readMediaObject },
    );

    expect(result).toBeNull();
    expect(input).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("caps oversized env.IMAGES transform responses at PHOTO_HASH_TRANSFORM_MAX_OUTPUT_BYTES and falls back", async () => {
    const expectedHash = (await computeWorkerPhotoHash(SAMPLE_PNG))!.hash;
    const images = fromPartial<Env["IMAGES"]>({
      input: () => ({
        transform: () => ({
          output: async () => ({
            response: () =>
              new Response(
                new Uint8Array(PHOTO_HASH_TRANSFORM_MAX_OUTPUT_BYTES + 1),
                { status: 200 },
              ),
          }),
        }),
      }),
    });
    const readMediaObject = vi.fn(async () =>
      fromPartial<R2ObjectBody>({
        size: SAMPLE_PNG.byteLength,
        body: new Response(SAMPLE_PNG).body!,
      }),
    );
    const readStoredObject = vi.fn(
      async () => new Response(SAMPLE_PNG, { status: 200 }),
    );

    const result = await computeWorkerPhotoHashForSource(
      { key: "cubby/images/oversized-transform.png", contentType: "image/png" },
      { images, readMediaObject, readStoredObject },
    );

    expect(result).toEqual({
      hash: expectedHash,
      algorithmRevision: 1,
      source: "raw_fallback",
    });
  });

  it("cancels R2 stream and falls back cleanly on transient and permanent env.IMAGES failures", async () => {
    const expectedHash = (await computeWorkerPhotoHash(SAMPLE_PNG))!.hash;
    const cancel = vi.fn();
    const permanentInput = vi.fn(() => ({
      transform: () => ({
        output: async () => {
          throw new Error(
            "The Images Binding is not available using legacy billing",
          );
        },
      }),
    }));
    const images = fromPartial<Env["IMAGES"]>({ input: permanentInput });
    const readMediaObject = vi.fn(async () =>
      fromPartial<R2ObjectBody>({
        size: SAMPLE_PNG.byteLength,
        body: new ReadableStream({ cancel }, { highWaterMark: 0 }),
      }),
    );
    const readStoredObject = vi.fn(
      async () => new Response(SAMPLE_PNG, { status: 200 }),
    );

    const first = await computeWorkerPhotoHashForSource(
      { key: "cubby/images/a.png", contentType: "image/png" },
      { images, readMediaObject, readStoredObject },
    );
    expect(first).toEqual({
      hash: expectedHash,
      algorithmRevision: 1,
      source: "raw_fallback",
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(permanentInput).toHaveBeenCalledTimes(1);

    // Second call with the same permanently refused binding skips it via cooldown.
    const second = await computeWorkerPhotoHashForSource(
      { key: "cubby/images/b.png", contentType: "image/png" },
      { images, readMediaObject, readStoredObject },
    );
    expect(second?.source).toBe("raw_fallback");
    expect(permanentInput).toHaveBeenCalledTimes(1);
    expect(readMediaObject).toHaveBeenCalledTimes(1);
  });

  it("never overwrites or reads storage when perceptualHash is already present", async () => {
    const readMediaObject = vi.fn();
    const readStoredObject = vi.fn();
    const setImagePerceptualHashIfMissing = vi.fn();

    const outcome = await backfillMissingPhotoHash(
      fromPartial<Database>({}),
      {
        id: IMAGE_ID,
        key: "cubby/images/apple-hashed.heic",
        contentType: "image/heic",
        perceptualHash: "0123456789abcdef",
      },
      {
        getImages: NO_IMAGES_BINDING,
        readMediaObject,
        readStoredObject,
        setImagePerceptualHashIfMissing,
      },
    );

    expect(outcome).toEqual({
      status: "already_present",
      hash: "0123456789abcdef",
    });
    expect(readMediaObject).not.toHaveBeenCalled();
    expect(readStoredObject).not.toHaveBeenCalled();
    expect(setImagePerceptualHashIfMissing).not.toHaveBeenCalled();
  });

  it("reports already_present when the guarded SQL update matches zero rows", async () => {
    const outcome = await backfillMissingPhotoHash(
      fromPartial<Database>({}),
      {
        id: IMAGE_ID,
        key: "cubby/images/raced.png",
        contentType: "image/png",
        perceptualHash: null,
      },
      {
        getImages: NO_IMAGES_BINDING,
        readStoredObject: async () => new Response(SAMPLE_PNG, { status: 200 }),
        setImagePerceptualHashIfMissing: async () => false,
      },
    );

    expect(outcome).toEqual({ status: "already_present", hash: null });
  });

  it("absorbs unexpected storage or database errors without throwing", async () => {
    const outcome = await backfillMissingPhotoHash(
      fromPartial<Database>({}),
      {
        id: IMAGE_ID,
        key: "cubby/images/boom.png",
        contentType: "image/png",
        perceptualHash: null,
      },
      {
        getImages: NO_IMAGES_BINDING,
        readStoredObject: async () => {
          throw new Error("R2 transient outage");
        },
      },
    );

    expect(outcome).toEqual({ status: "failed" });
  });
});

describe("measurePhotoHashParity", () => {
  it("measures Hamming distance against a stored Apple hash without modifying the database", async () => {
    const expectedHash = (await computeWorkerPhotoHash(SAMPLE_PNG))!.hash;
    const setImagePerceptualHashIfMissing = vi.fn();
    const images = fromPartial<Env["IMAGES"]>({
      input: () => ({
        transform: () => ({
          output: async () => ({
            response: () => new Response(SAMPLE_PNG, { status: 200 }),
          }),
        }),
      }),
    });

    const parity = await measurePhotoHashParity(
      {
        key: "cubby/images/calibrate.heic",
        contentType: "image/heic",
        storedPerceptualHash: expectedHash,
      },
      {
        images,
        readMediaObject: async () =>
          fromPartial<R2ObjectBody>({
            size: HEIC_MAGIC_BYTES.byteLength,
            body: new Response(HEIC_MAGIC_BYTES).body!,
          }),
        setImagePerceptualHashIfMissing,
      },
    );

    expect(parity).toEqual({
      workerHash: expectedHash,
      storedPerceptualHash: expectedHash,
      algorithmRevision: 1,
      hammingDistance: 0,
      source: "images_binding",
    });
    expect(setImagePerceptualHashIfMissing).not.toHaveBeenCalled();
  });
});

describe("extractAndStoreImageMetadata photo hash wiring", () => {
  const baseRow = (
    perceptualHash: string | null,
  ): ImageMetadataExtractionRow => ({
    id: IMAGE_ID,
    key: "cubby/images/post-upload.jpg",
    contentType: "image/jpeg",
    sourceRevision: "2027-01-02T00:00:00.000Z",
    perceptualHash,
  });

  const makeDb = () => fromPartial<Database>({});
  const publish: NonNullable<ExtractImageMetadataPorts["publish"]> = async (
    db,
    _id,
    _source,
    _read,
    write,
  ) => {
    await write(db);
  };

  it("triggers best-effort photo hash backfill after metadata commit when perceptualHash is null", async () => {
    const row = baseRow(null);
    const backfillPhotoHash = vi.fn(async () => ({
      status: "persisted" as const,
      hash: "0123456789abcdef",
      source: "images_binding" as const,
    }));
    const ports: ExtractImageMetadataPorts = {
      getRow: vi.fn(async () => row),
      getBytes: vi.fn(async () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9])),
      extract: vi.fn(() => null),
      apply: vi.fn(async () => undefined),
      publish,
      backfillPhotoHash,
    };

    const outcome = await extractAndStoreImageMetadata(
      makeDb(),
      IMAGE_ID,
      ports,
    );

    expect(outcome).toBe("succeeded");
    expect(backfillPhotoHash).toHaveBeenCalledTimes(1);
    expect(backfillPhotoHash).toHaveBeenCalledWith(expect.anything(), row);
  });

  it("skips photo hash backfill when the image already carries a client-supplied perceptualHash", async () => {
    const row = baseRow("0123456789abcdef");
    const backfillPhotoHash = vi.fn();
    const ports: ExtractImageMetadataPorts = {
      getRow: vi.fn(async () => row),
      getBytes: vi.fn(async () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9])),
      extract: vi.fn(() => null),
      apply: vi.fn(async () => undefined),
      publish,
      backfillPhotoHash,
    };

    const outcome = await extractAndStoreImageMetadata(
      makeDb(),
      IMAGE_ID,
      ports,
    );

    expect(outcome).toBe("succeeded");
    expect(backfillPhotoHash).not.toHaveBeenCalled();
  });

  it("still succeeds if best-effort photo hash backfill throws unexpectedly", async () => {
    const row = baseRow(null);
    const backfillPhotoHash = vi.fn(async () => {
      throw new Error("unexpected worker error");
    });
    const ports: ExtractImageMetadataPorts = {
      getRow: vi.fn(async () => row),
      getBytes: vi.fn(async () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9])),
      extract: vi.fn(() => null),
      apply: vi.fn(async () => undefined),
      publish,
      backfillPhotoHash,
    };

    const outcome = await extractAndStoreImageMetadata(
      makeDb(),
      IMAGE_ID,
      ports,
    );

    expect(outcome).toBe("succeeded");
    expect(backfillPhotoHash).toHaveBeenCalledTimes(1);
  });
});
