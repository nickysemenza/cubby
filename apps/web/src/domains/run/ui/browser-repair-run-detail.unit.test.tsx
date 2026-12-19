import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { fromPartial } from "@total-typescript/shoehorn";
import { afterAll, vi, it, expect } from "vite-plus/test";

import { BrowserRepairRunView } from "./browser-repair-run-detail";

// The timing suite can load this view before the reference mock in a shared worker.
vi.hoisted(() => vi.resetModules());
afterAll(() => vi.resetModules());
it("distinguishes uncommitted suggestions from a clean investigation", () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BrowserRepairRunView
        run={fromPartial({
          status: "completed",
          startedAt: "2026-11-01T00:00:00Z",
          endedAt: "2026-11-01T00:00:03Z",
        })}
        browserState={fromPartial({
          stage: "completed",
          savedOrders: { loaded: 25, total: 27 },
          visitedPages: [],
          latestProposal: {
            status: "findings_only",
            proposal: {
              summary: "Located an order page",
              findings: [],
              actions: [
                {
                  kind: "record_browser_evidence",
                  id: "order",
                  label: "Save order link",
                  rationale: "The receipt identifies the order.",
                },
              ],
            },
          },
        })}
      />
    </QueryClientProvider>,
  );
  expect(screen.getByText(/25\/27 saved orders loaded/)).toBeTruthy();
  expect(screen.getByText("Suggestions only")).toBeTruthy();
  expect(screen.getByText(/This investigation made no changes/)).toBeTruthy();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByText("No changes needed")).toBeNull();
});

// oxlint-disable-next-line vitest/no-restricted-vi-methods -- EntityRefLink resolves titles through queries; the stub renders the entity alone.
vi.mock("~/entity/components/entity-ref-link", () => ({
  EntityRefLink: ({ entity, id }: { entity: string; id: string }) => (
    <span>
      {entity} {id}
    </span>
  ),
}));
it("keeps the exact proposed order number beside Pi's linked receipt rationale", () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BrowserRepairRunView
        run={fromPartial({
          status: "running",
          startedAt: "2026-01-02T00:00:00Z",
        })}
        browserState={fromPartial({
          visitedPages: [],
          latestProposal: {
            status: "proposed",
            proposal: {
              summary: "One number needs review",
              findings: [
                {
                  id: "other",
                  severity: "gap",
                  title: "Conflicting confirmation",
                  detail: "Check EML-23456 before accepting.",
                },
              ],
              actions: [
                {
                  kind: "update_purchase_metadata",
                  id: "number",
                  purchaseShortcode: "PUR-TEST2",
                  label: "Fill missing order number",
                  orderId: "SYN-123456",
                  rationale:
                    "Receipt EML-34567 prints the number beside the matching total.",
                },
              ],
            },
          },
        })}
      />
    </QueryClientProvider>,
  );
  expect(
    screen.getByRole("checkbox", { name: "Fill missing order number" }),
  ).toBeTruthy();
  expect(screen.getByText("Order #SYN-123456")).toBeTruthy();
  expect(screen.getByText("email EML-34567")).toBeTruthy();
  fireEvent.click(screen.getByText(/Evidence · .*1 finding/));
  expect(screen.getByText("email EML-23456")).toBeTruthy();
  expect(
    screen.getByText(/prints the number beside the matching total/),
  ).toBeTruthy();
});

it("shows the source and whole parcel before member approval", () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BrowserRepairRunView
        run={fromPartial({
          status: "running",
          startedAt: "2026-01-02T00:00:00Z",
        })}
        browserState={fromPartial({
          visitedPages: [],
          latestProposal: {
            status: "proposed",
            proposal: {
              summary: "Review contents",
              findings: [],
              actions: [
                {
                  kind: "attach_parcel_line",
                  label: "Two blue cups",
                  id: "cups",
                  rationale: "Packing slip confirms the parcel contents",
                  purchaseShortcode: "PUR-TEST2",
                  shipmentShortcode: "SHIP-TEST2",
                  expenseShortcode: "EXP-TEST2",
                  productShortcode: "PRD-TEST2",
                  trackingNumber: "TESTTRACKA",
                  sourceUrl: "https://store.example/orders/test",
                  evidenceQuote: "TESTTRACKA contains two blue cups",
                  quantity: 2,
                },
              ],
            },
          },
        })}
      />
    </QueryClientProvider>,
  );
  expect(screen.getByRole("checkbox", { name: "Two blue cups" })).toBeTruthy();
  expect(
    screen.getByText(/store.example.*TESTTRACKA contains two blue cups/),
  ).toBeTruthy();
  expect(screen.getByText("Attach 2 · TESTTRACKA")).toBeTruthy();
  for (const entity of [
    "purchase PUR-TEST2",
    "product PRD-TEST2",
    "expense EXP-TEST2",
    "shipment SHIP-TEST2",
  ])
    expect(screen.getByText(entity)).toBeTruthy();
});

it("keeps the draft on refusal, skips without the URL and resets for a new request", async () => {
  const client = new QueryClient();
  const view = (interventionId: string | null) => (
    <QueryClientProvider client={client}>
      <BrowserRepairRunView
        run={fromPartial({
          status: "running",
          startedAt: "2026-11-01T00:00:00Z",
        })}
        browserState={fromPartial({
          visitedPages: [],
          pendingIntervention: interventionId
            ? {
                kind: "missing_url",
                interventionId,
                taskId: "1",
                prompt: "Which page?",
              }
            : null,
        })}
      />
    </QueryClientProvider>
  );
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ error: "Outside selection" }, { status: 400 });
  });
  try {
    const { rerender } = render(view("first"));
    const url = () =>
      screen.getByPlaceholderText("https://store.example.com/orders/...");
    const note = () => screen.getByPlaceholderText("Optional note…");
    fireEvent.change(url(), {
      target: { value: "https://shop.example.com/items" },
    });
    fireEvent.change(note(), { target: { value: "First page" } });
    rerender(view(null));
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
    rerender(view("first"));
    expect(url()).toHaveValue("https://shop.example.com/items");
    expect(note()).toHaveValue("First page");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Skip wait" }),
      ).not.toBeDisabled(),
    );
    expect(url()).toHaveValue("https://shop.example.com/items");
    fireEvent.click(screen.getByRole("button", { name: "Skip wait" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Continue" }),
      ).not.toBeDisabled(),
    );
    expect(sent[0]).toMatchObject({
      payload: { action: "continue", url: "https://shop.example.com/items" },
    });
    expect(sent[1]).toEqual({
      kind: "intervention",
      taskId: "1",
      payload: {
        interventionId: "first",
        action: "cancel",
        note: "First page",
      },
    });
    const response = Promise.withResolvers<Response>();
    vi.stubGlobal("fetch", () => response.promise);
    fireEvent.click(screen.getByRole("button", { name: "Skip wait" }));
    rerender(view("second"));
    expect(url()).toHaveValue("");
    expect(note()).toHaveValue("");
    fireEvent.change(note(), { target: { value: "Second page" } });
    response.resolve(Response.json({ accepted: true }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Continue" }),
      ).not.toBeDisabled(),
    );
    expect(note()).toHaveValue("Second page");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("wakes connected Chrome once per pending page across consecutive reads", async () => {
  const client = new QueryClient();
  const view = (
    pageRef: string,
    status: "running" | "completed" = "running",
    stage:
      | "waiting_for_chrome"
      | "analyzing"
      | "awaiting_member" = "waiting_for_chrome",
    commandStatus: "pending" | "claimed" = "pending",
  ) => (
    <QueryClientProvider client={client}>
      <BrowserRepairRunView
        run={fromPartial({
          publicId: "RUN-ABCDE",
          status,
          startedAt: "2026-11-01T00:00:00Z",
        })}
        browserState={fromPartial({
          stage,
          visitedPages: [],
          browserCommands: [
            {
              pageRef,
              status: commandStatus,
              host: "shop.example",
              kind: "read",
              source: "Pi",
            },
          ],
        })}
      />
    </QueryClientProvider>
  );
  let wakes = 0;
  const channel = vi
    .spyOn(window, "postMessage")
    .mockImplementation((message) => {
      if (message.direction !== "web-to-ext") return;
      if (message.command === "wakeAgentCommands") wakes++;
      window.dispatchEvent(
        new MessageEvent("message", {
          source: window,
          origin: window.location.origin,
          data: {
            ...message,
            direction: "ext-to-web",
            ok: true,
            data: { connected: true },
          },
        }),
      );
    });
  document.documentElement.dataset["cubbyCaptureVersion"] = "2.72.0";
  try {
    const { rerender } = render(view("first"));
    expect(wakes).toBe(0);
    await waitFor(() => expect(wakes).toBe(1));
    rerender(view("first"));
    rerender(view("first"));
    expect(wakes).toBe(1);
    rerender(view("second"));
    expect(wakes).toBe(2);
    rerender(view("second", "running", "waiting_for_chrome", "claimed"));
    expect(wakes).toBe(2);
    rerender(view("third", "running", "analyzing"));
    expect(wakes).toBe(3);
    rerender(view("fourth", "running", "awaiting_member"));
    rerender(view("last", "completed"));
    expect(wakes).toBe(3);
  } finally {
    channel.mockRestore();
    delete document.documentElement.dataset["cubbyCaptureVersion"];
  }
});
