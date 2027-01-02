import type { ImageId } from "@cubby/schemas/identifiers";
import type { StoredImageEmbeddedMetadata } from "@cubby/schemas/image";

import {
  getImageMetadataExtractionRow,
  markImageMetadataOutcome,
  type ImageMetadataExtractionRow,
} from "~/domains/image/server/repo/image";
import {
  publishExtractedImageMetadata,
  applyImageMetadataExtraction,
} from "~/domains/image/server/repo/image-metadata";
import {
  MAX_METADATA_PREFIX_BYTES,
  extractImageMetadata,
  type ImageEmbeddedMetadata,
} from "~/domains/image/server/service/image-metadata";
import { backfillMissingPhotoHash } from "~/domains/image/server/service/photo-hash.service";
import { getS3ObjectRange } from "~/server/clients/s3";
import type { Database } from "~/server/db";
import { createLogger } from "~/server/observability/log";

const log = createLogger("image-metadata-extraction");

/** `null` on a 404 (object missing — recorded as `original_missing` rather
 * than masked as "no metadata"); throws on any other failed fetch, same as
 * `image-verification.service.ts`'s port. */
const fetchLeadingBytes = async (
  key: string,
  maxBytes: number,
): Promise<Uint8Array | null> => {
  const response = await getS3ObjectRange(key, maxBytes);
  if (response.status === 404) return null;
  if (!response.ok)
    throw new Error(`Failed to read ${key}: ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
};

const toStoredMetadata = (
  parsed: ImageEmbeddedMetadata | null,
): StoredImageEmbeddedMetadata | null =>
  parsed && {
    capturedAt: parsed.capturedAt ? parsed.capturedAt.toISOString() : null,
    capturedAtOffsetMinutes: parsed.capturedAtOffsetMinutes,
    location: parsed.location,
    camera: parsed.camera,
    orientation: parsed.orientation,
  };

export interface ExtractImageMetadataPorts {
  readonly getRow: (
    db: Database,
    imageId: ImageId,
  ) => Promise<ImageMetadataExtractionRow | undefined>;
  readonly getBytes: typeof fetchLeadingBytes;
  readonly extract: typeof extractImageMetadata;
  readonly apply: typeof applyImageMetadataExtraction;
  readonly publish?: typeof publishExtractedImageMetadata;
  readonly backfillPhotoHash?: typeof backfillMissingPhotoHash;
}

const productionExtractImageMetadataPorts: ExtractImageMetadataPorts = {
  getRow: getImageMetadataExtractionRow,
  getBytes: fetchLeadingBytes,
  extract: extractImageMetadata,
  apply: applyImageMetadataExtraction,
  backfillPhotoHash: backfillMissingPhotoHash,
};

/**
 * Extracts and stores one image's embedded EXIF/GPS metadata, then re-derives
 * its capture fields. Idempotent by construction: `getRow`'s own WHERE only
 * matches an UPLOADED `image/*` row whose `metadataRevision` is still stale,
 * so a duplicate or out-of-order queue delivery after the row already
 * advanced reads no row and reports `"skipped"`.
 */
export async function extractAndStoreImageMetadata(
  db: Database,
  imageId: ImageId,
  ports: ExtractImageMetadataPorts = productionExtractImageMetadataPorts,
): Promise<"succeeded" | "skipped" | { missing: string }> {
  const row = await ports.getRow(db, imageId);
  if (!row) return "skipped";
  const result = await produceImageMetadata(row, ports);
  const publishRow = ports.publish ?? publishExtractedImageMetadata;
  const publish = (write: (tx: Database) => Promise<void>) =>
    publishRow(db, imageId, row, ports.getRow, write);
  if (result.missing) {
    const missing = `R2 object not found: ${row.key} (404)`;
    await publish(async (tx) => {
      await markImageMetadataOutcome(tx, imageId, "original_missing", missing);
    });
    return { missing };
  }
  await publish((tx) => ports.apply(tx, imageId, result.metadata));
  if (row.perceptualHash == null && ports.backfillPhotoHash) {
    try {
      await ports.backfillPhotoHash(db, row);
    } catch (error) {
      log.warn("best-effort post-upload photo hash failed", {
        imageId,
        error: error instanceof Error ? error : String(error),
      });
    }
  }
  return "succeeded";
}

/** The producer sees only the declared immutable original identity. */
async function produceImageMetadata(
  input: { key: string; contentType: string },
  ports: Pick<ExtractImageMetadataPorts, "getBytes" | "extract">,
): Promise<{ missing: boolean; metadata: StoredImageEmbeddedMetadata | null }> {
  // Retry transient storage reads. Inspection and serialization are one attempt.
  let bytes: Awaited<ReturnType<typeof ports.getBytes>>;
  for (let attempt = 1; ; attempt++) {
    try {
      bytes = await ports.getBytes(input.key, MAX_METADATA_PREFIX_BYTES);
      break;
    } catch (error) {
      if (attempt >= 3) throw error;
    }
  }
  return bytes === null
    ? { missing: true, metadata: null }
    : {
        missing: false,
        metadata: toStoredMetadata(ports.extract(bytes, input.contentType)),
      };
}
