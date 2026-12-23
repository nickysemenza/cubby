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
    for (const id of Object.keys(AI_MODELS))
      expect(usageModelTier(id), id).not.toBe("unknown");
    expect(usageModelTier("synthetic-model")).toBe("unknown");
  });

  it("keeps a replaced chat model's tiers without offering it", () => {
    const replaced = Object.entries(AI_MODELS).flatMap(([id, row]) =>
      row.role === "retired" && typeof row.served !== "string"
        ? [{ id, tiers: row.served }]
        : [],
    );
    expect(replaced.length).toBeGreaterThan(0);
    for (const { id, tiers } of replaced) {
      expect(usageModelTier(id), id).toBe(tiers.join("/"));
      expect(supportedChatModelSchema.safeParse(id).success, id).toBe(false);
      expect(openAiChatModelSchema.safeParse(id).success, id).toBe(false);
      expect(storedChatModelSchema.parse(id), id).toBeUndefined();
    }
  });
});
