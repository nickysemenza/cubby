import { describe, expect, it } from "vite-plus/test";

import { FUNDING_SOURCE_IDS } from "./funding";
import {
  AI_LADDERS,
  AI_LADDER_RUNGS,
  attributeUsageToLadderRung,
} from "./ladders";
import {
  CHAT_CLASSIFIER_MODEL,
  CHAT_PROVIDERS,
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_RERANKER_MODEL,
  EXTRACTION_ESCALATION_MODEL,
  EXTRACTION_MODEL,
  INCLUDED_DECISION_MODEL,
  RETIRED_FAST_VISION_DECISION_MODEL,
  TEXT_DECISION_MODELS,
  TYPESAFE_DECISION_MODEL,
  VISION_DECISION_MODEL,
} from "./models";

describe("AI_LADDERS", () => {
  it("declares all five ladders in canonical funding and routing order", () => {
    expect(AI_LADDERS.map((ladder) => ladder.id)).toEqual([
      "chat",
      "text_decision",
      "vision_decision",
      "extraction",
      "semantic",
    ]);

    const chat = AI_LADDERS.find((ladder) => ladder.id === "chat")!;
    expect(chat.rungs.map((rung) => rung.fundingSourceId)).toEqual(
      FUNDING_SOURCE_IDS,
    );

    const textDecision = AI_LADDERS.find(
      (ladder) => ladder.id === "text_decision",
    )!;
    expect(textDecision.rungs.map((rung) => rung.primaryModel)).toEqual(
      TEXT_DECISION_MODELS,
    );
    expect(
      textDecision.rungs.find((rung) => rung.includedCap)?.primaryModel,
    ).toBe(CHAT_CLASSIFIER_MODEL);

    expect(new Set(AI_LADDER_RUNGS.map((r) => r.id)).size).toBe(
      AI_LADDER_RUNGS.length,
    );
  });

  it("attributes every active and retired usage row to exactly one rung without double-counting", () => {
    expect(
      attributeUsageToLadderRung({
        provider: "openai",
        model: CHAT_PROVIDERS.openai.models.quality,
        transport: "gateway",
        billingReason: "subscriber_credit",
      }),
    ).toEqual({ ladderId: "chat", rungId: "chat:openaiCredit" });

    expect(
      attributeUsageToLadderRung({
        provider: "openai",
        model: CHAT_PROVIDERS.openai.models.quality,
        transport: "chatgpt",
        billingReason: "plan",
      }),
    ).toEqual({ ladderId: "chat", rungId: "chat:plan" });

    expect(
      attributeUsageToLadderRung({
        provider: "anthropic",
        model: CHAT_PROVIDERS.anthropic.models.standard,
        transport: "gateway",
      }),
    ).toEqual({ ladderId: "chat", rungId: "chat:credit" });

    expect(
      attributeUsageToLadderRung({
        provider: "google-ai-studio",
        model: INCLUDED_DECISION_MODEL,
      }),
    ).toEqual({
      ladderId: "text_decision",
      rungId: `text_decision:${INCLUDED_DECISION_MODEL}`,
    });

    expect(
      attributeUsageToLadderRung({
        provider: "typesafe",
        model: TYPESAFE_DECISION_MODEL,
      }),
    ).toEqual({
      ladderId: "text_decision",
      rungId: `text_decision:${TYPESAFE_DECISION_MODEL}`,
    });

    expect(
      attributeUsageToLadderRung({
        provider: "cloudflare",
        model: VISION_DECISION_MODEL,
      }),
    ).toEqual({
      ladderId: "vision_decision",
      rungId: `vision_decision:${VISION_DECISION_MODEL}`,
    });

    expect(
      attributeUsageToLadderRung({
        provider: "cloudflare",
        model: EXTRACTION_MODEL,
      }),
    ).toEqual({
      ladderId: "extraction",
      rungId: `extraction:${EXTRACTION_MODEL}`,
    });

    expect(
      attributeUsageToLadderRung({
        provider: "cloudflare",
        model: EXTRACTION_ESCALATION_MODEL,
      }),
    ).toEqual({
      ladderId: "extraction",
      rungId: `extraction:${EXTRACTION_ESCALATION_MODEL}`,
    });

    expect(
      attributeUsageToLadderRung({
        provider: "cloudflare",
        model: DEFAULT_EMBEDDING_MODEL,
      }),
    ).toEqual({
      ladderId: "semantic",
      rungId: `semantic:${DEFAULT_EMBEDDING_MODEL}`,
    });

    expect(
      attributeUsageToLadderRung({
        provider: "cloudflare",
        model: DEFAULT_RERANKER_MODEL,
      }),
    ).toEqual({
      ladderId: "semantic",
      rungId: `semantic:${DEFAULT_RERANKER_MODEL}`,
    });

    // Retired models land in historical so grand totals still reconcile 100%.
    expect(
      attributeUsageToLadderRung({
        provider: "cloudflare",
        model: RETIRED_FAST_VISION_DECISION_MODEL,
      }),
    ).toEqual({
      ladderId: "historical",
      rungId: `historical:cloudflare:${RETIRED_FAST_VISION_DECISION_MODEL}`,
    });
  });
});
