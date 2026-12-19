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
  expect(screen.getByRole("progressbar").getAttribute("value")).toBe("4000");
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
