import type { EntityReportOut } from "@cubby/schemas/entity-report";
import { shortcode } from "@cubby/schemas/identifiers";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";

import { OperatorSection } from "./operator-section";

installFeatures();

const PURCHASE_ID = shortcode("PUR-4K7M");

let harness: ReturnType<typeof createBrowserTestHarness>;
let restoreDispatch: () => void;
const calls: Array<{ operation: string; input: unknown }> = [];

beforeEach(() => {
  harness = createBrowserTestHarness();
  calls.length = 0;
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    calls.push({ operation, input });
    if (operation === "entityReport.get") {
      const report: EntityReportOut = {
        operator: {
          health: "ok",
          summary: "All projections current",
          sentryUrl: null,
          cloudflareUrl: null,
          durationMs: 42,
          runId: null,
        },
        blocks: [{ kind: "note", text: "Operator details body" }],
      };
      return { ok: true, data: report };
    }
    throw new Error(`Unexpected operation: ${operation}`);
  });
});

afterEach(() => {
  restoreDispatch();
  harness.dispose();
});

describe("OperatorSection", () => {
  it("defers fetching <entity>.operator until expanded and renders full details once opened", async () => {
    render(<OperatorSection entity="purchase" id={PURCHASE_ID} />, {
      wrapper: harness.wrapper,
    });

    const trigger = screen.getByRole("button", {
      name: /Pipeline and provenance/i,
    });
    expect(trigger).toBeInTheDocument();
    expect(calls).toHaveLength(0);
    expect(screen.queryByText("Operator details body")).toBeNull();

    fireEvent.click(trigger);

    expect(
      await screen.findByText("Operator details body"),
    ).toBeInTheDocument();
    expect(screen.getByText("Healthy")).toBeInTheDocument();
    expect(screen.getByText("All projections current")).toBeInTheDocument();
    expect(screen.getByText("42ms")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Copy diagnostics" }),
    ).toBeInTheDocument();
    expect(calls).toEqual([
      {
        operation: "entityReport.get",
        input: {
          slot: "purchase.operator",
          scope: { kind: "record", id: PURCHASE_ID },
        },
      },
    ]);
  });

  it("supports retrying when the deferred operator fetch fails", async () => {
    let attempt = 0;
    restoreDispatch();
    restoreDispatch = overrideOperationDispatch(async (operation, input) => {
      calls.push({ operation, input });
      attempt += 1;
      if (attempt === 1) {
        return {
          ok: false,
          error: { code: "INTERNAL", message: "Temporary failure" },
        };
      }
      return {
        ok: true,
        data: {
          operator: {
            health: "warning",
            summary: "Stale projection",
            sentryUrl: null,
            cloudflareUrl: null,
            durationMs: null,
            runId: null,
          },
          blocks: [{ kind: "note", text: "Recovered inspector" }],
        } satisfies EntityReportOut,
      };
    });

    render(<OperatorSection entity="purchase" id={PURCHASE_ID} />, {
      wrapper: harness.wrapper,
    });

    fireEvent.click(
      screen.getByRole("button", { name: /Pipeline and provenance/i }),
    );
    const retry = await screen.findByRole("button", {
      name: /retry|try again/i,
    });
    fireEvent.click(retry);

    await waitFor(() =>
      expect(screen.getByText("Recovered inspector")).toBeInTheDocument(),
    );
    expect(screen.getByText("Needs attention")).toBeInTheDocument();
  });
});
