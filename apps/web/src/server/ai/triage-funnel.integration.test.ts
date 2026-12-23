import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { TRIAGE_STATEMENT_KIND_FEATURE } from "~/server/ai/policy/triage-features";
import { getDb } from "~/server/db/helpers/core";
import { answer } from "~/server/db/schema";

import { productionStructuredRunPorts, RESPOND_TOOL_NAME } from "./run-feature";
import { runAiTriageFunnel } from "./triage-funnel";

const PAID = "synthetic paid question";
const PLAN = "synthetic plan question";

const ctx = withTestDb();

beforeEach(() => {
  // No live price catalog: the calls carry their own cost.
  vi.stubGlobal("fetch", async () => Response.json({}));
  // The plan answers PLAN; a paid route charges $0.003 for PAID.
  vi.spyOn(productionStructuredRunPorts, "callTarget").mockImplementation(
    (_model, call) => {
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall(RESPOND_TOOL_NAME, {
            kind: "purchase",
            confidence: 0.9,
            rationale: "Synthetic rationale.",
            suggestedRulePattern: null,
          }),
          { stopReason: "toolUse" },
        ),
      ]);
      return {
        model: faux.getModel(),
        complete: async (context, options) => {
          const paid = context.messages[0]?.content === PAID;
          call.onTransport?.(paid ? "gateway" : "chatgpt");
          const message = await models.complete(
            faux.getModel(),
            context,
            options,
          );
          const { usage } = message;
          return {
            ...message,
            usage: { ...usage, cost: { ...usage.cost, total: 0.003 } },
          };
        },
      };
    },
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Regression: the drain repriced every answer at list rates, so plan and
// credit calls that charged nothing used up its spend ceiling.
it("books what each concurrent question was charged", async () => {
  const spent = { value: 0 };
  const result = await runAiTriageFunnel(ctx.db, {
    feature: TRIAGE_STATEMENT_KIND_FEATURE,
    items: [PLAN, PAID],
    keyFor: (question) => question,
    spentCostMicros: spent,
  });

  expect(result.items.map(({ source }) => source)).toEqual(["model", "model"]);
  expect(spent.value).toBe(3_000);
  const rows = await getDb(ctx.db)
    .select({ costMicros: answer.costMicros })
    .from(answer)
    .where(eq(answer.feature, TRIAGE_STATEMENT_KIND_FEATURE.feature))
    .orderBy(answer.costMicros);
  expect(rows).toEqual([{ costMicros: 0 }, { costMicros: 3_000 }]);
});
