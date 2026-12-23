import {
  EXTRACTION_MODEL,
  INCLUDED_DECISION_MODEL,
} from "@cubby/schemas/values/ai/models";
import { afterEach, expect, it, vi } from "vite-plus/test";

import * as usage from "~/server/ai/usage";

import { postJson, sendNativeInference } from "./native-inference";

afterEach(() => vi.restoreAllMocks());

// Extraction used to record the caller's funding policy instead of the source
// the route resolved. Every caller now records through this sender.
it.each([
  { model: INCLUDED_DECISION_MODEL, funding: "google_credit" },
  { model: EXTRACTION_MODEL, funding: undefined },
] as const)(
  "records the funding source $model resolved",
  async ({ model, funding }) => {
    const record = vi.spyOn(usage, "recordFeatureUsage").mockResolvedValue();
    await sendNativeInference({
      label: "Synthetic",
      span: { name: "ai.synthetic.request", attributes: {} },
      feature: { feature: "synthetic", model, tier: "decision", cache: false },
      ctx: { operation: "synthetic" },
      applicationCacheStatus: "none",
      exchange: postJson("https://synthetic.invalid/run", "{}"),
      decode: () => ({ answer: null, usage: { inputTokens: 1 } }),
      port: async () => ({ body: {} }),
    });
    expect(record.mock.calls.map(([, ctx]) => ctx.funding)).toEqual([funding]);
  },
);
