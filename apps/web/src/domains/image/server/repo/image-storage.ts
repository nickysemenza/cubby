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
import { eq } from "drizzle-orm";

import { scheduleAutomaticSubjectLiftIfEligible } from "~/domains/image-processing/server/repo/image-processing-submission";
import {
  type AttachableImageRef,
  assertAttachableEntityExists,
  attachExistingImageToProduct,
  createOrReuseAttachedImage,
  createPendingImageRecord,
  createUploadedImageRecord,
  cullPendingImages,
  deleteImages,
  deleteUnconsumedPendingBrowserImages,
  findAttachmentByIdempotencyKey,
  readImageById,
  getImageByKey,
} from "~/domains/image/server/repo/image";
import {
  filenameForContentType,
  inspectImageFile,
} from "~/domains/image/server/repo/image-integrity";
import { publishImageMetadataExtraction } from "~/domains/image/server/repo/image-metadata-tasks";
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
import { browserMediaReservation } from "~/server/db/browser-companion-schema";
import { boundTransaction } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  createAppError,
  toPublicErrorPayload,
} from "~/server/errors/app-error";
import {
  ExternalFetchError,
  fetchExternalResponse,
  readResponseWithLimit,
  sanitizeExternalUrl,
  validateExternalHttpUrl,
} from "~/server/external-fetch";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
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

/** The Browser Companion reservation on a staged upload, if it has one. */
async function readUploadReservation(
  db: Database,
  imageId: ImageId,
): Promise<(BrowserUploadKey & { consumed: boolean }) | null> {
  const [row] = await repositoryQueries(db)
    .select({
      userId: browserMediaReservation.userId,
      ledgerPartyId: browserMediaReservation.ledgerPartyId,
      grantId: browserMediaReservation.grantId,
      consumedAt: browserMediaReservation.consumedAt,
    })
    .from(browserMediaReservation)
    .where(eq(browserMediaReservation.imageId, imageId))
    .limit(1);
  return row
    ? {
        userId: row.userId,
        ledgerPartyId: row.ledgerPartyId,
        grantId: row.grantId,
        consumed: row.consumedAt !== null,
      }
    : null;
}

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

type StagedImageRecord = Pick<
  AttachedImageRecord,
  "key" | "filename" | "contentType"
> & {
  status: string;
  associations: readonly { entityKind: string }[];
};

/** Explicit external seams for image storage; production binds real adapters. */
export interface ImageStoragePorts<TDatabase> {
  repository: {
    assertAttachableEntityExists: (
      database: TDatabase,
      ...args: WithoutDatabase<typeof assertAttachableEntityExists>
    ) => Promise<void>;
    createOrReuseAttachedImage: (
      database: TDatabase,
      ...args: WithoutDatabase<typeof createOrReuseAttachedImage>
    ) => Promise<{
      row: AttachedImageRecord;
      reused: boolean;
      detachedImageKeys?: string[];
    }>;
    createPendingImageRecord: (
      database: TDatabase,
      ...args: WithoutDatabase<typeof createPendingImageRecord>
    ) => Promise<{ id: string; shortcode: string }>;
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
    findAttachmentByIdempotencyKey: (
      database: TDatabase,
      ...args: WithoutDatabase<typeof findAttachmentByIdempotencyKey>
    ) => Promise<AttachedImageRecord | null>;
    readImageById: (
      database: TDatabase,
      ...args: WithoutDatabase<typeof readImageById>
    ) => Promise<StagedImageRecord>;
    getImageByKey: (
      database: TDatabase,
      ...args: WithoutDatabase<typeof getImageByKey>
    ) => Promise<{ shortcode: string; key: string; url: string } | null>;
    readUploadReservation: (
      database: TDatabase,
      ...args: WithoutDatabase<typeof readUploadReservation>
    ) => ReturnType<typeof readUploadReservation>;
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
  };
  backgroundTasks: {
    publishImageMetadataExtraction: (
      database: TDatabase,
      ...args: WithoutDatabase<typeof publishImageMetadataExtraction>
    ) => Promise<void>;
  };
}

export const productionImageStoragePorts = {
  repository: {
    assertAttachableEntityExists,
    createOrReuseAttachedImage,
    createPendingImageRecord,
    createUploadedImageRecord,
    cullPendingImages,
    deleteImages,
    findAttachmentByIdempotencyKey,
    readImageById,
    getImageByKey,
    readUploadReservation,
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
  },
  backgroundTasks: {
    publishImageMetadataExtraction,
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
  input: InitiateUploadWithoutEntityInput,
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
const stageBrowserUploadWithPorts = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  db: TDatabase,
  input: { filename: string; contentType: string; size: number },
): Promise<{ id: ImageId; imageId: ImageShortcode; key: string }> => {
  const key =
    input.contentType === PDF_CONTENT_TYPE
      ? await allocateAttachmentDocumentKey(
          ports,
          db,
          input.filename,
          "browser-companion",
        )
      : ports.objectStorage.generateImageKey(input.filename);
  const created = await ports.repository.createPendingImageRecord(db, {
    filename: input.filename,
    contentType: input.contentType,
    size: input.size,
    key,
  });
  return {
    id: parseEntityId("image", created.id),
    imageId: parseShortcodeFor("image", created.shortcode),
    key,
  };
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
 * Read a staged upload's bytes back out of R2.
 *
 * The PENDING/unassociated check is not a formality. `attachFileToEntity`
 * discards the staging row on success, and `deleteImages` is a HARD delete that
 * takes the row's entity associations with it — so an `uploadId` naming an
 * already-attached image would duplicate the attachment and then destroy the
 * original. That mixup is easy to make rather than exotic: `image.attach_file`
 * RETURNS an `imageId` and `image.create_file_upload` returns an `uploadId`, both
 * `IMG-` codes over the same table, so a retry that reaches for the wrong one
 * looks identical. Requiring the staged state turns it into a clean error.
 *
 * Returns the resolved uuid so the caller's cleanup can hard-delete the staging
 * row without resolving the code a second time.
 */
const readStagedUpload = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  db: TDatabase,
  uploadId: string,
  /** Set only by the Browser Companion's reservation-consuming attach. */
  browserKey?: BrowserUploadKey,
  publicationTurn?: Promise<void>,
): Promise<{
  bytes: Buffer;
  contentType: string;
  filename: string;
  stagedImageId: ImageId;
  stagedKey: string;
}> => {
  const notFound = (cause?: unknown) =>
    createAppError(
      "IMAGE_ATTACH_FAILED",
      `Upload ${uploadId} not found. Call image.create_file_upload first.`,
      cause,
    );
  // `uploadId` is the staged row's public `IMG-` code; `readImageById` is a raw
  // uuid PK lookup, so the boundary has to be crossed here.
  const stagedImageId = await ports.shortcode.resolveLive(
    db,
    uploadId,
    "image",
  );
  if (!stagedImageId) throw notFound();
  const stagedImageUuid = parseEntityId("image", stagedImageId);
  // Still reachable after a successful resolve: `deleteImages` is a HARD
  // delete, so a concurrent attach of the same uploadId can take the row out
  // between the two reads.
  const staged = await ports.repository
    .readImageById(db, stagedImageUuid)
    .catch((error) => {
      if (toPublicErrorPayload(error).reason !== "IMAGE_NOT_FOUND") {
        throw error;
      }
      throw notFound(error);
    });
  if (staged.status !== "PENDING" || staged.associations.length > 0) {
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      `${uploadId} is not a staged upload — it is an existing ${staged.associations[0]?.entityKind ?? "stored"} file. ` +
        "Pass the uploadId returned by image.create_file_upload, not an imageId from a previous image.attach_file.",
    );
  }
  // A Browser Companion upload belongs to the member and key it was
  // presigned for, under that companion's own size cap: a generic attach or
  // promotion never takes it, and the companion only through the same key
  // while its reservation is unconsumed.
  const reservation = await ports.repository.readUploadReservation(
    db,
    stagedImageUuid,
  );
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
  if (browserKey && !reservation) throw notFound();
  const response = await ports.objectStorage.getObject(staged.key);
  if (!response.ok) {
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      `Upload ${uploadId} has no stored object — the presigned PUT did not complete.`,
    );
  }
  const length = response.headers.get("content-length");
  const size = length === null ? NaN : Number(length);
  if (size > MAX_IMAGE_UPLOAD_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      `File exceeds ${MAX_IMAGE_UPLOAD_BYTES} bytes`,
    );
  }
  const canReadAhead =
    Number.isSafeInteger(size) &&
    size >= 0 &&
    size <= MAX_ATTACHMENT_READ_AHEAD_BYTES;
  if (publicationTurn && !canReadAhead) await publicationTurn;
  const limit =
    publicationTurn && canReadAhead
      ? MAX_ATTACHMENT_READ_AHEAD_BYTES
      : MAX_IMAGE_UPLOAD_BYTES;
  const bytes = await ports.externalFetch
    .readResponseWithLimit(response, limit)
    .catch((error) => {
      if (error instanceof ExternalFetchError)
        throw createAppError("IMAGE_ATTACH_FAILED", error.message, error);
      throw error;
    });
  return {
    bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    // The declared type, not the response's: R2 echoes whatever the PUT set,
    // and the downstream allowlist + `inspectImageFile` are what actually decide
    // whether the bytes are what they claim to be.
    contentType: staged.contentType,
    filename: staged.filename,
    stagedImageId: stagedImageUuid,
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

const readUrlAttachmentSource = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  input: Pick<McpAttachFileInput, "url" | "contentType">,
): Promise<AttachmentSource> => {
  try {
    const url = ports.externalFetch.validateUrl(input.url ?? "");
    const response = await ports.externalFetch.fetchResponse(url);
    if (!response.ok) {
      throw createAppError(
        "IMAGE_ATTACH_FAILED",
        `Failed to fetch ${ports.externalFetch.sanitizeUrl(url)}: ${response.status}`,
      );
    }
    const bytes = Buffer.from(
      await ports.externalFetch.readResponseWithLimit(
        response,
        MAX_IMAGE_UPLOAD_BYTES,
      ),
    );
    const header = response.headers
      .get("content-type")
      ?.split(";", 1)[0]
      ?.trim();
    const responseContentType =
      header?.toLowerCase() === "application/octet-stream" ? undefined : header;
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
  } catch (error) {
    if (error instanceof ExternalFetchError) {
      throw createAppError("IMAGE_ATTACH_FAILED", error.message, error);
    }
    throw error;
  }
};

const readAttachmentSource = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  db: TDatabase,
  input: McpAttachFileInput,
  publicationTurn: Promise<void> | undefined,
): Promise<AttachmentSource> => {
  if (input.uploadId) {
    const staged = await readStagedUpload(
      ports,
      db,
      input.uploadId,
      undefined,
      publicationTurn,
    );
    return { ...staged, sourceFilename: staged.filename };
  }
  // URL and inline sources lack a trusted size before reading the body.
  if (publicationTurn) await publicationTurn;
  if (input.data) {
    const decoded = decodeBase64File(input.data, input.contentType);
    return { ...decoded };
  }
  if (input.url) return readUrlAttachmentSource(ports, input);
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

async function reserveAttachmentFile<TDatabase>(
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
): Promise<PreparedFileAttachment> {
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

  // Register the object before writing it so a process interruption between
  // R2 and association remains discoverable by the existing PENDING sweep.
  // A URL-fetched file defaults to "catalog" (it came from somewhere else on
  // the web), never "unknown" — the caller only falls back to "unknown" when
  // there is truly no signal at all.
  const defaultSource = input.url ? "catalog" : "unknown";
  const pending = await ports.repository.createPendingImageRecord(db, {
    key,
    filename,
    contentType,
    size: source.bytes.length,
    source: input.source ?? defaultSource,
    sourcePageUrl: input.sourcePageUrl ?? null,
    sourceAssetUrl: input.sourceAssetUrl ?? input.url ?? null,
    sourceName: input.sourceName ?? null,
  });
  const { id } = pending;
  return {
    key,
    filename,
    size: source.bytes.length,
    ...inspected,
    pendingImageId: parseEntityId("image", id),
    source: input.source ?? defaultSource,
    sourcePageUrl: input.sourcePageUrl ?? null,
    sourceAssetUrl: input.sourceAssetUrl ?? input.url ?? null,
    sourceName: input.sourceName ?? null,
    provenanceEvidence: input.url ? { basis: "import-url" as const } : null,
  };
}

type PreparedFileAttachment = Parameters<
  typeof createOrReuseAttachedImage
>[1] & {
  pendingImageId: ImageId;
};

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
      sourcePageUrl: options.sourcePageUrl ?? bound.record.sourcePageUrl,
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

/**
 * Store a file in R2 and associate it with a product / recipe / location /
 * project / purchase. Three input modes — base64 bytes, a URL the server
 * fetches, or a `uploadId` from {@link createFileUpload} that the client already
 * PUT to R2 — converge on one pipeline after the bytes are in hand, so the
 * allowlist, size limits, integrity inspection, and idempotency apply to all
 * three identically. Unlike {@link importImageFromUrl} (image-only), this also
 * accepts PDFs, so it drives the bytes path directly rather than reusing that
 * helper.
 */
const attachFileToEntityWithPorts = async <TDatabase>(
  ports: ImageStoragePorts<TDatabase>,
  db: TDatabase,
  input: McpAttachFileInput,
  actor?: ActorContext,
): Promise<AttachFileResponse> => {
  // Fail a bad target id before we touch R2, so we never orphan an object.
  const entityId = await ports.shortcode.resolveLive(
    db,
    input.entityId,
    input.entityKind,
  );
  if (!entityId) {
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      `${input.entityKind} ${input.entityId} not found`,
    );
  }
  const entity = parseEntityRef(input.entityKind, entityId);
  await ports.repository.assertAttachableEntityExists(db, entity);

  // A cheap retry can return before fetching/uploading bytes. The same lookup
  // runs under the target-row lock in the repo to close the upload race.
  if (input.idempotencyKey) {
    const existing = await ports.repository.findAttachmentByIdempotencyKey(
      db,
      entity,
      input.idempotencyKey,
    );
    if (existing) {
      return attachmentResponse(ports, existing, input, true);
    }
  }

  const publicationTurn = orderedPublication.getStore();
  const source = await readAttachmentSource(ports, db, input, publicationTurn);
  const record = await reserveAttachmentFile(
    ports,
    db,
    input,
    source,
    input.entityId,
  );
  const { key, pendingImageId, contentType } = record;
  const isDocument = contentType === PDF_CONTENT_TYPE;
  try {
    await ports.objectStorage.upload({ key, body: source.bytes, contentType });
  } catch (error) {
    try {
      await ports.objectStorage.deleteObject(key);
      await ports.repository.deleteImages(db, [pendingImageId]);
    } catch (cleanupError) {
      throw createAppError(
        "IMAGE_ATTACH_FAILED",
        "File upload failed and its partial object could not be cleaned up",
        { uploadError: error, cleanupError },
      );
    }
    throw error;
  }
  // Promote the pending row + associate it in one repository transaction. A
  // failure removes the object before its pending cleanup record.
  let created: {
    row: AttachedImageRecord;
    reused: boolean;
    detachedImageKeys?: string[];
  };
  try {
    if (publicationTurn) await publicationTurn;
    created = await ports.repository.createOrReuseAttachedImage(
      db,
      {
        ...record,
        idempotencyKey: input.idempotencyKey,
        expectedImageCount: input.expectedImageCount,
        purpose: input.purpose,
      },
      entity,
      input.documentKind,
      actor,
    );
  } catch (error) {
    try {
      await ports.objectStorage.deleteObject(key);
      await ports.repository.deleteImages(db, [pendingImageId]);
    } catch (cleanupError) {
      throw createAppError(
        "IMAGE_ATTACH_FAILED",
        "File attachment failed and its uploaded object could not be cleaned up",
        { attachmentError: error, cleanupError },
      );
    }
    throw error;
  }

  // A reused row (idempotency-key dedupe) was already extracted the first
  // time it was uploaded; only a genuinely new row needs the wakeup.
  if (!created.reused && !isDocument) {
    await ports.backgroundTasks.publishImageMetadataExtraction(
      db,
      pendingImageId,
      contentType,
      "image.attachFile",
    );
  }

  let cleanupWarning: string | undefined;
  if (created.detachedImageKeys?.length) {
    try {
      await deleteStoredObjectsWithPorts(ports, created.detachedImageKeys);
    } catch (error) {
      log.error("Failed to clean up replaced attachment", { error });
      cleanupWarning =
        "The image was attached, but the replaced image storage could not be cleaned up.";
    }
  }
  if (created.reused) {
    try {
      await ports.objectStorage.deleteObject(key);
      await ports.repository.deleteImages(db, [pendingImageId]);
    } catch (cleanupError) {
      // SILENT: the attachment already succeeded via dedupe reuse; a failed
      // cleanup of the now-redundant upload only strands that one object, and
      // must not fail a request that already succeeded. `cleanupWarning`
      // (surfaced in the response below) already tells the caller.
      log.error("Failed to clean up redundant upload", { error: cleanupError });
      cleanupWarning =
        "The attachment was reused, but its redundant upload could not be cleaned up.";
    }
  }

  // The staging row and its object have served their purpose — the attachment
  // owns its own copy. Best-effort: `findCullablePendingImages` sweeps an
  // unassociated PENDING row anyway, so a failure here strands bytes for a day
  // rather than leaking them, and must not fail an attachment that succeeded.
  if (source.stagedImageId) {
    try {
      if (!source.stagedKey) {
        throw new Error("Staged attachment source is missing its storage key");
      }
      await ports.objectStorage.deleteObject(source.stagedKey);
      // The uuid `readStagedUpload` already resolved from the `IMG-` code —
      // `deleteImages` writes against the uuid PK, and a shortcode here would
      // silently delete nothing and strand the staged object.
      await ports.repository.deleteImages(db, [source.stagedImageId]);
    } catch (cleanupError) {
      // SILENT: see the comment above — best-effort; `findCullablePendingImages`
      // sweeps an unassociated PENDING row anyway, and `cleanupWarning`
      // (surfaced in the response below) already tells the caller.
      log.error("Failed to clean up staged upload", { error: cleanupError });
      cleanupWarning =
        "The attachment succeeded, but its staged upload could not be cleaned up.";
    }
  }

  return attachmentResponse(
    ports,
    created.row,
    input,
    created.reused,
    cleanupWarning,
  );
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
    },
): Promise<BoundImageUpload> => {
  const source = await readStagedUpload(
    ports,
    db,
    uploadId,
    expected.browserKey,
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
      input: InitiateUploadWithoutEntityInput,
    ) =>
      initiateImageUploadWithoutEntityWithPorts(
        ports,
        database,
        input,
        shouldCullPending,
      ),
    stageBrowserUpload: (
      database: TDatabase,
      input: Parameters<typeof stageBrowserUploadWithPorts>[2],
    ) => stageBrowserUploadWithPorts(ports, database, input),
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
export const stageBrowserUpload = productionImageStorage.stageBrowserUpload;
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
