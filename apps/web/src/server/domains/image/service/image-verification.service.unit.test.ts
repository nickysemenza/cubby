import { testEntityId } from "@cubby/schemas/testing";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { createDatabase } from "~/server/db/database-runtime";
import type { ImageFileExamination } from "~/server/domains/image/repo/image-integrity";

import {
  type ImageVerificationPorts,
  type ImageVerificationRow,
  verifyProductImages,
} from "./image-verification.service";

const db = createDatabase(() => {
  throw new Error(
    "Image-verification unit ports do not resolve a database runtime",
  );
});
const stored = {
  id: testEntityId("image", "verification-image"),
  key: "products/photo.png",
  contentType: "image/png",
  size: 3,
  width: null,
  height: null,
  detectedContentType: null,
  sha256: null,
};
const inspected = {
  contentType: "image/png",
  width: 1,
  height: 1,
  detectedContentType: "image/png",
  sha256: "abc123",
  renderStatus: "verified" as const,
  storageStatus: "available" as const,
  verifiedAt: new Date("2026-08-01T00:00:00Z"),
};

class InMemoryImageVerificationPorts {
  rows: ImageVerificationRow[] = [stored];
  response = new Response(new Uint8Array([1, 2, 3]), {
    status: 200,
    headers: { "content-type": "image/png" },
  });
  readonly updates: Array<{ imageId: string; integrity: unknown }> = [];

  readonly ports = {
    getImagesAttachedToEntity: async () => this.rows,
    updateImageIntegrity: async (_db, imageId, integrity) => {
      this.updates.push({ imageId, integrity });
    },
    getObject: async () => this.response.clone(),
    examineImageFile: async (): Promise<ImageFileExamination> => ({
      file: inspected,
      renderFailure: null,
    }),
  } satisfies ImageVerificationPorts;
}

describe("verifyProductImages", () => {
  let memory: InMemoryImageVerificationPorts;

  beforeEach(() => {
    memory = new InMemoryImageVerificationPorts();
  });

  it("records a missing object", async () => {
    memory.response = new Response(null, { status: 404 });

    await expect(
      verifyProductImages(db, testEntityId("product", "missing"), memory.ports),
    ).resolves.toEqual([
      { imageId: stored.id, storageStatus: "missing", renderStatus: "failed" },
    ]);
    expect(memory.updates[0]).toMatchObject({
      imageId: stored.id,
      integrity: { renderStatus: "failed", storageStatus: "missing" },
    });
  });

  it("backfills integrity metadata for a legacy row", async () => {
    await expect(
      verifyProductImages(
        db,
        testEntityId("product", "backfill"),
        memory.ports,
      ),
    ).resolves.toEqual([
      {
        imageId: stored.id,
        storageStatus: "available",
        renderStatus: "verified",
      },
    ]);
    expect(memory.updates).toEqual([
      { imageId: stored.id, integrity: inspected },
    ]);
  });

  // Legacy native uploads recorded upright dimensions; byte inspection reads encoded dimensions.
  it.each([
    { hash: inspected.sha256, expected: "available" },
    { hash: "changed-hash", expected: "metadata_mismatch" },
    { hash: null, expected: "metadata_mismatch" },
  ])(
    "repairs swapped dimensions only with a matching original hash ($hash)",
    async ({ hash, expected }) => {
      memory.rows = [{ ...stored, width: 3, height: 2, sha256: hash }];
      memory.ports.examineImageFile = async () => ({
        file: { ...inspected, width: 2, height: 3 },
        renderFailure: null,
      });
      await expect(
        verifyProductImages(
          db,
          testEntityId("product", "orientation"),
          memory.ports,
        ),
      ).resolves.toEqual([
        {
          imageId: stored.id,
          storageStatus: expected,
          renderStatus: expected === "available" ? "verified" : "failed",
        },
      ]);
      expect(memory.updates[0]).toMatchObject({
        integrity:
          expected === "available"
            ? { width: 2, height: 3, renderStatus: "verified" }
            : { renderStatus: "failed", storageStatus: "metadata_mismatch" },
      });
    },
  );

  it("normalizes MIME parameters on stored row contentType when verifying", async () => {
    memory.rows = [{ ...stored, contentType: "image/png;charset=utf-8" }];
    memory.response = new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { "content-type": "image/png" },
    });

    await expect(
      verifyProductImages(
        db,
        testEntityId("product", "charset-param"),
        memory.ports,
      ),
    ).resolves.toEqual([
      {
        imageId: stored.id,
        storageStatus: "available",
        renderStatus: "verified",
      },
    ]);
    expect(memory.updates).toEqual([
      { imageId: stored.id, integrity: inspected },
    ]);
  });

  it("retains recorded metadata and marks changed bytes as a mismatch", async () => {
    memory.rows = [{ ...stored, sha256: "original-hash" }];

    await expect(
      verifyProductImages(
        db,
        testEntityId("product", "mismatch"),
        memory.ports,
      ),
    ).resolves.toEqual([
      {
        imageId: stored.id,
        storageStatus: "metadata_mismatch",
        renderStatus: "failed",
      },
    ]);
    expect(memory.updates[0]).toMatchObject({
      integrity: {
        renderStatus: "failed",
        storageStatus: "metadata_mismatch",
      },
    });
  });

  it("records bytes that do not render without refusing the attached file", async () => {
    memory.ports.examineImageFile = async () => ({
      file: { ...inspected, renderStatus: "failed" },
      renderFailure: "Image has no visible pixel",
    });

    await expect(
      verifyProductImages(db, testEntityId("product", "blank"), memory.ports),
    ).resolves.toEqual([
      {
        imageId: stored.id,
        storageStatus: "available",
        renderStatus: "failed",
      },
    ]);
    expect(memory.updates[0]).toMatchObject({
      integrity: { renderStatus: "failed", storageStatus: "available" },
    });
  });
});
