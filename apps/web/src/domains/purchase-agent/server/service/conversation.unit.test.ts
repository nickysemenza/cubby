import { agentConversationSchema } from "@cubby/schemas/agent-conversation";
import { QUALITY_MODEL } from "@cubby/schemas/values/ai/models";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
  ConversationId,
  EntryId,
  EntryRecord,
} from "@earendil-works/pi-durable";
import { fromAny } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vite-plus/test";

import { projectConversation } from "./conversation";
import { workItemHandoff } from "./work-item-context";

const usage = {
  input: 120,
  output: 30,
  cacheRead: 100,
  cacheWrite: 0,
  totalTokens: 150,
  cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 },
};

// pi brands its numeric ids at storage boundaries; fixtures stand in.
const entryId = (value: number) => fromAny<EntryId, number>(value);
const root = fromAny<ConversationId, number>(1);

const entries: EntryRecord[] = [
  {
    id: entryId(1),
    conversationId: root,
    kind: "pi.user",
    model: [
      {
        role: "user",
        content:
          '<signal type="purchase-import.start_or_resume" eventId="ev-1">{"runId":"PIR-4K7M"}</signal>',
        timestamp: Date.parse("2026-10-04T10:00:00Z"),
      },
    ],
  },
  {
    id: entryId(2),
    conversationId: root,
    kind: "pi.assistant",
    model: [
      {
        role: "assistant",
        api: "openai-responses",
        provider: "openai",
        model: QUALITY_MODEL,
        responseId: "resp-1",
        usage,
        stopReason: "toolUse",
        timestamp: Date.parse("2026-10-04T10:00:01Z"),
        content: [
          { type: "thinking", thinking: "Claim work first." },
          {
            type: "toolCall",
            id: "call-1",
            name: "claim_next_import_work",
            arguments: { operationId: "claim-1" },
          },
          {
            type: "toolCall",
            id: "call-2",
            name: "mcp__cubby__purchase_import",
            arguments: { action: "prepare" },
          },
        ],
      },
    ],
  },
  {
    id: entryId(3),
    conversationId: root,
    kind: "pi.tool-result",
    data: { diagnostics: [] },
    model: [
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "claim_next_import_work",
        content: [{ type: "text", text: '{"kind":"order"}' }],
        isError: false,
        timestamp: Date.parse("2026-10-04T10:00:03Z"),
      },
    ],
  },
  {
    id: entryId(4),
    conversationId: root,
    kind: "pi.user",
    model: [
      {
        role: "user",
        content: "Skip the second order.",
        timestamp: Date.parse("2026-10-04T10:00:04Z"),
      },
    ],
  },
];

describe("projectConversation", () => {
  it.each([false, true])(
    "projects raw failed model diagnostics (live=%s)",
    (live) => {
      const failure: AssistantMessage = {
        role: "assistant",
        api: "openai-responses",
        provider: "openai",
        model: QUALITY_MODEL,
        usage,
        stopReason: "error",
        errorMessage:
          "HTTP 429: quota exceeded\nAuthorization: Bearer synthetic-secret",
        timestamp: Date.parse("2026-10-04T10:00:01Z"),
        content: live ? [{ type: "text", text: "Research started." }] : [],
      };
      const result = projectConversation({
        entries: live
          ? []
          : [
              {
                id: entryId(5),
                conversationId: root,
                kind: "pi.assistant",
                model: [failure],
              },
            ],
        partial: live ? failure : undefined,
        running: live,
        settlements: [],
        contextCalls: new Map(),
      });
      expect(result.messages[0]?.parts).toEqual([
        ...(live ? [{ type: "text", text: "Research started." }] : []),
        {
          type: "text",
          text: "HTTP 429: quota exceeded\nAuthorization: Bearer synthetic-secret",
        },
      ]);
    },
  );

  const projected = projectConversation({
    entries,
    running: true,
    settlements: [{ operationId: "op-0", outcome: "done" }],
    contextCalls: new Map([
      [
        "resp-1",
        {
          v: 1,
          calls: [
            {
              inputTokens: 120,
              cachedTokens: 100,
              estimated: false,
              sections: {
                instructions: 20,
                agentToolSchemas: 40,
                mcpToolSchemas: 20,
                conversation: 40,
                toolResults: {},
              },
            },
          ],
        },
      ],
    ]),
  });

  it("satisfies the shared contract the web app parses", () => {
    expect(agentConversationSchema.parse(projected)).toEqual(projected);
    expect(projected.status).toBe("running");
  });

  it("shows queue events as signal rows and member text as user rows", () => {
    const [signal, , member] = projected.messages;
    if (!signal || !member) throw new Error("expected three rows");
    expect(signal.role).toBe("signal");
    expect(signal.signal).toEqual({
      type: "purchase-import.start_or_resume",
      attributes: { eventId: "ev-1" },
    });
    expect(member.role).toBe("user");
    expect(member.parts).toEqual([
      { type: "text", text: "Skip the second order." },
    ]);
  });

  it("shows the refusal in Run detail without dumping the tool response", () => {
    const failed = structuredClone(entries);
    const result = failed[2]?.model?.[0];
    if (result?.role !== "toolResult") throw Error("Missing tool fixture");
    result.isError = true;
    result.content = [
      {
        type: "text",
        text: JSON.stringify({
          ok: false,
          refused: "Order link expired.",
          other: "private",
        }),
      },
    ];
    const view = projectConversation({
      entries: failed,
      contextCalls: new Map(),
      running: false,
      settlements: [],
    });
    expect(view.messages[1]?.parts[1]).toMatchObject({
      state: "output-error",
      errorText: "Order link expired.",
    });
    expect(view.messages[1]?.parts[1]).not.toHaveProperty("output");
  });

  it.each([
    [250, false, 250, "02.750"],
    [0, true, 0, "03.000"],
    [undefined, false, 500, "02.500"],
    [-1, true, 500, "02.500"],
  ] as const)(
    "separates model time from tool time (%s ms, error %s)",
    (measured, isError, durationMs, start) => {
      const timed = entries.map((entry) => {
        const message = entry.model?.[0];
        if (message?.role === "assistant")
          return { ...entry, model: [{ ...message, durationMs: 1500 }] };
        if (message?.role === "toolResult")
          return {
            ...entry,
            model: [
              {
                ...message,
                isError,
                ...(measured !== undefined && { durationMs: measured }),
              },
            ],
          };
        return entry;
      });
      const result = projectConversation({
        entries: timed,
        contextCalls: new Map(),
        running: true,
        settlements: [],
      });
      const parts = result.messages[1]!.parts;
      expect(parts[1]).toMatchObject({
        startedAt: "2026-10-04T10:00:" + start + "Z",
        durationMs,
        state: isError ? "output-error" : "output-available",
      });
      expect(parts[2]).toMatchObject({
        startedAt: "2026-10-04T10:00:02.500Z",
        state: "input-available",
      });
      expect(parts[2]).not.toHaveProperty("durationMs");
    },
  );

  // The run page's work summary counts tool parts by state; a call without a
  // result yet must stay running rather than read as completed.
  it("joins tool results onto their calls and leaves unanswered calls running", () => {
    const assistant = projected.messages[1];
    if (!assistant) throw new Error("expected an assistant row");
    expect(assistant.parts[0]).toEqual({
      type: "reasoning",
      text: "Claim work first.",
      startedAt: "2026-10-04T10:00:01.000Z",
    });
    expect(assistant.parts[1]).toMatchObject({
      type: "tool",
      toolName: "claim_next_import_work",
      state: "output-available",
      output: { kind: "order" },
      startedAt: "2026-10-04T10:00:01.000Z",
      durationMs: 2_000,
    });
    expect(assistant.parts[2]).toMatchObject({
      type: "tool",
      toolName: "mcp__cubby__purchase_import",
      state: "input-available",
      startedAt: "2026-10-04T10:00:01.000Z",
    });
    expect(assistant.metadata?.contextBreakdown?.calls).toHaveLength(1);
    expect(assistant.metadata?.usage?.cacheReadTokens).toBe(100);
    expect(assistant.metadata?.costMicros).toBe(300_000);
    expect(assistant.metadata?.contextWindow).toBe(200_000);
    expect(projected.generating).toBe(false);
  });

  it("extracts entity refs on tools and binds settlements to tool calls", () => {
    const withRefs = projectConversation({
      entries: [
        {
          id: entryId(20),
          conversationId: root,
          kind: "pi.assistant",
          model: [
            {
              role: "assistant",
              api: "openai-responses",
              provider: "openai",
              model: QUALITY_MODEL,
              usage,
              stopReason: "toolUse",
              timestamp: Date.parse("2026-10-04T10:10:00Z"),
              content: [
                {
                  type: "toolCall",
                  id: "call-ref",
                  name: "mcp__cubby__entity_read",
                  arguments: {
                    action: "get",
                    id: "PUR-4K7M",
                    operationId: "op-ref",
                  },
                },
                {
                  type: "toolCall",
                  id: "call-other",
                  name: "mcp__cubby__entity_read",
                  arguments: {
                    operationId: "op-ref-10",
                    note: "op-text",
                    order: { operationId: "op-shared" },
                  },
                },
                {
                  type: "toolCall",
                  id: "call-third",
                  name: "mcp__cubby__entity_read",
                  arguments: { operationId: "op-shared" },
                },
              ],
            },
          ],
        },
        {
          id: entryId(21),
          conversationId: root,
          kind: "pi.tool-result",
          model: [
            {
              role: "toolResult",
              toolCallId: "call-ref",
              toolName: "mcp__cubby__entity_read",
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    id: "PRD-3M8Q",
                    name: "Synthetic Filter",
                  }),
                },
              ],
              isError: false,
              timestamp: Date.parse("2026-10-04T10:10:02Z"),
            },
          ],
        },
      ],
      running: true,
      settlements: ["op-ref", "op-ref-1", "op-text", "op-shared"].map(
        (operationId) => ({ operationId, outcome: "done" }),
      ),
      contextCalls: new Map(),
    });
    expect(agentConversationSchema.parse(withRefs)).toEqual(withRefs);
    const toolPart = withRefs.messages[0]?.parts[0];
    expect(toolPart?.type === "tool" ? toolPart.refs : []).toEqual([
      { entity: "product", id: "PRD-3M8Q", label: "Synthetic Filter" },
      { entity: "purchase", id: "PUR-4K7M" },
    ]);
    expect(withRefs.settlements.map(({ toolCallId }) => toolCallId)).toEqual([
      "call-ref",
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe("work-item handoffs in the transcript", () => {
  it("shows a handoff's claim as a signal row and hides bare resets", () => {
    const claim = {
      kind: "email",
      email: { mailboxId: "synthetic-mailbox", messageId: "synthetic-next" },
    };
    const timestamp = Date.parse("2026-10-04T10:05:00Z");
    const projected = projectConversation({
      entries: [
        {
          id: entryId(10),
          conversationId: root,
          kind: "pi.reset",
          model: [
            { role: "user", content: workItemHandoff(claim)!, timestamp },
          ],
        },
        {
          id: entryId(11),
          conversationId: root,
          kind: "pi.reset",
          model: [{ role: "user", content: "Synthetic bare reset", timestamp }],
        },
      ],
      running: false,
      settlements: [],
      contextCalls: new Map(),
    });
    expect(agentConversationSchema.parse(projected)).toEqual(projected);
    expect(projected.messages).toHaveLength(1);
    expect(projected.messages[0]).toMatchObject({
      role: "signal",
      signal: { type: "handoff" },
    });
    expect(
      JSON.parse(
        projected.messages[0]?.parts[0]?.type === "text"
          ? projected.messages[0].parts[0].text
          : "null",
      ),
    ).toEqual(claim);
  });
});

it("projects only the active retry clock and leaves provider errors out", () => {
  const retry = { from: 100, at: 300, error: "synthetic provider error" };
  const args = { entries: [], settlements: [], contextCalls: new Map(), retry };
  expect(projectConversation({ ...args, running: true }).retry).toEqual({
    from: 100,
    at: 300,
  });
  expect(
    projectConversation({ ...args, running: false }).retry,
  ).toBeUndefined();
});
