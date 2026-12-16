import { createHash } from "node:crypto";

import {
  MAX_IMAGE_UPLOAD_BYTES,
  type McpAttachFileInput,
} from "@cubby/schemas/image";
import { testEntityId, testShortcode } from "@cubby/schemas/testing";
import { ExternalFetchError } from "@cubby/shared/external-fetch";
import { beforeEach, describe, expect, it } from "vite-plus/test";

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
  attachableEntityError: Error | null = null;
  /** A Browser Companion reservation on the staged upload, if any. */
  uploadReservation: {
    userId: string;
    ledgerPartyId: string;
    grantId: string;
    consumed: boolean;
  } | null = null;
  existingAttachment: {
    shortcode: string;
    key: string;
    filename: string;
    contentType: string;
    idempotencyKey: string | null;
  } | null = null;
  readonly attachments: Array<
    Parameters<
      ImageStoragePorts<TestDatabase>["repository"]["createOrReuseAttachedImage"]
    >[1]
  > = [];
  reuseAttachment = false;
  deletedImageIds: string[] = [];
  publishedMetadataExtractions: { imageId: string; contentType: string }[] = [];

  readonly ports: ImageStoragePorts<TestDatabase> = {
    repository: {
      assertAttachableEntityExists: async () => {
        if (this.attachableEntityError) throw this.attachableEntityError;
      },
      createOrReuseAttachedImage: async (_database, params) => {
        if (this.createAttachmentError) throw this.createAttachmentError;
        this.attachments.push(params);
        const row = this.existingAttachment ?? {
          shortcode: "IMG-9999",
          key: params.key,
          filename: params.filename,
          contentType: params.contentType,
          idempotencyKey: params.idempotencyKey ?? null,
        };
        return { row, reused: this.reuseAttachment };
      },
      createPendingImageRecord: async (_database, params) => {
        this.createdPending.push(params);
        return { id: attachmentPendingImageId, shortcode: "IMG-2AAA" };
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
      findAttachmentByIdempotencyKey: async () => this.existingAttachment,
      readImageById: async () => {
        if (this.stagedRow instanceof Error) throw this.stagedRow;
        return this.stagedRow;
      },
      getImageByKey: async () => this.imageByKey,
      readUploadReservation: async () => this.uploadReservation,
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
        if (this.uploadError) throw this.uploadError;
        this.uploaded.push({ key, contentType, size: body.length });
      },
    },
    externalFetch: {
      fetchResponse: async () => {
        if (this.fetchedResponse instanceof Error) throw this.fetchedResponse;
        return this.fetchedResponse.clone();
      },
      readResponseWithLimit: async (response) =>
        new Uint8Array(await response.arrayBuffer()),
      sanitizeUrl: (url) => new URL(url).toString(),
      validateUrl: (url) => new URL(url),
    },
    shortcode: {
      resolveLive: async (_database, code, entity) =>
        entity === "image"
          ? (this.resolvedCodes.get(code) ?? null)
          : code === "PRD-TEST"
            ? productId
            : null,
    },
    backgroundTasks: {
      publishImageMetadataExtraction: async (
        _database,
        imageId,
        contentType,
      ) => {
        this.publishedMetadataExtractions.push({ imageId, contentType });
      },
    },
  };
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

  it("allocates a readable document key and dedupes collisions", async () => {
    const { service, storage } = setup();
    storage.imageByKey = {
      shortcode: "IMG-OLD1",
      key: "cubby/documents/P-0123/blender-manual.pdf",
      url: "https://images.example/old",
    };

    const result = await service.initiateDocumentUpload(database, {
      filename: "blender-manual.pdf",
      contentType: "application/pdf",
      size: 1024,
      entityKind: "PRODUCT",
      folder: "P-0123",
    });

    expect(result.key).toMatch(
      /^cubby\/documents\/P-0123\/blender-manual-\d+\.pdf$/,
    );
    expect(storage.createdPending).toHaveLength(1);
  });
});

describe("attachFileToEntity", () => {
  let service: ReturnType<typeof setup>["service"];
  let storage: MemoryImageStorage;

  beforeEach(() => {
    ({ service, storage } = setup());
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

  it("keeps a re-PUT to the staged key away from the attached file", async () => {
    const bound = await service.bindStagedImageUpload(
      database,
      stagedUploadCode,
      cover,
    );
    // A reused presigned PUT rewrites the staged object after inspection.
    storage.stagedObject = new Response(Buffer.from("tampered"));
    await service.releaseBoundImageUpload(database, bound, "attached");
    // The attachment reads only the copy; the staged object and row are gone.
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
    const stage = () =>
      service.stageBrowserUpload(database, {
        filename: "receipt.pdf",
        contentType: "application/pdf",
        size: 1_024,
      });
    const first = await stage();
    const second = await stage();
    expect(first.key).not.toBe(second.key);
    for (const staged of [first, second])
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
