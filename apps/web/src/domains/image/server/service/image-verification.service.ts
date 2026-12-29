import type { ProductId } from "@cubby/schemas/identifiers";

import type { AttachableImageRef } from "~/domains/image/server/repo/image";
import {
  getImagesAttachedToEntity,
  lockAttachedImageForVerification,
  updateImageIntegrity,
  withImageVerificationScope,
} from "~/domains/image/server/repo/image";
import {
  examineImageFile,
  type InspectedImageFile,
} from "~/domains/image/server/repo/image-integrity";
import { getS3Object } from "~/server/clients/s3";
import type { Database } from "~/server/db";
import { createLogger } from "~/server/observability/log";

const log = createLogger("image-verification");

export type ImageVerificationResult = {
  imageId: string;
  storageStatus: "available" | "missing" | "metadata_mismatch";
  /** `verified` only when every pixel row decoded; see `InspectedImageFile`. */
  renderStatus: InspectedImageFile["renderStatus"];
};
export type ImageVerificationRow = Pick<
  Awaited<ReturnType<typeof getImagesAttachedToEntity>>[number],
  | "id"
  | "key"
  | "contentType"
  | "size"
  | "width"
  | "height"
  | "detectedContentType"
  | "sha256"
> &
  Partial<
    Pick<
      Awaited<ReturnType<typeof getImagesAttachedToEntity>>[number],
      "verifiedAt" | "renderStatus" | "storageStatus" | "status"
    >
  >;

export interface ImageVerificationPorts {
  readonly getImagesAttachedToEntity: (
    db: Database,
    entity: AttachableImageRef,
  ) => Promise<ImageVerificationRow[]>;
  readonly updateImageIntegrity: typeof updateImageIntegrity;
  readonly getObject: typeof getS3Object;
  readonly examineImageFile: typeof examineImageFile;
}

const productionImageVerificationPorts: ImageVerificationPorts = {
  getImagesAttachedToEntity,
  updateImageIntegrity,
  getObject: getS3Object,
  examineImageFile,
};

const normalizeMimeType = (value: string): string =>
  value.split(";", 1)[0]?.trim().toLowerCase() ?? "";

/** Verify stored bytes only when explicitly requested. This backfills legacy
 * rows without making product/detail reads perform R2 network I/O. */
export const verifyImageRows = async (
  db: Database,
  rows: ImageVerificationRow[],
  ports: Pick<
    ImageVerificationPorts,
    "updateImageIntegrity" | "getObject" | "examineImageFile"
  > = productionImageVerificationPorts,
): Promise<ImageVerificationResult[]> => {
  const results: ImageVerificationResult[] = [];
  for (const row of rows) {
    const response = await ports.getObject(row.key);
    if (response.status === 404) {
      await ports.updateImageIntegrity(db, row.id, {
        renderStatus: "failed",
        storageStatus: "missing",
        verifiedAt: new Date(),
      });
      results.push({
        imageId: row.id,
        storageStatus: "missing",
        renderStatus: "failed",
      });
      continue;
    }
    if (!response.ok)
      throw new Error(`Failed to read ${row.key}: ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const rawStoredContentType = response.headers.get("content-type");
    const storedContentType =
      rawStoredContentType !== null
        ? normalizeMimeType(rawStoredContentType)
        : undefined;
    const expectedContentType = normalizeMimeType(row.contentType);
    // Unrenderable bytes are recorded, not refused: the file is already attached.
    const examined = await ports
      .examineImageFile(bytes, row.contentType)
      .catch((error) => {
        log.error("inspect-failed", { id: row.id, error });
        return null;
      });
    const inspected = examined?.file ?? null;
    // Legacy upright dimensions are safe to normalize only when the exact bytes are proven.
    const swappedDimensions =
      inspected &&
      row.sha256 !== null &&
      row.sha256 === inspected.sha256 &&
      row.width === inspected.height &&
      row.height === inspected.width;
    const metadataMismatch =
      !inspected ||
      (storedContentType !== undefined &&
        storedContentType !== expectedContentType) ||
      bytes.length !== row.size ||
      (!swappedDimensions &&
        row.width !== null &&
        row.width !== inspected.width) ||
      (!swappedDimensions &&
        row.height !== null &&
        row.height !== inspected.height) ||
      (row.detectedContentType !== null &&
        row.detectedContentType !== inspected.detectedContentType) ||
      (row.sha256 !== null && row.sha256 !== inspected.sha256);
    if (!inspected || metadataMismatch) {
      await ports.updateImageIntegrity(db, row.id, {
        renderStatus: "failed",
        storageStatus: "metadata_mismatch",
        verifiedAt: new Date(),
      });
      results.push({
        imageId: row.id,
        storageStatus: "metadata_mismatch",
        renderStatus: "failed",
      });
      continue;
    }
    if (examined?.renderFailure)
      log.warn("render-failed", { id: row.id, reason: examined.renderFailure });
    await ports.updateImageIntegrity(db, row.id, inspected);
    results.push({
      imageId: row.id,
      storageStatus: "available",
      renderStatus: inspected.renderStatus,
    });
  }
  return results;
};

const verifyEntityImages = async (
  db: Database,
  entity: AttachableImageRef,
  ports: ImageVerificationPorts,
): Promise<ImageVerificationResult[]> => {
  const { rows, delegated } = await withImageVerificationScope(
    db,
    async (tx, delegated) => ({
      delegated,
      rows: await ports.getImagesAttachedToEntity(tx, entity),
    }),
  );
  if (!delegated) return verifyImageRows(db, rows, ports);
  const byId = new Map(rows.map((row) => [row.id, row]));
  // Read and inspect bytes outside the gate. The publication rechecks the lease
  // and the actual attachment before committing a result for those bytes.
  return verifyImageRows(db, rows, {
    ...ports,
    updateImageIntegrity: async (_database, id, values) =>
      withImageVerificationScope(db, async (tx) => {
        const expected = byId.get(id);
        const live = await lockAttachedImageForVerification(tx, entity, id);
        if (
          !live ||
          !expected ||
          live.key !== expected.key ||
          live.sha256 !== expected.sha256 ||
          live.size !== expected.size ||
          live.contentType !== expected.contentType ||
          live.width !== expected.width ||
          live.height !== expected.height ||
          live.detectedContentType !== expected.detectedContentType ||
          live.verifiedAt?.getTime() !== expected.verifiedAt?.getTime() ||
          live.storageStatus !== expected.storageStatus ||
          live.renderStatus !== expected.renderStatus ||
          live.status !== expected.status
        )
          throw new Error(
            "The assigned attachment changed during verification.",
          );
        await ports.updateImageIntegrity(tx, id, values);
      }),
  });
};

export const verifyProductImages = async (
  db: Database,
  productId: ProductId,
  ports: ImageVerificationPorts = productionImageVerificationPorts,
): Promise<ImageVerificationResult[]> =>
  verifyEntityImages(db, { entity: "product", id: productId }, ports);
