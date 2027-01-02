import type { EntityReportOut } from "@cubby/schemas/entity-report";
import { testShortcode } from "@cubby/schemas/testing";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { entityMetadata } from "~/entity/metadata";
import { getEntityDetailOutputSchema } from "~/entity/model/read-schemas/detail-contracts";
import { ensureAllEntityWebPlugins } from "~/entity/plugin-registry";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";

import { DetailActionProvider, DetailActionTarget } from "../detail-action-bar";
import {
  planDetailPage,
  projectDetailPlacement,
} from "../plan/plan-detail-page";
import { EntityReportSlot } from "../report-slot";
import { PageFigures } from "./page-figures";
import { usePageLoads } from "./page-loads";
import { PageLoadsProvider, usePublishPageLoads } from "./page-loads-context";

installFeatures();
await ensureAllEntityWebPlugins();

const runDetail = getEntityDetailOutputSchema("run");
const RUN_ID = testShortcode("run", "shared-loads");

const emptyReport: EntityReportOut = {
  blocks: [{ kind: "note", text: "Synthetic outcome" }],
  figure: "3",
  context: "3 updated",
};

describe("shared page report loader", () => {
  let calls: { operation: string; input: unknown }[];
  let harness: ReturnType<typeof createEditorBrowserTestHarness>;
  let restore: () => void;

  beforeEach(() => {
    calls = [];
    harness = createEditorBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation, input) => {
      calls.push({ operation, input });
      if (operation === "entityReport.getMany") {
        const { slots } = input as { slots: string[] };
        return {
          ok: true,
          data: {
            reports: slots.map((slot) => ({ slot, report: emptyReport })),
          },
        } as never;
      }
      return {
        ok: true,
        data: { nodes: [], edges: [], branches: [], truncated: false },
      } as never;
    });
  });

  afterEach(() => {
    restore();
    harness.dispose();
  });

  it("shares one entityReport.getMany read across planning, ReportFigure and EntityReportSlot", async () => {
    const record = mock(runDetail, { seed: 1, overrides: { id: RUN_ID } });
    const page = entityMetadata(harness.queryClient, "run").summary.page;

    function Harness() {
      const { loadOf, failureOf, context } = usePageLoads({
        entity: "run",
        record,
        page,
        surface: "page",
        quality: null,
        operations: {},
        isOpen: () => false,
      });
      return (
        <PageLoadsProvider value={context}>
          <PageFigures
            entity="run"
            record={record}
            title="Totals"
            figures={[
              {
                title: "Records changed",
                output: "report:run.results",
                qualifier: null,
                jump: "work",
              },
            ]}
            loadOf={loadOf}
            failureOf={failureOf}
            onJump={() => {}}
          />
          <EntityReportSlot
            slot="run.results"
            id={record.id}
            record={record}
            entity="run"
          />
        </PageLoadsProvider>
      );
    }

    render(<Harness />, { wrapper: harness.wrapper });
    await screen.findByText("Synthetic outcome");
    await waitFor(() => expect(screen.getByText("3 updated")).toBeTruthy());

    const getManyCalls = calls.filter(
      (call) => call.operation === "entityReport.getMany",
    );
    const getSingleCalls = calls.filter(
      (call) => call.operation === "entityReport.get",
    );
    expect(getManyCalls).toHaveLength(1);
    expect(getSingleCalls).toHaveLength(0);
  });

  it("loads shared reports when any lazy consumer opens and isolates slot failures", async () => {
    restore();
    restore = overrideOperationDispatch(async (operation, input) => {
      calls.push({ operation, input });
      if (operation !== "entityReport.getMany")
        return {
          ok: true,
          data: { nodes: [], edges: [], branches: [], truncated: false },
        } as never;
      const { slots } = input as { slots: string[] };
      const broken = "run.import-debug-log";
      return {
        ok: true,
        data: {
          reports: slots
            .filter((slot) => slot !== broken)
            .map((slot) => ({ slot, report: emptyReport })),
          ...(slots.includes(broken)
            ? { failures: [{ slot: broken, message: "Synthetic log failure" }] }
            : {}),
        },
      } as never;
    });
    const record = mock(runDetail, { seed: 3, overrides: { id: RUN_ID } });
    const declaration = entityMetadata(harness.queryClient, "run").summary.page;
    const telemetry = declaration.sections.find(
      ({ id }) => id === "telemetry",
    )!;
    const page = {
      ...declaration,
      sections: [
        {
          ...telemetry,
          id: "closed-diagnostics-reader",
          body: { kind: "custom" as const, workflow: false, explains: null },
          draws: [],
          reads: ["report:run.diagnostics" as const],
        },
        ...declaration.sections,
      ],
    };

    function Harness({ open }: { open: boolean }) {
      const { loadOf, failureOf } = usePageLoads({
        entity: "run",
        record,
        page,
        surface: "page",
        quality: null,
        operations: {},
        isOpen: (section) => open && section === "telemetry",
      });
      const states = [
        "report:run.results",
        "report:run.import-timeline",
        "report:run.diagnostics",
        "report:run.import-debug-log",
      ] as const;
      return (
        <>
          <output>
            {states.map((output) => loadOf(output)?.state).join(" ")}
          </output>
          <p>
            {failureOf(["report:run.diagnostics"]) === null
              ? "diagnostics fine"
              : "diagnostics failed"}
          </p>
          <p>
            {String(
              (failureOf(["report:run.import-debug-log"])?.error as Error)
                ?.message,
            )}
          </p>
        </>
      );
    }
    const asked = () =>
      calls.flatMap(({ operation, input }) =>
        operation === "entityReport.getMany"
          ? (input as { slots: string[] }).slots
          : [],
      );

    const { rerender } = render(<Harness open={false} />, {
      wrapper: harness.wrapper,
    });
    await screen.findByText("ready pending pending pending");
    expect(asked()).toContain("run.open-work");
    expect(asked()).not.toContain("run.import-timeline");
    expect(asked()).not.toContain("run.diagnostics");
    expect(asked()).not.toContain("run.import-debug-log");

    rerender(<Harness open />);
    await screen.findByText("ready pending ready error");
    expect(screen.getByText("diagnostics fine")).toBeTruthy();
    expect(screen.getByText("Synthetic log failure")).toBeTruthy();
    expect(asked()).not.toContain("run.import-timeline");
  });

  it("reads closed evidence beside the page's own reports, and hides it when empty", async () => {
    restore();
    restore = overrideOperationDispatch(async (operation, input) => {
      calls.push({ operation, input });
      return {
        ok: true,
        data:
          operation === "entityReport.getMany"
            ? {
                reports: (input as { slots: string[] }).slots.map((slot) => ({
                  slot,
                  report: { blocks: [] },
                })),
              }
            : { nodes: [], edges: [], branches: [], truncated: false },
      } as never;
    });
    const record = mock(getEntityDetailOutputSchema("product"), {
      seed: 4,
      overrides: { id: testShortcode("product", "shared-loads") },
    });
    const page = entityMetadata(harness.queryClient, "product").summary.page;
    function Harness() {
      const { loadOf } = usePageLoads({
        entity: "product",
        record,
        page,
        surface: "page",
        quality: null,
        operations: {},
        isOpen: () => false,
      });
      return <output>{loadOf("report:product.labels")?.state}</output>;
    }
    render(<Harness />, { wrapper: harness.wrapper });
    await screen.findByText("empty");
    const batches = calls.flatMap(({ operation, input }) =>
      operation === "entityReport.getMany"
        ? [(input as { slots: string[] }).slots]
        : [],
    );
    expect(batches).toContainEqual([
      "product.labels",
      "product.ownership",
      "product.runs",
    ]);
  });

  it("shares the header's report slots with the page loader", async () => {
    const record = mock(getEntityDetailOutputSchema("purchase"), {
      seed: 5,
      overrides: { id: testShortcode("purchase", "shared-loads") },
    });
    const page = entityMetadata(harness.queryClient, "purchase").summary.page;
    function PageBelow() {
      const { context, loadOf } = usePageLoads({
        entity: "purchase",
        record,
        page,
        surface: "page",
        quality: null,
        operations: {},
        isOpen: () => false,
      });
      usePublishPageLoads(context);
      return (
        <output>{loadOf("report:purchase.financial-settlement")?.state}</output>
      );
    }
    render(
      <DetailActionProvider>
        <DetailActionTarget entity="purchase" record={record} />
        <PageBelow />
      </DetailActionProvider>,
      { wrapper: harness.wrapper },
    );
    await screen.findByText("ready");
    await waitFor(() => expect(harness.queryClient.isFetching()).toBe(0));
    const read = calls.flatMap(({ operation, input }) =>
      operation === "entityReport.getMany"
        ? (input as { slots: string[] }).slots
        : operation === "entityReport.get"
          ? [(input as { slot: string }).slot]
          : [],
    );
    for (const slot of [
      "purchase.financial-settlement",
      "purchase.reconciliation",
    ])
      expect(read.filter((candidate) => candidate === slot)).toHaveLength(1);
  });

  it("lets a custom view section report pending, error with retry, empty and ready transitions", async () => {
    const record = mock(runDetail, { seed: 2, overrides: { id: RUN_ID } });
    const page = entityMetadata(harness.queryClient, "run").summary.page;
    const retrySpy = () => {
      reportNext?.({ state: "ready", count: 2, hasMore: true });
    };
    let reportNext:
      | ((load: import("../detail-slots").SectionLoadReport) => void)
      | undefined;

    function Harness() {
      const { loadOf, failureOf, reportSectionLoad } = usePageLoads({
        entity: "run",
        record,
        page,
        surface: "page",
        quality: null,
        operations: {},
        isOpen: () => false,
      });
      reportNext = (load) => reportSectionLoad("evidence", load);
      const load = loadOf("view:repair-evidence");
      const failure = failureOf(["view:repair-evidence"]);
      return (
        <div>
          <span data-testid="state">{load?.state ?? "undefined"}</span>
          <span data-testid="has-more">
            {load?.state === "ready" ? String(Boolean(load.hasMore)) : "false"}
          </span>
          {failure ? (
            <button type="button" onClick={failure.onRetry}>
              Retry evidence
            </button>
          ) : null}
        </div>
      );
    }

    render(<Harness />, { wrapper: harness.wrapper });
    expect(screen.getByTestId("state").textContent).toBe("undefined");

    reportNext?.({ state: "pending" });
    await waitFor(() =>
      expect(screen.getByTestId("state").textContent).toBe("pending"),
    );

    reportNext?.({ state: "empty" });
    await waitFor(() =>
      expect(screen.getByTestId("state").textContent).toBe("empty"),
    );

    reportNext?.({
      state: "error",
      error: new Error("Evidence failed"),
      retry: retrySpy,
    });
    await waitFor(() =>
      expect(screen.getByTestId("state").textContent).toBe("error"),
    );
    screen.getByRole("button", { name: "Retry evidence" }).click();
    await waitFor(() =>
      expect(screen.getByTestId("state").textContent).toBe("ready"),
    );
    expect(screen.getByTestId("has-more").textContent).toBe("true");
  });

  it("keeps View all for descendants' rows under a record with none of its own", async () => {
    const id = testShortcode("location", "shared-loads");
    const record = mock(getEntityDetailOutputSchema("location"), {
      seed: 3,
      overrides: { id },
    });
    const page = entityMetadata(harness.queryClient, "location").summary.page;
    restore();
    restore = overrideOperationDispatch(
      async () =>
        ({
          ok: true,
          data: {
            nodes: [],
            edges: [],
            branches: [
              {
                root: { entityKind: "location", entityId: id },
                relationshipKey: "inventory",
                label: "Inventory",
                target: "inventory",
                totalCount: 0,
                nextOffset: null,
                items: [],
                edgeIds: [],
              },
            ],
            truncated: false,
          },
        }) as never,
    );
    let report:
      | ((load: import("../detail-slots").SectionLoadReport) => void)
      | undefined;

    function Harness() {
      const { loadOf, reportSectionLoad } = usePageLoads({
        entity: "location",
        record,
        page,
        surface: "page",
        quality: null,
        operations: {},
        isOpen: () => false,
      });
      report = (load) => reportSectionLoad("inventory", load);
      const section = planDetailPage({
        page,
        surface: "page",
        presentation: {
          version: 1,
          surface: "page",
          ...projectDetailPlacement({
            page,
            surface: "page",
            can: () => true,
          }),
        },
        loadOf,
        can: () => true,
      }).main.find(({ id: key }) => key === "inventory");
      return (
        <span data-testid="section">
          {`${section?.state} ${section?.count} ${section?.viewAll}`}
        </span>
      );
    }

    render(<Harness />, { wrapper: harness.wrapper });
    const shown = () => screen.getByTestId("section").textContent;
    await waitFor(() => expect(shown()).toBe("empty null null"));

    report?.({ state: "ready", count: 0, hasMore: true });
    await waitFor(() => expect(shown()).toBe("ready 0 tab"));

    report?.({ state: "empty", count: 0 });
    await waitFor(() => expect(shown()).toBe("empty null null"));
  });
});
