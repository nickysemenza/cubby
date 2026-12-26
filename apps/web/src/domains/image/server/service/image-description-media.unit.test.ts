import { imageId } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it, vi } from "vite-plus/test";

import * as imageProcessing from "~/domains/image-processing/server/repo/image-processing";
import * as analysisRendition from "~/domains/image/server/repo/analysis-rendition";
import * as identification from "~/domains/image/server/repo/image-identification";
import * as imageIntegrity from "~/domains/image/server/repo/image-integrity";
import * as decisionModel from "~/server/ai/decision-model";
import * as runFeature from "~/server/ai/run-feature";
import * as s3 from "~/server/clients/s3";
import * as externalFetch from "~/server/external-fetch";
import * as activityInput from "~/server/generic/activity/repo/activity-input";

import { describeOriginalImage } from "./image-description.service";

// Regression: each cloud description downloaded, inspected and encoded the
// JPEG it had just stored, holding both copies through the model call.
it("sends the stored JPEG to every model call after reading it once", async () => {
  // A view into a larger buffer: encoding must not pick up its neighbours.
  const bytes = new Uint8Array([9, 9, 0xff, 0xd8, 0xff, 1, 2, 9]).subarray(
    2,
    7,
  );
  const base64 = "/9j/AQI=";
  const sha256 = "a".repeat(64);
  vi.spyOn(
    imageProcessing,
    "getUploadedImageProcessingSource",
  ).mockResolvedValue(
    fromPartial({
      id: "00000000-0000-4000-8000-000000000001",
      shortcode: "IMG-2345",
      key: "synthetic/source.jpg",
      sha256: "b".repeat(64),
      contentType: "image/jpeg",
    }),
  );
  vi.spyOn(
    imageProcessing,
    "findCachedImageDescriptionAnalysis",
  ).mockResolvedValue(null);
  vi.spyOn(activityInput, "recordImageDescriptionInput").mockResolvedValue(
    undefined,
  );
  vi.spyOn(activityInput, "reserveImageAnalysisInput").mockResolvedValue(true);
  vi.spyOn(activityInput, "retainImageAnalysisInput").mockResolvedValue(true);
  vi.spyOn(identification, "readImageIdentification").mockResolvedValue(null);
  const read = vi
    .spyOn(analysisRendition, "fetchAnalysisRendition")
    .mockResolvedValue(bytes);
  const inspect = vi
    .spyOn(imageIntegrity, "inspectImageFile")
    .mockResolvedValue(
      fromPartial({
        detectedContentType: "image/jpeg",
        sha256,
        width: 2048,
        height: 1536,
      }),
    );
  const upload = vi.spyOn(s3, "uploadToS3").mockResolvedValue(undefined);
  const download = vi
    .spyOn(externalFetch, "fetchExternalResponse")
    .mockRejectedValue(new Error("the stored JPEG must not be downloaded"));
  const sent: unknown[] = [];
  vi.spyOn(runFeature, "runStructuredFeature").mockImplementation(
    async (spec, request) => {
      sent.push((await runFeature.identifyMedia(request)).sent.messages[0]);
      return spec.schema.parse({
        description: "A synthetic box",
        cutoutEligibility: "eligible",
        claims: [],
      });
    },
  );
  const decide = vi
    .spyOn(decisionModel, "runDecisionChoice")
    .mockResolvedValue(fromPartial({ selectedIndex: 1 }));
  try {
    const { cached } = await describeOriginalImage(fromPartial({}), {
      imageId: imageId.parse("00000000-0000-4000-8000-000000000001"),
      attemptId: "00000000-0000-4000-8000-000000000002",
    });
    expect(cached).toBe(false);
    expect(read).toHaveBeenCalledOnce();
    expect(inspect).toHaveBeenCalledOnce();
    expect(download).not.toHaveBeenCalled();
    expect(upload.mock.calls[0]?.[0].body).toBe(bytes);
    expect(sent).toMatchObject([
      {
        content: [
          { source: { type: "inline", value: base64, mimeType: "image/jpeg" } },
          { type: "text" },
        ],
      },
    ]);
    expect(decide.mock.calls[0]?.[0].images).toEqual([
      { content_type: "image/jpeg", base64, width: 2048, height: 1536 },
    ]);
  } finally {
    vi.restoreAllMocks();
  }
});
