import {
  FAST_VISION_DECISION_MODEL,
  VISION_DECISION_MODEL,
} from "@cubby/schemas/values/ai/models";
import { expect, it, vi } from "vite-plus/test";

import { coverChoice, coverChoices } from "./cover-choice";

it("keeps failed checks distinct from an unusable photo", async () => {
  const unavailable = vi.fn().mockRejectedValue(new Error("send refused"));
  await expect(coverChoice(unavailable)).rejects.toThrow(
    "Cover verification unavailable",
  );
  expect(unavailable.mock.calls).toEqual([
    [FAST_VISION_DECISION_MODEL],
    [VISION_DECISION_MODEL],
  ]);
  expect(
    await coverChoice(async () => ({
      selectedIndex: coverChoices.indexOf("unusable"),
      probability: 0.95,
    })),
  ).toEqual({
    verdict: "unusable",
    confidence: 0.95,
    model: FAST_VISION_DECISION_MODEL,
  });
});

it("does not promote abstention or an uncertain first choice when fallback fails", async () => {
  const abstain = vi
    .fn()
    .mockResolvedValue({ selectedIndex: null, probability: 0 });
  await expect(coverChoice(abstain)).rejects.toThrow(
    "Cover verification unavailable",
  );
  expect(abstain).toHaveBeenCalledTimes(1);
  await expect(
    coverChoice(
      vi
        .fn()
        .mockResolvedValueOnce({ selectedIndex: 0, probability: 0.6 })
        .mockRejectedValueOnce(new Error("offline")),
    ),
  ).rejects.toThrow("Cover verification unavailable");
});

it("uses a verified fallback after a failed first check", async () => {
  expect(
    await coverChoice(
      vi
        .fn()
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce({ selectedIndex: 0, probability: 0.9 }),
    ),
  ).toEqual({
    verdict: "product_photo",
    confidence: 0.9,
    model: VISION_DECISION_MODEL,
  });
});
