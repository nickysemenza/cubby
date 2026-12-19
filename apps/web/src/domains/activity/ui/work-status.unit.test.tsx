import type { BackgroundWork } from "@cubby/schemas/background-work";
import type { WorkStatus } from "@cubby/schemas/work-status";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { WorkTabStatus } from "~/entity/navigation/work-nav-status";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import * as clipboard from "~/lib/clipboard";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { WorkPage } from "./work-page";

const now = "2026-11-30T17:00:00.000Z";
const health: WorkStatus = {
  readAt: now,
  lastFinishedAt: null,
  behind: false,
  needsYouCount: 3,
  alertCount: 1,
  stuckGroups: [],
  stuckCount: 2,
  sources: { runsAvailable: true, providersAvailable: true },
};
const background: BackgroundWork = {
  observedAt: now,
  groups: [],
  items: [],
  count: 0,
  nextCursor: null,
  nextRelevantAt: null,
  sources: { runsAvailable: true, passesAvailable: true, runsTruncated: false },
};

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  harness?.dispose();
});

function renderWork({
  status = health,
  work = background,
  providerAvailable = true,
  questions,
  onOperation,
}: {
  status?: WorkStatus | Error;
  work?: BackgroundWork | Error;
  providerAvailable?: boolean;
  questions?: (input: OperationWireValue) => OperationWireValue;
  onOperation?: (
    operation: string,
    input: OperationWireValue,
  ) => OperationWireValue | undefined;
}) {
  let extractionError = false;
  const operations: string[] = [];
  harness = createBrowserTestHarness();
  restore = overrideOperationDispatch(async (operation, input) => {
    operations.push(operation);
    const custom = onOperation?.(operation, input);
    if (custom !== undefined) return { ok: true, data: custom };
    if (operation === "machinery.needsYou" && questions)
      return { ok: true, data: questions(input) };
    const results: Record<string, OperationWireValue | Error> = {
      "workQueue.status": status,
      "workQueue.causes": {
        coverage: {},
        causes: [
          {
            key: "shipment-order-gap///evidence_wait",
            source: "shipment-order-gap",
            reconciler: null,
            gapKind: null,
            workClass: "evidence_wait",
            types: [],
            actions: [],
            count: 2,
            label: "Recent shipments missing a purchase",
          },
        ],
        items: ["SHIP-AAA2", "SHIP-AAA3"].map((id, index) => ({
          key: "shipment-order-gap:SHIP-AAA2:" + id,
          id,
          entity: "shipment",
          name: "Parcel " + (index + 1),
          reason: "Check the receipt.",
          family: "research",
          executor: "external",
          reasonKeys: ["shipment-order-gap"],
          owners: [],
          shared: true,
          gaps: [],
          dataQuality: null,
          amount: null,
          date: null,
          link: { kind: "record" },
          actions: [],
          displayImages: [],
        })),
        nextCursor: null,
      },
      "machinery.backgroundWork": work,
      "work.retailerShortlist": extractionError
        ? new Error("Extraction read timed out")
        : {
            retailers: [],
            totalRetailers: 0,
            totalSessions: 0,
            totalOpenPurchases: 0,
            totalOpenAmount: 0,
          },
      "workQueue.diagnostics": {
        observedAt: now,
        groups: [],
        failures: [],
        lastFinishedAt: null,
        sources: {
          runsAvailable: true,
          providersAvailable: providerAvailable,
          unavailableIntegrityChecks: [],
        },
        writeGate: {
          observedAt: now,
          waiting: 0,
          longestCurrentWaitMs: null,
          holderTransactionAgeMs: null,
          retainedRefusalCount: 0,
          refusalCount: null,
        },
      },
    };
    const result = results[operation];
    if (result instanceof Error) throw result;
    return { ok: true, data: result };
  });
  render(
    <WorkPage
      fromRetiredJobs={false}
      tab={questions ? "decide" : "engineering"}
      setTab={() => {}}
      onStarted={() => {}}
    />,
    { wrapper: harness.wrapper },
  );
  return {
    operations,
    failExtraction: () => {
      extractionError = true;
    },
  };
}

describe("Work health", () => {
  it("counts Priority alerts on the Work tab without counting optional questions", async () => {
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async () => ({
      ok: true,
      data: health,
    }));
    render(<WorkTabStatus />, { wrapper: harness.wrapper });
    expect(await screen.findByText(/1 priority alert/)).toBeInTheDocument();
    expect(screen.queryByText("3")).toBeNull();
  });
  it("keeps background counts visible when the stuck count fails", async () => {
    const { operations } = renderWork({
      status: new Error("Stuck count timed out"),
    });
    expect(await screen.findByText("Stuck count unavailable")).toBeVisible();
    expect(screen.getByText("0 running")).toBeVisible();
    expect(screen.getByText("0 queued or waiting")).toBeVisible();
    expect(await screen.findByText("Nothing is stuck.")).toBeVisible();
    expect(operations).not.toContain("machinery.needsYou");
  });

  it("keeps a known stuck count and reports partial Stuck diagnostics", async () => {
    renderWork({
      work: new Error("Background work unavailable"),
      providerAvailable: false,
    });
    expect(
      await screen.findByText("Running and queued counts unavailable"),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "2 stuck across Runs and providers" }),
    ).toBeVisible();
    expect(
      await screen.findByText("Unavailable checks · provider gates"),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Retry stuck work" }),
    ).toBeVisible();
    expect(screen.queryByText("Nothing is stuck.")).toBeNull();
  });

  it("retains Extraction review observations when its own refresh fails", async () => {
    const { failExtraction } = renderWork({});
    const panel = within(
      await screen.findByRole("region", { name: "Extraction review" }),
    );
    expect(
      panel.getByText("No order captures need extraction review."),
    ).toBeVisible();
    failExtraction();
    fireEvent.click(panel.getByRole("button", { name: "Refresh" }));
    expect(await panel.findByText("Extraction read timed out")).toBeVisible();
    expect(panel.getByText(/^Observed/u)).toBeVisible();
    expect(
      panel.getByText("No order captures need extraction review."),
    ).toBeVisible();
    expect(await screen.findByText("Nothing is stuck.")).toBeVisible();
  });
});

describe("Work inbox", () => {
  it("shows priority and group 51 together without answering the first page", async () => {
    const offsets: number[] = [];
    const items = Array.from({ length: 51 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      kind: "duplicate_or_conflict",
      createdAt: now,
      clusterKey: `synthetic-${index}`,
      clusterCount: 1,
      prompt: `Question ${index + 1}?`,
      urgency: index === 0 ? "alert" : "missing_fact",
      primaryRef: { entity: "financialTransaction", id: "FTX-AAA2" },
      secondaryRef: {
        entity: "financialTransaction",
        id: "FTX-AAA3",
        fact: "Compared amount",
      },
      actions: [
        {
          id: "distinct",
          kind: "keep_distinct",
          standing: false,
          label: "Keep separate",
        },
      ],
    }));
    const { operations } = renderWork({
      questions: (input) => {
        const { offset, limit, urgency } = input as {
          offset: number;
          limit: number;
          urgency?: string;
        };
        const filtered = urgency
          ? items.filter((item) => item.urgency === urgency)
          : items;
        offsets.push(offset);
        return {
          items: filtered.slice(offset, offset + limit),
          groups: [],
          clusterCount: filtered.length,
          totalCount: filtered.length,
          alertCount: 1,
          missingFactCount: 50,
        };
      },
    });
    const queue = within(
      await screen.findByRole("list", { name: "Needs you queue" }),
    );
    expect(await queue.findByText("Question 51?")).toBeVisible();
    expect(queue.getByText("Priority")).toBeVisible();
    const recent = await queue.findByRole("region", {
      name: "Recent shipments",
    });
    expect(
      queue.getByText("Priority").compareDocumentPosition(recent) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      recent.compareDocumentPosition(queue.getByText("Optional questions")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    fireEvent.click(within(recent).getByText("1 more with this order number"));
    expect(within(recent).getAllByText("Ask Pi")).toHaveLength(2);
    expect(queue.getByText("Optional questions")).toBeVisible();
    expect(offsets).toEqual([0, 50]);
    fireEvent.click(queue.getByText("Question 51?"));
    expect(screen.getByRole("heading", { name: "Question 51?" })).toBeVisible();
    expect(screen.getByText("Compared amount")).toBeVisible();
    const copy = vi
      .spyOn(clipboard, "copyTextWithToast")
      .mockResolvedValue(true);
    try {
      fireEvent.click(screen.getByText("Copy for MCP"));
      const text = copy.mock.calls[0]?.[0];
      expect(text).toContain("/work?question=" + items[50]!.id);
      expect(text).toContain(JSON.stringify({ questionId: items[50]!.id }));
      expect(text).not.toMatch(/FTX-|Compared amount|Question 51/);
    } finally {
      copy.mockRestore();
    }
    fireEvent.click(screen.getByText("Alerts"));
    expect(await screen.findByText("1 question in 1 group")).toBeVisible();
    expect(screen.queryByText("Question 51?")).toBeNull();
    expect(offsets).toEqual([0, 50, 0]);
    expect(operations).not.toContain("machinery.decide");
  });

  it("ignores repeated A keydown events so holding A does not approve two successive nutrition repair cards", async () => {
    const q1 = "11111111-1111-4111-8111-111111111111";
    const q2 = "22222222-2222-4222-8222-222222222222";
    const items = [
      {
        id: q1,
        kind: "triage_decision",
        createdAt: now,
        clusterKey: "nutrition-repair:ING-AAA2",
        clusterCount: 1,
        prompt: "Review package details for dried sage",
        urgency: "missing_fact",
        primaryRef: { entity: "ingredient", id: "ING-AAA2" },
        secondaryRef: null,
        actions: [
          {
            id: "dismiss",
            kind: "dismiss",
            standing: false,
            label: "Dismiss proposal",
          },
        ],
      },
      {
        id: q2,
        kind: "triage_decision",
        createdAt: now,
        clusterKey: "nutrition-repair:ING-AAA3",
        clusterCount: 1,
        prompt: "Review package details for dried thyme",
        urgency: "missing_fact",
        primaryRef: { entity: "ingredient", id: "ING-AAA3" },
        secondaryRef: null,
        actions: [
          {
            id: "dismiss",
            kind: "dismiss",
            standing: false,
            label: "Dismiss proposal",
          },
        ],
      },
    ];
    const approvedIds: string[] = [];
    renderWork({
      questions: () => ({
        items,
        groups: [],
        clusterCount: items.length,
        totalCount: items.length,
        alertCount: 0,
        missingFactCount: items.length,
      }),
      onOperation: (operation, input) => {
        if (operation === "product.nutritionRepairPreview") {
          const req = input as { questionId: string };
          const isFirst = req.questionId === q1;
          return {
            revision: (isFirst ? "a" : "b").repeat(64),
            coverage: {
              before: { weights: 0, calories: 0, servings: 0, total: 1 },
              after: { weights: 1, calories: 0, servings: 0, total: 1 },
            },
            products: [
              {
                id: isFirst ? "PRD-AAA2" : "PRD-AAA3",
                name: isFirst
                  ? "Dried Sage Sprigs - 2 oz"
                  : "Dried Thyme Leaves - 2 oz",
                change: {
                  id: isFirst ? "PRD-AAA2" : "PRD-AAA3",
                  packageAmount: { value: 2, unit: "oz" },
                  source: "Stored product title.",
                },
              },
            ],
            comparisons: [],
            recipes: [],
            portions: [],
          };
        }
        if (operation === "product.approveNutritionRepair") {
          const req = input as { questionId: string };
          approvedIds.push(req.questionId);
          return { applied: 1 };
        }
        return undefined;
      },
    });

    // Wait for first card preview and Approve button with shortcut to be ready.
    const firstApprove = await screen.findByRole("button", {
      name: /Approve change/u,
    });
    await waitFor(() => {
      expect(firstApprove).toHaveAttribute("aria-keyshortcuts", "A");
    });

    // Focus a persistent inbox control and press A once.
    const allFilter = screen.getByRole("button", { name: /All/u });
    allFilter.focus();
    fireEvent.keyDown(allFilter, { key: "a", repeat: false });

    await waitFor(() => {
      expect(approvedIds).toEqual([q1]);
    });

    // Advance to the second card and wait until its hotkey handler is registered.
    expect(
      await screen.findByRole("heading", {
        name: "Review package details for dried thyme",
      }),
    ).toBeVisible();
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Approve change/u }),
      ).toHaveAttribute("aria-keyshortcuts", "A");
    });

    // A held A key (repeat: true) must NOT approve the second card.
    fireEvent.keyDown(allFilter, { key: "a", repeat: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(approvedIds).toEqual([q1]);
  });
});
