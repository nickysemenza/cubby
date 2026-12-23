// Guard the per-Email question budget: one answer per ladder model, kept across
// re-claims of the same Email and across a recovered call, refused for
// non-reasoning blockers, and a conversation an
// earlier coordinator switched to its escalation model returns to the primary.
// Web research shares the per-Email shape: two calls, cited answers only.
import {
  type SupportedChatModel,
  FAST_MODEL,
  QUALITY_MODEL,
  STANDARD_MODEL,
} from "@cubby/schemas/values/ai/models";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vite-plus/test";

import { coordinatorEscalation } from "./escalation";
import { coordinatorWebResearch } from "./web-research";

function harness() {
  const state = new Map<string, string>();
  const asked: SupportedChatModel[] = [];
  const escalation = coordinatorEscalation({
    models: { primary: FAST_MODEL, escalation: STANDARD_MODEL },
    store: {
      read: (key) => state.get(key),
      write: (key, value) => {
        state.set(key, value);
      },
    },
    ladder: [STANDARD_MODEL, QUALITY_MODEL],
    ask: async (model) => {
      asked.push(model);
      return { text: `answer from ${model}` };
    },
  });
  const claim = (messageId: string) => {
    const result: ToolExecutionResult = {
      output: [
        {
          type: "text",
          text: JSON.stringify({
            kind: "email",
            email: { mailboxId: "synthetic-mailbox", messageId },
          }),
        },
      ],
      isError: false,
    };
    return escalation.afterTool(
      {
        id: `claim-${messageId}`,
        name: "claim_next_import_work",
        arguments: {},
      },
      result,
    );
  };
  return { escalation, asked, claim, state };
}

const question = {
  category: "extraction" as const,
  reason: "Two totals are printed",
  question: "Which printed amount is the order total?",
};

describe("coordinator escalation", () => {
  it("answers each Email once per ladder model, keeps the budget across re-claims and replays a recovered call", async () => {
    const { escalation, asked, claim } = harness();
    await claim("synthetic-1");
    expect(await escalation.escalate(question, "call-1")).toEqual({
      answered: true,
      model: STANDARD_MODEL,
      answer: `answer from ${STANDARD_MODEL}`,
    });
    // A recovered call returns its recorded answer without new inference.
    expect(await escalation.escalate(question, "call-1")).toMatchObject({
      model: STANDARD_MODEL,
    });
    await claim("synthetic-1");
    expect(await escalation.escalate(question, "call-2")).toMatchObject({
      answered: true,
      model: QUALITY_MODEL,
    });
    expect(await escalation.escalate(question, "call-3")).toMatchObject({
      answered: false,
    });
    expect(escalation.escalated()).toBe(true);
    await claim("synthetic-2");
    expect(escalation.escalated()).toBe(false);
    expect(await escalation.escalate(question, "call-4")).toMatchObject({
      model: STANDARD_MODEL,
    });
    expect(asked).toEqual([STANDARD_MODEL, QUALITY_MODEL, STANDARD_MODEL]);
  });

  it("refuses non-reasoning blockers without asking", async () => {
    const { escalation, asked, claim } = harness();
    await claim("synthetic-1");
    expect(
      await escalation.escalate(
        { ...question, category: "missing_evidence" },
        "call-1",
      ),
    ).toMatchObject({ answered: false });
    expect(asked).toEqual([]);
  });
});

describe("Mail import web research", () => {
  it("caps each Email at two calls and refuses an uncited answer", async () => {
    const state = new Map<string, string>();
    const replies = [
      "Acme Co is a hardware retailer.",
      JSON.stringify({
        answer: "acme.test is Acme Co's official site",
        sources: [
          {
            url: "https://acme.test/about",
            title: "About Acme Co",
            quote: "Acme Co has sold hardware since 1999.",
          },
        ],
      }),
    ];
    let asked = 0;
    const web = coordinatorWebResearch({
      store: {
        read: (key) => state.get(key),
        write: (key, value) => {
          state.set(key, value);
        },
      },
      ask: async () => ({ text: replies[asked++] ?? "unexpected" }),
    });
    web.afterTool(
      { id: "claim-1", name: "claim_next_import_work" },
      {
        output: [
          {
            type: "text",
            text: JSON.stringify({
              kind: "email",
              email: { mailboxId: "synthetic-mailbox", messageId: "m1" },
            }),
          },
        ],
        isError: false,
      },
    );
    const request = {
      purpose: "vendor_identity" as const,
      question: "What is the official website of the seller Acme Co?",
    };
    expect(await web.research(request, "call-1")).toMatchObject({
      researched: false,
    });
    expect(await web.research(request, "call-2")).toMatchObject({
      researched: true,
      sources: [{ url: "https://acme.test/about" }],
    });
    expect(await web.research(request, "call-3")).toMatchObject({
      researched: false,
      unavailable: expect.stringContaining("used its web research"),
    });
    expect(asked).toBe(2);
  });
});
