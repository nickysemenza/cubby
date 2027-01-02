import type { BrowserLiveState } from "@cubby/schemas/browser-repair";
import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { runShortcode } from "@cubby/schemas/identifiers";
import { testShortcode } from "@cubby/schemas/testing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { fromPartial } from "@total-typescript/shoehorn";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { afterAll, afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { RunDetail } from "~/domains/run/run.contract";
import { entityDetailFor } from "~/entity/entity-detail";
import { sectionPlace } from "~/entity/entity-detail/section-place.fixtures";
import { entityReadFixture } from "~/entity/fields/field-envelope.fixtures";
import { run as runOperations } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { syntheticEndedRunHealth } from "~/lib/test/run-health.fixtures";
import { Unfolded } from "~/ui/surfaces/disclosure";

import { summarizeRepairEvidence } from "./browser-repair-run-detail";
import { RunWorkflow } from "./run-workflow";

// The timing suite can load this view before the reference mock in a shared worker.
vi.hoisted(() => vi.resetModules());
afterAll(() => vi.resetModules());

// oxlint-disable-next-line vitest/no-restricted-vi-methods -- EntityRefLink resolves titles through queries; the stub renders the entity alone.
vi.mock("~/entity/components/entity-ref-link", () => ({
  EntityRefLink: ({ entity, id }: { entity: string; id: string }) => (
    <span>
      {entity} {id}
    </span>
  ),
}));

let runSeq = 0;
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function normalizeBrowserState(
  raw: Partial<BrowserLiveState>,
): BrowserLiveState {
  const { latestProposal, ...rest } = raw;
  const normalizedProposal = latestProposal
    ? {
        proposalId:
          latestProposal.proposalId ?? "00000000-0000-4000-8000-000000000001",
        taskId: latestProposal.taskId ?? "task-synthetic",
        status: latestProposal.status,
        proposal: {
          summary: latestProposal.proposal?.summary ?? "",
          findings: latestProposal.proposal?.findings ?? [],
          actions: latestProposal.proposal?.actions ?? [],
        },
        ...(latestProposal.applyResult
          ? { applyResult: latestProposal.applyResult }
          : {}),
      }
    : null;
  return {
    observationsUsed: 0,
    maxObservations: 10,
    visitedPages: [],
    pendingIntervention: null,
    ...rest,
    latestProposal: normalizedProposal,
  };
}

function makeRepairRunDetail(
  publicId: ReturnType<typeof runShortcode.parse>,
  overrides: Partial<RunDetail> = {},
): RunDetail {
  return {
    publicId,
    purpose: "purchase_repair",
    status: "completed",
    trigger: "manual",
    cause: "member_request",
    startedAt: "2026-11-01T00:00:00Z",
    endedAt:
      overrides.status === "running"
        ? null
        : (overrides.endedAt ?? "2026-11-01T00:00:03Z"),
    attempt: 1,
    parentRunId: null,
    predecessorRunPublicId: null,
    successorRunPublicId: null,
    failureCode: null,
    notes: null,
    retirementReason: null,
    ordersSeen: 0,
    imported: 0,
    updated: 0,
    skipped: 0,
    coordinatorModel: "synthetic/model",
    skillRevision: "purchase-repair@1",
    runtimeRevision: "pi-durable@1",
    agentModelMs: 1_000,
    restartInputs: null,
    source: { kind: "browser", vendorName: "Synthetic Store" },
    actor: { name: "Alex Morgan", ledgerParty: null },
    vendorAccount: null,
    affectedPurchases: [],
    reportedWork: [],
    controllingMembers: [],
    health: syntheticEndedRunHealth,
    controlHistory: [],
    operations: [],
    preparedOrders: [],
    targets: [],
    progress: [],
    latestProgress: null,
    availableCommands: [],
    ...overrides,
    dispatch: {
      eventId: "evt-repair",
      state: "started",
      error: null,
      coordinatorStartedAt: "2026-11-01T00:00:00Z",
      ...overrides.dispatch,
    },
  };
}

function makeRepairRecord(
  publicId: ReturnType<typeof runShortcode.parse>,
  status: string,
) {
  return entityReadFixture(entityFieldEnvelopeSchemas.run.detail, {
    id: publicId,
    status,
    purpose: "purchase_repair",
    availableCommands: [],
  });
}

function mountRepairWorkflow({
  run: runOverrides = {},
  browserState: rawBrowserState,
  client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
  wrap,
  onDecision,
}: {
  run?: Partial<RunDetail>;
  browserState: Partial<BrowserLiveState>;
  client?: QueryClient;
  wrap?: (node: ReactNode) => ReactNode;
  onDecision?: (url: string, init?: RequestInit) => Promise<Response>;
}) {
  const publicId = runShortcode.parse(
    runOverrides.publicId ?? testShortcode("run", `rep-${++runSeq}`),
  );
  let currentRun = makeRepairRunDetail(publicId, runOverrides);
  let currentState = normalizeBrowserState(rawBrowserState);
  let decisionHandler = onDecision;

  const encoder = new TextEncoder();
  const streamControllers: Array<ReadableStreamDefaultController<Uint8Array>> =
    [];

  const snapshotPayload = () =>
    JSON.stringify({
      status: currentRun.status === "running" ? "running" : "idle",
      messages: [],
      settlements: [],
      browserState: currentState,
    });

  const pushState = () => {
    const chunk = encoder.encode(`data: ${snapshotPayload()}\n\n`);
    for (const controller of streamControllers) {
      try {
        controller.enqueue(chunk);
      } catch {
        // SILENT: closed stream controller from a prior render is ignored.
      }
    }
  };

  const seedClient = () => {
    client.setQueryData(
      runOperations.work.queryOptions({ runId: publicId }).queryKey,
      currentRun,
    );
    client.setQueryData(
      entityDetailFor("run").queryOptions(publicId).queryKey,
      makeRepairRecord(publicId, currentRun.status),
    );
    client.setQueryData(["agent-history", publicId], {
      status: currentRun.status === "running" ? "running" : "idle",
      messages: [],
      settlements: [],
      browserState: currentState,
    });
  };
  seedClient();

  const restoreDispatch = overrideOperationDispatch(async (operation) => {
    if (operation === "run.work") return { ok: true, data: currentRun };
    if (operation === "entity.detail")
      return {
        ok: true,
        data: makeRepairRecord(publicId, currentRun.status),
      };
    if (operation === "run.aiUsage")
      return {
        ok: true,
        data: { calls: [], tokensByModel: [], totals: null, timeline: [] },
      };
    if (
      operation === "entityReport.get" ||
      operation === "entityReport.getMany"
    )
      return { ok: true, data: { title: "Report", blocks: [], reports: [] } };
    return { ok: true, data: {} };
  });

  const fetchMock = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes(`/runs/${publicId}/browser-decision`)) {
        if (decisionHandler) return decisionHandler(url, init);
        return Response.json({ accepted: true });
      }
      if (url.includes(`/runs/${publicId}/agent/stream`)) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamControllers.push(controller);
            controller.enqueue(
              encoder.encode(`data: ${snapshotPayload()}\n\n`),
            );
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response(snapshotPayload(), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  );
  vi.stubGlobal("fetch", fetchMock);

  const opening: "live" | "finished" =
    currentRun.status === "running" ? "live" : "finished";
  const place = sectionPlace({ opening });

  const renderTree = () => {
    const inner = (
      <RunWorkflow
        record={makeRepairRecord(publicId, currentRun.status)}
        place={place}
      />
    );
    return (
      <QueryClientProvider client={client}>
        {wrap ? wrap(inner) : inner}
      </QueryClientProvider>
    );
  };

  const result = render(renderTree());
  cleanups.push(() => {
    result.unmount();
    restoreDispatch();
  });

  return {
    ...result,
    publicId,
    client,
    setDecisionHandler: (
      handler: (url: string, init?: RequestInit) => Promise<Response>,
    ) => {
      decisionHandler = handler;
    },
    update: (
      nextRun: Partial<RunDetail>,
      nextState: Partial<BrowserLiveState>,
    ) => {
      currentRun = makeRepairRunDetail(publicId, {
        ...runOverrides,
        ...nextRun,
      });
      currentState = normalizeBrowserState(nextState);
      seedClient();
      pushState();
      result.rerender(renderTree());
    },
  };
}

it("distinguishes uncommitted suggestions from a clean investigation", () => {
  mountRepairWorkflow({
    run: {
      status: "completed",
      startedAt: "2026-11-01T00:00:00Z",
      endedAt: "2026-11-01T00:00:03Z",
    },
    browserState: fromPartial({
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
    }),
  });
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
    mountRepairWorkflow({
      run: {
        status: "completed",
        startedAt: "2026-11-01T00:00:00Z",
        endedAt: "2026-11-01T00:00:03Z",
      },
      browserState: fromPartial({
        stage: "completed",
        visitedPages: [],
        repairWrites: [{ kind: "itemize_purchase", itemCount: 2, undone }],
        latestProposal: {
          status: "findings_only",
          proposal: { summary: "Synthetic", findings: [], actions: [] },
        },
      }),
    });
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
    "Linked 1 item \u00B7 Warning",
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
    mountRepairWorkflow({
      run: fromPartial({
        status,
        dispatch: { error: error ?? null },
        startedAt: "2026-11-01T00:00:00Z",
        endedAt: "2026-11-01T00:00:03Z",
      }),
      browserState: fromPartial({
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
      }),
    });
    // A Run that stopped early does not look done.
    const badgeClass = screen.getByText(badge).className;
    expect(badgeClass.includes("destructive")).toBe(status === "failed");
    expect(badgeClass.includes("warning")).toBe(
      Boolean(error) && status !== "failed",
    );
    const listed = screen.getByRole("list", { name: "Saved and asked" });
    expect(listed.children).toHaveLength(writes.length + asked);
    expect(
      within(listed).queryAllByText(/^Added a store page to/u),
    ).toHaveLength(writes.filter((write) => "pageOnly" in write).length);
  },
);

it("still shows what an older Run proposed, with nothing to approve", async () => {
  mountRepairWorkflow({
    run: {
      status: "running",
      startedAt: "2026-01-02T00:00:00Z",
    },
    browserState: fromPartial({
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
        status: "findings_only",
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
    }),
  });
  expect(await screen.findByText("Suggestions only")).toBeTruthy();
  expect(screen.getByText("Fill missing order number")).toBeTruthy();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByRole("button", { name: /approve|reject/i })).toBeNull();
  expect(screen.getByText("https://store.example/orders/123")).toBeTruthy();
  expect(screen.getByText("product PRD-23456")).toBeTruthy();
  expect(screen.getByText("SKU: BLUE-42")).toBeTruthy();
  expect(
    screen.getByRole("link", { name: "store.example" }).getAttribute("href"),
  ).toBe("https://store.example/items/blue");
  expect(screen.getByText("Order #SYN-123456")).toBeTruthy();
  expect(screen.getByText("email EML-34567")).toBeTruthy();
  // Finding renders once directly in the Findings list with one clean page link.
  expect(
    screen.getByRole("link", { name: "Order detail" }).getAttribute("href"),
  ).toBe("https://store.example/orders/123");
  expect(screen.getByText("Order number SYN-123456").textContent).toBe(
    "Order number\nSYN-123456",
  );
  expect(screen.getByText("email EML-23456")).toBeTruthy();
  expect(
    screen.getByText(/prints the number beside the matching total/),
  ).toBeTruthy();
});

it("shows store order detail progress separately from saved orders and rerenders when only detail counts change", async () => {
  const makeState = (storeDetails?: { opened: number; total: number }) =>
    fromPartial<BrowserLiveState>({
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
    });

  const mounted = mountRepairWorkflow({
    run: { status: "running", startedAt: "2026-11-01T00:00:00Z" },
    browserState: makeState(),
  });

  const initialStats = await screen.findByText(/19\/42 saved orders loaded/);
  expect(initialStats.textContent).toBe(
    "19/42 saved orders loaded · 5/24 pages",
  );
  expect(screen.queryByText(/store order detail/i)).toBeNull();

  mounted.update({}, makeState({ opened: 0, total: 11 }));
  const zeroOpenedStats = await screen.findByText(
    /0\/11 store order details opened/,
  );
  expect(zeroOpenedStats.textContent).toBe(
    "19/42 saved orders loaded · 0/11 store order details opened · 5/24 pages",
  );
  expect(zeroOpenedStats.className).toContain("max-w-full");
  expect(zeroOpenedStats.className).not.toContain("shrink-0");
  expect(zeroOpenedStats.className).not.toContain("whitespace-nowrap");

  mounted.update({}, makeState({ opened: 4, total: 11 }));
  expect(
    (await screen.findByText(/4\/11 store order details opened/)).textContent,
  ).toBe(
    "19/42 saved orders loaded · 4/11 store order details opened · 5/24 pages",
  );
  expect(screen.queryByText(/0\/11 store order details opened/)).toBeNull();

  mounted.update({}, makeState({ opened: 1, total: 1 }));
  expect(
    (await screen.findByText(/1\/1 store order detail opened/)).textContent,
  ).toBe(
    "19/42 saved orders loaded · 1/1 store order detail opened · 5/24 pages",
  );
});

it("keeps the draft on refusal, skips without the URL and resets for a new request", async () => {
  const makeState = (interventionId: string | null) =>
    fromPartial<BrowserLiveState>({
      visitedPages: [],
      pendingIntervention: interventionId
        ? {
            kind: "missing_url",
            interventionId,
            taskId: "1",
            prompt: "Which page?",
          }
        : null,
    });
  const sent: unknown[] = [];
  const mounted = mountRepairWorkflow({
    run: { status: "running", startedAt: "2026-11-01T00:00:00Z" },
    browserState: makeState("first"),
    onDecision: async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({ error: "Outside selection" }, { status: 400 });
    },
  });

  const url = () =>
    screen.getByPlaceholderText("https://store.example.com/orders/...");
  const note = () => screen.getByPlaceholderText("Optional note…");
  await screen.findByRole("button", { name: "Continue" });
  fireEvent.change(url(), {
    target: { value: "https://shop.example.com/items" },
  });
  fireEvent.change(note(), { target: { value: "First page" } });
  mounted.update({}, makeState(null));
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull(),
  );
  mounted.update({}, makeState("first"));
  await screen.findByRole("button", { name: "Continue" });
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
    expect(screen.getByRole("button", { name: "Continue" })).not.toBeDisabled(),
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
  mounted.setDecisionHandler(() => accepted.promise);
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  fireEvent.change(note(), { target: { value: "Typed while sending" } });
  accepted.resolve(Response.json({ accepted: true }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Continue" })).not.toBeDisabled(),
  );
  expect(note()).toHaveValue("Typed while sending");
  const response = Promise.withResolvers<Response>();
  mounted.setDecisionHandler(() => response.promise);
  fireEvent.click(screen.getByRole("button", { name: "Skip wait" }));
  mounted.update({}, makeState("second"));
  await screen.findByRole("button", { name: "Continue" });
  expect(url()).toHaveValue("");
  expect(note()).toHaveValue("");
  fireEvent.change(note(), { target: { value: "Second page" } });
  response.resolve(Response.json({ accepted: true }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Continue" })).not.toBeDisabled(),
  );
  expect(note()).toHaveValue("Second page");
});

it("wakes connected Chrome once per pending page across consecutive reads", async () => {
  const makeState = (
    pageRef: string,
    stage:
      | "waiting_for_chrome"
      | "analyzing"
      | "awaiting_member" = "waiting_for_chrome",
    commandStatus: "pending" | "claimed" = "pending",
  ) =>
    fromPartial<BrowserLiveState>({
      stage,
      visitedPages: [],
      browserCommands: [
        {
          pageRef,
          status: commandStatus,
          host: "shop.example",
          kind: "read",
          source: "Pi",
          deviceLabel: null,
        },
      ],
    });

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
  const ref = (hex: string) => `page_${hex.repeat(32)}`;
  try {
    const mounted = mountRepairWorkflow({
      run: {
        publicId: runShortcode.parse("RUN-ABCDE"),
        status: "running",
        startedAt: "2026-11-01T00:00:00Z",
      },
      browserState: makeState(ref("1")),
    });
    expect(wakes).toBe(0);
    await waitFor(() => expect(wakes).toBe(1));
    mounted.update({ status: "running" }, makeState(ref("1")));
    mounted.update({ status: "running" }, makeState(ref("1")));
    expect(wakes).toBe(1);
    mounted.update({ status: "running" }, makeState(ref("2")));
    await waitFor(() => expect(wakes).toBe(2));
    mounted.update(
      { status: "running" },
      makeState(ref("2"), "waiting_for_chrome", "claimed"),
    );
    expect(wakes).toBe(2);
    mounted.update({ status: "running" }, makeState(ref("3"), "analyzing"));
    await waitFor(() => expect(wakes).toBe(3));
    mounted.update(
      { status: "running" },
      makeState(ref("4"), "awaiting_member"),
    );
    mounted.update({ status: "completed" }, makeState(ref("5")));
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
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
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
    try {
      mountRepairWorkflow({
        client,
        run: {
          publicId: runShortcode.parse(testShortcode("run", "bound-import")),
          status: "completed",
          startedAt: "2026-11-01T00:00:00Z",
          endedAt: "2026-11-01T00:00:02Z",
        },
        browserState: fromPartial({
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
        }),
      });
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
  mountRepairWorkflow({
    run: {
      status: "completed",
      startedAt: "2026-01-02T00:00:00Z",
      endedAt: "2026-01-02T00:00:30Z",
    },
    browserState: fromPartial({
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
    }),
  });
  const row = screen.getByRole("row", { name: /12\.75/ });
  expect(row.textContent).toContain("Unknown");
  expect(row.textContent).toContain("p1");
  expect(row.textContent).not.toContain("p2");
  expect(screen.getByText(/No explicit purchase link/)).toBeTruthy();
  expect(screen.queryByRole("checkbox")).toBeNull();
});

it("renders findings once with humanized severity labels and summarizes captured evidence for the folded section", () => {
  const appliedState = fromPartial<BrowserLiveState>({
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
  });
  expect(summarizeRepairEvidence(appliedState)).toBe("1 store page");

  const mounted = mountRepairWorkflow({
    run: {
      publicId: runShortcode.parse(testShortcode("run", "fold-evidence")),
      status: "completed",
      startedAt: "2026-11-01T00:00:00Z",
      endedAt: "2026-11-01T00:00:05Z",
    },
    browserState: appliedState,
    wrap: (node) => <Unfolded>{node}</Unfolded>,
  });

  expect(screen.getByText("Carrier matched invoice")).toBeTruthy();
  expect(screen.getByText("Note")).toBeTruthy();
  expect(screen.queryByText("info")).toBeNull();

  mounted.update(
    {
      status: "completed",
      startedAt: "2026-11-01T00:00:00Z",
      endedAt: "2026-11-01T00:00:05Z",
    },
    fromPartial({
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
    }),
  );

  expect(screen.getByText("Order total differs from receipt")).toBeTruthy();
  expect(screen.getByText("Check")).toBeTruthy();
  expect(screen.queryByText("warning")).toBeNull();
});

it("shows an error toast and resets undo state when the undo request rejects", async () => {
  const errorSpy = vi.spyOn(toast, "error").mockImplementation(() => "");
  mountRepairWorkflow({
    run: {
      publicId: runShortcode.parse(testShortcode("run", "undo-err")),
      status: "completed",
      startedAt: "2026-11-01T00:00:00Z",
      endedAt: "2026-11-01T00:00:05Z",
    },
    browserState: fromPartial<BrowserLiveState>({
      stage: "completed",
      latestProposal: {
        proposalId: "00000000-0000-4000-8000-000000000099",
        status: "applied",
        proposal: {
          summary: "Applied metadata update.",
          findings: [],
          actions: [
            {
              kind: "update_purchase_metadata",
              id: "act-1",
              purchaseShortcode: "PUR-23456",
              label: "Add URL",
              orderLocatorUrl: "https://shop.example/order/99",
              rationale: "Matched receipt.",
            },
          ],
        },
        applyResult: {
          appliedCount: 1,
          failedCount: 0,
          outcomes: [
            {
              actionId: "act-1",
              status: "applied",
              undo: { reversible: true },
              detail: "Saved",
            },
          ],
        },
      },
    }),
    onDecision: async () => {
      throw new Error("Synthetic network offline");
    },
    wrap: (node) => <Unfolded>{node}</Unfolded>,
  });

  const undoButton = screen.getByRole("button", { name: "Undo all (1)" });
  fireEvent.click(undoButton);

  await waitFor(() => {
    expect(errorSpy).toHaveBeenCalled();
  });
  expect(undoButton).not.toBeDisabled();
});
