import type { BrowserMediaUploadInput } from "@cubby/schemas/browser-companion";
import type { ActorContext } from "@cubby/schemas/context";
import type {
  ImageId,
  ImageShortcode,
  LedgerPartyId,
  ProductId,
  PurchaseId,
  UserId,
} from "@cubby/schemas/identifiers";
import {
  parseEntityId,
  parseEntityRef,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type {
  AttachableImageEntity,
  AttachFileResponse,
  CreateFileUploadInput,
  CreateFileUploadResponse,
  InitiateDocumentUploadInput,
  InitiateUploadWithoutEntityInput,
  McpAttachFileInput,
} from "@cubby/schemas/image";
import {
  ALLOWED_IMAGE_TYPES,
  attachmentRoleForEntity,
  CULL_PENDING_IMAGES_DEFAULT_HOURS,
  MAX_IMAGE_UPLOAD_BYTES,
  PDF_CONTENT_TYPE,
} from "@cubby/schemas/image";
import type { PurchaseDocumentKind } from "@cubby/schemas/purchase";
import { sha256Hex } from "@cubby/schemas/values/sha256";

import { scheduleAutomaticSubjectLiftIfEligible } from "~/domains/image-processing/server/repo/image-processing-submission";
import {
  type AttachableImageRef,
  type AttachedImagePublication,
  attachExistingImageToProduct,
  createOrReuseAttachedImage,
  createPendingImageRecord,
  createPendingImageRecords,
  createUploadedImageRecord,
  cullPendingImages,
  deleteImages,
  deleteUnconsumedPendingBrowserImages,
  discardStagedUploads,
  findAttachmentsByIdempotencyKeys,
  findStagedUploads,
  getImageByKey,
  publishAttachedImages,
  type StagedUploadRow,
} from "~/domains/image/server/repo/image";
import {
  filenameForContentType,
  inspectImageFile,
} from "~/domains/image/server/repo/image-integrity";
import {
  publishImageMetadataExtraction,
  publishImageMetadataExtractions,
} from "~/domains/image/server/repo/image-metadata-tasks";
import { mapConcurrently } from "~/lib/concurrency-limiter";
import {
  extractKeyFromUrl,
  getR2PublicUrl,
  isOurBucketUrl,
} from "~/server/clients/r2-public-url";
import {
  contentTypeToExtension,
  deleteS3Object,
  deleteStoredObjects,
  fetchAndStoreImage,
  generateDocumentKey,
  generateImageKey,
  generatePresignedUploadUrl,
  getS3Object,
  uploadToS3,
} from "~/server/clients/s3";
import type { Database } from "~/server/db";
import { boundTransaction } from "~/server/db/helpers/core";
import { createAppError } from "~/server/errors/app-error";
import { translateDatabaseWriteFailure } from "~/server/errors/db-errors";
import {
  ExternalFetchError,
  fetchExternalResponse,
  readResponseWithLimit,
  sanitizeExternalUrl,
  validateExternalHttpUrl,
} from "~/server/external-fetch";
import {
  resolveLiveShortcode,
  resolveLiveShortcodes,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { orderedPublication } from "~/server/lib/ordered-publication";
import { createLogger } from "~/server/observability/log";

const log = createLogger("image-storage");

// Each batch can read ahead by one photo. Use the native R2 object's actual
// size header to keep the read-ahead buffer small, independent of client claims.
const MAX_ATTACHMENT_READ_AHEAD_BYTES = 4 * 1024 * 1024;

/**
 * The member and browser key a Browser Companion upload was presigned for.
 * Such an upload is attached only through that key's atomic reservation
 * consumption (`attachStagedMedia`), never by a generic attach or promotion.
 */
type BrowserUploadKey = {
  userId: string;
  ledgerPartyId: string;
  grantId: string;
};

type WithoutDatabase<TFunction> = TFunction extends (
  database: Database,
  ...args: infer Args
) => infer _Result
  ? Args
  : never;

type AttachedImageRecord = {
  shortcode: string;
  key: string;
  filename: string;
  contentType: string;
};

/** Explicit external seams for image storage; production binds real adapters. */
export interface ImageStoragePorts<TDatabase> {
  repository: {
    publishAttachedImages: (
      database: TDatabase,
      ...args: WithoutDatabase<typeof publishAttachedImages>
    ) => Promise<{
      outcomes: Array<
        | { ok: true; row: AttachedImageRecord; reused: boolean }
        | { ok: false; error: unknown }
      >;
      detachedImageKeys: string[];
    }>;
    createPendingImageRecord: (
      database: TDatabase,
      ...args: WithoutDatabase<typeof createPendingImageRecord>
    ) => Promise<{ id: string; shortcode: string }>;
    createPendingImageRecords: (
      database: TDatabase,
      ...args: WithoutDatabase<typeof createPendingImageRecords>
    ) => Promise<Array<{ id: string; shortcode: string }>>;
    createUploadedImageRecord: (
      database: TDatabase,
      ...args: WithoutDatabase<typeof createUploadedImageRecord>
    ) => Promise<{ id: string; shortcode: string }>;
    cullPendingImages: (
      database: TDatabase,
      ...args: WithoutDatabase<typeof cullPendingImages>
    ) => Promise<Awaited<ReturnType<typeof cullPendingImages>>>;
    deleteImages: (
      database: TDatabase,
      ...args: WithoutDatabase<typeof deleteImages>
    ) => Promise<{ deletedIds: string[]; deletedKeys: string[] }>;
    discardStagedUploads: (
      database: TDatabase,
      ...args: WithoutDatabase<typeof discardStagedUploads>
    ) => Promise<void>;
    findAttachmentsByIdempotencyKeys: (
      database: TDatabase,
      ...args: WithoutDatabase<typeof findAttachmentsByIdempotencyKeys>
    ) => Promise<Map<string, AttachedImageRecord>>;
    findStagedUploads: (
      database: TDatabase,
      ...args: WithoutDatabase<typeof findStagedUploads>
    ) => Promise<Map<string, StagedUploadRow>>;
    getImageByKey: (
      database: TDatabase,
      ...args: WithoutDatabase<typeof getImageByKey>
    ) => Promise<{ shortcode: string; key: string; url: string } | null>;
  };
  objectStorage: {
    contentTypeToExtension: typeof contentTypeToExtension;
    deleteObject: typeof deleteS3Object;
    extractKeyFromUrl: typeof extractKeyFromUrl;
    fetchAndStoreImage: typeof fetchAndStoreImage;
    generateDocumentKey: typeof generateDocumentKey;
    generateImageKey: typeof generateImageKey;
    generatePresignedUploadUrl: typeof generatePresignedUploadUrl;
    getObject: typeof getS3Object;
    getPublicUrl: typeof getR2PublicUrl;
    isOurBucketUrl: typeof isOurBucketUrl;
    upload: typeof uploadToS3;
  };
  externalFetch: {
    fetchResponse: typeof fetchExternalResponse;
    readResponseWithLimit: typeof readResponseWithLimit;
    sanitizeUrl: typeof sanitizeExternalUrl;
    validateUrl: typeof validateExternalHttpUrl;
  };
  shortcode: {
    resolveLive: (
      database: TDatabase,
      ...args: WithoutDatabase<typeof resolveLiveShortcode>
    ) => Promise<string | null>;
    resolveLiveMany: (
      database: TDatabase,
      ...args: WithoutDatabase<typeof resolveLiveShortcodes>
    ) => Promise<Map<string, string>>;
  };
  backgroundTasks: {
    publishImageMetadataExtraction: (
      database: TDatabase,
      ...args: WithoutDatabase<typeof publishImageMetadataExtraction>
    ) => Promise<void>;
    publishImageMetadataExtractions: (
      database: TDatabase,
      ...args: WithoutDatabase<typeof publishImageMetadataExtractions>
    ) => Promise<void>;
  };
}

export const productionImageStoragePorts = {
  repository: {
    publishAttachedImages,
    createPendingImageRecord,
    createPendingImageRecords,
    createUploadedImageRecord,
    cullPendingImages,
    deleteImages,
    discardStagedUploads,
    findAttachmentsByIdempotencyKeys,
    findStagedUploads,
    getImageByKey,
  },
  objectStorage: {
    contentTypeToExtension,
    deleteObject: deleteS3Object,
    extractKeyFromUrl,
    fetchAndStoreImage,
    generateDocumentKey,
    generateImageKey,
    generatePresignedUploadUrl,
    getObject: getS3Object,
    getPublicUrl: getR2PublicUrl,
    isOurBucketUrl,
    upload: uploadToS3,
  },
  externalFetch: {
    fetchResponse: fetchExternalResponse,
    readResponseWithLimit,
    sanitizeUrl: sanitizeExternalUrl,
    validateUrl: validateExternalHttpUrl,
  },
  shortcode: {
    resolveLive: (database, code, entity) =>
      resolveLiveShortcode(database, code, entity),
    resolveLiveMany: (database, codes, entity) =>
      resolveLiveShortcodes(database, codes, entity),
  },
  backgroundTasks: {
    publishImageMetadataExtraction,
    publishImageMetadataExtractions,
  },
} satisfies ImageStoragePorts<Database>;

const PRODUCTION_CULL_ON_PRESIGN_INTERVAL_MS = 60_000;

type ImageStorageOptions = {
  /** Minimum interval between opportunistic PENDING culls on presign (0 = every call). */
  cullOnPresignIntervalMs?: number;
};

const initiatePendingUpload = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  db: TDatabase,
  input: {
    filename: string;
    contentType: string;
    size: number;
    perceptualHash?: string;
    sourceFingerprint?: { hash: string; aspectRatio: number };
    width?: number;
    height?: number;
    source?: "own" | "catalog" | "unknown" | "screenshot";
    sourcePageUrl?: string | null;
    sourceAssetUrl?: string | null;
    sourceName?: string | null;
    wardrobeUploadUserId?: UserId;
  },
  key: string,
  shouldCullPending: () => boolean,
) => {
  // Clean-on-write: the only way a PENDING row outlives its upload is a flow
  // abandoned after this presign step, so the next presign is the natural
  // moment to reap the day-old ones — no sweeper, no schedule. Throttled in
  // production so bulk photo imports do not run 100+ cull scans per minute.
  if (shouldCullPending()) {
    try {
      await cullPendingImageStorageWithPorts(
        ports,
        db,
        CULL_PENDING_IMAGES_DEFAULT_HOURS,
      );
    } catch (error) {
      // SILENT: see the comment above — a failed opportunistic cull must not
      // block the upload it precedes; the next presign call retries it.
      log.error("cull-on-presign failed", { error });
    }
  }
  const url = ports.objectStorage.getPublicUrl(key);
  const createdImage = await ports.repository.createPendingImageRecord(db, {
    filename: input.filename,
    contentType: input.contentType,
    size: input.size,
    key,
    perceptualHash: input.perceptualHash,
    sourceFingerprint: input.sourceFingerprint,
    width: input.width,
    height: input.height,
    source: input.source,
    sourcePageUrl: input.sourcePageUrl,
    sourceAssetUrl: input.sourceAssetUrl,
    sourceName: input.sourceName,
    wardrobeUploadUserId: input.wardrobeUploadUserId,
  });
  const uploadUrl = await ports.objectStorage.generatePresignedUploadUrl({
    key,
    contentType: input.contentType,
  });

  return {
    uploadUrl,
    imageId: parseShortcodeFor("image", createdImage.shortcode),
    key,
    url,
  };
};

// Allocate readable document keys consistently for every upload path. When a
// folder is supplied, it is the owning entity's public shortcode. The image
// table is authoritative for collisions and includes soft-deleted rows, whose
// R2 objects may still exist.
const allocateDocumentKey = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  db: TDatabase,
  filename: string,
  folder?: string,
): Promise<string> => {
  let key = ports.objectStorage.generateDocumentKey(filename, folder);
  if (await ports.repository.getImageByKey(db, key)) {
    const dot = filename.lastIndexOf(".");
    const deduped =
      dot > 0
        ? `${filename.slice(0, dot)}-${Date.now()}${filename.slice(dot)}`
        : `${filename}-${Date.now()}`;
    key = ports.objectStorage.generateDocumentKey(deduped, folder);
  }
  return key;
};

// Server-side MCP attempts may race and a losing attempt is required to delete
// only its own object. Unlike browser document uploads, readable keys are not
// worth sharing here: append a UUID before allocation to make that guarantee.
const allocateAttachmentDocumentKey = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  db: TDatabase,
  filename: string,
  folder: string,
): Promise<string> => {
  const dot = filename.lastIndexOf(".");
  const attemptFilename =
    dot > 0
      ? `${filename.slice(0, dot)}-${crypto.randomUUID()}${filename.slice(dot)}`
      : `${filename}-${crypto.randomUUID()}`;
  return await allocateDocumentKey(ports, db, attemptFilename, folder);
};

const initiateImageUploadWithoutEntityWithPorts = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  db: TDatabase,
  input: InitiateUploadWithoutEntityInput & { wardrobeUploadUserId?: UserId },
  shouldCullPending: () => boolean,
) => {
  return initiatePendingUpload(
    ports,
    db,
    input,
    ports.objectStorage.generateImageKey(input.filename),
    shouldCullPending,
  );
};

const initiateDocumentUploadWithPorts = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  db: TDatabase,
  input: InitiateDocumentUploadInput,
  shouldCullPending: () => boolean,
) => {
  const key = await allocateDocumentKey(
    ports,
    db,
    input.filename,
    input.folder,
  );
  return initiatePendingUpload(ports, db, input, key, shouldCullPending);
};

/**
 * A PENDING row for a Browser Companion upload, under the caller's
 * transaction (the grant fence that also reserves it). Every upload gets its
 * own object key, a fresh UUID in it, so a presigned PUT never targets a key
 * an earlier upload used, even after that upload's row is gone. Presign with
 * {@link presignStagedUploadWithPorts} only once the transaction committed.
 */
const stageBrowserUploadsWithPorts = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  db: TDatabase,
  files: BrowserMediaUploadInput["files"],
) => {
  const records = await Promise.all(
    files.map(async (file, index) => {
      const filename =
        file.filename ??
        `browser-clip-${index + 1}.${file.contentType === PDF_CONTENT_TYPE ? "pdf" : file.contentType.split("/")[1]}`;
      const key =
        file.contentType === PDF_CONTENT_TYPE
          ? await allocateAttachmentDocumentKey(
              ports,
              db,
              filename,
              "browser-companion",
            )
          : ports.objectStorage.generateImageKey(filename);
      return {
        filename,
        key,
        contentType: file.contentType,
        size: file.byteLength,
      };
    }),
  );
  const created = await ports.repository.createPendingImageRecords(db, records);
  return records.map(({ key, contentType, size }, index) => {
    const row = created[index];
    if (!row) throw new Error("Incomplete browser upload batch");
    return {
      id: parseEntityId("image", row.id),
      imageId: parseShortcodeFor("image", row.shortcode),
      key,
      contentType,
      byteLength: size,
    };
  });
};

const presignStagedUploadWithPorts = <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  staged: { key: string; contentType: string },
): Promise<string> =>
  ports.objectStorage.generatePresignedUploadUrl({
    key: staged.key,
    contentType: staged.contentType,
  });

const importImageFromUrlWithPorts = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  db: TDatabase,
  params: { sourceUrl: string; filenamePrefix: string },
): Promise<{
  imageId: ImageShortcode;
  key: string;
  url: string;
  /** This call inserted the Image row, so a caller may safely roll it back. */
  created: boolean;
} | null> => {
  if (ports.objectStorage.isOurBucketUrl(params.sourceUrl)) {
    const key = ports.objectStorage.extractKeyFromUrl(params.sourceUrl);
    if (key) {
      const existing = await ports.repository.getImageByKey(db, key);
      if (existing) {
        return {
          imageId: parseShortcodeFor("image", existing.shortcode),
          key: existing.key,
          url: existing.url,
          created: false,
        };
      }

      // `contentType` is a placeholder here — the key is reused from our own
      // bucket with no re-fetch, so there are no bytes to extract metadata
      // from; never `image/*`, so no extraction task is worth publishing.
      const createdImage = await ports.repository.createUploadedImageRecord(
        db,
        {
          key,
          filename: params.filenamePrefix,
          size: 0,
          contentType: "application/octet-stream",
        },
      );
      return {
        imageId: parseShortcodeFor("image", createdImage.shortcode),
        key,
        url: ports.objectStorage.getPublicUrl(key),
        created: true,
      };
    }
  }

  ports.externalFetch.validateUrl(params.sourceUrl);

  const stored = await ports.objectStorage.fetchAndStoreImage(
    params.sourceUrl,
    params.filenamePrefix,
  );
  if (!stored) {
    return null;
  }

  let createdImage: { id: string; shortcode: string };
  try {
    const response = await ports.objectStorage.getObject(stored.key);
    if (!response.ok)
      throw new Error(`Imported image read failed: ${response.status}`);
    const bytes = await ports.externalFetch.readResponseWithLimit(
      response,
      MAX_IMAGE_UPLOAD_BYTES,
    );
    createdImage = await ports.repository.createUploadedImageRecord(db, {
      key: stored.key,
      filename: `${params.filenamePrefix}.${ports.objectStorage.contentTypeToExtension(stored.contentType)}`,
      size: stored.size,
      contentType: stored.contentType,
      source: "catalog",
      sourceAssetUrl: params.sourceUrl,
      sha256: await sha256Hex(bytes),
    });
  } catch (error) {
    // SILENT: this is rollback for the DB-record failure being rethrown
    // below (`error`); losing the rollback itself only strands the R2
    // object, and must not replace the original failure.
    await ports.objectStorage.deleteObject(stored.key).catch((cleanupError) => {
      log.error("Failed to roll back imported image object", {
        error: cleanupError,
      });
    });
    throw error;
  }

  await ports.backgroundTasks.publishImageMetadataExtraction(
    db,
    parseEntityId("image", createdImage.id),
    stored.contentType,
    "image.importFromUrl",
  );

  return {
    imageId: parseShortcodeFor("image", createdImage.shortcode),
    key: stored.key,
    url: stored.url,
    created: true,
  };
};

// `data:<type>;base64,<payload>` — capture the (optional) inline type, the
// base64 marker, and the payload. Only base64 data: URIs are supported.
const DATA_URI_RE = /^data:([^;,]*)(;base64)?,([\s\S]*)$/;

interface DecodedBase64File {
  bytes: Buffer;
  contentType: string | undefined;
}

function decodeBase64File(
  data: string,
  fallbackContentType: string | undefined,
): DecodedBase64File {
  const match = DATA_URI_RE.exec(data.trim());
  if (match) {
    const [, inlineType, base64Flag, payload] = match;
    if (!base64Flag) {
      throw createAppError(
        "IMAGE_ATTACH_FAILED",
        "Only base64 data: URIs are supported",
      );
    }
    if (
      inlineType &&
      fallbackContentType &&
      inlineType.toLowerCase() !== fallbackContentType.toLowerCase()
    ) {
      throw createAppError(
        "IMAGE_ATTACH_FAILED",
        "Data URI content type conflicts with contentType",
      );
    }
    return {
      bytes: Buffer.from(payload ?? "", "base64"),
      contentType: inlineType || fallbackContentType,
    };
  }
  return {
    bytes: Buffer.from(data, "base64"),
    contentType: fallbackContentType,
  };
}

/**
 * Stage a file for attachment: mint a PENDING image row and presign its PUT.
 *
 * The staged object is scratch space, not the attachment. `attachFileToEntity`
 * reads it back and runs the SAME pipeline every other input mode runs — size
 * and content-type checks, integrity inspection, the transactional insert — and
 * then discards the staging row and its object. Doing it that way rather than
 * promoting the PENDING row in place is the whole point: nothing about the
 * validated path becomes conditional on how the bytes arrived, so a client that
 * PUTs a 400MB file or a mislabelled one fails exactly where a base64 caller
 * would.
 *
 * An abandoned staging row needs no special handling — PENDING with no
 * association is precisely what `findCullablePendingImages` already sweeps.
 */
const createFileUploadWithPorts = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  db: TDatabase,
  input: CreateFileUploadInput,
  shouldCullPending: () => boolean,
): Promise<CreateFileUploadResponse> => {
  const contentType = input.contentType.toLowerCase();
  const isDocument = contentType === PDF_CONTENT_TYPE;
  if (
    !isDocument &&
    contentType !== "application/octet-stream" &&
    !ALLOWED_IMAGE_TYPES.some((allowedType) => allowedType === contentType)
  ) {
    throw createAppError(
      "IMAGE_UPLOAD_FAILED",
      `Unsupported content type: ${contentType}`,
    );
  }
  if (input.size > MAX_IMAGE_UPLOAD_BYTES) {
    throw createAppError(
      "IMAGE_UPLOAD_FAILED",
      `File exceeds ${MAX_IMAGE_UPLOAD_BYTES} bytes`,
    );
  }

  const key = isDocument
    ? await allocateAttachmentDocumentKey(
        ports,
        db,
        input.filename,
        input.entityId,
      )
    : ports.objectStorage.generateImageKey(input.filename);
  const { uploadUrl, imageId } = await initiatePendingUpload(
    ports,
    db,
    { filename: input.filename, contentType, size: input.size },
    key,
    shouldCullPending,
  );
  return { uploadId: imageId, uploadUrl };
};

/**
 * Check a staged upload before reading its bytes.
 *
 * The PENDING/unassociated check is not a formality. `attachFileToEntity`
 * discards the staging row on success, and that discard is a HARD delete —
 * so an `uploadId` naming an already-attached image would duplicate the
 * attachment and then destroy the original. That mixup is easy to make rather
 * than exotic: `image.attach_file` RETURNS an `imageId` and
 * `image.create_file_upload` returns an `uploadId`, both `IMG-` codes over the
 * same table, so a retry that reaches for the wrong one looks identical.
 * Requiring the staged state turns it into a clean error.
 */
const checkStagedUpload = (
  uploadId: string,
  staged: StagedUploadRow | undefined,
  /** Set only by the Browser Companion's reservation-consuming attach. */
  browserKey?: BrowserUploadKey,
  wardrobeUploadUserId?: UserId,
): StagedUploadRow => {
  if (!staged)
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      `Upload ${uploadId} not found. Call image.create_file_upload first.`,
    );
  if (staged.status !== "PENDING" || staged.attachedEntityKind !== null) {
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      `${uploadId} is not a staged upload — it is an existing ${staged.attachedEntityKind ?? "stored"} file. ` +
        "Pass the uploadId returned by image.create_file_upload, not an imageId from a previous image.attach_file.",
    );
  }
  if ((staged.wardrobeUploadUserId ?? undefined) !== wardrobeUploadUserId)
    throw createAppError(
      "IMAGE_UPLOAD_RESERVED",
      "This upload is reserved for a Wardrobe save.",
    );
  // A Browser Companion upload belongs to the member and key it was
  // presigned for, under that companion's own size cap: a generic attach or
  // promotion never takes it, and the companion only through the same key
  // while its reservation is unconsumed.
  const { reservation } = staged;
  if (
    reservation &&
    (!browserKey ||
      reservation.consumed ||
      reservation.userId !== browserKey.userId ||
      reservation.ledgerPartyId !== browserKey.ledgerPartyId ||
      reservation.grantId !== browserKey.grantId)
  )
    throw createAppError(
      "IMAGE_UPLOAD_RESERVED",
      `Upload ${uploadId} is reserved for a Browser Companion clip; only that browser attaches it.`,
    );
  if (browserKey && !reservation)
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      `Upload ${uploadId} not found. Call image.create_file_upload first.`,
    );
  return staged;
};

/**
 * Bytes on their way in: the trusted size, when the transport states one, is
 * known before the body is read, so a batch can bound what it holds at once.
 */
type OpenedAttachmentSource = {
  size: number | undefined;
  read: (limit: number) => Promise<AttachmentSource>;
  cancel: () => Promise<void>;
};

const mapExternalFetchError = (error: unknown): never => {
  if (error instanceof ExternalFetchError)
    throw createAppError("IMAGE_ATTACH_FAILED", error.message, error);
  throw error;
};

const responseSize = (response: Response) => {
  const length = response.headers.get("content-length");
  const size = length === null ? NaN : Number(length);
  return Number.isSafeInteger(size) && size >= 0 ? size : undefined;
};

const cancelResponse = (response: Response) =>
  response.body?.cancel().catch(() => undefined) ?? Promise.resolve();

/** Open a checked staged upload's stored object without reading its body. */
const openStagedSource = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  uploadId: string,
  staged: StagedUploadRow,
): Promise<OpenedAttachmentSource> => {
  const response = await ports.objectStorage.getObject(staged.key);
  if (!response.ok) {
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      `Upload ${uploadId} has no stored object — the presigned PUT did not complete.`,
    );
  }
  const size = responseSize(response);
  if (size !== undefined && size > MAX_IMAGE_UPLOAD_BYTES) {
    await cancelResponse(response);
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      `File exceeds ${MAX_IMAGE_UPLOAD_BYTES} bytes`,
    );
  }
  return {
    size,
    cancel: () => cancelResponse(response),
    read: async (limit) => {
      const bytes = await ports.externalFetch
        .readResponseWithLimit(response, limit)
        .catch(mapExternalFetchError);
      return {
        bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        // The declared type, not the response's: R2 echoes whatever the PUT
        // set, and the downstream allowlist + `inspectImageFile` are what
        // actually decide whether the bytes are what they claim to be.
        contentType: staged.contentType,
        sourceFilename: staged.filename,
        stagedImageId: staged.id,
        stagedKey: staged.key,
      };
    },
  };
};

/**
 * Read a staged upload's bytes back out of R2. Returns the resolved uuid so
 * the caller's cleanup can hard-delete the staging row without resolving the
 * code a second time.
 */
const readStagedUpload = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  db: TDatabase,
  uploadId: string,
  /** Set only by the Browser Companion's reservation-consuming attach. */
  browserKey?: BrowserUploadKey,
  wardrobeUploadUserId?: UserId,
): Promise<{
  bytes: Buffer;
  contentType: string;
  filename: string;
  stagedImageId: ImageId;
  stagedKey: string;
}> => {
  const rows = await ports.repository.findStagedUploads(db, [uploadId]);
  const staged = checkStagedUpload(
    uploadId,
    rows.get(uploadId),
    browserKey,
    wardrobeUploadUserId,
  );
  const opened = await openStagedSource(ports, uploadId, staged);
  const source = await opened.read(MAX_IMAGE_UPLOAD_BYTES);
  return {
    bytes: source.bytes,
    contentType: staged.contentType,
    filename: staged.filename,
    stagedImageId: staged.id,
    stagedKey: staged.key,
  };
};

type AttachmentSource = {
  bytes: Buffer;
  contentType: string | undefined;
  sourceFilename?: string;
  stagedImageId?: ImageId;
  stagedKey?: string;
};

const openUrlAttachmentSource = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  input: Pick<McpAttachFileInput, "url" | "contentType">,
): Promise<OpenedAttachmentSource> => {
  try {
    const url = ports.externalFetch.validateUrl(input.url ?? "");
    const response = await ports.externalFetch.fetchResponse(url);
    if (!response.ok) {
      throw createAppError(
        "IMAGE_ATTACH_FAILED",
        `Failed to fetch ${ports.externalFetch.sanitizeUrl(url)}: ${response.status}`,
      );
    }
    return {
      size: responseSize(response),
      cancel: () => cancelResponse(response),
      read: async () => {
        const bytes = Buffer.from(
          await ports.externalFetch
            .readResponseWithLimit(response, MAX_IMAGE_UPLOAD_BYTES)
            .catch(mapExternalFetchError),
        );
        const header = response.headers
          .get("content-type")
          ?.split(";", 1)[0]
          ?.trim();
        const responseContentType =
          header?.toLowerCase() === "application/octet-stream"
            ? undefined
            : header;
        if (
          input.contentType &&
          responseContentType &&
          input.contentType.toLowerCase() !== responseContentType.toLowerCase()
        ) {
          throw createAppError(
            "IMAGE_ATTACH_FAILED",
            "contentType conflicts with the URL response Content-Type",
          );
        }
        return {
          bytes,
          contentType: responseContentType ?? input.contentType ?? header,
          sourceFilename: new URL(url).pathname.split("/").pop() || undefined,
        };
      },
    };
  } catch (error) {
    return mapExternalFetchError(error);
  }
};

const readUrlAttachmentSource = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  input: Pick<McpAttachFileInput, "url" | "contentType">,
): Promise<AttachmentSource> =>
  (await openUrlAttachmentSource(ports, input)).read(MAX_IMAGE_UPLOAD_BYTES);

/** Open one attachment input's bytes: a checked staged upload, a URL, or inline data. */
const openAttachmentSource = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  input: McpAttachFileInput,
  staged: StagedUploadRow | undefined,
): Promise<OpenedAttachmentSource> => {
  if (input.uploadId) {
    return openStagedSource(
      ports,
      input.uploadId,
      checkStagedUpload(input.uploadId, staged),
    );
  }
  if (input.data) {
    const decoded = decodeBase64File(input.data, input.contentType);
    return {
      size: decoded.bytes.length,
      cancel: async () => undefined,
      read: async () => decoded,
    };
  }
  if (input.url) return openUrlAttachmentSource(ports, input);
  throw createAppError(
    "IMAGE_ATTACH_FAILED",
    "Provide exactly one of `url`, `data`, or `uploadId`",
  );
};

const validateAttachmentSource = async (source: AttachmentSource) => {
  if (!source.contentType) {
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      "contentType is required for base64 data (or use a data: URI)",
    );
  }
  const contentType = source.contentType.toLowerCase();
  const isDocument = contentType === PDF_CONTENT_TYPE;
  if (
    !isDocument &&
    contentType !== "application/octet-stream" &&
    !ALLOWED_IMAGE_TYPES.some((allowedType) => allowedType === contentType)
  ) {
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      `Unsupported content type: ${contentType}`,
    );
  }
  if (source.bytes.length === 0) {
    throw createAppError("IMAGE_ATTACH_FAILED", "File is empty");
  }
  if (source.bytes.length > MAX_IMAGE_UPLOAD_BYTES) {
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      `File exceeds ${MAX_IMAGE_UPLOAD_BYTES} bytes`,
    );
  }
  const inspected = await inspectImageFile(source.bytes, contentType);
  return {
    contentType: inspected.contentType,
    isDocument: inspected.contentType === PDF_CONTENT_TYPE,
    inspected,
  };
};

const attachmentResponse = <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  row: AttachedImageRecord,
  input: McpAttachFileInput,
  reused: boolean,
  cleanupWarning?: string,
): AttachFileResponse => {
  const response: AttachFileResponse = {
    imageId: parseShortcodeFor("image", row.shortcode),
    url: ports.objectStorage.getPublicUrl(row.key),
    filename: row.filename,
    contentType: row.contentType,
    kind: row.contentType === PDF_CONTENT_TYPE ? "document" : "image",
    entityKind: input.entityKind,
    entityId: input.entityId,
    // The key lives on the attachment (ADR 0006); a reuse matched this one.
    idempotencyKey: input.idempotencyKey ?? null,
    reused,
  };
  if (cleanupWarning) response.cleanupWarning = cleanupWarning;
  return response;
};

async function prepareAttachmentFile<TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  db: TDatabase,
  input: Pick<
    McpAttachFileInput,
    | "contentType"
    | "filename"
    | "expectedBytes"
    | "expectedSha256"
    | "source"
    | "sourcePageUrl"
    | "sourceAssetUrl"
    | "sourceName"
    | "url"
  > &
    // Absent for a standalone upload, which has no owner whose role could
    // refuse a document yet.
    Partial<Pick<McpAttachFileInput, "entityKind">>,
  source: AttachmentSource,
  folder: string,
): Promise<ValidatedAttachmentFile> {
  if (
    input.contentType &&
    source.contentType &&
    input.contentType.toLowerCase() !== source.contentType.toLowerCase()
  ) {
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      "Staged file MIME type differs from saved evidence",
    );
  }
  const { contentType, isDocument, inspected } =
    await validateAttachmentSource(source);
  if (
    isDocument &&
    input.entityKind !== undefined &&
    attachmentRoleForEntity(input.entityKind) !== "attachment"
  ) {
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      "Covers and logos require an image, not a document",
    );
  }
  if (
    input.expectedBytes !== undefined &&
    source.bytes.length !== input.expectedBytes
  ) {
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      `File size differs from saved evidence: expected ${input.expectedBytes}, received ${source.bytes.length}`,
    );
  }
  if (
    input.expectedSha256 !== undefined &&
    inspected.sha256 !== input.expectedSha256
  ) {
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      `File hash differs from saved evidence: expected ${input.expectedSha256}, received ${inspected.sha256}`,
    );
  }

  // Allocate the final key, then register it before writing bytes.
  const extension = isDocument
    ? "pdf"
    : ports.objectStorage.contentTypeToExtension(contentType);
  const filename = filenameForContentType(
    input.filename ?? source.sourceFilename ?? `attachment.${extension}`,
    contentType,
  );
  const key = isDocument
    ? await allocateAttachmentDocumentKey(ports, db, filename, folder)
    : ports.objectStorage.generateImageKey(filename);

  // A URL-fetched file defaults to "catalog" (it came from somewhere else on
  // the web), never "unknown" — the caller only falls back to "unknown" when
  // there is truly no signal at all.
  const defaultSource = input.url ? "catalog" : "unknown";
  return {
    key,
    filename,
    size: source.bytes.length,
    ...inspected,
    source: input.source ?? defaultSource,
    sourcePageUrl: input.sourcePageUrl ?? null,
    sourceAssetUrl: input.sourceAssetUrl ?? input.url ?? null,
    sourceName: input.sourceName ?? null,
    provenanceEvidence: input.url ? { basis: "import-url" as const } : null,
  };
}

/** The PENDING row that makes a file's object discoverable before it is written. */
const pendingRecordOf = (file: ValidatedAttachmentFile) => ({
  key: file.key,
  filename: file.filename,
  contentType: file.contentType,
  size: file.size,
  source: file.source,
  sourcePageUrl: file.sourcePageUrl,
  sourceAssetUrl: file.sourceAssetUrl,
  sourceName: file.sourceName,
});

/**
 * Validate a file and register it before writing its object, so a process
 * interruption between R2 and association remains discoverable by the
 * existing PENDING sweep.
 */
async function reserveAttachmentFile<TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  db: TDatabase,
  input: Parameters<typeof prepareAttachmentFile>[2],
  source: AttachmentSource,
  folder: string,
): Promise<PreparedFileAttachment> {
  const file = await prepareAttachmentFile(ports, db, input, source, folder);
  const [pending] = await ports.repository.createPendingImageRecords(db, [
    pendingRecordOf(file),
  ]);
  if (!pending) throw new Error("Pending image was not persisted");
  return { ...file, pendingImageId: parseEntityId("image", pending.id) };
}

type PreparedFileAttachment = AttachedImagePublication["params"] & {
  pendingImageId: ImageId;
};

type ValidatedAttachmentFile = Omit<PreparedFileAttachment, "pendingImageId">;

/** Upload outside the publication transaction. The pending-image culler owns abandoned attempts. */
export async function stagePurchaseAttachment(
  db: Database,
  input: { bytes: Uint8Array; filename: string; contentType: string },
): Promise<PreparedFileAttachment> {
  assertImageIoOutsideTransaction(db);
  const bytes = Buffer.from(input.bytes);
  const record = await reserveAttachmentFile(
    productionImageStoragePorts,
    db,
    {
      entityKind: "purchase",
      filename: input.filename,
      contentType: input.contentType,
    },
    { bytes, contentType: input.contentType },
    "retained-mail",
  );
  await productionImageStoragePorts.objectStorage.upload({
    key: record.key,
    body: bytes,
    contentType: record.contentType,
  });
  return record;
}

/** Publish only verified metadata and the association under the caller's transaction. */
export async function linkStagedPurchaseAttachment(
  db: Database,
  record: PreparedFileAttachment,
  purchaseId: PurchaseId,
  idempotencyKey: string,
): Promise<ImageId> {
  const attached = await createOrReuseAttachedImage(
    db,
    { ...record, idempotencyKey },
    parseEntityRef("purchase", purchaseId),
  );
  if (!attached.reused && record.contentType !== PDF_CONTENT_TYPE)
    await publishImageMetadataExtraction(
      db,
      record.pendingImageId,
      record.contentType,
      "image.attachFile",
    );
  return attached.row.id;
}

/**
 * Promote a bound upload onto an entity under the caller's transaction, so
 * the attachment commits or rolls back with the caller's other writes. After
 * commit, release the binding as `attached` (or `unused` when `reused`) and
 * delete `detachedImageKeys`; on rollback, release it as `failed`.
 */
export async function linkBoundImageUpload(
  db: Database,
  bound: BoundImageUpload,
  entity: AttachableImageRef,
  options: {
    documentKind?: PurchaseDocumentKind;
    actor?: ActorContext;
    evidenceRef?: string;
    sourcePageUrl?: string | null;
  } = {},
): Promise<{
  imageId: ImageShortcode;
  reused: boolean;
  detachedImageKeys: string[];
}> {
  const created = await createOrReuseAttachedImage(
    db,
    {
      ...bound.record,
      evidenceRef: options.evidenceRef,
      sourcePageUrl:
        options.sourcePageUrl === undefined
          ? bound.record.sourcePageUrl
          : options.sourcePageUrl,
    },
    entity,
    options.documentKind,
    options.actor,
  );
  if (!created.reused && bound.record.contentType !== PDF_CONTENT_TYPE)
    await publishImageMetadataExtraction(
      db,
      bound.record.pendingImageId,
      bound.record.contentType,
      "image.attachFile",
    );
  return {
    imageId: parseShortcodeFor("image", created.row.shortcode),
    reused: created.reused,
    detachedImageKeys: created.detachedImageKeys ?? [],
  };
}

/**
 * A catalog cover ready for publication. `existing` names an Image already in
 * our bucket: it is shared, so publication only adds an owner and discard never
 * deletes it. `staged` is a PENDING row plus the object this attempt uploaded;
 * the attempt owns both until publication promotes them.
 */
export type StagedCatalogImage =
  | { kind: "existing"; imageId: ImageId; sourceUrl: string }
  | { kind: "staged"; record: PreparedFileAttachment; sourceUrl: string };

const discardStagedCatalogImageWithPorts = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  db: TDatabase,
  staged: StagedCatalogImage,
): Promise<void> => {
  if (staged.kind !== "staged") return;
  try {
    await ports.objectStorage.deleteObject(staged.record.key);
    await ports.repository.deleteImages(db, [staged.record.pendingImageId]);
  } catch (error) {
    // SILENT: the PENDING row stays unassociated, so the pending-image cull
    // (daily maintenance, presign, `image.cullPendingImages`) reaps the row
    // and its object; a failed discard must not mask the refusal behind it.
    log.error("Failed to discard staged catalog image", { error });
  }
};

/**
 * Fetch a catalog image and stage it outside any transaction, reusing an
 * Image our bucket already holds. Validation, key allocation and the PENDING
 * registration are the attachment pipeline's own, so an interrupted attempt is
 * what the pending-image cull already sweeps.
 */
const stageCatalogImageWithPorts = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  db: TDatabase,
  input: { sourceUrl: string; filename: string },
): Promise<StagedCatalogImage> => {
  const { sourceUrl } = input;
  if (ports.objectStorage.isOurBucketUrl(sourceUrl)) {
    const key = ports.objectStorage.extractKeyFromUrl(sourceUrl);
    const existing = key ? await ports.repository.getImageByKey(db, key) : null;
    const imageId = existing
      ? await ports.shortcode.resolveLive(db, existing.shortcode, "image")
      : null;
    if (imageId)
      return {
        kind: "existing",
        imageId: parseEntityId("image", imageId),
        sourceUrl,
      };
  }
  const source = await readUrlAttachmentSource(ports, { url: sourceUrl });
  const record = await reserveAttachmentFile(
    ports,
    db,
    { entityKind: "product", url: sourceUrl, filename: input.filename },
    source,
    "catalog",
  );
  const staged: StagedCatalogImage = { kind: "staged", record, sourceUrl };
  if (record.contentType === PDF_CONTENT_TYPE) {
    await discardStagedCatalogImageWithPorts(ports, db, staged);
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      "The catalog cover is a document, not an image",
    );
  }
  try {
    await ports.objectStorage.upload({
      key: record.key,
      body: source.bytes,
      contentType: record.contentType,
    });
  } catch (error) {
    await discardStagedCatalogImageWithPorts(ports, db, staged);
    throw error;
  }
  return staged;
};

/**
 * Publish a staged catalog image to a Product's gallery under the caller's
 * transaction: promotion, association, audit and change capture commit
 * together with whatever the caller records beside them.
 */
export async function linkStagedCatalogImageToProduct(
  db: Database,
  staged: StagedCatalogImage,
  productId: ProductId,
  actor: ActorContext,
): Promise<ImageId> {
  if (staged.kind === "existing") {
    await attachExistingImageToProduct(db, productId, staged.imageId, actor);
    return staged.imageId;
  }
  const attached = await createOrReuseAttachedImage(
    db,
    { ...staged.record, purpose: "item" },
    parseEntityRef("product", productId),
    undefined,
    actor,
  );
  const imageId = parseEntityId("image", attached.row.id);
  await publishImageMetadataExtraction(
    db,
    imageId,
    staged.record.contentType,
    "product.coverLookup",
  );
  await scheduleAutomaticSubjectLiftIfEligible(db, [imageId]);
  return imageId;
}

/** One attachment's result: its response, or the refusal that stopped it alone. */
export type AttachFileOutcome =
  | { ok: true; response: AttachFileResponse }
  | {
      ok: false;
      error: unknown;
      /**
       * The shared publication transaction failed and rolled back, so the
       * file attached nothing and its uploads were removed: rerunning it on
       * its own repeats nothing that committed.
       */
      unpublished?: true;
    };

// A batch holds at most this many verified bytes between reading its files
// and writing their objects; a larger file travels alone.
const ATTACHMENT_WAVE_BYTES = 24 * 1024 * 1024;
const ATTACHMENT_WAVE_FILES = 8;
const ATTACHMENT_IO_CONCURRENCY = 4;

type ResolvedAttachment = {
  index: number;
  input: McpAttachFileInput;
  entity: AttachableImageRef;
};

type UploadedAttachment = ResolvedAttachment & {
  record: PreparedFileAttachment;
  source: Omit<AttachmentSource, "bytes">;
};

const attachFailure = (error: unknown): AttachFileOutcome => ({
  ok: false,
  error,
});

/**
 * The losing upload of an idempotency race, then the staging rows and objects
 * that served their purpose — the attachment owns its own copy. Best-effort:
 * `findCullablePendingImages` sweeps an unassociated PENDING row anyway, so a
 * failure here strands bytes for a day rather than leaking them, and must not
 * fail an attachment that succeeded.
 */
const retireConsumedUploads = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  db: TDatabase,
  attached: ReadonlyArray<{
    item: UploadedAttachment;
    response: AttachFileResponse;
  }>,
  /** Pending rows whose objects are already gone. */
  discardIds: readonly ImageId[],
  warn: (index: number, warning: string) => void,
) => {
  const retired: Array<{
    index: number;
    key: string;
    id: ImageId;
    warning: string;
  }> = [];
  for (const { item, response } of attached) {
    if (response.reused)
      retired.push({
        index: item.index,
        key: item.record.key,
        id: item.record.pendingImageId,
        warning:
          "The attachment was reused, but its redundant upload could not be cleaned up.",
      });
    if (item.source.stagedImageId && item.source.stagedKey)
      retired.push({
        index: item.index,
        key: item.source.stagedKey,
        id: item.source.stagedImageId,
        warning:
          "The attachment succeeded, but its staged upload could not be cleaned up.",
      });
  }
  const removedObjects = await mapConcurrently(
    retired,
    ATTACHMENT_IO_CONCURRENCY,
    async (entry) => {
      try {
        await ports.objectStorage.deleteObject(entry.key);
        return entry;
      } catch (cleanupError) {
        // SILENT: see above; `cleanupWarning` already tells the caller.
        log.error("Failed to clean up consumed upload", {
          error: cleanupError,
        });
        warn(entry.index, entry.warning);
        return null;
      }
    },
  );
  const discarded = removedObjects.filter((entry) => entry !== null);
  const rowIds = [...discardIds, ...discarded.map((entry) => entry.id)];
  if (rowIds.length === 0) return;
  try {
    await ports.repository.discardStagedUploads(db, rowIds);
  } catch (cleanupError) {
    // SILENT: see above; `cleanupWarning` already tells the caller.
    log.error("Failed to discard consumed uploads", { error: cleanupError });
    for (const entry of discarded) warn(entry.index, entry.warning);
  }
};

/**
 * Store files in R2 and associate each with a product / recipe / location /
 * project / purchase, in request order. Three input modes — base64 bytes, a
 * URL the server fetches, or a `uploadId` from {@link createFileUpload} that
 * the client already PUT to R2 — converge on one pipeline after the bytes are
 * in hand, so the allowlist, size limits, integrity inspection, and
 * idempotency apply to all three identically. Unlike {@link importImageFromUrl}
 * (image-only), this also accepts PDFs, so it drives the bytes path directly
 * rather than reusing that helper.
 *
 * Database work is set-based: targets, idempotency winners and staged uploads
 * are each read once for the batch; bytes are read, verified and written to
 * R2 with bounded concurrency before any write transaction opens; then one
 * transaction publishes every file under its target lock, one metadata hand-off
 * follows, and one discard retires the rows the batch consumed. A refusal
 * stops only its own file.
 */
const attachFilesWithPorts = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  db: TDatabase,
  inputs: readonly McpAttachFileInput[],
  actor?: ActorContext,
  /** A single file's turn among an ordered batch's per-item publications. */
  publicationTurn?: Promise<void>,
): Promise<AttachFileOutcome[]> => {
  const outcomes: (AttachFileOutcome | undefined)[] = inputs.map(
    () => undefined,
  );
  const turn = inputs.length === 1 ? publicationTurn : undefined;

  // Fail a bad target id before we touch R2, so we never orphan an object.
  const codesByKind = new Map<AttachableImageEntity, string[]>();
  for (const input of inputs)
    codesByKind.set(input.entityKind, [
      ...(codesByKind.get(input.entityKind) ?? []),
      input.entityId,
    ]);
  const resolvedByKind = new Map<AttachableImageEntity, Map<string, string>>();
  for (const [kind, codes] of codesByKind)
    resolvedByKind.set(
      kind,
      await ports.shortcode.resolveLiveMany(db, codes, kind),
    );
  let pending: ResolvedAttachment[] = [];
  for (const [index, input] of inputs.entries()) {
    const entityId = resolvedByKind.get(input.entityKind)?.get(input.entityId);
    if (!entityId) {
      outcomes[index] = attachFailure(
        createAppError(
          "IMAGE_ATTACH_FAILED",
          `${input.entityKind} ${input.entityId} not found`,
        ),
      );
      continue;
    }
    pending.push({
      index,
      input,
      entity: parseEntityRef(input.entityKind, entityId),
    });
  }

  // A cheap retry can return before fetching/uploading bytes. The same lookup
  // runs under the target-row lock in the repo to close the upload race.
  const winners = await ports.repository.findAttachmentsByIdempotencyKeys(
    db,
    pending.flatMap(({ entity, input }) =>
      input.idempotencyKey
        ? [{ entity, idempotencyKey: input.idempotencyKey }]
        : [],
    ),
  );
  pending = pending.filter(({ index, entity, input }) => {
    const winner = input.idempotencyKey
      ? winners.get(`${entity.id}\u0000${input.idempotencyKey}`)
      : undefined;
    if (!winner) return true;
    outcomes[index] = {
      ok: true,
      response: attachmentResponse(ports, winner, input, true),
    };
    return false;
  });

  const uploadIds = pending.flatMap(({ input }) =>
    input.uploadId ? [input.uploadId] : [],
  );
  const stagedUploads =
    uploadIds.length > 0
      ? await ports.repository.findStagedUploads(db, uploadIds)
      : new Map<string, StagedUploadRow>();

  // Read and verify bytes in waves that bound what the batch holds, register
  // each wave's PENDING rows before writing its objects, then release them.
  const uploaded: UploadedAttachment[] = [];
  const discardIds: ImageId[] = [];
  let cursor = 0;
  while (cursor < pending.length) {
    const wave: Array<{ item: ResolvedAttachment; source: AttachmentSource }> =
      [];
    let waveBytes = 0;
    let full = false;
    while (!full && cursor < pending.length) {
      const chunk = pending.slice(
        cursor,
        cursor +
          Math.min(
            ATTACHMENT_IO_CONCURRENCY,
            ATTACHMENT_WAVE_FILES - wave.length,
          ),
      );
      const opened = await mapConcurrently(
        chunk,
        ATTACHMENT_IO_CONCURRENCY,
        async (
          item,
        ): Promise<
          | { item: ResolvedAttachment; opened: OpenedAttachmentSource }
          | { item: ResolvedAttachment; error: unknown }
        > => {
          // URL and inline sources lack a trusted size before reading the body.
          if (turn && !item.input.uploadId) await turn;
          try {
            return {
              item,
              opened: await openAttachmentSource(
                ports,
                item.input,
                item.input.uploadId
                  ? stagedUploads.get(item.input.uploadId)
                  : undefined,
              ),
            };
          } catch (error) {
            return { item, error };
          }
        },
      );
      const admitted: Array<{
        item: ResolvedAttachment;
        opened: OpenedAttachmentSource;
      }> = [];
      for (const [position, entry] of opened.entries()) {
        if (full) {
          if ("opened" in entry) await entry.opened.cancel();
          continue;
        }
        if (!("opened" in entry)) {
          outcomes[entry.item.index] = attachFailure(entry.error);
          cursor = pending.indexOf(entry.item) + 1;
          continue;
        }
        const size = entry.opened.size ?? MAX_IMAGE_UPLOAD_BYTES;
        if (
          (wave.length > 0 || admitted.length > 0) &&
          waveBytes + size > ATTACHMENT_WAVE_BYTES
        ) {
          // Too large to share this wave: reopen it as the next wave's first.
          full = true;
          cursor = pending.indexOf(chunk[position]!);
          await entry.opened.cancel();
          continue;
        }
        waveBytes += size;
        admitted.push(entry);
        cursor = pending.indexOf(entry.item) + 1;
      }
      const read = await mapConcurrently(
        admitted,
        ATTACHMENT_IO_CONCURRENCY,
        async ({
          item,
          opened: source,
        }): Promise<
          | { item: ResolvedAttachment; source: AttachmentSource }
          | { item: ResolvedAttachment; error: unknown }
        > => {
          const canReadAhead =
            source.size !== undefined &&
            source.size <= MAX_ATTACHMENT_READ_AHEAD_BYTES;
          if (turn && !canReadAhead) await turn;
          try {
            return {
              item,
              source: await source.read(
                turn && canReadAhead
                  ? MAX_ATTACHMENT_READ_AHEAD_BYTES
                  : MAX_IMAGE_UPLOAD_BYTES,
              ),
            };
          } catch (error) {
            return { item, error };
          }
        },
      );
      for (const entry of read) {
        if ("source" in entry) wave.push(entry);
        else outcomes[entry.item.index] = attachFailure(entry.error);
      }
      if (waveBytes >= ATTACHMENT_WAVE_BYTES) full = true;
      if (wave.length >= ATTACHMENT_WAVE_FILES) full = true;
    }
    if (wave.length === 0) continue;

    const verified = await mapConcurrently(
      wave,
      ATTACHMENT_IO_CONCURRENCY,
      async ({ item, source }) => {
        try {
          return {
            item,
            source,
            file: await prepareAttachmentFile(
              ports,
              db,
              item.input,
              source,
              item.input.entityId,
            ),
          };
        } catch (error) {
          outcomes[item.index] = attachFailure(error);
          return null;
        }
      },
    );
    const ready = verified.filter((entry) => entry !== null);
    if (ready.length === 0) continue;
    let registered: Array<{ id: string }>;
    try {
      registered = await ports.repository.createPendingImageRecords(
        db,
        ready.map(({ file }) => pendingRecordOf(file)),
      );
    } catch (error) {
      for (const { item } of ready) outcomes[item.index] = attachFailure(error);
      continue;
    }
    await mapConcurrently(
      ready,
      ATTACHMENT_IO_CONCURRENCY,
      async ({ item, source, file }, position) => {
        const record: PreparedFileAttachment = {
          ...file,
          pendingImageId: parseEntityId("image", registered[position]!.id),
        };
        try {
          await ports.objectStorage.upload({
            key: record.key,
            body: source.bytes,
            contentType: record.contentType,
          });
        } catch (error) {
          try {
            await ports.objectStorage.deleteObject(record.key);
          } catch (cleanupError) {
            outcomes[item.index] = attachFailure(
              createAppError(
                "IMAGE_ATTACH_FAILED",
                "File upload failed and its partial object could not be cleaned up",
                { uploadError: error, cleanupError },
              ),
            );
            return;
          }
          discardIds.push(record.pendingImageId);
          outcomes[item.index] = attachFailure(error);
          return;
        }
        const { bytes: _released, ...kept } = source;
        uploaded.push({ ...item, record, source: kept });
      },
    );
  }
  uploaded.sort((a, b) => a.index - b.index);

  // Promote every pending row and associate it in one repository
  // transaction. A failure removes the objects before their pending rows.
  let detachedImageKeys: string[] = [];
  if (uploaded.length > 0) {
    if (turn) await turn;
    try {
      const published = await ports.repository.publishAttachedImages(
        db,
        uploaded.map(({ input, entity, record }) => ({
          params: {
            ...record,
            idempotencyKey: input.idempotencyKey,
            expectedImageCount: input.expectedImageCount,
            purpose: input.purpose,
          },
          entity,
          documentKind: input.documentKind,
        })),
        actor,
      );
      detachedImageKeys = published.detachedImageKeys;
      for (const [position, item] of uploaded.entries()) {
        const outcome = published.outcomes[position];
        if (!outcome?.ok) {
          // Refused alone: its object and pending row have no owner.
          await ports.objectStorage
            .deleteObject(item.record.key)
            .then(() => discardIds.push(item.record.pendingImageId))
            .catch((cleanupError) =>
              log.error("Failed to clean up refused attachment", {
                error: cleanupError,
              }),
            );
          outcomes[item.index] = attachFailure(
            outcome?.error ?? new Error("Attachment publication lost a file"),
          );
          continue;
        }
        outcomes[item.index] = {
          ok: true,
          response: attachmentResponse(
            ports,
            outcome.row,
            item.input,
            outcome.reused,
          ),
        };
      }
    } catch (error) {
      // If the transaction outcome is uncertain (timeout, dropped connection,
      // serialization/lock contention), rows may already have committed: keep
      // the uploaded objects intact and report failure without replaying.
      if (translateDatabaseWriteFailure(error) !== null) {
        for (const item of uploaded)
          outcomes[item.index] = attachFailure(error);
        uploaded.length = 0;
      } else {
        const cleanupFailed = (cleanupError: unknown) =>
          attachFailure(
            createAppError(
              "IMAGE_ATTACH_FAILED",
              "File attachment failed and its uploaded object could not be cleaned up",
              { attachmentError: error, cleanupError },
            ),
          );
        const removed = await mapConcurrently(
          uploaded,
          ATTACHMENT_IO_CONCURRENCY,
          async (item) => {
            try {
              await ports.objectStorage.deleteObject(item.record.key);
              return item;
            } catch (cleanupError) {
              outcomes[item.index] = cleanupFailed(cleanupError);
              return null;
            }
          },
        );
        const orphans = removed.filter((item) => item !== null);
        try {
          await ports.repository.discardStagedUploads(
            db,
            orphans.map((item) => item.record.pendingImageId),
          );
          for (const item of orphans)
            outcomes[item.index] = { ok: false, error, unpublished: true };
        } catch (cleanupError) {
          for (const item of orphans)
            outcomes[item.index] = cleanupFailed(cleanupError);
        }
        uploaded.length = 0;
      }
    }
  }

  const attached = uploaded.flatMap((item) => {
    const outcome = outcomes[item.index];
    return outcome?.ok ? [{ item, response: outcome.response }] : [];
  });
  // A reused row (idempotency-key dedupe) was already extracted the first
  // time it was uploaded; only a genuinely new row needs the wakeup.
  const extracted = attached.filter(
    ({ response }) => !response.reused && response.kind === "image",
  );
  if (extracted.length > 0)
    await ports.backgroundTasks.publishImageMetadataExtractions(
      db,
      extracted.map(({ item, response }) => ({
        imageId: item.record.pendingImageId,
        contentType: response.contentType,
      })),
      "image.attachFile",
    );

  const warn = (index: number, warning: string) => {
    const outcome = outcomes[index];
    if (outcome?.ok) outcome.response.cleanupWarning = warning;
  };
  if (detachedImageKeys.length > 0) {
    try {
      await deleteStoredObjectsWithPorts(ports, detachedImageKeys);
    } catch (error) {
      log.error("Failed to clean up replaced attachment", { error });
      for (const { item, response } of attached)
        if (
          !response.reused &&
          attachmentRoleForEntity(item.entity.entity) !== "attachment"
        )
          warn(
            item.index,
            "The image was attached, but the replaced image storage could not be cleaned up.",
          );
    }
  }
  await retireConsumedUploads(ports, db, attached, discardIds, warn);

  // SAFETY: every index was refused, reused or attached above.
  return outcomes as AttachFileOutcome[];
};

/** The single-file form of {@link attachFilesWithPorts}, throwing its refusal. */
const attachFileToEntityWithPorts = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  db: TDatabase,
  input: McpAttachFileInput,
  actor?: ActorContext,
): Promise<AttachFileResponse> => {
  const [outcome] = await attachFilesWithPorts(
    ports,
    db,
    [input],
    actor,
    orderedPublication.getStore(),
  );
  if (!outcome) throw new Error("Attachment returned no outcome");
  if (!outcome.ok) throw outcome.error;
  return outcome.response;
};

/**
 * A staged upload's bytes after verification, copied to a server-owned key
 * under a fresh PENDING row. The staged key stays writable by its presigned
 * PUT until it expires, so nothing may keep reading it once inspected: the
 * attachment is `record`, or the staged row moved onto `record.key` by
 * `adoptBoundImageUpload` — never the staged key itself.
 */
type BoundImageUploadOutcome = "attached" | "adopted" | "unused" | "failed";

export type BoundImageUpload = {
  record: PreparedFileAttachment;
  stagedImageId: ImageId;
  stagedKey: string;
};

/**
 * Verify a staged upload against its saved evidence and bind the inspected
 * bytes to a fresh key, the same reservation `attachFileToEntity` makes. The
 * caller promotes `record` under its own transaction, then releases the
 * binding with {@link releaseBoundImageUploadWithPorts}.
 */
const bindStagedImageUploadWithPorts = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  db: TDatabase,
  uploadId: string,
  expected: Pick<
    McpAttachFileInput,
    "expectedBytes" | "expectedSha256" | "contentType"
  > &
    Partial<Pick<McpAttachFileInput, "entityKind">> & {
      folder: string;
      /** The reserving browser key, for a Browser Companion upload only. */
      browserKey?: BrowserUploadKey;
      wardrobeUploadUserId?: UserId;
    },
): Promise<BoundImageUpload> => {
  const source = await readStagedUpload(
    ports,
    db,
    uploadId,
    expected.browserKey,
    expected.wardrobeUploadUserId,
  );
  const record = await reserveAttachmentFile(
    ports,
    db,
    expected,
    { ...source, sourceFilename: source.filename },
    expected.folder,
  );
  try {
    await ports.objectStorage.upload({
      key: record.key,
      body: source.bytes,
      contentType: record.contentType,
    });
  } catch (error) {
    // SILENT: rollback for the upload failure rethrown below; the PENDING
    // row is sweepable if this cleanup also fails.
    await ports.objectStorage
      .deleteObject(record.key)
      .then(() => ports.repository.deleteImages(db, [record.pendingImageId]))
      .catch((cleanupError) =>
        log.error("Failed to roll back bound upload", { error: cleanupError }),
      );
    throw error;
  }
  return {
    record,
    stagedImageId: source.stagedImageId,
    stagedKey: source.stagedKey,
  };
};

/**
 * Release a binding once its writer settled. `attached`: the bound copy is
 * owned, so the staged row and object go. `adopted`: the staged row itself
 * moved onto the bound copy (`adoptBoundImageUpload`), so only the staged
 * object goes. `unused`: the writer committed without it, so both go.
 * `failed`: the writer rolled back, so only the bound copy goes and the same
 * `uploadId` stays retryable. Best-effort: an unassociated PENDING row is what
 * the pending-image cull already sweeps.
 */
const releaseBoundImageUploadWithPorts = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  db: TDatabase,
  bound: BoundImageUpload,
  outcome: BoundImageUploadOutcome,
): Promise<void> => {
  const staged = { key: bound.stagedKey, id: bound.stagedImageId };
  const copy = { key: bound.record.key, id: bound.record.pendingImageId };
  const released =
    outcome === "attached"
      ? [staged]
      : outcome === "adopted"
        ? [{ key: staged.key, id: undefined }]
        : outcome === "failed"
          ? [copy]
          : [staged, copy];
  for (const { key, id } of released) {
    try {
      // Object first: a row outliving its object is swept; the reverse leaks.
      await ports.objectStorage.deleteObject(key);
      if (id) await ports.repository.deleteImages(db, [id]);
    } catch (error) {
      // SILENT: see the comment above — the cull reaps what this leaves.
      log.error("Failed to release bound upload", { error, outcome });
    }
  }
};

const deleteStoredObjectsWithPorts = <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  keys: string[],
): Promise<void> => deleteStoredObjects(keys, ports.objectStorage.deleteObject);

const cullPendingImageStorageWithPorts = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  db: TDatabase,
  olderThanHours: number,
) => {
  const result = await ports.repository.cullPendingImages(db, olderThanHours);
  await deleteStoredObjectsWithPorts(ports, result.deletedKeys);
  return result;
};

/** Bind image storage to real infrastructure or a local in-memory test port. */
export function createImageStorageService<TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  options: ImageStorageOptions = {},
) {
  const cullIntervalMs = options.cullOnPresignIntervalMs ?? 0;
  let lastCullAtMs = 0;
  const shouldCullPending = () => {
    if (cullIntervalMs <= 0) return true;
    const now = Date.now();
    if (now - lastCullAtMs < cullIntervalMs) return false;
    lastCullAtMs = now;
    return true;
  };
  return {
    bindStagedImageUpload: (
      database: TDatabase,
      uploadId: string,
      expected: Parameters<typeof bindStagedImageUploadWithPorts>[3],
    ) => bindStagedImageUploadWithPorts(ports, database, uploadId, expected),
    releaseBoundImageUpload: (
      database: TDatabase,
      bound: BoundImageUpload,
      outcome: Parameters<typeof releaseBoundImageUploadWithPorts>[3],
    ) => releaseBoundImageUploadWithPorts(ports, database, bound, outcome),
    attachFileToEntity: (
      database: TDatabase,
      input: McpAttachFileInput,
      actor?: ActorContext,
    ) => attachFileToEntityWithPorts(ports, database, input, actor),
    attachFilesToEntities: (
      database: TDatabase,
      inputs: readonly McpAttachFileInput[],
      actor?: ActorContext,
    ) => attachFilesWithPorts(ports, database, inputs, actor),
    cullPendingImageStorage: (database: TDatabase, olderThanHours: number) =>
      cullPendingImageStorageWithPorts(ports, database, olderThanHours),
    stageCatalogImage: (
      database: TDatabase,
      input: { sourceUrl: string; filename: string },
    ) => stageCatalogImageWithPorts(ports, database, input),
    discardStagedCatalogImage: (
      database: TDatabase,
      staged: StagedCatalogImage,
    ) => discardStagedCatalogImageWithPorts(ports, database, staged),
    createFileUpload: (database: TDatabase, input: CreateFileUploadInput) =>
      createFileUploadWithPorts(ports, database, input, shouldCullPending),
    deleteStoredObjects: (keys: string[]) =>
      deleteStoredObjectsWithPorts(ports, keys),
    importImageFromUrl: (
      database: TDatabase,
      params: { sourceUrl: string; filenamePrefix: string },
    ) => importImageFromUrlWithPorts(ports, database, params),
    initiateDocumentUpload: (
      database: TDatabase,
      input: InitiateDocumentUploadInput,
    ) =>
      initiateDocumentUploadWithPorts(
        ports,
        database,
        input,
        shouldCullPending,
      ),
    initiateImageUploadWithoutEntity: (
      database: TDatabase,
      input: InitiateUploadWithoutEntityInput & {
        wardrobeUploadUserId?: UserId;
      },
    ) =>
      initiateImageUploadWithoutEntityWithPorts(
        ports,
        database,
        input,
        shouldCullPending,
      ),
    stageBrowserUploads: (
      database: TDatabase,
      input: Parameters<typeof stageBrowserUploadsWithPorts>[2],
    ) => stageBrowserUploadsWithPorts(ports, database, input),
    presignStagedUpload: (staged: { key: string; contentType: string }) =>
      presignStagedUploadWithPorts(ports, staged),
  };
}

function assertImageIoOutsideTransaction(db: Database) {
  if (boundTransaction(db))
    throw new Error(
      "Fetch and upload image bytes before opening the write transaction",
    );
}

const productionImageStorage = createImageStorageService(
  productionImageStoragePorts,
  { cullOnPresignIntervalMs: PRODUCTION_CULL_ON_PRESIGN_INTERVAL_MS },
);

export const attachFileToEntity = (
  db: Database,
  input: McpAttachFileInput,
  actor?: ActorContext,
): Promise<AttachFileResponse> => {
  assertImageIoOutsideTransaction(db);
  return productionImageStorage.attachFileToEntity(db, input, actor);
};
/**
 * Attach a batch of files as one set-based unit, each with its own outcome.
 * Bytes move before any write transaction opens.
 */
export const attachFilesToEntities = (
  db: Database,
  inputs: readonly McpAttachFileInput[],
  actor?: ActorContext,
): Promise<AttachFileOutcome[]> => {
  assertImageIoOutsideTransaction(db);
  return productionImageStorage.attachFilesToEntities(db, inputs, actor);
};
export const bindStagedImageUpload = (
  db: Database,
  uploadId: string,
  expected: Parameters<typeof bindStagedImageUploadWithPorts>[3],
): Promise<BoundImageUpload> => {
  assertImageIoOutsideTransaction(db);
  return productionImageStorage.bindStagedImageUpload(db, uploadId, expected);
};
export const releaseBoundImageUpload =
  productionImageStorage.releaseBoundImageUpload;
export const createFileUpload = productionImageStorage.createFileUpload;
export const importImageFromUrl = productionImageStorage.importImageFromUrl;
export const stageCatalogImage = (
  db: Database,
  input: { sourceUrl: string; filename: string },
): Promise<StagedCatalogImage> => {
  assertImageIoOutsideTransaction(db);
  return productionImageStorage.stageCatalogImage(db, input);
};
export const discardStagedCatalogImage =
  productionImageStorage.discardStagedCatalogImage;
export const initiateDocumentUpload =
  productionImageStorage.initiateDocumentUpload;
export const initiateImageUploadWithoutEntity =
  productionImageStorage.initiateImageUploadWithoutEntity;
export const stageBrowserUploads = productionImageStorage.stageBrowserUploads;
export const presignStagedUpload = productionImageStorage.presignStagedUpload;

/**
 * Release unconsumed PENDING Browser Companion uploads that a clip submitted
 * without attaching or retaining: deletes the DB rows (and reservations) under
 * the grant's ownership check, then best-effort deletes their R2 objects.
 */
export async function releaseUnusedBrowserUploads(
  db: Database,
  owner: { userId: UserId; ledgerPartyId: LedgerPartyId; grantId: string },
  shortcodes: readonly ImageShortcode[],
): Promise<{ deletedCount: number }> {
  const result = await deleteUnconsumedPendingBrowserImages(
    db,
    owner,
    shortcodes,
  );
  if (result.deletedKeys.length > 0) {
    await productionImageStorage
      .deleteStoredObjects(result.deletedKeys)
      .catch(() => undefined);
  }
  return { deletedCount: result.deletedIds.length };
}
