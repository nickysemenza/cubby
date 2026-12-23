import {
  AI_MODELS,
  openAiChatModelSchema,
  storedChatModelSchema,
  supportedChatModelSchema,
} from "@cubby/schemas/values/ai/models";
import { describe, expect, it } from "vite-plus/test";

import { usageModelTier } from "./execution-tier";

// Failure modes: a declared model reads "unknown" because the label list drifted
// from the registry; a version bump drops the replaced model's tier; a retired
// row becomes selectable again.
describe("usageModelTier", () => {
  it("labels every declared model", () => {
    const unlabelled = Object.keys(AI_MODELS).filter(
      (id) => usageModelTier(id) === "unknown",
    );
    expect(unlabelled).toEqual([]);
    expect(usageModelTier("synthetic-model")).toBe("unknown");
  });

  it("keeps a replaced chat model's tiers without offering it", () => {
    const replaced = Object.entries(AI_MODELS).flatMap(([id, row]) =>
      row.role === "retired" && typeof row.served !== "string"
        ? [{ id, tiers: row.served }]
        : [],
    );
    expect(replaced.length).toBeGreaterThan(0);
    expect(replaced.map(({ id }) => usageModelTier(id))).toEqual(
      replaced.map(({ tiers }) => tiers.join("/")),
    );
    const offered = replaced.filter(
      ({ id }) =>
        supportedChatModelSchema.safeParse(id).success ||
        openAiChatModelSchema.safeParse(id).success ||
        storedChatModelSchema.parse(id) !== undefined,
    );
    expect(offered).toEqual([]);
  });
});
