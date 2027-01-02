import { createHash } from "node:crypto";

import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  MAX_IMAGE_UPLOAD_BYTES,
  type McpAttachFileInput,
} from "@cubby/schemas/image";
import { testEntityId, testShortcode } from "@cubby/schemas/testing";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { readResponseWithLimit } from "~/server/external-fetch";
import { ExternalFetchError } from "~/server/external-fetch";

import type { StagedUploadRow } from "./image";
import {
  createImageStorageService,
  type ImageStoragePorts,
} from "./image-storage";

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNo+A8AAgIBgG5WixMAAAAASUVORK5CYII=";

// Synthetic 2 × 3 white image encoded as AVIF.
const AVIF_BASE64 =
  "AAAAHGZ0eXBhdmlmAAAAAG1pZjFhdmlmbWlhZgAAANZtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAAA+gABAAAAAAAAACEAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABhdjAxAAAAAA5waXRtAAAAAAABAAAAVmlwcnAAAAA4aXBjbwAAAAxhdjFDgUBsAAAAABRpc3BlAAAAAAAAAAIAAAADAAAAEHBpeGkAAAAAAwwMDAAAABZpcG1hAAAAAAAAAAEAAQOBAgMAAAApbWRhdBIACghYAHNaAhoNwjITGUeHhiGJpppmgAAAkD+bDGCKZg==";

type TestDatabase = { readonly scope: "image-storage" };
const database: TestDatabase = { scope: "image-storage" };
const stagedImageId = testEntityId("image", "staged-upload");
const attachmentPendingImageId = testEntityId("image", "attachment-pending");
const productId = testEntityId("product", "attachment-target");
const otherProductId = testEntityId("product", "attachment-other");
const stagedUploadCode = testShortcode("image", "IMG-2222");
const existingImageCode = testShortcode("image", "IMG-3333");

class MemoryImageStorage {
  readonly createdPending: Array<{
    filename: string;
    contentType: string;
    size: number;
    key: string;
    perceptualHash?: string;
    sourceFingerprint?: { hash: string; aspectRatio: number };
    width?: number;
    height?: number;
  }> = [];
  readonly createdUploads: Array<
    Parameters<
      ImageStoragePorts<TestDatabase>["repository"]["createUploadedImageRecord"]
    >[1]
  > = [];
  readonly uploaded: Array<{ key: string; contentType: string; size: number }> =
    [];
  readonly deletedKeys: string[] = [];
  /** Hours passed to each `cullPendingImages` call, in order. */
  readonly culls: number[] = [];
  /** Keys the next cull reports as abandoned. */
  cullable: string[] = [];
  cullError: Error | null = null;
  readonly resolvedCodes = new Map<string, string>([
    [stagedUploadCode, stagedImageId],
    [existingImageCode, testEntityId("image", "existing-image")],
  ]);
  imageByKey: { shortcode: string; key: string; url: string } | null = null;
  isOurBucket = false;
  stagedRow:
    | {
        key: string;
        filename: string;
        contentType: string;
        status: string;
        associations: { entityKind: string }[];
      }
    | Error = {
    key: "cubby/images/staged.png",
    filename: "staged.png",
    contentType: "image/png",
    status: "PENDING",
    associations: [],
  };
  stagedObject: Response = new Response(Buffer.from(PNG_BASE64, "base64"));
  fetchedResponse: Response | Error = new Response(
    Buffer.from(PNG_BASE64, "base64"),
    { headers: { "content-type": "image/png" } },
  );
  imported: {
    key: string;
    url: string;
    contentType: string;
    size: number;
  } | null = {
    key: "imports/recipe.jpg",
    url: "https://images.example/imports/recipe.jpg",
    contentType: "image/jpeg",
    size: 123,
  };
  createUploadError: Error | null = null;
  createAttachmentError: Error | null = null;
  deleteObjectError: Error | null = null;
  uploadError: Error | null = null;
  /** A Browser Companion reservation on the staged upload, if any. */
  uploadReservation: {
    userId: string;
    ledgerPartyId: string;
    grantId: string;
    consumed: boolean;
  } | null = null;
  existingAttachment: {
    id: string;
    shortcode: string;
    key: string;
    filename: string;
    contentType: string;
    idempotencyKey: string | null;
  } | null = null;
  readonly attachments: Array<
    Parameters<
      ImageStoragePorts<TestDatabase>["repository"]["publishAttachedImages"]
    >[1][number]["params"]
  > = [];
  /** Each `publishAttachedImages` call's files, in the order given. */
  readonly publications: Array<
    Parameters<
      ImageStoragePorts<TestDatabase>["repository"]["publishAttachedImages"]
    >[1]
  > = [];
  /** Per-file refusals the next publication returns, by attachment filename. */
  refusals = new Map<string, Error>();
  detachedImageKeys: string[] = [];
  reuseAttachment = false;
  deletedImageIds: string[] = [];
  publishedMetadataExtractions: { imageId: string; contentType: string }[] = [];
  metadataPublishCalls = 0;
  pendingBatches: number[] = [];
  /** Uploads in flight right now, and the most seen at once. */
  activeUploads = 0;
  peakUploads = 0;
  uploadDelayMs = 0;
  /** Lookups and staged reads, one entry per call. */
  readonly repositoryCalls: string[] = [];

  readonly ports: ImageStoragePorts<TestDatabase> = {
    repository: {
      publishAttachedImages: async (_database, publications) => {
        this.repositoryCalls.push("publishAttachedImages");
        if (this.createAttachmentError) throw this.createAttachmentError;
        this.publications.push(publications);
        const outcomes = publications.map(({ params }) => {
          const refusal = this.refusals.get(params.filename);
          if (refusal) return { ok: false as const, error: refusal };
          this.attachments.push(params);
          const row = this.existingAttachment ?? {
            id: params.pendingImageId ?? attachmentPendingImageId,
            shortcode: "IMG-9999",
            key: params.key,
            filename: params.filename,
            contentType: params.contentType,
            idempotencyKey: params.idempotencyKey ?? null,
          };
          return { ok: true as const, row, reused: this.reuseAttachment };
        });
        return { outcomes, detachedImageKeys: this.detachedImageKeys };
      },
      createPendingImageRecord: async (_database, params) => {
        this.createdPending.push(params);
        return { id: attachmentPendingImageId, shortcode: "IMG-2AAA" };
      },
      createPendingImageRecords: async (_database, records) => {
        this.pendingBatches.push(records.length);
        this.createdPending.push(...records);
        return records.map((_record, position) => ({
          id:
            position === 0
              ? attachmentPendingImageId
              : testEntityId("image", `attachment-pending-${position}`),
          shortcode: "IMG-2AAA",
        }));
      },
      createUploadedImageRecord: async (_database, params) => {
        if (this.createUploadError) throw this.createUploadError;
        this.createdUploads.push(params);
        return { id: testEntityId("image", "uploaded"), shortcode: "IMG-7QRS" };
      },
      cullPendingImages: async (_database, olderThanHours) => {
        if (this.cullError) throw this.cullError;
        this.culls.push(olderThanHours);
        return {
          count: this.cullable.length,
          deletedIds: this.cullable.map((key) => testEntityId("image", key)),
          deletedKeys: this.cullable,
        };
      },
      deleteImages: async (_database, imageIds) => {
        this.deletedImageIds.push(...imageIds);
        return {
          deletedIds: imageIds,
          deletedKeys: ["cubby/images/staged.png"],
        };
      },
      discardStagedUploads: async (_database, uploads, deleteObject) => {
        const removed = new Set<typeof stagedImageId>();
        for (const { id, key } of uploads) {
          if (!(await deleteObject(key))) continue;
          removed.add(id);
          this.deletedImageIds.push(id);
        }
        return removed;
      },
      findAttachmentsByIdempotencyKeys: async (_database, lookups) => {
        this.repositoryCalls.push("findAttachmentsByIdempotencyKeys");
        const winners = new Map<
          string,
          NonNullable<MemoryImageStorage["existingAttachment"]>
        >();
        for (const { entity, idempotencyKey } of lookups)
          if (this.existingAttachment?.idempotencyKey === idempotencyKey)
            winners.set(
              `${entity.id}\u0000${idempotencyKey}`,
              this.existingAttachment,
            );
        return winners;
      },
      findStagedUploads: async (_database, uploadIds) => {
        this.repositoryCalls.push("findStagedUploads");
        if (this.stagedRow instanceof Error) throw this.stagedRow;
        const found = new Map<string, StagedUploadRow>();
        for (const code of uploadIds) {
          const id = this.resolvedCodes.get(code);
          if (!id) continue;
          found.set(code, {
            id: parseEntityId("image", id),
            key: this.stagedRow.key,
            filename: this.stagedRow.filename,
            contentType: this.stagedRow.contentType,
            status: this.stagedRow.status,
            attachedEntityKind:
              this.stagedRow.associations[0]?.entityKind ?? null,
            reservation: this.uploadReservation,
          });
        }
        return found;
      },
      getImageByKey: async () => this.imageByKey,
    },
    objectStorage: {
      contentTypeToExtension: (contentType) =>
        contentType === "image/png" ? "png" : "jpg",
      deleteObject: async (key) => {
        if (this.deleteObjectError) throw this.deleteObjectError;
        this.deletedKeys.push(key);
      },
      extractKeyFromUrl: () => "cubby/images/existing.jpg",
      fetchAndStoreImage: async () => this.imported,
      generateDocumentKey: (filename, folder) =>
        `cubby/documents/${folder ? `${folder}/` : ""}${filename}`,
      generateImageKey: (filename) => `cubby/images/${filename}`,
      generatePresignedUploadUrl: async () => "https://r2.example/put",
      getObject: async () => this.stagedObject,
      getPublicUrl: (key) => `https://images.example/${key}`,
      isOurBucketUrl: () => this.isOurBucket,
      upload: async ({ key, body, contentType }) => {
        this.activeUploads += 1;
        this.peakUploads = Math.max(this.peakUploads, this.activeUploads);
        try {
          if (this.uploadDelayMs > 0)
            await new Promise((resolve) =>
              setTimeout(resolve, this.uploadDelayMs),
            );
          if (this.uploadError) throw this.uploadError;
          this.uploaded.push({ key, contentType, size: body.length });
        } finally {
          this.activeUploads -= 1;
        }
      },
    },
    externalFetch: {
      fetchResponse: async () => {
        if (this.fetchedResponse instanceof Error) throw this.fetchedResponse;
        return this.fetchedResponse.clone();
      },
      readResponseWithLimit,
      sanitizeUrl: (url) => new URL(url).toString(),
      validateUrl: (url) => new URL(url),
    },
    shortcode: {
      resolveLive: async (_database, code, entity) =>
        this.resolve(code, entity),
      resolveLiveMany: async (_database, codes, entity) => {
        this.repositoryCalls.push("resolveLiveMany");
        const found = new Map<string, string>();
        for (const code of codes) {
          const id = this.resolve(code, entity);
          if (id) found.set(code, id);
        }
        return found;
      },
    },
    backgroundTasks: {
      publishImageMetadataExtraction: async (
        _database,
        imageId,
        contentType,
      ) => {
        this.publishedMetadataExtractions.push({ imageId, contentType });
      },
      publishImageMetadataExtractions: async (_database, images) => {
        this.metadataPublishCalls += 1;
        this.publishedMetadataExtractions.push(...images);
      },
    },
  };

  private resolve(code: string, entity?: string) {
    if (entity === "image") return this.resolvedCodes.get(code) ?? null;
    return code === "PRD-TEST"
      ? productId
      : code === "PRD-OTHER"
        ? otherProductId
        : null;
  }
}

function setup() {
  const storage = new MemoryImageStorage();
  return { storage, service: createImageStorageService(storage.ports) };
}

const attachmentTarget = {
  entityKind: "product",
  entityId: "PRD-TEST",
} satisfies Pick<McpAttachFileInput, "entityKind" | "entityId">;

describe("image storage ports", () => {
  it("rolls back an imported object when the repository rejects its image row", async () => {
    const { service, storage } = setup();
    storage.createUploadError = new Error("database unavailable");

    await expect(
      service.importImageFromUrl(database, {
        sourceUrl: "https://recipes.example/photo.jpg",
        filenamePrefix: "recipe",
      }),
    ).rejects.toThrow("database unavailable");
    expect(storage.deletedKeys).toEqual(["imports/recipe.jpg"]);
  });

  it("retains the downloaded image bytes hash before publishing metadata extraction", async () => {
    const { service, storage } = setup();
    const bytes = Buffer.from(PNG_BASE64, "base64");
    storage.stagedObject = new Response(bytes);
    await service.importImageFromUrl(database, {
      sourceUrl: "https://shop.example.test/selected-small.png",
      filenamePrefix: "selected-small",
    });
    expect(storage.createdUploads[0]?.sha256).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
  });

  it("reserves distinct readable document keys for concurrent uploads", async () => {
    const { service, storage } = setup();
    const input = {
      filename: "blender-manual.pdf",
      contentType: "application/pdf",
      size: 1024,
      entityKind: "PRODUCT",
      folder: "P-0123",
    } as const;
    const results = await Promise.all([
      service.initiateDocumentUpload(database, input),
      service.initiateDocumentUpload(database, input),
    ]);

    for (const result of results)
      expect(result.key).toMatch(
        /^cubby\/documents\/P-0123\/blender-manual-[0-9a-f-]+\.pdf$/,
      );
    expect(new Set(results.map(({ key }) => key)).size).toBe(2);
    expect(storage.createdPending.map(({ filename }) => filename)).toEqual([
      input.filename,
      input.filename,
    ]);
  });

  it("uses .jpg fallback extension for browser uploads with image/jpeg contentType", async () => {
    const { service, storage } = setup();
    await service.stageBrowserUploads(database, [
      { contentType: "image/jpeg", byteLength: 512 },
    ]);
    expect(storage.createdPending[0]?.filename).toBe("browser-clip-1.jpg");
  });

  it("verifies R2 object existence and bytes when importing an untracked same-bucket URL", async () => {
    const { service, storage } = setup();
    storage.isOurBucket = true;
    storage.imageByKey = null;
    storage.stagedObject = new Response(null, { status: 404 });

    expect(
      await service.importImageFromUrl(database, {
        sourceUrl: "https://images.example/missing.png",
        filenamePrefix: "missing",
      }),
    ).toBeNull();
    expect(storage.createdUploads).toEqual([]);

    const bytes = Buffer.from(PNG_BASE64, "base64");
    storage.stagedObject = new Response(bytes, {
      status: 200,
      headers: { "content-type": "image/png" },
    });
    const imported = await service.importImageFromUrl(database, {
      sourceUrl: "https://images.example/existing.png",
      filenamePrefix: "existing",
    });
    expect(imported?.created).toBe(true);
    expect(storage.createdUploads[0]).toMatchObject({
      size: bytes.byteLength,
      contentType: "image/png",
      filename: "existing.png",
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  });
});

describe("attachFileToEntity", () => {
  let service: ReturnType<typeof setup>["service"];
  let storage: MemoryImageStorage;

  beforeEach(() => {
    ({ service, storage } = setup());
  });

  it("refuses URL bodies larger than the size admitted to the wave", async () => {
    const bytes = Buffer.from(PNG_BASE64, "base64");
    storage.ports.externalFetch.fetchResponse = async () =>
      new Response(bytes, {
        headers: {
          "content-type": "image/png",
          "content-length": String(bytes.length - 1),
        },
      });
    await expect(
      service.attachFileToEntity(database, {
        ...attachmentTarget,
        url: "https://images.example/bounded.png",
      }),
    ).rejects.toThrow(/External response exceeds \d+ bytes/);
    expect(storage.createdPending).toEqual([]);
    expect(storage.uploaded).toEqual([]);
  });

  it("attaches an AVIF catalog URL with verified dimensions and original bytes", async () => {
    const bytes = Buffer.from(AVIF_BASE64, "base64");
    storage.fetchedResponse = new Response(bytes, {
      headers: { "content-type": "image/avif" },
    });
    const result = await service.attachFileToEntity(database, {
      ...attachmentTarget,
      url: "https://example.com/catalog.avif",
      filename: "catalog.avif",
      source: "catalog",
    });
    expect(result).toMatchObject({ contentType: "image/avif", reused: false });
    expect(storage.attachments).toEqual([
      expect.objectContaining({
        contentType: "image/avif",
        width: 2,
        height: 3,
      }),
    ]);
    expect(storage.uploaded).toEqual([
      expect.objectContaining({
        contentType: "image/avif",
        size: bytes.length,
      }),
    ]);
  });

  it("rejects mislabeled and truncated AVIF attachments before storage", async () => {
    for (const bytes of [
      Buffer.from(PNG_BASE64, "base64"),
      Buffer.from(AVIF_BASE64, "base64").subarray(0, 28),
    ]) {
      await expect(
        service.attachFileToEntity(database, {
          ...attachmentTarget,
          data: bytes.toString("base64"),
          contentType: "image/avif",
        }),
      ).rejects.toThrow(
        /conflicts with file bytes|dimensions could not be read/,
      );
    }
    expect(storage.createdPending).toEqual([]);
    expect(storage.uploaded).toEqual([]);
  });

  it("registers a pending row before upload so interrupted work is sweepable", async () => {
    storage.uploadError = new Error("upload interrupted");
    storage.deleteObjectError = new Error("object store unavailable");

    await expect(
      service.attachFileToEntity(database, {
        ...attachmentTarget,
        data: PNG_BASE64,
        contentType: "image/png",
      }),
    ).rejects.toThrow(/partial object could not be cleaned up/);
    expect(storage.createdPending).toHaveLength(1);
    expect(storage.deletedImageIds).toEqual([]);
  });

  it("detects generic binary email PDFs and stores their canonical type and filename", async () => {
    const result = await service.attachFileToEntity(database, {
      ...attachmentTarget,
      data: Buffer.from("%PDF-1.4 synthetic receipt").toString("base64"),
      contentType: "application/octet-stream",
      filename: "receipt.bin",
    });
    expect(result).toMatchObject({
      kind: "document",
      contentType: "application/pdf",
      filename: "receipt.pdf",
    });
    expect(storage.uploaded).toEqual([
      expect.objectContaining({
        contentType: "application/pdf",
        key: expect.stringMatching(/^cubby\/documents\//),
      }),
    ]);
    expect(storage.attachments).toEqual([
      expect.objectContaining({
        contentType: "application/pdf",
        detectedContentType: "application/pdf",
      }),
    ]);
  });

  it("detects generic binary URL images without trusting the filename", async () => {
    storage.fetchedResponse = new Response(Buffer.from(PNG_BASE64, "base64"), {
      headers: { "content-type": "application/octet-stream" },
    });
    const result = await service.attachFileToEntity(database, {
      ...attachmentTarget,
      url: "https://example.com/receipt.pdf",
    });
    expect(result).toMatchObject({
      kind: "image",
      contentType: "image/png",
      filename: "receipt.png",
    });
    expect(storage.uploaded).toEqual([
      expect.objectContaining({ contentType: "image/png" }),
    ]);
  });

  it("stages generic binary files but validates their bytes before final attachment", async () => {
    await service.createFileUpload(database, {
      entityId: "PRD-TEST",
      filename: "receipt.bin",
      contentType: "application/octet-stream",
      size: 100,
    });
    storage.stagedRow = {
      key: "cubby/images/staged.bin",
      filename: "staged.bin",
      contentType: "application/octet-stream",
      status: "PENDING",
      associations: [],
    };
    const result = await service.attachFileToEntity(database, {
      ...attachmentTarget,
      uploadId: stagedUploadCode,
    });
    expect(result).toMatchObject({
      contentType: "image/png",
      filename: "staged.png",
    });
    expect(storage.deletedImageIds).toEqual([stagedImageId]);
  });

  it("rejects unknown binary and unreadable images before writing objects", async () => {
    for (const bytes of [
      Buffer.from("not a PDF"),
      Buffer.from(AVIF_BASE64, "base64").subarray(0, 28),
    ]) {
      await expect(
        service.attachFileToEntity(database, {
          ...attachmentTarget,
          data: bytes.toString("base64"),
          contentType: "application/octet-stream",
          filename: "receipt.pdf",
        }),
      ).rejects.toThrow(
        /supported image or PDF format|dimensions could not be read/,
      );
    }
    expect(storage.createdPending).toEqual([]);
    expect(storage.uploaded).toEqual([]);
  });

  it("uses the URL response type, rejects conflicts, and maps blocked fetches", async () => {
    storage.fetchedResponse = new Response(Buffer.from(PNG_BASE64, "base64"), {
      headers: { "content-type": "image/png" },
    });
    const result = await service.attachFileToEntity(database, {
      ...attachmentTarget,
      url: "https://example.com/photo.png",
    });
    expect(result.contentType).toBe("image/png");

    await expect(
      service.attachFileToEntity(database, {
        ...attachmentTarget,
        url: "https://example.com/photo.png",
        contentType: "image/jpeg",
      }),
    ).rejects.toThrow(/conflicts with the URL response Content-Type/);

    storage.fetchedResponse = new ExternalFetchError(
      "blocked host",
      "blocked-url",
    );
    await expect(
      service.attachFileToEntity(database, {
        ...attachmentTarget,
        url: "https://internal.example/secret.png",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("reuses an idempotency winner before writing an object", async () => {
    storage.existingAttachment = {
      id: testEntityId("image", "existing-attachment"),
      shortcode: "IMG-7QRS",
      key: "cubby/images/winner.png",
      filename: "winner.png",
      contentType: "image/png",
      idempotencyKey: "stable-key",
    };

    const result = await service.attachFileToEntity(database, {
      ...attachmentTarget,
      data: PNG_BASE64,
      contentType: "image/png",
      idempotencyKey: "stable-key",
    });

    expect(result.reused).toBe(true);
    expect(storage.uploaded).toEqual([]);
  });

  it("removes only a losing idempotent object after the repository elects a winner", async () => {
    storage.reuseAttachment = true;

    await service.attachFileToEntity(database, {
      ...attachmentTarget,
      data: PNG_BASE64,
      contentType: "image/png",
      idempotencyKey: "race-key",
    });

    expect(storage.deletedKeys).toEqual(["cubby/images/attachment.png"]);
  });

  it("reports when a losing idempotent upload cannot be removed", async () => {
    storage.reuseAttachment = true;
    storage.deleteObjectError = new Error("object store unavailable");

    const result = await service.attachFileToEntity(database, {
      ...attachmentTarget,
      data: PNG_BASE64,
      contentType: "image/png",
      idempotencyKey: "race-key",
    });

    expect(result.reused).toBe(true);
    expect(result.cleanupWarning).toMatch(/redundant upload/);
  });

  // A bundle's bytes must match its saved evidence before staging is consumed;
  // retaining a failed staged object makes a corrected request safely retryable.
  it("refuses staged size/hash mismatches before writes, then accepts the verified retry", async () => {
    const bytes = Buffer.from(PNG_BASE64, "base64");
    const expectedSha256 = createHash("sha256").update(bytes).digest("hex");
    for (const guard of [
      { expectedBytes: bytes.length + 1 },
      { expectedSha256: "0".repeat(64) },
    ]) {
      storage.stagedObject = new Response(bytes);
      await expect(
        service.attachFileToEntity(database, {
          ...attachmentTarget,
          uploadId: stagedUploadCode,
          ...guard,
        }),
      ).rejects.toThrow(/size|hash/i);
      expect(storage.uploaded).toEqual([]);
      expect(storage.deletedImageIds).toEqual([]);
    }
    storage.stagedObject = new Response(bytes);
    await expect(
      service.attachFileToEntity(database, {
        ...attachmentTarget,
        uploadId: stagedUploadCode,
        expectedSha256,
        expectedBytes: bytes.length,
      }),
    ).resolves.toMatchObject({ reused: false });
    expect(storage.deletedImageIds).toEqual([stagedImageId]);
  });

  it("rejects a missing attachment target before writing an object", async () => {
    // Target validation precedes R2 work, so a bad shortcode cannot orphan an
    // object that has no database association.
    await expect(
      service.attachFileToEntity(database, {
        ...attachmentTarget,
        entityId: "PRD-MISSING",
        data: PNG_BASE64,
        contentType: "image/png",
      }),
    ).rejects.toThrow("product PRD-MISSING not found");
    expect(storage.uploaded).toEqual([]);
  });

  it("refuses an attached or missing uploadId without writing a new object", async () => {
    storage.stagedRow = {
      key: "cubby/images/existing.png",
      filename: "existing.png",
      contentType: "image/png",
      status: "UPLOADED",
      associations: [{ entityKind: "product" }],
    };
    await expect(
      service.attachFileToEntity(database, {
        ...attachmentTarget,
        uploadId: existingImageCode,
      }),
    ).rejects.toThrow(/not a staged upload/);

    await expect(
      service.attachFileToEntity(database, {
        ...attachmentTarget,
        uploadId: testShortcode("image", "IMG-4444"),
      }),
    ).rejects.toThrow(/Call image.create_file_upload first/);
    expect(storage.uploaded).toEqual([]);
  });

  it("refuses a standalone uploaded row as a staged upload", async () => {
    storage.stagedRow = {
      key: "cubby/images/standalone.png",
      filename: "standalone.png",
      contentType: "image/png",
      status: "UPLOADED",
      associations: [],
    };

    await expect(
      service.attachFileToEntity(database, {
        ...attachmentTarget,
        uploadId: stagedUploadCode,
      }),
    ).rejects.toThrow(/not a staged upload/);
    expect(storage.uploaded).toEqual([]);
  });

  it("cancels an oversized staged object before reserving or copying it", async () => {
    let cancelled = false;
    storage.stagedObject = new Response(
      new ReadableStream({
        cancel: () => {
          cancelled = true;
        },
      }),
      { headers: { "content-length": String(MAX_IMAGE_UPLOAD_BYTES + 1) } },
    );

    await expect(
      service.attachFileToEntity(database, {
        ...attachmentTarget,
        uploadId: stagedUploadCode,
      }),
    ).rejects.toThrow(`File exceeds ${MAX_IMAGE_UPLOAD_BYTES} bytes`);
    expect(cancelled).toBe(true);
    expect(storage.createdPending).toEqual([]);
    expect(storage.deletedKeys).toEqual([]);
  });

  it("removes an orphaned object when the association transaction fails", async () => {
    storage.createAttachmentError = new Error("gone");

    await expect(
      service.attachFileToEntity(database, {
        ...attachmentTarget,
        data: PNG_BASE64,
        contentType: "image/png",
      }),
    ).rejects.toThrow("gone");
    expect(storage.deletedKeys).toEqual(["cubby/images/attachment.png"]);
  });
});

describe("attachFilesToEntities", () => {
  let service: ReturnType<typeof setup>["service"];
  let storage: MemoryImageStorage;
  const file = (filename: string, extra: Partial<McpAttachFileInput> = {}) =>
    ({
      ...attachmentTarget,
      data: PNG_BASE64,
      contentType: "image/png",
      filename,
      ...extra,
    }) satisfies McpAttachFileInput;

  beforeEach(() => {
    ({ service, storage } = setup());
  });

  it("publishes a batch in request order with one lookup, one write and one hand-off", async () => {
    const outcomes = await service.attachFilesToEntities(database, [
      file("first.png", { idempotencyKey: "first" }),
      file("second.png", { idempotencyKey: "second" }),
      file("third.png", { entityId: "PRD-OTHER" }),
    ]);

    expect(outcomes.map((outcome) => outcome.ok)).toEqual([true, true, true]);
    expect(
      storage.repositoryCalls.filter((call) => call !== "resolveLiveMany"),
    ).toEqual(["findAttachmentsByIdempotencyKeys", "publishAttachedImages"]);
    // One target lookup per entity kind, not per file.
    expect(
      storage.repositoryCalls.filter((call) => call === "resolveLiveMany"),
    ).toHaveLength(1);
    expect(storage.pendingBatches).toEqual([3]);
    expect(
      storage.publications[0]?.map(({ params, entity }) => [
        params.filename,
        entity.id,
      ]),
    ).toEqual([
      ["first.png", productId],
      ["second.png", productId],
      ["third.png", otherProductId],
    ]);
    expect(storage.metadataPublishCalls).toBe(1);
    expect(storage.publishedMetadataExtractions).toHaveLength(3);
  });

  it("refuses one file without failing the others", async () => {
    const refusal = new Error("count changed");
    storage.refusals.set("refused.png", refusal);

    const outcomes = await service.attachFilesToEntities(database, [
      file("kept.png"),
      file("missing.png", { entityId: "PRD-MISSING" }),
      file("refused.png"),
      file("unreadable.png", { contentType: "image/avif" }),
      file("also-kept.png"),
    ]);

    expect(outcomes.map((outcome) => outcome.ok)).toEqual([
      true,
      false,
      false,
      false,
      true,
    ]);
    expect(outcomes[1]).toMatchObject({
      ok: false,
      error: expect.objectContaining({
        message: "product PRD-MISSING not found",
      }),
    });
    expect(outcomes[2]).toEqual({ ok: false, error: refusal });
    expect(storage.attachments.map((params) => params.filename)).toEqual([
      "kept.png",
      "also-kept.png",
    ]);
    // The refused file's object and pending row go; nothing else does.
    const refused = storage.publications[0]?.find(
      ({ params }) => params.filename === "refused.png",
    );
    expect(storage.deletedKeys).toEqual([refused?.params.key]);
    expect(storage.deletedImageIds).toEqual([refused?.params.pendingImageId]);
    expect(storage.publishedMetadataExtractions).toHaveLength(2);
  });

  it("bounds concurrent uploads and splits a large batch into waves", async () => {
    storage.uploadDelayMs = 5;

    const outcomes = await service.attachFilesToEntities(
      database,
      Array.from({ length: 10 }, (_, index) => file(`photo-${index}.png`)),
    );

    expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
    expect(storage.peakUploads).toBeGreaterThan(1);
    expect(storage.peakUploads).toBeLessThanOrEqual(4);
    expect(storage.pendingBatches).toEqual([8, 2]);
    expect(
      storage.repositoryCalls.filter(
        (call) => call === "publishAttachedImages",
      ),
    ).toHaveLength(1);
    expect(
      storage.publications[0]?.map(({ params }) => params.filename),
    ).toEqual(Array.from({ length: 10 }, (_, index) => `photo-${index}.png`));
  });

  it("marks every file unpublished and removes its upload when the shared write rolls back", async () => {
    storage.createAttachmentError = new Error("serialization failure");

    const outcomes = await service.attachFilesToEntities(database, [
      file("first.png"),
      file("second.png"),
    ]);

    expect(outcomes).toEqual([
      { ok: false, error: storage.createAttachmentError, unpublished: true },
      { ok: false, error: storage.createAttachmentError, unpublished: true },
    ]);
    expect(storage.deletedKeys).toHaveLength(2);
    expect(storage.deletedImageIds).toHaveLength(2);
    expect(storage.publishedMetadataExtractions).toEqual([]);
  });

  it("returns committed attachments and retires staging when metadata publishing fails", async () => {
    storage.ports.backgroundTasks.publishImageMetadataExtractions =
      async () => {
        throw new Error("queue unavailable");
      };

    const [outcome] = await service.attachFilesToEntities(database, [
      { ...attachmentTarget, uploadId: stagedUploadCode },
    ]);

    expect(outcome).toMatchObject({
      ok: true,
      response: {
        cleanupWarning: expect.stringContaining("metadata extraction"),
      },
    });
    expect(storage.deletedImageIds).toContain(stagedImageId);
  });

  it("reads every staged upload in one lookup and retires them together", async () => {
    const secondUpload = testShortcode("image", "IMG-5555");
    storage.resolvedCodes.set(
      secondUpload,
      testEntityId("image", "second-staged-upload"),
    );
    // Each staged object is read once; two uploads need two bodies.
    const stagedObject = Buffer.from(PNG_BASE64, "base64");
    storage.ports.objectStorage.getObject = async () =>
      new Response(stagedObject);

    const outcomes = await service.attachFilesToEntities(database, [
      { ...attachmentTarget, uploadId: stagedUploadCode },
      { ...attachmentTarget, uploadId: secondUpload },
    ]);

    expect(outcomes.map((outcome) => outcome.ok)).toEqual([true, true]);
    expect(
      storage.repositoryCalls.filter((call) => call === "findStagedUploads"),
    ).toHaveLength(1);
    expect(storage.deletedImageIds).toEqual([
      stagedImageId,
      testEntityId("image", "second-staged-upload"),
    ]);
  });

  it("returns a replayed key's winner without uploading it", async () => {
    storage.existingAttachment = {
      id: testEntityId("image", "existing-attachment"),
      shortcode: "IMG-7QRS",
      key: "cubby/images/winner.png",
      filename: "winner.png",
      contentType: "image/png",
      idempotencyKey: "stable-key",
    };

    const outcomes = await service.attachFilesToEntities(database, [
      file("replayed.png", { idempotencyKey: "stable-key" }),
      file("fresh.png"),
    ]);

    expect(outcomes[0]).toMatchObject({
      ok: true,
      response: { reused: true, imageId: "IMG-7QRS" },
    });
    expect(storage.uploaded).toHaveLength(1);
  });
});

describe("bindStagedImageUpload", () => {
  let service: ReturnType<typeof setup>["service"];
  let storage: MemoryImageStorage;
  const stagedKey = "cubby/uploads/client-put.png";
  const bytes = Buffer.from(PNG_BASE64, "base64");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const cover = {
    entityKind: "cookbook",
    folder: "cookbook-cover",
    contentType: "image/png",
  } as const;

  beforeEach(() => {
    ({ service, storage } = setup());
    storage.stagedRow = {
      key: stagedKey,
      filename: "cover.png",
      contentType: "image/png",
      status: "PENDING",
      associations: [],
    };
    storage.stagedObject = new Response(bytes);
  });

  it("copies the inspected bytes to a fresh server-owned key with verified metadata", async () => {
    const bound = await service.bindStagedImageUpload(
      database,
      stagedUploadCode,
      { ...cover, expectedBytes: bytes.length, expectedSha256: sha256 },
    );
    expect(bound.record.key).not.toBe(stagedKey);
    expect(bound.record).toMatchObject({
      pendingImageId: attachmentPendingImageId,
      sha256,
      width: 1,
      height: 1,
      detectedContentType: "image/png",
      renderStatus: "verified",
      storageStatus: "available",
    });
    expect(bound.record.verifiedAt).toBeInstanceOf(Date);
    expect(storage.uploaded).toEqual([
      { key: bound.record.key, contentType: "image/png", size: bytes.length },
    ]);
    expect(bound).toMatchObject({ stagedImageId, stagedKey });
    // Nothing is released until the writer settles.
    expect(storage.deletedKeys).toEqual([]);
  });

  it("releases the staged object and row while keeping the bound copy once attached", async () => {
    const bound = await service.bindStagedImageUpload(
      database,
      stagedUploadCode,
      cover,
    );
    await service.releaseBoundImageUpload(database, bound, "attached");
    expect(bound.record.sha256).toBe(sha256);
    expect(storage.deletedKeys).toEqual([stagedKey]);
    expect(storage.deletedImageIds).toEqual([stagedImageId]);
    expect(storage.deletedKeys).not.toContain(bound.record.key);
  });

  it("retires only the staged object once the staged row adopted the copy", async () => {
    const bound = await service.bindStagedImageUpload(
      database,
      stagedUploadCode,
      { entityKind: "location", folder: "location" },
    );
    await service.releaseBoundImageUpload(database, bound, "adopted");
    // The staged row now owns the copy (same `IMG-` code): neither row goes,
    // and the copy's object stays.
    expect(storage.deletedKeys).toEqual([stagedKey]);
    expect(storage.deletedImageIds).toEqual([]);
  });

  it("binds a standalone upload, documents included, when no owner is named", async () => {
    storage.stagedRow = {
      key: stagedKey,
      filename: "manual.pdf",
      contentType: "application/pdf",
      status: "PENDING",
      associations: [],
    };
    storage.stagedObject = new Response(Buffer.from("%PDF-1.7\n%%EOF"));
    const bound = await service.bindStagedImageUpload(
      database,
      stagedUploadCode,
      { folder: "uploads" },
    );
    expect(bound.record.contentType).toBe("application/pdf");
    expect(bound.record.key).not.toBe(stagedKey);
  });

  it("refuses evidence mismatches and documents before writing anything", async () => {
    for (const guard of [
      { expectedBytes: bytes.length + 1 },
      { expectedSha256: "0".repeat(64) },
      { contentType: "image/jpeg" },
    ]) {
      storage.stagedObject = new Response(bytes);
      await expect(
        service.bindStagedImageUpload(database, stagedUploadCode, {
          ...cover,
          ...guard,
        }),
      ).rejects.toMatchObject({ reason: "IMAGE_ATTACH_FAILED" });
    }
    storage.stagedRow = {
      key: stagedKey,
      filename: "cover.pdf",
      contentType: "application/pdf",
      status: "PENDING",
      associations: [],
    };
    storage.stagedObject = new Response(Buffer.from("%PDF-1.7\n%%EOF"));
    await expect(
      service.bindStagedImageUpload(database, stagedUploadCode, {
        ...cover,
        contentType: "application/pdf",
      }),
    ).rejects.toThrow(/require an image/);
    expect(storage.createdPending).toEqual([]);
    expect(storage.uploaded).toEqual([]);
  });

  it("refuses an uploadId that already names an attached image", async () => {
    storage.stagedRow = {
      key: stagedKey,
      filename: "cover.png",
      contentType: "image/png",
      status: "UPLOADED",
      associations: [{ entityKind: "cookbook" }],
    };
    await expect(
      service.bindStagedImageUpload(database, stagedUploadCode, cover),
    ).rejects.toThrow(/not a staged upload/);
    expect(storage.uploaded).toEqual([]);
  });

  it("keeps the staged upload retryable when the writer rolls back", async () => {
    const failed = await service.bindStagedImageUpload(
      database,
      stagedUploadCode,
      cover,
    );
    await service.releaseBoundImageUpload(database, failed, "failed");
    expect(storage.deletedKeys).toEqual([failed.record.key]);
    expect(storage.deletedImageIds).toEqual([attachmentPendingImageId]);

    storage.stagedObject = new Response(bytes);
    const unused = await service.bindStagedImageUpload(
      database,
      stagedUploadCode,
      cover,
    );
    await service.releaseBoundImageUpload(database, unused, "unused");
    expect(storage.deletedKeys.slice(1)).toEqual([
      stagedKey,
      unused.record.key,
    ]);
  });

  it("rolls back the bound row when the copy cannot be written", async () => {
    storage.uploadError = new Error("r2 down");
    await expect(
      service.bindStagedImageUpload(database, stagedUploadCode, cover),
    ).rejects.toThrow("r2 down");
    expect(storage.deletedImageIds).toEqual([attachmentPendingImageId]);
  });
});

describe("Browser Companion uploads", () => {
  const browserKey = {
    userId: "synthetic-user",
    ledgerPartyId: testEntityId("ledgerParty", "synthetic-member"),
    grantId: "00000000-0000-4000-8000-0000000000b1",
  };
  const bytes = Buffer.from(PNG_BASE64, "base64");

  it("keeps a reserved upload out of every generic attach and promotion", async () => {
    const { service, storage } = setup();
    storage.uploadReservation = { ...browserKey, consumed: false };
    await expect(
      service.attachFileToEntity(database, {
        ...attachmentTarget,
        uploadId: stagedUploadCode,
      }),
    ).rejects.toMatchObject({ reason: "IMAGE_UPLOAD_RESERVED" });
    await expect(
      service.bindStagedImageUpload(database, stagedUploadCode, {
        entityKind: "product",
        folder: "uploads",
      }),
    ).rejects.toMatchObject({ reason: "IMAGE_UPLOAD_RESERVED" });
    // Another member's or another browser's key, or a consumed reservation,
    // never binds it either.
    for (const [key, consumed] of [
      [
        { ...browserKey, grantId: "00000000-0000-4000-8000-0000000000b2" },
        false,
      ],
      [{ ...browserKey, userId: "synthetic-other-user" }, false],
      [browserKey, true],
    ] as const) {
      storage.uploadReservation = { ...browserKey, consumed };
      await expect(
        service.bindStagedImageUpload(database, stagedUploadCode, {
          folder: "browser-companion",
          browserKey: key,
        }),
      ).rejects.toMatchObject({ reason: "IMAGE_UPLOAD_RESERVED" });
    }
    expect(storage.createdPending).toEqual([]);
    expect(storage.uploaded).toEqual([]);

    // Only the reserving key binds it.
    storage.uploadReservation = { ...browserKey, consumed: false };
    storage.stagedObject = new Response(bytes);
    const bound = await service.bindStagedImageUpload(
      database,
      stagedUploadCode,
      { folder: "browser-companion", browserKey },
    );
    expect(bound.stagedImageId).toBe(stagedImageId);
  });

  it("refuses a browser bind of an upload that was never reserved", async () => {
    const { service, storage } = setup();
    await expect(
      service.bindStagedImageUpload(database, stagedUploadCode, {
        folder: "browser-companion",
        browserKey,
      }),
    ).rejects.toMatchObject({ reason: "IMAGE_ATTACH_FAILED" });
    expect(storage.uploaded).toEqual([]);
  });

  it("stages every upload at its own key, same-named PDFs included", async () => {
    const { service, storage } = setup();
    const pdf = {
      filename: "receipt.pdf",
      contentType: "application/pdf" as const,
      byteLength: 1_024,
    };
    const batch = await service.stageBrowserUploads(database, [pdf, pdf]);
    const [first, second] = batch;
    if (!first || !second) throw Error("Missing staged files");
    expect(storage.pendingBatches).toEqual([2]);
    expect(first.key).not.toBe(second.key);
    for (const staged of batch)
      expect(staged.key).toMatch(
        /^cubby\/documents\/browser-companion\/receipt-[0-9a-f-]{36}\.pdf$/u,
      );
    expect(storage.createdPending.map((row) => row.key)).toEqual([
      first.key,
      second.key,
    ]);
    // Staging presigns nothing: the caller presigns after its fence commits.
    expect(
      await service.presignStagedUpload({
        key: first.key,
        contentType: "application/pdf",
      }),
    ).toBe("https://r2.example/put");
  });
});
