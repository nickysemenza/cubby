import type { AgentConversationMessage } from "@cubby/schemas/agent-conversation";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, fireEvent } from "@testing-library/react";
import { vi, it, expect } from "vite-plus/test";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";

import type { ToolCall } from "./agent-tool-renderers";
import { AgentTranscript } from "./agent-transcript";

it("keeps nested Code Mode reads visible after a script error", async () => {
  render(
    <AgentTranscript
      live={false}
      settlements={[]}
      messages={[
        {
          id: "one",
          role: "assistant",
          purpose: "coordinator",
          display: "Today",
          createdAt: "2026-09-01T00:00:00Z",
          parts: [
            {
              type: "tool",
              toolName: "codemode",
              toolCallId: "script",
              input: { code: "text(1)" },
              state: "output-error",
              errorText: "Script stopped",
              output: {
                details: {
                  calls: [
                    {
                      id: 1,
                      name: "mcp__cubby__run_read",
                      args: JSON.stringify({ action: "repair_products" }),
                      status: "ok",
                      durationMs: 35,
                    },
                    {
                      id: 2,
                      name: "mcp__cubby__run_read",
                      args: '{"action":"repair_con…',
                      status: "error",
                      error: "Scope changed",
                    },
                  ],
                },
              },
            },
          ],
        },
      ]}
    />,
  );
  expect(screen.getByText("2 nested calls")).toBeTruthy();
  fireEvent.click(await screen.findByText("run_read.repair_products"));
  expect(screen.getAllByText("Argument preview")).toHaveLength(2);
  expect(screen.getByText("Call error")).toBeTruthy();
  expect(screen.getByText("Recorded details")).toBeTruthy();
});

it("shows Pi notes immediately and loads one nested result only on expansion", async () => {
  const ref = "b".repeat(64);
  const read = vi.fn(async () =>
    Response.json({
      args: { order: "SYN-100" },
      result: { title: "Exact synthetic product" },
      diagnostics: [],
    }),
  );
  vi.stubGlobal("fetch", read);
  try {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <AgentTranscript
          runId="RUN-TEST1"
          live={false}
          settlements={[]}
          messages={[
            {
              id: "a",
              role: "assistant",
              purpose: "coordinator",
              display: "Today",
              createdAt: "2026-09-01T00:00:00Z",
              parts: [
                {
                  type: "reasoning",
                  text: "Comparing the receipt and shipment.",
                },
                {
                  type: "tool",
                  toolName: "codemode",
                  toolCallId: "script",
                  input: { code: "text(1)" },
                  state: "output-available",
                  output: {
                    details: {
                      calls: [
                        {
                          id: 1,
                          name: "mcp__cubby__run_read",
                          args: '{"action":"repair_context"}',
                          status: "ok",
                          detailRef: ref,
                          mcpStartMs: 100,
                          mcpEndMs: 130,
                        },
                        {
                          id: 2,
                          name: "mcp__cubby__entity_read",
                          status: "ok",
                          mcpStartMs: 110,
                          mcpEndMs: 150,
                        },
                      ],
                    },
                  },
                },
              ],
            },
          ]}
        />
      </QueryClientProvider>,
    );
    expect(
      await screen.findByText("Comparing the receipt and shipment."),
    ).toBeTruthy();
    fireEvent.click(screen.getByText("2 nested calls"));
    const nested = await screen.findByText("run_read.repair_context");
    expect(screen.getByText("MCP reads · overlapping")).toBeTruthy();
    expect(screen.getByText("50ms active")).toBeTruthy();
    expect(read).not.toHaveBeenCalled();
    fireEvent.click(nested);
    expect(
      (await screen.findAllByText(/Exact synthetic product/u)).length,
    ).toBeGreaterThan(0);
    expect(read).toHaveBeenCalledExactlyOnceWith(
      "/api/import/runs/RUN-TEST1/agent/calls/" + ref,
      expect.objectContaining({ cache: "no-store" }),
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

it("renders shimmering live Thinking timer when generating and groups consecutive reads with entity pills", () => {
  const harness = createBrowserTestHarness();
  try {
    const now = Date.parse("2026-09-01T00:00:09.000Z");
    render(
      <AgentTranscript
        live
        generating
        now={now}
        settlements={[]}
        messages={[
          {
            id: "live-1",
            role: "assistant",
            purpose: "coordinator",
            display: "Now",
            createdAt: "2026-09-01T00:00:00.000Z",
            parts: [
              {
                type: "tool",
                toolName: "entity_read.get",
                toolCallId: "r1",
                input: { entity: "purchase", id: "PUR-4K7M" },
                state: "output-available",
                output: { id: "PUR-4K7M" },
                durationMs: 110,
                refs: [
                  {
                    entity: "purchase",
                    id: "PUR-4K7M",
                    label: "Synthetic Order",
                  },
                ],
              },
              {
                type: "tool",
                toolName: "entity_read.list",
                toolCallId: "r2",
                input: { entity: "expense", purchaseId: "PUR-4K7M" },
                state: "output-available",
                output: { items: [] },
                durationMs: 90,
                refs: [
                  {
                    entity: "purchase",
                    id: "PUR-4K7M",
                    label: "Synthetic Order",
                  },
                ],
              },
              {
                type: "reasoning",
                text: "Checking remaining line items.",
                startedAt: "2026-09-01T00:00:05.000Z",
              },
            ],
          },
        ]}
      />,
      { wrapper: harness.wrapper },
    );

    expect(screen.getByText("Thinking 0:04")).toBeTruthy();
    expect(screen.getByText("Read 2 records")).toBeTruthy();
    expect(screen.getByText("Synthetic Order")).toBeTruthy();
  } finally {
    harness.dispose();
  }
});

it("shows durable backoff even before the first reply and clears it on completion", () => {
  const props = {
    messages: [],
    settlements: [],
    hideHeader: true,
    retry: { from: 1000, at: 11000 },
  };
  const { rerender } = render(<AgentTranscript {...props} live now={5000} />);
  expect(screen.getByText("Model retry in 6s")).toBeTruthy();
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe(
    "4000",
  );
  rerender(<AgentTranscript {...props} live now={12000} />);
  expect(screen.getByText("Retry due · Waiting for Pi")).toBeTruthy();
  rerender(<AgentTranscript {...props} live={false} now={12000} />);
  expect(screen.queryByText(/Retry due/u)).toBeNull();
});

it("links the full Agent trace and keeps the invocation IDs separate", async () => {
  const traceId = "ab".repeat(16);
  const worker = "cd".repeat(16);
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity } },
  });
  client.setQueryData(["run", "trace-gateway-logs", "RUN-TEST1"], {
    pages: [
      {
        records: [
          {
            id: "one",
            gatewayLogId: "synthetic-gateway-id",
            feature: "coordinator",
          },
        ],
        nextCursor: null,
      },
    ],
    pageParams: [undefined],
  });
  render(
    <QueryClientProvider client={client}>
      <AgentTranscript
        runId="RUN-TEST1"
        messages={[]}
        live={false}
        settlements={[]}
        showTracing
        tracing={{
          agents: [
            {
              traceId,
              spanId: "ef".repeat(8),
              piConversationId: "1",
              conversationId: "synthetic-conversation",
            },
          ],
          workers: [{ traceId: worker, stage: "coordinator" }],
        }}
      />
    </QueryClientProvider>,
  );
  expect(screen.queryByText("synthetic-gateway-id")).toBeNull();
  fireEvent.click(screen.getByText("Cloudflare traces"));
  expect(await screen.findByText("synthetic-gateway-id")).toBeTruthy();
  const link = await screen.findByRole("link", { name: "Open timeline" });
  expect(link.getAttribute("href")).toContain(
    "/agents/cubby/traces/" + traceId + "?tab=timeline",
  );
  expect(screen.getByText(worker)).toBeTruthy();
  expect(screen.queryByText(/\(sampled\)/)).toBeNull();
  expect(screen.getByText("synthetic-conversation")).toBeTruthy();
});

it("omits Cloudflare traces from a live member trace unless showTracing is set", () => {
  render(
    <AgentTranscript
      runId="RUN-TEST2"
      messages={[
        {
          id: "m1",
          role: "assistant",
          purpose: "coordinator",
          display: "12:00",
          createdAt: "2026-11-01T00:00:00Z",
          parts: [{ type: "text", text: "Checking order" }],
        },
      ]}
      live
      settlements={[]}
      tracing={{
        agents: [
          {
            traceId: "ab".repeat(16),
            spanId: "ef".repeat(8),
            piConversationId: "1",
            conversationId: "synthetic-conversation",
          },
        ],
        workers: [],
      }}
    />,
  );
  expect(screen.getByText("Checking order")).toBeTruthy();
  expect(screen.queryByText("Cloudflare traces")).toBeNull();
});

it.each(["mcp__cubby__purchase_import", "import_extracted_order"])(
  "shows the blocked order breakdown for %s without claiming a booking",
  async (toolName) => {
    const receipt: ToolCall["output"] = {
      status: "running",
      items: [
        {
          stableOrderId: "garden",
          outcome: "conflict",
          purchaseId: null,
          findingCount: 0,
          totalMismatch: { printedMinor: "1100", linesMinor: "1000" },
        },
        {
          stableOrderId: "pond",
          outcome: "waiting",
          purchaseId: null,
          findingCount: 0,
        },
      ],
    };
    render(
      <AgentTranscript
        live={false}
        filter="errors"
        settlements={[]}
        messages={[
          {
            id: "receipt",
            role: "assistant",
            purpose: "coordinator",
            display: "Today",
            createdAt: "2026-09-01T00:00:00Z",
            parts: [
              {
                type: "tool",
                toolName,
                toolCallId: "commit",
                input:
                  toolName === "import_extracted_order"
                    ? {}
                    : { action: "commit" },
                state: "output-available",
                output:
                  toolName === "import_extracted_order"
                    ? { kind: "commit_result", result: receipt }
                    : receipt,
              },
            ],
          },
        ]}
      />,
    );
    expect(screen.queryByText("Committed import")).toBeNull();
    expect(await screen.findByText("Import needs attention")).toBeTruthy();
    expect(
      await screen.findByText(/Printed \$11\.00 · Lines \$10\.00/),
    ).toBeTruthy();
    expect(screen.getByText("waiting pond")).toBeTruthy();
    expect(screen.queryByLabelText("Succeeded")).toBeNull();
  },
);

it("renders relative offsets, aligned durations, full entity refs without +N loss, and readable reasoning", () => {
  const harness = createBrowserTestHarness();
  try {
    const runStart = Date.parse("2026-09-01T10:00:00.000Z");
    const at = (seconds: number) =>
      new Date(runStart + seconds * 1_000).toISOString();
    const longReasoning =
      "First line of detailed synthetic analysis explaining the receipt mismatch.\n" +
      "Second paragraph confirming every synthetic shipment line item and total before updating records.\n" +
      "Third paragraph detailing why no automatic booking was made until verification finishes.";

    render(
      <AgentTranscript
        live={false}
        runStartedAtMs={runStart}
        settlements={[]}
        messages={[
          {
            id: "sig-1",
            role: "signal",
            purpose: "signal",
            display: at(4),
            createdAt: at(4),
            signal: {
              type: "purchase-import.start",
              attributes: { eventId: "evt-synthetic-1" },
            },
            parts: [],
          },
          {
            id: "turn-1",
            role: "assistant",
            purpose: "coordinator",
            display: at(11.2),
            createdAt: at(11.2),
            metadata: {
              model: "synthetic-model",
              usage: {
                inputTokens: 1_200,
                outputTokens: 450,
                cacheReadTokens: 800,
                cacheWriteTokens: 0,
              },
              costMicros: 25_000,
              contextWindow: 100_000,
            },
            parts: [
              {
                type: "reasoning",
                text: "Checking five linked synthetic records.",
                startedAt: at(11.2),
                durationMs: 1_800,
              },
              {
                type: "reasoning",
                text: longReasoning,
                startedAt: at(14),
                durationMs: 2_500,
              },
              {
                type: "tool",
                toolName: "codemode",
                toolCallId: "c-refs",
                input: { code: "inspect()" },
                state: "output-available",
                output: { ok: true },
                startedAt: at(17),
                durationMs: 3_400,
                refs: [
                  { entity: "purchase", id: "PUR-4K7M", label: "Order Alpha" },
                  { entity: "purchase", id: "PUR-5K8N", label: "Order Beta" },
                  { entity: "purchase", id: "PUR-6M9P", label: "Order Gamma" },
                  { entity: "email", id: "EML-3B9R", label: "Receipt Delta" },
                  {
                    entity: "email",
                    id: "EML-7C2Q",
                    label: "Shipping Epsilon",
                  },
                ],
              },
            ],
          },
        ]}
      />,
      { wrapper: harness.wrapper },
    );

    expect(screen.getByText("+4s")).toBeTruthy();
    expect(screen.getByText("+11.2s")).toBeTruthy();
    expect(screen.getByText("+17s")).toBeTruthy();
    expect(screen.getByText("1.8s")).toBeTruthy();
    expect(screen.getByText("3.4s")).toBeTruthy();
    // Short reasoning is immediately readable inline.
    expect(
      screen.getByText("Checking five linked synthetic records."),
    ).toBeTruthy();
    // Long reasoning shows its lead line and expands to reveal full text.
    const lead = screen.getByText(
      "First line of detailed synthetic analysis explaining the receipt mismatch.",
    );
    fireEvent.click(lead);
    expect(
      screen.getByText(/Third paragraph detailing why no automatic booking/u),
    ).toBeTruthy();
    // All 5 refs render without dropping any behind +N.
    expect(screen.getByText("Order Alpha")).toBeTruthy();
    expect(screen.getByText("Order Beta")).toBeTruthy();
    expect(screen.getByText("Order Gamma")).toBeTruthy();
    expect(screen.getByText("Receipt Delta")).toBeTruthy();
    expect(screen.getByText("Shipping Epsilon")).toBeTruthy();
    expect(screen.queryByText("+2")).toBeNull();
    // Turn metadata stays complete.
    expect(screen.getByText(/synthetic-model/u)).toBeTruthy();
    expect(screen.getByText(/40% cached/u)).toBeTruthy();
  } finally {
    harness.dispose();
  }
});

it("jumps from tool timing overview to hidden filtered events via onRevealAll and auto-expands grouped reads", () => {
  const harness = createBrowserTestHarness();
  try {
    const runStart = Date.parse("2026-09-01T10:00:00.000Z");
    const at = (seconds: number) =>
      new Date(runStart + seconds * 1_000).toISOString();
    const onRevealAll = vi.fn();
    const messages: AgentConversationMessage[] = [
      {
        id: "m1",
        role: "assistant" as const,
        purpose: "coordinator",
        display: at(5),
        createdAt: at(5),
        parts: [
          {
            type: "reasoning" as const,
            text: "Planning synthetic checks.",
            startedAt: at(5),
            durationMs: 1_000,
          },
          {
            type: "tool" as const,
            toolName: "entity_read.get",
            toolCallId: "read-1",
            input: { entity: "purchase", id: "PUR-4K7M" },
            state: "output-available" as const,
            output: { id: "PUR-4K7M" },
            startedAt: at(6),
            durationMs: 300,
          },
          {
            type: "tool" as const,
            toolName: "entity_read.list",
            toolCallId: "read-2",
            input: { entity: "expense", purchaseId: "PUR-4K7M" },
            state: "output-available" as const,
            output: { items: [] },
            startedAt: at(7),
            durationMs: 400,
          },
          {
            type: "tool" as const,
            toolName: "browser_inspect_page",
            toolCallId: "browse-1",
            input: { page: 1 },
            state: "output-available" as const,
            output: { ok: true },
            startedAt: at(10),
            durationMs: 12_000,
          },
        ],
      },
    ];

    const { rerender } = render(
      <AgentTranscript
        live={false}
        runStartedAtMs={runStart}
        filter="thinking"
        onRevealAll={onRevealAll}
        settlements={[]}
        messages={messages}
      />,
      { wrapper: harness.wrapper },
    );

    // Console mode (not contained) shows the Tool time overview above the trace.
    expect(screen.getByTestId("agent-tool-timeline")).toBeTruthy();

    // Clicking Longest call while filtered to Thinking requests filter reveal.
    fireEvent.click(
      screen.getByRole("button", { name: /Longest call · 12\.0s/u }),
    );
    expect(onRevealAll).toHaveBeenCalledTimes(1);

    // Once the host switches filter to "all", AgentTranscript completes the jump.
    rerender(
      <AgentTranscript
        live={false}
        runStartedAtMs={runStart}
        filter="all"
        onRevealAll={onRevealAll}
        settlements={[]}
        messages={messages}
      />,
    );
    const browserRow = document.getElementById("trace-tool-browse-1");
    expect(browserRow?.getAttribute("data-jumped")).toBe("true");
    expect(document.activeElement).toBe(browserRow);

    // Jumping to read-2 (inside collapsed "Read 2 records" group) expands the group.
    expect(document.getElementById("trace-tool-read-2")).toBeNull();
    const readTwoBar = screen.getByRole("button", {
      name: /Listed.*at \+7s.*400ms/u,
    });
    fireEvent.click(readTwoBar);
    const readTwoRow = document.getElementById("trace-tool-read-2");
    expect(readTwoRow).not.toBeNull();
    expect(readTwoRow?.getAttribute("data-jumped")).toBe("true");
    expect(document.activeElement).toBe(readTwoRow);
    fireEvent.click(screen.getByText("Read 2 records"));
    fireEvent.click(readTwoBar);
    expect(document.activeElement?.id).toBe("trace-tool-read-2");
  } finally {
    harness.dispose();
  }
});

it("keeps expanded grouped reads open across live streaming additions and completion", () => {
  const harness = createBrowserTestHarness();
  try {
    const runStart = Date.parse("2026-09-01T10:00:00.000Z");
    const at = (seconds: number) =>
      new Date(runStart + seconds * 1_000).toISOString();

    const makeMessages = (count: number) => [
      {
        id: "m-live",
        role: "assistant" as const,
        purpose: "coordinator",
        display: at(2),
        createdAt: at(2),
        parts: Array.from({ length: count }, (_, idx) => ({
          type: "tool" as const,
          toolName: "entity_read.get",
          toolCallId: `r-${idx + 1}`,
          input: { entity: "purchase", label: `item-${idx + 1}` },
          state: "output-available" as const,
          output: { ok: true },
          startedAt: at(2 + idx),
          durationMs: 100,
        })),
      },
    ];

    const { rerender } = render(
      <AgentTranscript
        live
        runStartedAtMs={runStart}
        now={runStart + 5_000}
        settlements={[]}
        messages={makeMessages(2)}
      />,
      { wrapper: harness.wrapper },
    );

    fireEvent.click(screen.getByText("Read 2 records"));
    expect(document.getElementById("trace-tool-r-1")).not.toBeNull();

    // A 3rd read streams in and then the run completes: the group stays open.
    rerender(
      <AgentTranscript
        live={false}
        runStartedAtMs={runStart}
        now={runStart + 6_000}
        settlements={[]}
        messages={makeMessages(3)}
      />,
    );
    expect(screen.getByText("Read 3 records")).toBeTruthy();
    expect(document.getElementById("trace-tool-r-3")).not.toBeNull();
  } finally {
    harness.dispose();
  }
});
