import { agentConversationSchema } from "@cubby/schemas/agent-conversation";
import type { BrowserLiveState } from "@cubby/schemas/browser-repair";
import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { shortcode } from "@cubby/schemas/identifiers";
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

import type { RunDetail } from "~/domains/run/run.contract";
import { entityReadFixture } from "~/entity/fields/field-envelope.fixtures";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import { syntheticEndedRunHealth } from "~/server/testing/run-health.fixtures";
import { RecordWorkspace } from "~/ui/data-ink/table/record-workspace";
import { FloatingInspectorLayout } from "~/ui/surfaces/floating-inspector";

import { RunBrowserRepair } from "./purchase-import-run-detail";
import { RunConsoleSummary } from "./run-console";
import { RunTelemetryDeck } from "./run-telemetry-deck";

const RUN_ID = testShortcode("run", "repair-preview-run");
const PUR_ID = testShortcode("purchase", "repair-preview-pur");
const VACCT_ID = testShortcode("vendorAccount", "repair-preview-vacct");

const baseRun: RunDetail = {
  publicId: shortcode(RUN_ID),
  status: "completed",
  purpose: "purchase_repair",
  trigger: "manual",
  startedAt: "2026-11-01T00:00:00Z",
  endedAt: "2026-11-01T00:00:42Z",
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
        summary: "Found one gap on synthetic order SYN-4200.",
        findings: [
          {
            id: "finding-seal",
            severity: "gap",
            title: "Missing replacement seal line item",
            detail: "The synthetic store order lists a replacement seal.",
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

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;

afterEach(() => {
  cleanup();
  restore?.();
  harness?.dispose();
  window.location.hash = "";
  vi.restoreAllMocks();
});

it("keeps one repair editor on the page, turns summary and Telemetry into jumps, preserves drafts across tabs, resets on replacement question, and isolates inspector finding focus with no duplicate DOM ids", async () => {
  await page.viewport(1440, 900);
  harness = createBrowserTestHarness();
  const record = entityReadFixture(entityFieldEnvelopeSchemas.run.detail, {
    id: RUN_ID,
    status: "completed",
    purpose: "purchase_repair",
  });
  let currentInterventionId = "int-q1";

  restore = overrideOperationDispatch(async (operation) => {
    if (operation === "run.work") return { ok: true, data: baseRun };
    if (operation === "entity.detail") return { ok: true, data: record };
    if (operation === "entityMedia.displayImages")
      return { ok: true, data: {} };
    if (operation === "run.activity")
      return { ok: true, data: { entries: [], nextCursor: null } };
    if (operation === "run.aiUsage")
      return { ok: true, data: { calls: [], tokensByModel: [], totals: null } };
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

  // Validate fixture eagerly so any schema mismatch surfaces immediately.
  makeConversationPayload(currentInterventionId);

  const origFetch = window.fetch.bind(window);
  vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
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

  const openFullRecord = (sectionId?: string) => {
    window.location.hash = sectionId ?? "overview";
  };

  render(
    <FloatingInspectorLayout
      panelTitle="Inspected repair run"
      panel={
        <div data-testid="inspector-run-pane">
          <RunBrowserRepair record={record} />
        </div>
      }
      onClose={() => {}}
    >
      <div
        data-record-page=""
        data-testid="page-run-pane"
        className="pr-[30rem]"
      >
        <RecordWorkspace
          tabs
          facts={[]}
          title={<h1 className="heading-page">Synthetic Repair Run</h1>}
          figures={
            <RunConsoleSummary
              entity="run"
              record={record}
              operations={{} as never}
              onOpenFullRecord={openFullRecord}
            />
          }
          sections={[
            {
              id: "browser-repair",
              title: "Browser repair",
              content: <RunBrowserRepair record={record} />,
            },
            {
              id: "telemetry",
              title: "Telemetry",
              mountWhenVisible: true,
              content: (
                <RunTelemetryDeck
                  record={record}
                  onOpenSummary={() => openFullRecord("overview")}
                />
              ),
            },
          ]}
        />
      </div>
    </FloatingInspectorLayout>,
    { wrapper: harness.wrapper },
  );

  const pagePane = screen.getByTestId("page-run-pane");
  const inspectorPane = screen.getByTestId("inspector-run-pane");

  // Wait for both page repair editor and inspector repair editor to load.
  await waitFor(() => {
    expect(
      within(pagePane).getAllByPlaceholderText("Optional note…"),
    ).toHaveLength(1);
    expect(
      within(inspectorPane).getAllByPlaceholderText("Optional note…"),
    ).toHaveLength(1);
  });

  // Page summary shows a jump card, NOT a second full repair editor.
  expect(
    within(pagePane).getByRole("button", { name: "Answer in repair section" }),
  ).toBeVisible();
  assertNoDuplicateDomIds();

  // Type an unsent reply in the stable page repair section.
  const pageNoteInput = within(pagePane).getByPlaceholderText("Optional note…");
  await userEvent.type(pageNoteInput, "Include the synthetic seal");
  expect(pageNoteInput).toHaveValue("Include the synthetic seal");

  const tabBar = pagePane.querySelector<HTMLElement>("[data-dossier-tabs]")!;

  // Switch Overview -> Telemetry -> Outcomes tab: Telemetry shows a jump card, no duplicate IDs.
  await userEvent.click(
    within(tabBar).getByRole("button", { name: "Telemetry" }),
  );
  await waitFor(() =>
    expect(within(pagePane).getByTestId("telemetry-inspector")).toBeVisible(),
  );
  await userEvent.click(
    within(within(pagePane).getByTestId("telemetry-inspector")).getByRole(
      "button",
      { name: "Outcomes" },
    ),
  );
  await waitFor(() =>
    expect(
      within(within(pagePane).getByTestId("telemetry-inspector")).getByRole(
        "button",
        { name: "Answer in repair section" },
      ),
    ).toBeVisible(),
  );
  assertNoDuplicateDomIds();

  // Switch Telemetry -> All sections -> Overview: typed reply survives untouched.
  await userEvent.click(
    within(tabBar).getByRole("button", { name: "All sections" }),
  );
  await waitFor(() => expect(pageNoteInput).toBeVisible());
  expect(pageNoteInput).toHaveValue("Include the synthetic seal");
  assertNoDuplicateDomIds();

  await userEvent.click(
    within(tabBar).getByRole("button", { name: "Overview" }),
  );
  await waitFor(() => expect(pageNoteInput).toBeVisible());
  expect(pageNoteInput).toHaveValue("Include the synthetic seal");

  // "View finding" on the page focuses the page's finding row.
  await userEvent.click(
    within(pagePane).getByRole("button", { name: "View finding" }),
  );
  await waitFor(() => {
    const pageFinding = pagePane.querySelector("#repair-finding-finding-seal");
    expect(pageFinding).not.toBeNull();
    expect(document.activeElement).toBe(pageFinding);
  });

  // "View finding" inside the inspector focuses the inspector's OWN finding row.
  await userEvent.click(
    within(inspectorPane).getByRole("button", { name: "View finding" }),
  );
  await waitFor(() => {
    const inspectorFinding = inspectorPane.querySelector(
      '[id$="repair-finding-finding-seal"]',
    );
    expect(inspectorFinding).not.toBeNull();
    expect(inspectorFinding?.id).not.toBe("repair-finding-finding-seal");
    expect(document.activeElement).toBe(inspectorFinding);
  });
  assertNoDuplicateDomIds();

  // Replacement question arrives: unsent reply MUST NOT carry over.
  const repairSection = pagePane.querySelector<HTMLElement>("#browser-repair")!;
  currentInterventionId = "int-q2";
  await harness.queryClient.refetchQueries({ queryKey: ["agent-history"] });
  await waitFor(() =>
    expect(
      within(repairSection).getByText(/Synthetic question int-q2/),
    ).toBeVisible(),
  );
  expect(
    within(repairSection).getByPlaceholderText("Optional note…"),
  ).toHaveValue("");
});
