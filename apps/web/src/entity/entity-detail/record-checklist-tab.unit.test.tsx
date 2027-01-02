import type { DataQuality } from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import type { FieldExplanationOutput } from "@cubby/schemas/field-explanation";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";

import { fieldExplanation } from "~/integrations/tanstack-query/generated/domains/fieldExplanation.gen";

import { RecordChecklistTab } from "./record-checklist-tab";

async function renderChecklist({
  entity,
  record,
  quality,
  breakdown,
}: {
  entity: Entity;
  record: { id: string; [key: string]: unknown };
  quality?: DataQuality | null;
  breakdown?: FieldExplanationOutput["qualityBreakdown"];
}) {
  const client = new QueryClient();
  if (breakdown) {
    client.setQueryData(
      fieldExplanation.explain.queryOptions({
        entityKind: entity,
        entityId: record.id,
        field: "dataQuality",
        surface: "detail",
      }).queryKey,
      {
        subject: { entityKind: entity, entityId: record.id },
        field: "dataQuality",
        label: "Data quality",
        envelope: {
          current: {
            assignment: null,
            controls: { kind: "readonly", reason: "computed" },
          },
          result: { kind: "missing" },
        },
        evaluatedAt: "2027-01-01T12:00:00.000Z",
        rule: { id: "quality", revision: 1, description: "Checklist rules" },
        sources: [],
        qualityBreakdown: breakdown,
        truncated: false,
        actions: [],
      } satisfies FieldExplanationOutput,
    );
  }
  const root = createRootRoute({ component: Outlet });
  const page = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => (
      <RecordChecklistTab entity={entity} record={record} quality={quality} />
    ),
  });
  const work = createRoute({
    getParentRoute: () => root,
    path: "/work",
  });
  const router = createRouter({
    routeTree: root.addChildren([page, work]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe("RecordChecklistTab", () => {
  it("renders check counts, tier weights, wait/exempt reasons, and work link", async () => {
    await renderChecklist({
      entity: "purchase",
      record: { id: "PUR-TEST" },
      breakdown: {
        status: "defect",
        passed: 1,
        missing: 1,
        exempt: 1,
        score: 40,
        blankReason: null,
        earnedWeight: 2,
        totalWeight: 5,
        scoreHalved: true,
        weightedScore: null,
        scoreCap: null,
        expectedWeight: 5,
        satisfiedWeight: 2,
        summary: "2 unresolved: Reconciliation, Order ID.",
        checks: [
          {
            check: "purchase_polish",
            label: "Vendor account recorded",
            facet: "attribution",
            kind: "missing",
            weight: 1,
            tier: "polish",
            scoreCap: 100,
            state: "excepted",
            stateLabel: "Confirmed absent",
            weightLabel: "Polish",
            description: "Record the store account.",
            exceptionReasons: [],
            exception: {
              reason: "not_issued",
              note: "Guest checkout used no account.",
              state: "active",
            },
          },
          {
            check: "purchase_core",
            label: "Purchase dated",
            facet: "completeness",
            kind: "missing",
            weight: 2,
            tier: "core",
            scoreCap: 100,
            state: "satisfied",
            stateLabel: "Satisfied",
            weightLabel: "Core",
            description: "Record the purchase date.",
            exceptionReasons: [],
          },
          {
            check: "purchase_essential",
            label: "Order ID",
            facet: "identity",
            kind: "missing",
            weight: 3,
            tier: "essential",
            scoreCap: 100,
            state: "gap",
            stateLabel: "Missing data",
            weightLabel: "Essential",
            description: "Add the store order number.",
            exceptionReasons: [],
          },
          {
            check: "purchase_wait",
            label: "Itemization",
            facet: "completeness",
            kind: "missing",
            weight: 2,
            tier: "core",
            scoreCap: 100,
            state: "gap",
            stateLabel: "Waiting for evidence",
            weightLabel: "Core",
            description: "Itemize receipt lines.",
            exceptionReasons: [],
            exception: {
              reason: "research_unresolvable",
              note: "Receipt email has not arrived yet.",
              state: "active",
            },
          },
          {
            check: "purchase_reconciliation",
            label: "Totals match",
            facet: "integrity",
            kind: "defect",
            weight: 0,
            tier: null,
            scoreCap: 100,
            state: "gap",
            stateLabel: "Problem",
            weightLabel: "Problem check",
            description: "Stated total differs from expense lines.",
            exceptionReasons: [],
          },
        ],
      },
    });

    expect(await screen.findByText("40 of 100")).toBeVisible();
    expect(
      screen.getByText(
        "1 problem · 1 missing · 1 waiting · 1 passed · 1 exempt",
      ),
    ).toBeVisible();
    expect(screen.getByText("Essential · 3 points")).toBeVisible();
    expect(screen.getAllByText("Core · 2 points")).toHaveLength(2);
    expect(screen.getByText("Polish · 1 point")).toBeVisible();
    expect(screen.getByText("Problem check · 0 points")).toBeVisible();
    expect(
      screen.getByText(
        "Research could not resolve · Receipt email has not arrived yet.",
      ),
    ).toBeVisible();
    expect(
      screen.getByText("Never issued · Guest checkout used no account."),
    ).toBeVisible();
    expect(
      screen.getByText(
        "2 of 5 points, halved while an essential check is open.",
      ),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "View work for this record" }),
    ).toBeVisible();
  });

  it("renders explicit blankReason for an unfinished imageJob and verified 100 for a Run", async () => {
    await renderChecklist({
      entity: "imageJob",
      record: { id: "IMJ-TEST" },
      breakdown: {
        status: "not_assessed",
        passed: 0,
        missing: 0,
        exempt: 0,
        score: null,
        blankReason: "waiting",
        earnedWeight: 0,
        totalWeight: 0,
        weightedScore: null,
        scoreCap: null,
        expectedWeight: 0,
        satisfiedWeight: 0,
        summary: "Waiting to finish before scoring.",
        checks: [],
      },
    });
    expect(await screen.findByText("Waiting")).toBeVisible();
    expect(
      screen.getByText("Waiting · Waiting to finish before scoring."),
    ).toBeVisible();
  });

  it("renders verified Run 100 message", async () => {
    await renderChecklist({
      entity: "run",
      record: { id: "RUN-TEST", status: "completed" },
      breakdown: {
        status: "complete",
        passed: 1,
        missing: 0,
        exempt: 0,
        score: 100,
        blankReason: null,
        earnedWeight: 0,
        totalWeight: 0,
        weightedScore: null,
        scoreCap: null,
        expectedWeight: 0,
        satisfiedWeight: 0,
        summary: "Nothing is missing from the checks defined for this record.",
        checks: [
          {
            check: "run_target_outcomes",
            label: "Saved result verified",
            facet: "integrity",
            kind: "defect",
            weight: 0,
            tier: null,
            scoreCap: 100,
            state: "satisfied",
            stateLabel: "Satisfied",
            weightLabel: "Problem check",
            description: "Saved result matched live records.",
            exceptionReasons: [],
          },
        ],
      },
    });
    expect(await screen.findByText("100 of 100")).toBeVisible();
    expect(
      screen.getByText(
        "100 of 100 · Every check passed and the saved result was verified.",
      ),
    ).toBeVisible();
  });

  it("never falls back to a stale cached score when live breakdown explicitly returned score: null", async () => {
    await renderChecklist({
      entity: "run",
      record: { id: "RUN-STALE", status: "completed" },
      quality: {
        status: "complete",
        passed: 1,
        missing: 0,
        exempt: 0,
        score: 100,
        blankReason: null,
        facets: [],
        gaps: [],
        exceptions: [],
        relatedGaps: [],
        relatedExceptions: [],
      },
      breakdown: {
        status: "defect",
        passed: 0,
        missing: 1,
        exempt: 0,
        score: null,
        blankReason: "failed",
        earnedWeight: 0,
        totalWeight: 0,
        weightedScore: null,
        scoreCap: null,
        expectedWeight: 0,
        satisfiedWeight: 0,
        summary: "Saved result could not be verified.",
        checks: [],
      },
    });
    expect(await screen.findByText("Failed")).toBeVisible();
    expect(screen.queryByText("100 of 100")).toBeNull();
    expect(
      screen.getByText("Failed · Saved result could not be verified."),
    ).toBeVisible();
  });

  it.each([
    {
      name: "failed Run",
      status: "failed",
      blankReason: "failed" as const,
      blankSummary: "Failed · 4 of 5 saved",
      summary: "Failed · 4 of 5 saved",
      expectedFooter: "Failed · 4 of 5 saved.",
    },
    {
      name: "waiting Run",
      status: "running",
      blankReason: "waiting" as const,
      blankSummary: "Waiting · 2 of 5 saved",
      summary: "Waiting · 2 of 5 saved",
      expectedFooter: "Waiting · 2 of 5 saved.",
    },
    {
      name: "stalled Run",
      status: "running",
      blankReason: "failed" as const,
      blankSummary: "Stalled · 1 of 4 saved",
      summary: "Stalled · 1 of 4 saved",
      expectedFooter: "Stalled · 1 of 4 saved.",
    },
    {
      name: "partial completed Run with unresolved check",
      status: "completed",
      blankReason: "failed" as const,
      blankSummary: "Failed · 4 of 5 saved",
      summary: "1 unresolved: Saved result verified.",
      expectedFooter:
        "Failed · 4 of 5 saved · 1 unresolved: Saved result verified.",
    },
  ])(
    "prefers live breakdown blankSummary for $name over local Run progress",
    async ({ status, blankReason, blankSummary, summary, expectedFooter }) => {
      await renderChecklist({
        entity: "run",
        record: {
          id: "RUN-SUMMARY",
          status,
          progressMeter: {
            done: 5,
            failed: 0,
            active: 0,
            stalled: 0,
            queued: 0,
            total: 5,
            unit: "emails",
          },
        },
        breakdown: {
          status: blankReason === "failed" ? "defect" : "not_assessed",
          passed: 0,
          missing: 0,
          exempt: 0,
          score: null,
          blankReason,
          blankSummary,
          earnedWeight: 0,
          totalWeight: 0,
          weightedScore: null,
          scoreCap: null,
          expectedWeight: 0,
          satisfiedWeight: 0,
          summary,
          checks: [],
        },
      });
      expect(await screen.findByText(blankSummary)).toBeVisible();
      expect(screen.getByText(expectedFooter)).toBeVisible();
      expect(screen.queryByText(/5 of 5 emails completed/u)).toBeNull();
    },
  );

  it("never interpolates literal null in footer for scored runs or zero-weight records below 100", async () => {
    await renderChecklist({
      entity: "run",
      record: { id: "RUN-PARTIAL", status: "completed" },
      breakdown: {
        status: "defect",
        passed: 1,
        missing: 1,
        exempt: 0,
        score: 50,
        blankReason: null,
        earnedWeight: 0,
        totalWeight: 0,
        weightedScore: null,
        scoreCap: null,
        expectedWeight: 0,
        satisfiedWeight: 0,
        summary: "1 unresolved: Saved result verified.",
        checks: [],
      },
    });
    expect(await screen.findByText("50 of 100")).toBeVisible();
    expect(
      screen.getByText("50 of 100 · 1 unresolved: Saved result verified."),
    ).toBeVisible();
    expect(screen.queryByText(/\bnull\b/u)).toBeNull();
  });
});
