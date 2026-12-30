import { imageId } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as imageRepo from "~/domains/image/server/repo/image";
import * as imageVerification from "~/domains/image/server/service/image-verification.service";

import { repairImageDimensions } from "./image-dimension-repair.service";

const idA = imageId.parse("00000000-0000-4000-8000-000000000001");
const idB = imageId.parse("00000000-0000-4000-8000-000000000002");
const idC = imageId.parse("00000000-0000-4000-8000-000000000003");
const idD = imageId.parse("00000000-0000-4000-8000-000000000004");
const idE = imageId.parse("00000000-0000-4000-8000-000000000005");

const missingRow = (
  id: typeof idA,
  width: number | null = null,
  height: number | null = null,
) => ({
  id,
  key: `images/${id}.jpg`,
  contentType: "image/jpeg",
  size: 128,
  width,
  height,
  detectedContentType: "image/jpeg",
  sha256: "a".repeat(64),
});

describe("repairImageDimensions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("counts only live rows whose dimensions were actually written and changed", async () => {
    const rows = [
      missingRow(idA, null, null), // repaired (non-PDF render failure still decoded dimensions)
      missingRow(idB, null, null), // concurrently soft-deleted before write
      missingRow(idC, 640, 480), // storage available, dimensions unchanged
      missingRow(idD, null, null), // storage available, dimensions stayed null
      missingRow(idE, null, null), // missing in storage
    ];
    vi.spyOn(imageRepo, "selectImagesMissingDimensions")
      .mockResolvedValueOnce(rows)
      .mockResolvedValueOnce([]);
    vi.spyOn(imageRepo, "countImagesMissingDimensions").mockResolvedValue(0);
    vi.spyOn(imageVerification, "verifyImageRows").mockResolvedValue([
      { imageId: idA, storageStatus: "available", renderStatus: "failed" },
      { imageId: idB, storageStatus: "available", renderStatus: "verified" },
      { imageId: idC, storageStatus: "available", renderStatus: "verified" },
      { imageId: idD, storageStatus: "available", renderStatus: "verified" },
      { imageId: idE, storageStatus: "missing", renderStatus: "failed" },
    ]);
    const getByIds = vi
      .spyOn(imageRepo.imageScaffold, "getByIds")
      .mockResolvedValue(
        fromPartial({
          data: [
            { key: `images/${idA}.jpg`, width: 1024, height: 768 },
            // idB omitted because imageScaffold.getByIds excludes deleted rows
            { key: `images/${idC}.jpg`, width: 640, height: 480 },
            { key: `images/${idD}.jpg`, width: null, height: null },
          ],
        }),
      );

    const out = await repairImageDimensions(fromPartial({}), {
      maxBatches: 2,
      batchSize: 10,
    });

    expect(getByIds).toHaveBeenCalledWith(expect.anything(), [
      idA,
      idB,
      idC,
      idD,
    ]);
    expect(out.repaired).toBe(1);
    expect(out.failed).toBe(4);
  });
});
