import { VISION_DECISION_MODEL } from "@cubby/schemas/values/ai/models";
import { expect, it, vi } from "vite-plus/test";

import { coverChoice, coverChoices } from "./cover-choice";

it("keeps failed checks distinct from an unusable photo on Clef-2", async () => {
  const unavailable = vi.fn().mockRejectedValue(new Error("send refused"));
  await expect(coverChoice(unavailable)).rejects.toThrow(
    "Cover verification unavailable",
  );
  expect(unavailable.mock.calls).toEqual([[VISION_DECISION_MODEL]]);
  expect(
    await coverChoice(async () => ({
      selectedIndex: coverChoices.indexOf("unusable"),
      probability: 0.95,
    })),
  ).toEqual({
    verdict: "unusable",
    confidence: 0.95,
    model: VISION_DECISION_MODEL,
  });
});

it("refuses abstention or null probability as unavailable", async () => {
  const abstain = vi
    .fn()
    .mockResolvedValue({ selectedIndex: null, probability: 0 });
  await expect(coverChoice(abstain)).rejects.toThrow(
    "Cover verification unavailable",
  );
  expect(abstain).toHaveBeenCalledTimes(1);
  await expect(
    coverChoice(
      vi.fn().mockResolvedValueOnce({ selectedIndex: 0, probability: null }),
    ),
  ).rejects.toThrow("Cover verification unavailable");
});

it("returns the Clef-2 verdict directly without a flash escalation step", async () => {
  expect(
    await coverChoice(
      vi.fn().mockResolvedValueOnce({ selectedIndex: 0, probability: 0.6 }),
    ),
  ).toEqual({
    verdict: "product_photo",
    confidence: 0.6,
    model: VISION_DECISION_MODEL,
  });
});
