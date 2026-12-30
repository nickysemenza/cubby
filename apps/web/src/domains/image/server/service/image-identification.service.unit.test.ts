import { imageId } from "@cubby/schemas/identifiers";
import { imageIdentificationResult } from "@cubby/schemas/image-identification";
import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as imageProcessing from "~/domains/image-processing/server/repo/image-processing";
import * as analysisRendition from "~/domains/image/server/repo/analysis-rendition";
import * as identificationRepo from "~/domains/image/server/repo/image-identification";
import * as imageIntegrity from "~/domains/image/server/repo/image-integrity";
import * as decisionModel from "~/server/ai/decision-model";
import * as s3 from "~/server/clients/s3";
import * as activityInput from "~/server/generic/activity/repo/activity-input";

import { identifyOriginalImage } from "./image-identification.service";

describe("identifyOriginalImage receipt input recording", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function stubSourceAndInput() {
    vi.spyOn(
      imageProcessing,
      "getUploadedImageProcessingSource",
    ).mockResolvedValue(
      fromPartial({
        id: imageId.parse("00000000-0000-4000-8000-000000000001"),
        key: "synthetic/source.jpg",
        sha256: "a".repeat(64),
        contentType: "image/jpeg",
      }),
    );
    vi.spyOn(activityInput, "reserveImageAnalysisInput").mockResolvedValue(
      true,
    );
    vi.spyOn(activityInput, "retainImageAnalysisInput").mockResolvedValue(true);
    vi.spyOn(analysisRendition, "fetchAnalysisRendition").mockResolvedValue(
      new Uint8Array([0xff, 0xd8, 0xff]),
    );
    vi.spyOn(imageIntegrity, "inspectImageFile").mockResolvedValue(
      fromPartial({
        detectedContentType: "image/jpeg",
        sha256: "b".repeat(64),
        width: 800,
        height: 600,
      }),
    );
    vi.spyOn(s3, "uploadToS3").mockResolvedValue(undefined);
    return vi
      .spyOn(activityInput, "recordImageDescriptionInput")
      .mockResolvedValue(undefined);
  }

  it("does not record fabricated systemPrompts on cache hit or live multi-stage identification", async () => {
    const cachedResult = imageIdentificationResult.parse({
      subject: "document",
      identityScope: "unclear",
      category: null,
      outcome: "not_single_identity",
      candidates: [],
      considered: 0,
      truncated: false,
    });
    const recordCached = stubSourceAndInput();
    vi.spyOn(
      identificationRepo,
      "readReusableImageIdentification",
    ).mockResolvedValue({
      result: cachedResult,
      createdAt: new Date("2026-03-15T12:00:00Z"),
    });

    const cachedOut = await identifyOriginalImage(fromPartial({}), {
      imageId: imageId.parse("00000000-0000-4000-8000-000000000001"),
      attemptId: "00000000-0000-4000-8000-000000000002",
    });
    expect(cachedOut.cached).toBe(true);
    expect(recordCached).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        cached: true,
        request: { messages: [], systemPrompts: [] },
      }),
    );

    vi.restoreAllMocks();
    const recordLive = stubSourceAndInput();
    vi.spyOn(
      identificationRepo,
      "readReusableImageIdentification",
    ).mockResolvedValue(null);
    vi.spyOn(decisionModel, "runDecisionChoices").mockResolvedValue([
      fromPartial({ selectedIndex: 2 }), // document
      fromPartial({ selectedIndex: 2 }), // unclear
      fromPartial({ selectedIndex: 1 }), // no nutrition panel
      fromPartial({ selectedIndex: 1 }), // not recipe page
    ]);

    const liveOut = await identifyOriginalImage(fromPartial({}), {
      imageId: imageId.parse("00000000-0000-4000-8000-000000000001"),
      attemptId: "00000000-0000-4000-8000-000000000003",
    });
    expect(liveOut.cached).toBe(false);
    expect(recordLive).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        cached: false,
        request: { messages: [], systemPrompts: [] },
      }),
    );
  });
});
