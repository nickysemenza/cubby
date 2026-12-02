import { imageIdentificationResult } from "@cubby/schemas/image-identification";
import { vi } from "vitest";

import * as funding from "~/server/ai/funding";
import * as descriptions from "~/server/domains/image/service/image-description.service";
import * as identification from "~/server/domains/image/service/image-identification.service";
import { recordWorkflowSend } from "~/server/workflows/runs/execution";

export function syntheticImageProviders(hash: string, creditUsable = true) {
  const read = funding.readAiFundingStatus;
  vi.spyOn(funding, "readAiFundingStatus").mockImplementation(
    async (...args) => {
      const status = await read(...args);
      return {
        ...status,
        openaiCredit: {
          ...status.openaiCredit,
          availability: {
            ...status.openaiCredit.availability,
            usable: creditUsable,
          },
        },
        credit: {
          ...status.credit,
          availability: { ...status.credit.availability, usable: false },
        },
        plan: {
          ...status.plan,
          availability: { ...status.plan.availability, usable: false },
        },
        paid: {
          ...status.paid,
          availability: { ...status.paid.availability, usable: true },
        },
      };
    },
  );
  const identify = vi
    .spyOn(identification, "identifyOriginalImage")
    .mockImplementation(async () => {
      await recordWorkflowSend();
      return {
        fingerprint: JSON.stringify({ sourceContentHash: hash }),
        cached: false,
        result: imageIdentificationResult.parse({
          subject: "single_object",
          category: null,
          outcome: "no_candidates",
          candidates: [],
          considered: 0,
          truncated: false,
        }),
      };
    });
  const describeImage = vi
    .spyOn(descriptions, "describeOriginalImage")
    .mockImplementation(async () => {
      await recordWorkflowSend();
      return {
        result: {
          description: "A synthetic object.",
          claims: [],
          cutoutEligibility: "eligible",
        },
        cached: false,
        fingerprint: JSON.stringify({ sourceContentHash: hash }),
        model: "gpt-6-luna",
      };
    });
  return { identify, describeImage };
}
