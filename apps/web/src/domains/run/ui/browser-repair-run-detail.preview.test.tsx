import { agentConversationSchema } from "@cubby/schemas/agent-conversation";
import type {
  BrowserLiveState,
  RunRepairWrite,
} from "@cubby/schemas/browser-repair";
import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { runShortcode } from "@cubby/schemas/identifiers";
import { testShortcode } from "@cubby/schemas/testing";
import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import type { RunDetail } from "~/domains/run/run.contract";
import { testDetailPresentation } from "~/entity/entity-detail/page/detail-presentation.fixtures";
import { RecordPageBody } from "~/entity/entity-detail/page/record-page-body";
import { sectionPlace } from "~/entity/entity-detail/section-place.fixtures";
import { entityPreviewQueryOptions } from "~/entity/entity-query";
import { entityReadFixture } from "~/entity/fields/field-envelope.fixtures";
import { ensureAllEntityWebPlugins } from "~/entity/plugin-registry";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { syntheticEndedRunHealth } from "~/lib/test/run-health.fixtures";
import { FloatingInspectorLayout } from "~/ui/surfaces/floating-inspector";

import { RunWorkflow } from "./run-workflow";

installFeatures();
await ensureAllEntityWebPlugins();

const RUN_ID = testShortcode("run", "repair-preview-run");
const PUR_ID = testShortcode("purchase", "repair-preview-pur");
const VACCT_ID = testShortcode("vendorAccount", "repair-preview-vacct");

const baseRun: RunDetail = {
  publicId: runShortcode.parse(RUN_ID),
  status: "running",
  purpose: "purchase_repair",
  trigger: "manual",
  startedAt: "2026-11-01T00:00:00Z",
  endedAt: null,
  ordersSeen: 1,
  imported: 0,
  updated: 1,
  skipped: 0,
  failureCode: null,
  notes: null,
  retirementReason: null,
  parentRunId: null,
  cause: null,
  attempt: 1,
  predecessorRunPublicId: null,
  successorRunPublicId: null,
  restartInputs: null,
  coordinatorModel: "synthetic-model",
  skillRevision: "purchase-repair@test",
  runtimeRevision: "pi-durable@test",
  agentModelMs: 2400,
  source: { kind: "browser", vendorName: "Synthetic Hardware" },
  actor: { name: "Alex Rivera", ledgerParty: null },
  vendorAccount: { id: "va-preview", label: "Synthetic Hardware" },
  affectedPurchases: [
    {
      shortcode: PUR_ID,
      displayName: "Synthetic Hardware Order",
      orderId: "SYN-4200",
    },
  ],
  reportedWork: [],
  controllingMembers: [],
  health: syntheticEndedRunHealth,
  controlHistory: [],
  operations: [],
  preparedOrders: [],
  targets: [],
  dispatch: {
    eventId: "evt-preview-1",
    state: "started",
    error: null,
    coordinatorStartedAt: "2026-11-01T00:00:02Z",
  },
  progress: [],
  latestProgress: null,
};

function makeBrowserState(interventionId: string): BrowserLiveState {
  return {
    stage: "awaiting_member",
    stageLabel: "Waiting for member clarification",
    purchaseShortcode: PUR_ID,
    vendorAccountShortcode: VACCT_ID,
    observationsUsed: 1,
    maxObservations: 10,
    inspectedOrders: [
      {
        shortcode: PUR_ID,
        orderId: "SYN-4200",
        locatorDetailUrl: null,
        orderUrl: "https://shop.example.test/orders/SYN-4200",
        statedTotal: 42,
        settlementStatus: "mismatch",
      },
    ],
    visitedPages: [
      {
        pageRef: "p1",
        url: "https://shop.example.test/orders/SYN-4200",
        title: "Synthetic Order SYN-4200",
        kind: "order",
        inspectedDetail: true,
      },
    ],
    pendingIntervention: {
      taskId: "task-preview-1",
      interventionId,
      kind: "clarification",
      prompt: `Synthetic question ${interventionId}: confirm replacement seal?`,
    },
    latestProposal: {
      proposalId: "00000000-0000-4000-8000-000000000001",
      taskId: "task-preview-1",
      status: "findings_only",
      proposal: {
        summary: "Found one gap on **synthetic order SYN-4200**.",
        findings: [
          {
            id: "finding-seal",
            severity: "gap",
            title: "Missing replacement seal line item",
            detail: "The synthetic store order lists a **replacement seal**.",
            sourceUrl: "https://shop.example.test/orders/SYN-4200",
          },
        ],
        actions: [],
      },
    },
  };
}

function assertNoDuplicateDomIds() {
  const seen = new Map<string, number>();
  for (const el of document.querySelectorAll("[id]")) {
    if (!el.id) continue;
    seen.set(el.id, (seen.get(el.id) ?? 0) + 1);
  }
  const duplicates = [...seen.entries()].filter(([, count]) => count > 1);
  expect(duplicates).toEqual([]);
}

let harness: ReturnType<typeof createEditorBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;

afterEach(() => {
  cleanup();
  restore?.();
  harness?.dispose();
  window.location.hash = "";
  vi.restoreAllMocks();
});

const fact = {
  kind: "save_product_fact",
  field: "model",
  value: "Trail-240",
  productShortcode: testShortcode("product", "research-preview-product"),
  receiptRef: `repair_${"a".repeat(32)}`,
  sourceUrl:
    "https://maker.example.test/orders/private-synthetic-path?q=hidden",
  observedAt: "2026-11-01T00:00:00Z",
  evidenceHash: "a".repeat(64),
  undone: false,
} satisfies RunRepairWrite;

it.each(["purchase_repair", "product_enrichment"] as const)(
  "confirms and refreshes an individual Product research undo in %s",
  async (purpose) => {
    await page.viewport(1120, 780);
    harness = createEditorBrowserTestHarness();
    const companion = {
      ...fact,
      field: "size",
      value: "2 L",
      receiptRef: `repair_${"b".repeat(32)}`,
    } satisfies RunRepairWrite;
    const read = {
      ...baseRun,
      purpose,
      trigger: "scheduled",
      status: "completed",
      endedAt: "2026-11-01T00:00:42Z",
    } as const;
    const record = entityReadFixture(entityFieldEnvelopeSchemas.run.detail, {
      id: RUN_ID,
      status: "completed",
      purpose,
    });
    const product = entityReadFixture(
      entityFieldEnvelopeSchemas.product.detail,
      {
        id: fact.productShortcode,
        name: "Synthetic Kettle",
      },
    );
    harness.queryClient.setQueryData(
      entityPreviewQueryOptions("product", fact.productShortcode).queryKey,
      product,
    );
    const repair = {
      visitedPages: [],
      observationsUsed: 0,
      maxObservations: 10,
      pendingIntervention: null,
      latestProposal: null,
      repairWrites: [fact, companion],
    };
    const requests: unknown[] = [];
    let refreshes = 0;
    const response = Promise.withResolvers<void>();
    let undone = false;
    restore = overrideOperationDispatch(async (operation, input) => {
      if (operation === "run.work") return { ok: true, data: read };
      if (operation === "run.workSnapshot") {
        refreshes += 1;
        return {
          ok: true,
          data: {
            ...read,
            runId: RUN_ID,
            targetsTotal: 1,
            targetsCompleted: 1,
            workProgress: {
              current: {
                phase: "research",
                label: "Checked Product",
                unit: "Product",
                processed: 1,
                total: 1,
                failures: 0,
                sampledAt: read.endedAt,
                ratePerSecond: null,
                finished: true,
                state: "completed",
                etaSeconds: null,
                resumesAt: null,
                estimateState: null,
              },
              completed: [],
            },
            waitingOn: null,
            stepFailures: [],
            mailReclassification: null,
            mailDiscovery: null,
            repairWrites: [{ ...fact, undone }, companion],
          },
        };
      }
      if (operation === "run.undoRepairWrite") {
        requests.push(input);
        if (requests.length === 1) {
          await response.promise;
          return {
            ok: false,
            error: {
              message:
                "This Product fact or its dependencies changed after it was saved.",
              code: "CONFLICT",
              reason: "CONSTRAINT_VIOLATION",
            },
          };
        }
        undone = true;
        return {
          ok: true,
          data: {
            productShortcode: fact.productShortcode,
            receiptRef: fact.receiptRef,
            replayed: false,
          },
        };
      }
      if (operation === "entity.detail")
        return {
          ok: true,
          data:
            (input as { entity: string }).entity === "product" ? product : null,
        };
      if (operation === "entityReport.getMany") {
        const { slots } = input as { slots: string[] };
        return {
          ok: true,
          data: {
            reports: slots.map((slot) => ({ slot, report: { blocks: [] } })),
          },
        };
      }
      return { ok: true, data: {} };
    });
    const fetch = window.fetch.bind(window);
    vi.spyOn(window, "fetch").mockImplementation((...args) => {
      if (String(args[0]).includes(`/runs/${RUN_ID}/agent`))
        return Promise.resolve(
          Response.json({
            runId: RUN_ID,
            status: "idle",
            generating: false,
            messages: [],
            settlements: [],
            browserState: repair,
          }),
        );
      return fetch(...args);
    });
    render(
      <main className="mx-auto max-w-3xl p-6">
        <RunWorkflow record={record} place={sectionPlace()} />
      </main>,
      { wrapper: harness.wrapper },
    );
    const changes = within(
      await screen.findByRole("region", { name: "Product research" }),
    );
    expect(changes.getByText(/Model “Trail-240”/)).toBeVisible();
    expect(changes.getByText(/Size “2 L”/)).toBeVisible();
    expect(changes.getAllByText("Source: maker.example.test")).toHaveLength(2);
    const links = await changes.findAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      expect.stringContaining(fact.productShortcode),
      expect.stringContaining(fact.productShortcode),
    ]);
    expect(
      screen.getByRole("list", { name: "Saved Product facts" }).innerHTML,
    ).not.toContain("private-synthetic-path");
    const capture = import.meta.env.VITE_RUN_FACT_CAPTURE as string | undefined;
    if (capture) await page.screenshot({ path: `${capture}-${purpose}.png` });

    await userEvent.click(changes.getByRole("button", { name: "Undo model" }));
    let dialog = within(
      await screen.findByRole("alertdialog", { name: "Undo model?" }),
    );
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(requests).toEqual([]);

    await userEvent.click(changes.getByRole("button", { name: "Undo model" }));
    dialog = within(
      await screen.findByRole("alertdialog", { name: "Undo model?" }),
    );
    await userEvent.click(dialog.getByRole("button", { name: "Undo model" }));
    expect(dialog.getByRole("button", { name: "Undoing…" })).toBeDisabled();
    response.resolve();
    expect(await changes.findByRole("alert")).toHaveTextContent(
      "dependencies changed",
    );
    expect(changes.queryByText("Undone")).toBeNull();

    await userEvent.click(changes.getByRole("button", { name: "Undo model" }));
    dialog = within(
      await screen.findByRole("alertdialog", { name: "Undo model?" }),
    );
    await userEvent.click(dialog.getByRole("button", { name: "Undo model" }));
    expect(await changes.findByText("Undone")).toBeVisible();
    expect(changes.queryByRole("button", { name: "Undo model" })).toBeNull();
    expect(changes.getByRole("button", { name: "Undo size" })).toBeEnabled();
    expect(requests).toEqual(
      Array.from({ length: 2 }, () => ({
        productShortcode: fact.productShortcode,
        receiptRef: fact.receiptRef,
      })),
    );
    expect(refreshes).toBeGreaterThanOrEqual(2);
  },
);

it("keeps one repair workflow on the page, preserves drafts across tabs and run completion, resets on replacement question, and has no duplicate DOM ids with inspector open", async () => {
  await page.viewport(1440, 900);
  harness = createEditorBrowserTestHarness();
  let runStatus: "running" | "completed" = "running";
  const record = entityReadFixture(entityFieldEnvelopeSchemas.run.detail, {
    id: RUN_ID,
    status: "running",
    purpose: "purchase_repair",
  });
  let currentInterventionId = "int-q1";

  restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "run.work")
      return {
        ok: true,
        data: {
          ...baseRun,
          status: runStatus,
          endedAt: runStatus === "completed" ? "2026-11-01T00:00:42Z" : null,
        },
      };
    if (operation === "entity.detail")
      return { ok: true, data: { ...record, status: runStatus } };
    if (operation === "entityMedia.displayImages")
      return { ok: true, data: {} };
    if (operation === "workQueue.forRecord")
      return { ok: true, data: { items: [] } };
    if (operation === "entity.list")
      return {
        ok: true,
        data: { items: [], totalCount: 0, nextCursor: null },
      };
    if (operation === "run.aiUsage")
      return {
        ok: true,
        data: {
          runId: RUN_ID,
          count: 0,
          calls: [],
          tokensByModel: [],
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 0,
          chargedCost: 0,
          chargedUnpricedCount: 0,
          chargedComplete: true,
        },
      };
    if (operation === "run.logs")
      return { ok: true, data: { entries: [], truncated: false } };
    if (operation === "entityReport.getMany") {
      const slots = (input as { slots: string[] }).slots;
      return {
        ok: true,
        data: {
          reports: slots.map((slot) => ({
            slot,
            report: { title: slot, blocks: [] },
          })),
        },
      };
    }
    if (operation === "entity.graph")
      return {
        ok: true,
        data: { nodes: [], edges: [], branches: [], truncated: false },
      };
    if (operation === "entity.connectedRecordsPreview")
      return { ok: true, data: { views: [] } };
    return { ok: true, data: {} };
  });

  const makeConversationPayload = (interventionId: string) =>
    agentConversationSchema.parse({
      runId: RUN_ID,
      status: "idle",
      generating: false,
      messages: [
        {
          id: "msg-syn-1",
          role: "assistant",
          purpose: "coordinator",
          display: "12:00",
          createdAt: "2026-11-01T00:00:10Z",
          parts: [{ type: "text", text: "Checked synthetic order." }],
        },
      ],
      settlements: [],
      browserState: makeBrowserState(interventionId),
    });

  const sse: {
    push: ((interventionId: string) => void) | null;
    close: (() => void) | null;
  } = { push: null, close: null };

  const origFetch = window.fetch.bind(window);
  vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes(`/runs/${RUN_ID}/agent/stream`)) {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (interventionId: string) => {
            const payload = JSON.stringify(
              makeConversationPayload(interventionId),
            );
            controller.enqueue(encoder.encode(`data: ${payload}\n\n`));
          };
          sse.push = send;
          sse.close = () => {
            try {
              controller.close();
            } catch {
              // already closed
            }
          };
          send(currentInterventionId);
          init?.signal?.addEventListener("abort", () => {
            try {
              controller.close();
            } catch {
              // already closed
            }
          });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (url.includes(`/runs/${RUN_ID}/agent`)) {
      return new Response(
        JSON.stringify(makeConversationPayload(currentInterventionId)),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    }
    return origFetch(input, init);
  });

  const { queryClient } = harness;
  const present = (target: typeof record, surface: "page" | "inspector") => ({
    ...target,
    presentation: testDetailPresentation(queryClient, "run", target, surface),
  });
  const { rerender } = render(
    <FloatingInspectorLayout
      title="Inspected repair run"
      panel={
        <div data-testid="inspector-run-pane">
          <RecordPageBody
            entity="run"
            record={present(record, "inspector")}
            onEdit={null}
            surface="inspector"
          />
        </div>
      }
      onClose={() => {}}
    >
      <div
        data-record-page=""
        data-testid="page-run-pane"
        className="pr-[30rem]"
      >
        <RecordPageBody
          entity="run"
          record={present(record, "page")}
          onEdit={null}
          surface="page"
        />
      </div>
    </FloatingInspectorLayout>,
    { wrapper: harness.wrapper },
  );

  const pagePane = screen.getByTestId("page-run-pane");
  const inspectorPane = screen.getByTestId("inspector-run-pane");

  await waitFor(
    () => {
      expect(
        within(pagePane).getAllByPlaceholderText("Optional note…"),
      ).toHaveLength(1);
      expect(
        within(inspectorPane).getAllByPlaceholderText("Optional note…"),
      ).toHaveLength(1);
    },
    { timeout: 5000 },
  );

  // One finding row (no duplicate jump list), humanized "Missing" label, rendered markdown.
  expect(
    within(pagePane).getAllByText("Missing replacement seal line item"),
  ).toHaveLength(1);
  expect(within(pagePane).getByText("Missing")).toBeVisible();
  expect(within(pagePane).queryByText("gap")).toBeNull();
  expect(pagePane.textContent).not.toContain("**");
  assertNoDuplicateDomIds();

  // "View finding" on the page focuses the page's finding row; inspector focuses its own.
  await userEvent.click(
    within(pagePane).getByRole("button", { name: "View finding" }),
  );
  await waitFor(() => {
    const pageFinding = pagePane.querySelector(
      '[id$="repair-finding-finding-seal"]',
    );
    expect(pageFinding).not.toBeNull();
    expect(document.activeElement).toBe(pageFinding);
  });
  await userEvent.click(
    within(inspectorPane).getByRole("button", { name: "View finding" }),
  );
  await waitFor(() => {
    const inspectorFinding = inspectorPane.querySelector(
      '[id$="repair-finding-finding-seal"]',
    );
    expect(inspectorFinding).not.toBeNull();
    expect(document.activeElement).toBe(inspectorFinding);
  });

  // Type an unsent reply in the page's workflow section.
  const pageNoteInput = within(pagePane).getByPlaceholderText("Optional note…");
  await userEvent.type(pageNoteInput, "Include the synthetic seal");
  expect(pageNoteInput).toHaveValue("Include the synthetic seal");

  const tabBar = pagePane.querySelector<HTMLElement>("[data-record-tabs]")!;

  // Switch Overview -> Telemetry -> More -> All sections -> Overview: draft survives untouched.
  await userEvent.click(within(tabBar).getByRole("tab", { name: "Telemetry" }));
  await waitFor(
    () =>
      expect(within(pagePane).getByTestId("telemetry-inspector")).toBeVisible(),
    { timeout: 5000 },
  );
  assertNoDuplicateDomIds();

  await userEvent.click(within(pagePane).getByRole("button", { name: "More" }));
  await userEvent.click(
    await screen.findByRole("menuitem", { name: "All sections" }),
  );
  await waitFor(() => expect(pageNoteInput).toBeVisible());
  expect(pageNoteInput).toHaveValue("Include the synthetic seal");
  assertNoDuplicateDomIds();

  await userEvent.click(within(tabBar).getByRole("tab", { name: "Overview" }));
  await waitFor(() => expect(pageNoteInput).toBeVisible());
  expect(pageNoteInput).toHaveValue("Include the synthetic seal");

  // Replacement question arrives while running: unsent reply MUST NOT carry over.
  const workflowNodeBeforeFinish = within(pagePane).getByTestId("run-workflow");
  currentInterventionId = "int-q2";
  sse.push?.("int-q2");
  await waitFor(() =>
    expect(
      within(pagePane).getByText(/Synthetic question int-q2/),
    ).toBeVisible(),
  );
  expect(within(pagePane).getByPlaceholderText("Optional note…")).toHaveValue(
    "",
  );

  // Run finishes while open: workflow stays mounted (same DOM node) and stale
  // approval/intervention stops showing.
  runStatus = "completed";
  sse.close?.();
  const completedRecord = { ...record, status: "completed" as const };
  rerender(
    <FloatingInspectorLayout
      title="Inspected repair run"
      panel={
        <div data-testid="inspector-run-pane">
          <RecordPageBody
            entity="run"
            record={present(completedRecord, "inspector")}
            onEdit={null}
            surface="inspector"
          />
        </div>
      }
      onClose={() => {}}
    >
      <div
        data-record-page=""
        data-testid="page-run-pane"
        className="pr-[30rem]"
      >
        <RecordPageBody
          entity="run"
          record={present(completedRecord, "page")}
          onEdit={null}
          surface="page"
        />
      </div>
    </FloatingInspectorLayout>,
  );
  await harness.queryClient.refetchQueries();
  await waitFor(() =>
    expect(
      within(pagePane).queryByPlaceholderText("Optional note…"),
    ).toBeNull(),
  );
  expect(within(pagePane).getByTestId("run-workflow")).toBe(
    workflowNodeBeforeFinish,
  );
  assertNoDuplicateDomIds();
});
