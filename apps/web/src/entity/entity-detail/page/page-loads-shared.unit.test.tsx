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

import { EntityReportSlot } from "../report-slot";
import { PageFigures } from "./page-figures";
import { usePageLoads } from "./page-loads";
import { PageLoadsProvider } from "./page-loads-context";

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
});
