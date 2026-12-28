import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { fromPartial } from "@total-typescript/shoehorn";
import { toast } from "sonner";
import { afterAll, describe, expect, it, vi } from "vite-plus/test";

import { Unfolded } from "~/ui/surfaces/disclosure";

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

it.each([
  [false, "Added 2 items"],
  [true, "Changes undone"],
])(
  "reads as applied work when items were booked (undone: %s)",
  (undone, badge) => {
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
            visitedPages: [],
            repairWrites: [{ kind: "itemize_purchase", itemCount: 2, undone }],
            latestProposal: {
              status: "findings_only",
              proposal: { summary: "Synthetic", findings: [], actions: [] },
            },
          })}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByText(badge)).toBeTruthy();
    expect(screen.queryByText("No changes made")).toBeNull();
  },
);

const at = { purchaseShortcode: "PUR-44444", undone: false };
const LINK = {
  ...at,
  kind: "link_products" as const,
  receiptRef: "link",
  expenseShortcode: "EXP-44444",
  productShortcode: "PRD-44444",
};
const PAGE = { ...at, kind: "save_order_page" as const, receiptRef: "page" };
const COVER = {
  ...at,
  kind: "save_product_cover" as const,
  receiptRef: "cover",
  productShortcode: "PRD-44444",
};
it.each([
  [
    "completed",
    true,
    1,
    [LINK],
    "Linked 1 item \u00B7 Asked you about 1 thing",
  ],
  [
    "completed",
    false,
    2,
    [LINK, PAGE, COVER],
    "Linked 1 item \u00B7 Saved 1 order page \u00B7 Added 1 cover photo \u00B7 Asked you about 2 things \u00B7 No summary",
  ],
  [
    "completed",
    false,
    0,
    [{ ...LINK, undone: true }],
    "Changes undone \u00B7 No summary",
  ],
  [
    "completed",
    false,
    0,
    [LINK],
    "Linked 1 item \u00B7 Pi stopped before it finished",
    "Synthetic model overload",
  ],
  [
    "completed",
    false,
    0,
    [LINK, { ...LINK, receiptRef: "store", pageOnly: true as const }],
    "Linked 1 item \u00B7 Added 1 store page \u00B7 No summary",
  ],
  // A receipt finished this Run, so no summary is missing.
  [
    "completed",
    false,
    0,
    [LINK],
    "Linked 1 item",
    undefined,
    "completed" as const,
  ],
  [
    "completed",
    false,
    0,
    [{ ...LINK, undone: true }],
    "Changes undone",
    undefined,
    "completed" as const,
  ],
  ["failed", false, 0, [LINK], "Failed", undefined, "completed" as const],
  ["failed", true, 1, [LINK], "Failed"],
  ["cancelled", true, 1, [LINK, PAGE], "Cancelled"],
])(
  "lists what a %s Run saved and asked",
  (
    status,
    summed,
    asked,
    writes,
    badge,
    error?: string,
    stage?: "completed",
  ) => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <BrowserRepairRunView
          run={fromPartial({
            status,
            dispatch: { error: error ?? null },
            startedAt: "2026-11-01T00:00:00Z",
            endedAt: "2026-11-01T00:00:03Z",
          })}
          browserState={fromPartial({
            stage,
            visitedPages: [],
            repairWrites: writes,
            repairAsked: Array.from({ length: asked }, (_, item) => ({
              slot: String(item),
              purchaseShortcode: "PUR-44444",
              title: `Synthetic item ${item}`,
            })),
            ...(summed && {
              latestProposal: {
                status: "findings_only",
                proposal: { summary: "Synthetic", findings: [], actions: [] },
              },
            }),
          })}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByText(badge)).toBeTruthy();
    // A Run that stopped early does not look done.
    expect(screen.getByText(badge).className.includes("warning")).toBe(
      Boolean(error) || status === "failed",
    );
    const listed = screen.getByRole("list", { name: "Saved and asked" });
    expect(listed.children).toHaveLength(writes.length + asked);
    expect(
      within(listed).queryAllByText(/^Added a store page to/u),
    ).toHaveLength(writes.filter((write) => "pageOnly" in write).length);
  },
);

// oxlint-disable-next-line vitest/no-restricted-vi-methods -- EntityRefLink resolves titles through queries; the stub renders the entity alone.
vi.mock("~/entity/components/entity-ref-link", () => ({
  EntityRefLink: ({ entity, id }: { entity: string; id: string }) => (
    <span>
      {entity} {id}
    </span>
  ),
}));
it("still shows what an older Run proposed, with nothing to approve", () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BrowserRepairRunView
        run={fromPartial({
          status: "running",
          startedAt: "2026-01-02T00:00:00Z",
        })}
        browserState={fromPartial({
          visitedPages: [
            {
              pageRef: "previous",
              url: "https://store.example/orders/123",
              title: "Previous visit",
              kind: "order",
            },
            {
              pageRef: "p1",
              inspectedDetail: true,
              url: "https://store.example/orders/123",
              title: "Order detail",
              kind: "order",
            },
          ],
          latestProposal: {
            status: "proposed",
            proposal: {
              summary: "One number needs review",
              findings: [
                {
                  id: "other",
                  sourceUrl: "https://store.example/orders/123",
                  evidenceQuote: "Order number\nSYN-123456",
                  severity: "gap",
                  title: "Conflicting confirmation",
                  detail: "Check EML-23456 before accepting.",
                },
              ],
              actions: [
                {
                  kind: "record_browser_evidence",
                  id: "links",
                  label: "Check listing",
                  rationale: "Check the variant",
                  detailUrl: "https://store.example/orders/123",
                  productEvidence: [
                    {
                      productShortcode: "PRD-23456",
                      sku: "BLUE-42",
                      url: "https://store.example/items/blue",
                    },
                  ],
                },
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
  expect(screen.getByText("Expired")).toBeTruthy();
  expect(screen.getByText("Fill missing order number")).toBeTruthy();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByRole("button", { name: /approve|reject/i })).toBeNull();
  expect(screen.getByText("https://store.example/orders/123")).toBeTruthy();
  expect(screen.getByText("product PRD-23456")).toBeTruthy();
  expect(screen.getByText("SKU: BLUE-42")).toBeTruthy();
  expect(screen.getByText("https://store.example/items/blue")).toBeTruthy();
  expect(screen.getByText("Order #SYN-123456")).toBeTruthy();
  expect(screen.getByText("email EML-34567")).toBeTruthy();
  fireEvent.click(screen.getByText(/Evidence · .*1 finding/));
  expect(
    screen
      .getByRole("link", { name: "Source p1 · Order detail" })
      .getAttribute("href"),
  ).toBe("https://store.example/orders/123");
  expect(
    screen.getByRole("link", { name: "Visit previous · Previous visit" }),
  ).toBeTruthy();
  expect(screen.getByText("Order number SYN-123456").textContent).toBe(
    "Order number\nSYN-123456",
  );
  expect(screen.getByText("email EML-23456")).toBeTruthy();
  expect(
    screen.getByText(/prints the number beside the matching total/),
  ).toBeTruthy();
});

it("shows store order detail progress separately from saved orders and rerenders when only detail counts change", () => {
  const client = new QueryClient();
  const view = (storeDetails?: { opened: number; total: number }) => (
    <QueryClientProvider client={client}>
      <BrowserRepairRunView
        run={fromPartial({
          status: "running",
          startedAt: "2026-11-01T00:00:00Z",
        })}
        browserState={fromPartial({
          stage: "analyzing",
          stageLabel: "Reading store history",
          observationsUsed: 5,
          maxObservations: 24,
          savedOrders: {
            loaded: 19,
            total: 42,
            ...(storeDetails ? { storeDetails } : {}),
          },
          visitedPages: [],
        })}
      />
    </QueryClientProvider>
  );

  const { rerender } = render(view());
  const initialStats = screen.getByText(/19\/42 saved orders loaded/);
  expect(initialStats.textContent).toBe(
    "19/42 saved orders loaded · 5/24 pages",
  );
  expect(screen.queryByText(/store order detail/i)).toBeNull();

  rerender(view({ opened: 0, total: 11 }));
  const zeroOpenedStats = screen.getByText(/0\/11 store order details opened/);
  expect(zeroOpenedStats.textContent).toBe(
    "19/42 saved orders loaded · 0/11 store order details opened · 5/24 pages",
  );
  expect(zeroOpenedStats.textContent).not.toMatch(/verified/i);
  expect(zeroOpenedStats.className).toContain("max-w-full");
  expect(zeroOpenedStats.className).not.toContain("shrink-0");
  expect(zeroOpenedStats.className).not.toContain("whitespace-nowrap");

  rerender(view({ opened: 4, total: 11 }));
  expect(screen.getByText(/4\/11 store order details opened/).textContent).toBe(
    "19/42 saved orders loaded · 4/11 store order details opened · 5/24 pages",
  );
  expect(screen.queryByText(/0\/11 store order details opened/)).toBeNull();

  rerender(view({ opened: 1, total: 1 }));
  expect(screen.getByText(/1\/1 store order detail opened/).textContent).toBe(
    "19/42 saved orders loaded · 1/1 store order detail opened · 5/24 pages",
  );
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
    // Text typed while a reply is on its way was not part of it, so it stays.
    const accepted = Promise.withResolvers<Response>();
    vi.stubGlobal("fetch", () => accepted.promise);
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.change(note(), { target: { value: "Typed while sending" } });
    accepted.resolve(Response.json({ accepted: true }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Continue" }),
      ).not.toBeDisabled(),
    );
    expect(note()).toHaveValue("Typed while sending");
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

describe("bound order import via Chrome", () => {
  const ORDER_ID = "SYN-4102";
  const ORDER_URL = "https://shop.example/orders/SYN-4102";

  async function triggerBoundOrderImport(reply: Record<string, unknown>) {
    const client = new QueryClient();
    const purchaseKey = ["synthetic-purchase", ORDER_ID];
    await client.fetchQuery({
      queryKey: purchaseKey,
      queryFn: async () => "cached",
      meta: { cacheTags: [["purchase"]] },
    });

    const capturePayloads: unknown[] = [];
    const successSpy = vi.spyOn(toast, "success").mockImplementation(() => "");
    const infoSpy = vi.spyOn(toast, "info").mockImplementation(() => "");
    const warningSpy = vi.spyOn(toast, "warning").mockImplementation(() => "");
    const errorSpy = vi.spyOn(toast, "error").mockImplementation(() => "");
    const channel = vi
      .spyOn(window, "postMessage")
      .mockImplementation((rawMessage: unknown) => {
        if (!rawMessage || typeof rawMessage !== "object") return;
        const message = rawMessage as Record<string, unknown>;
        if (message["direction"] !== "web-to-ext") return;
        const command = message["command"];
        if (command === "ping") {
          window.dispatchEvent(
            new MessageEvent("message", {
              source: window,
              origin: window.location.origin,
              data: {
                channel: message["channel"],
                direction: "ext-to-web",
                requestId: message["requestId"],
                ok: true,
                data: {
                  installed: true,
                  version: "2.72.0",
                  connected: true,
                  origin: window.location.origin,
                  deviceLabel: null,
                  memberName: null,
                  paused: false,
                },
              },
            }),
          );
          return;
        }
        if (command === "captureUrl") {
          capturePayloads.push(message["payload"]);
          window.dispatchEvent(
            new MessageEvent("message", {
              source: window,
              origin: window.location.origin,
              data: {
                channel: message["channel"],
                direction: "ext-to-web",
                requestId: message["requestId"],
                ...reply,
              },
            }),
          );
        }
      });
    document.documentElement.dataset["cubbyCaptureVersion"] = "2.72.0";
    let unmount: (() => void) | undefined;
    try {
      const rendered = render(
        <QueryClientProvider client={client}>
          <BrowserRepairRunView
            run={fromPartial({
              publicId: "RUN-SYN41",
              status: "completed",
              startedAt: "2026-11-01T00:00:00Z",
              endedAt: "2026-11-01T00:00:02Z",
            })}
            browserState={fromPartial({
              stage: "completed",
              visitedPages: [],
              latestProposal: {
                status: "findings_only",
                proposal: {
                  summary: "Missing order found",
                  actions: [],
                  findings: [
                    {
                      id: "missing-order-1",
                      severity: "gap",
                      title: "Order missing from Cubby",
                      detail: "Synthetic order page is ready to import.",
                      sourceUrl: ORDER_URL,
                      missingOrder: { orderId: ORDER_ID },
                    },
                  ],
                },
              },
            })}
          />
        </QueryClientProvider>,
      );
      unmount = rendered.unmount;
      const button = await screen.findByRole("button", {
        name: "Import order in Chrome",
      });
      fireEvent.click(button);
      await waitFor(() =>
        expect(
          successSpy.mock.calls.length +
            infoSpy.mock.calls.length +
            warningSpy.mock.calls.length +
            errorSpy.mock.calls.length,
        ).toBe(1),
      );
      await waitFor(() => expect(button).not.toBeDisabled());
      return {
        capturePayloads,
        successCalls: successSpy.mock.calls.map((call) => call[0]),
        infoCalls: infoSpy.mock.calls.map((call) => ({
          message: call[0],
          options: call[1],
        })),
        warningCalls: warningSpy.mock.calls.map((call) => call[0]),
        errorCalls: errorSpy.mock.calls.map((call) => call[0]),
        purchaseInvalidated: Boolean(
          client.getQueryState(purchaseKey)?.isInvalidated,
        ),
      };
    } finally {
      unmount?.();
      channel.mockRestore();
      successSpy.mockRestore();
      infoSpy.mockRestore();
      warningSpy.mockRestore();
      errorSpy.mockRestore();
      delete document.documentElement.dataset["cubbyCaptureVersion"];
    }
  }

  it.each(["captured", "itemized", "settled", "updated"] as const)(
    "toasts success and invalidates purchase cache for imported stage %s",
    async (stage) => {
      const result = await triggerBoundOrderImport({
        ok: true,
        data: {
          ok: true,
          stage,
          shortcode: "PUR-SYN41",
          summary: "Saved order to Cubby.",
          attachedMediaCount: 0,
        },
      });
      expect(result.capturePayloads).toEqual([
        {
          url: ORDER_URL,
          destination: "order",
          expectedOrderId: ORDER_ID,
        },
      ]);
      expect(result.successCalls).toEqual([
        `Imported order #${ORDER_ID} via Chrome.`,
      ]);
      expect(result.infoCalls).toEqual([]);
      expect(result.warningCalls).toEqual([]);
      expect(result.errorCalls).toEqual([]);
      expect(result.purchaseInvalidated).toBe(true);
    },
  );

  it("acknowledges queued captured run with Run link without invalidating purchase cache", async () => {
    const result = await triggerBoundOrderImport({
      ok: true,
      data: {
        ok: true,
        stage: "captured",
        shortcode: null,
        runShortcode: "RUN-4K7MN",
        summary: "Evidence saved; Cubby is working on this order.",
      },
    });
    expect(result.capturePayloads).toEqual([
      {
        url: ORDER_URL,
        destination: "order",
        expectedOrderId: ORDER_ID,
      },
    ]);
    expect(result.successCalls).toEqual([]);
    expect(result.warningCalls).toEqual([]);
    expect(result.errorCalls).toEqual([]);
    expect(result.purchaseInvalidated).toBe(false);
    expect(result.infoCalls).toHaveLength(1);
    expect(result.infoCalls[0]?.message).toBe(
      `Cubby is working on order #${ORDER_ID}.`,
    );
    const { container, unmount } = render(
      <>{result.infoCalls[0]?.options?.description}</>,
    );
    try {
      expect(container.textContent).toBe("run RUN-4K7MN");
    } finally {
      unmount();
    }
  });

  it.each<[string, Record<string, unknown>, string]>([
    [
      "existing browser hold",
      {
        ok: true,
        stage: "needs_review",
        shortcode: null,
        summary: "Already in Cubby; nothing changed on this page.",
        reviewReasons: ["existing_browser_hold"],
        attachedMediaCount: 0,
      },
      "existing browser hold",
    ],
    [
      "multiple review reasons",
      {
        ok: true,
        stage: "needs_review",
        shortcode: null,
        summary: "Synthetic Shop · 2 items",
        reviewReasons: ["uncorroborated", "sum_mismatch"],
        attachedMediaCount: 0,
      },
      "uncorroborated, sum mismatch",
    ],
    [
      "needs_review without reviewReasons",
      {
        ok: true,
        stage: "needs_review",
        shortcode: null,
        summary: "Synthetic Shop · 2 items",
        attachedMediaCount: 0,
      },
      "Synthetic Shop · 2 items",
    ],
    [
      "settled stage with reviewReasons",
      {
        ok: true,
        stage: "settled",
        shortcode: "PUR-SYN41",
        summary: "Synthetic Shop · 2 items",
        reviewReasons: ["extraction_warnings"],
        attachedMediaCount: 0,
      },
      "extraction warnings",
    ],
    [
      "captured stage with runShortcode and reviewReasons",
      {
        ok: true,
        stage: "captured",
        shortcode: null,
        runShortcode: "RUN-4K7MN",
        summary: "Synthetic Shop · 2 items",
        reviewReasons: ["extraction_warnings"],
        attachedMediaCount: 0,
      },
      "extraction warnings",
    ],
  ])(
    "warns without succeeding on held or review result (%s)",
    async (_label, data, expectedDetail) => {
      const result = await triggerBoundOrderImport({ ok: true, data });
      expect(result.successCalls).toEqual([]);
      expect(result.infoCalls).toEqual([]);
      expect(result.errorCalls).toEqual([]);
      expect(result.warningCalls).toHaveLength(1);
      expect(result.warningCalls[0]).toContain(ORDER_ID);
      expect(result.warningCalls[0]).toContain(expectedDetail);
      expect(result.purchaseInvalidated).toBe(false);
    },
  );

  it.each<[string, Record<string, unknown>]>([
    ["missing data", { ok: true }],
    ["missing confirmation", { ok: true, data: { stage: "settled" } }],
    ["empty object without stage", { ok: true, data: {} }],
    [
      "opened tab without capture",
      { ok: true, data: { ok: true, opened: true } },
    ],
    [
      "non-order clip stage",
      {
        ok: true,
        data: { ok: true, stage: "created", shortcode: "PRD-SYN41" },
      },
    ],
    [
      "malformed reviewReasons",
      {
        ok: true,
        data: { ok: true, stage: "settled", reviewReasons: "sum_mismatch" },
      },
    ],
    [
      "malformed runShortcode",
      {
        ok: true,
        data: { ok: true, stage: "captured", runShortcode: "not-a-run" },
      },
    ],
    [
      "non-run shortcode as runShortcode",
      {
        ok: true,
        data: { ok: true, stage: "captured", runShortcode: "PUR-4K7MN" },
      },
    ],
    [
      "null runShortcode",
      {
        ok: true,
        data: { ok: true, stage: "captured", runShortcode: null },
      },
    ],
    ["legacy outcome-only payload", { ok: true, data: { outcome: "saved" } }],
  ])(
    "toasts error without succeeding on invalid capture result (%s)",
    async (_label, reply) => {
      const result = await triggerBoundOrderImport(reply);
      expect(result.successCalls).toEqual([]);
      expect(result.infoCalls).toEqual([]);
      expect(result.warningCalls).toEqual([]);
      expect(result.errorCalls).toEqual([
        `Chrome capture returned an invalid result for order #${ORDER_ID} — check Cubby Capture.`,
      ]);
      expect(result.purchaseInvalidated).toBe(false);
    },
  );

  it.each<[string, Record<string, unknown>, string]>([
    [
      "bridge error",
      { ok: false, error: "The page shows a different order." },
      "The page shows a different order.",
    ],
    [
      "human intervention error",
      {
        ok: false,
        error: "Sign in to the site in Chrome first.",
        needsHuman: true,
      },
      "Sign in to the site in Chrome first.",
    ],
    [
      "blank bridge error fallback",
      { ok: false, error: "   " },
      "Could not import order in Chrome.",
    ],
    [
      "inner failure payload",
      { ok: true, data: { ok: false, message: "Cubby refused this clip." } },
      "Cubby refused this clip.",
    ],
  ])(
    "toasts error without succeeding on failed capture result (%s)",
    async (_label, reply, expectedMessage) => {
      const result = await triggerBoundOrderImport(reply);
      expect(result.successCalls).toEqual([]);
      expect(result.infoCalls).toEqual([]);
      expect(result.warningCalls).toEqual([]);
      expect(result.errorCalls).toEqual([expectedMessage]);
      expect(result.purchaseInvalidated).toBe(false);
    },
  );
});

it("separates a saved order from an unlinked store page even when their numbers match", () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BrowserRepairRunView
        run={fromPartial({
          status: "completed",
          startedAt: "2026-01-02T00:00:00Z",
          endedAt: "2026-01-02T00:00:30Z",
        })}
        browserState={fromPartial({
          stage: "completed",
          vendorAccountShortcode: "VACCT-23456",
          visitedPages: [
            {
              pageRef: "p1",
              inspectedDetail: true,
              title: "Order AB-42",
              kind: "order",
              url: "https://shop.example/order/unique",
            },
            {
              pageRef: "p2",
              title: "Order AB-42",
              kind: "order",
              url: "https://shop.example/order/different",
            },
          ],
          inspectedOrders: [
            {
              shortcode: "PUR-23456",
              orderId: "AB-42",
              statedTotal: 12.75,
              settlementStatus: "unknown",
              locatorDetailUrl: null,
              orderUrl: null,
            },
          ],
          latestProposal: {
            status: "findings_only",
            proposal: {
              summary: "Check one order",
              findings: [],
              actions: [
                {
                  kind: "update_purchase_metadata",
                  id: "url",
                  purchaseShortcode: "PUR-23456",
                  label: "Add URL",
                  orderLocatorUrl: "https://shop.example/order/unique",
                  rationale: "Matched receipt.",
                },
              ],
            },
          },
        })}
      />
    </QueryClientProvider>,
  );
  const row = screen.getByRole("row", { name: /12\.75/ });
  expect(row.textContent).toContain("Unknown");
  expect(row.textContent).toContain("p1");
  expect(row.textContent).not.toContain("p2");
  expect(screen.getByText(/No explicit purchase link/)).toBeTruthy();
  expect(screen.queryByRole("checkbox")).toBeNull();
});

it("keeps applied repair evidence folded inside Unfolded while leaving findings-only findings open", () => {
  const { rerender } = render(
    <QueryClientProvider client={new QueryClient()}>
      <Unfolded>
        <BrowserRepairRunView
          run={fromPartial({
            publicId: "RUN-FOLD1",
            status: "completed",
            startedAt: "2026-11-01T00:00:00Z",
            endedAt: "2026-11-01T00:00:05Z",
          })}
          browserState={fromPartial({
            stage: "completed",
            visitedPages: [
              {
                pageRef: "p1",
                url: "https://store.example/orders/901",
                title: "Order 901",
                kind: "orderDetail",
              },
            ],
            latestProposal: {
              status: "applied",
              proposal: {
                summary: "Applied tracking update.",
                findings: [
                  {
                    id: "f1",
                    severity: "info",
                    title: "Carrier matched invoice",
                    detail: "Carrier code matched receipt.",
                  },
                ],
                actions: [],
              },
            },
          })}
        />
      </Unfolded>
    </QueryClientProvider>,
  );

  const evidenceTrigger = screen.getByRole("button", {
    name: /Evidence · 1 page · 0 photos · 1 finding/,
  });
  expect(evidenceTrigger.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText("Carrier matched invoice")).toBeNull();

  rerender(
    <QueryClientProvider client={new QueryClient()}>
      <Unfolded>
        <BrowserRepairRunView
          run={fromPartial({
            publicId: "RUN-FOLD2",
            status: "completed",
            startedAt: "2026-11-01T00:00:00Z",
            endedAt: "2026-11-01T00:00:05Z",
          })}
          browserState={fromPartial({
            stage: "completed",
            visitedPages: [],
            latestProposal: {
              status: "findings_only",
              proposal: {
                summary: "No changes saved.",
                findings: [
                  {
                    id: "f2",
                    severity: "warning",
                    title: "Order total differs from receipt",
                    detail: "Check shipping adjustment.",
                  },
                ],
                actions: [],
              },
            },
          })}
        />
      </Unfolded>
    </QueryClientProvider>,
  );

  const findingsTrigger = screen.getByRole("button", {
    name: /Evidence · 0 pages · 0 photos · 1 finding/,
  });
  expect(findingsTrigger.getAttribute("aria-expanded")).toBe("true");
  expect(
    screen.getAllByText("Order total differs from receipt").length,
  ).toBeGreaterThan(0);
});
