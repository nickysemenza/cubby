import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  ORDER_EXPORT_MAX_BYTES,
  orderExportCommitOut,
  type OrderExportCommitInput,
  type OrderExportPreview,
} from "@cubby/schemas/order-export";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { z } from "zod";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { OrderExportImport } from "./order-export-import";

const FINGERPRINT = "a".repeat(64);
const TARGET_FINGERPRINT = "b".repeat(64);

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;

afterEach(() => {
  restore?.();
  harness?.dispose();
});

function fileInput() {
  const element = screen.getByLabelText("Drop a CSV here or choose a file", {
    selector: "input",
  });
  if (!(element instanceof HTMLInputElement))
    throw new Error("CSV picker is not a file input");
  return element;
}

function renderImport(
  handler?: Parameters<typeof overrideOperationDispatch>[0],
) {
  harness = createBrowserTestHarness();
  restore = overrideOperationDispatch(
    handler ??
      (async (operation) => {
        throw new Error(`Unexpected operation ${operation}`);
      }),
  );
  render(<OrderExportImport />, { wrapper: harness.wrapper });
}

describe("OrderExportImport", () => {
  it("enforces the 2 MB size limit, CSV extension, non-empty check, and strict UTF-8 decoding", async () => {
    renderImport();

    // Oversized CSV rejected by FileDropField's maxSize guard.
    const oversized = new File(
      [new Uint8Array(ORDER_EXPORT_MAX_BYTES + 1)],
      "huge.csv",
      { type: "text/csv" },
    );
    fireEvent.change(fileInput(), { target: { files: [oversized] } });
    expect(await screen.findByRole("alert")).toHaveTextContent("maximum size");
    expect(screen.queryByRole("button", { name: "Preview file" })).toBeNull();

    // A ZIP mislabeled as text/csv passes the MIME filter but is rejected by filename.
    const zip = new File([new Uint8Array([0x50, 0x4b])], "orders.zip", {
      type: "text/csv",
    });
    fireEvent.change(fileInput(), { target: { files: [zip] } });
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Extract the CSV from the retailer’s ZIP first.",
      ),
    );

    // Invalid UTF-8 bytes in a .csv file.
    const badUtf8 = new File([new Uint8Array([0xff, 0xfe])], "bad.csv", {
      type: "text/csv",
    });
    fireEvent.change(fileInput(), { target: { files: [badUtf8] } });
    expect(
      await screen.findByText("The file could not be read as a UTF-8 CSV."),
    ).toBeInTheDocument();

    // Whitespace-only CSV.
    const emptyCsv = new File(["   \n  "], "empty.csv", { type: "text/csv" });
    fireEvent.change(fileInput(), { target: { files: [emptyCsv] } });
    expect(await screen.findByText("The CSV is empty.")).toBeInTheDocument();
  });

  it("decodes a valid CSV, previews rows, and commits selected rows with fingerprints", async () => {
    const csvText = "Order ID,Item\n111-222,Widget Café\n";
    const calls: { operation: string; input: unknown }[] = [];
    const previewResponse: OrderExportPreview = {
      provider: "amazon",
      page: 0,
      total: 1,
      fingerprint: FINGERPRINT,
      rows: [
        {
          key: "order:111-222",
          row: 2,
          reference: "111-222",
          date: "2026-01-15",
          description: "Widget Café",
          status: "unmatched",
          detail: "Ready to import",
          purchaseId: null,
          selectable: true,
          targetFingerprint: TARGET_FINGERPRINT,
          amounts: [{ label: "Total", minor: 1299, currency: "USD" }],
          items: [
            {
              title: "Widget Café",
              quantity: 1,
              amount: { label: "Item", minor: 1299, currency: "USD" },
            },
          ],
        },
      ],
    };
    const commitResponse: z.infer<typeof orderExportCommitOut> = {
      runId: parseShortcodeFor("run", "RUN-AAAA"),
      items: [
        {
          key: "order:111-222",
          outcome: "created",
          purchaseId: null,
          findingCount: 0,
        },
      ],
    };

    renderImport(async (operation, input) => {
      calls.push({ operation, input });
      if (operation === "imports.previewOrderExport")
        return { ok: true, data: previewResponse };
      if (operation === "imports.commitOrderExport")
        return { ok: true, data: commitResponse };
      if (operation === "work.captureConvergence")
        return { ok: true, data: { items: [] } };
      throw new Error(`Unexpected operation ${operation}`);
    });

    const csvFile = new File([csvText], "orders.csv", { type: "text/csv" });
    fireEvent.change(fileInput(), { target: { files: [csvFile] } });

    const previewButton = await screen.findByRole("button", {
      name: "Preview file",
    });
    expect(screen.getByText("orders.csv")).toBeInTheDocument();

    fireEvent.click(previewButton);

    expect(
      await screen.findByRole("heading", { name: "Amazon order history" }),
    ).toBeInTheDocument();
    expect(screen.getByText("111-222")).toBeInTheDocument();
    expect(screen.getByText("Unmatched")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("checkbox", { name: "Select CSV row 2" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Commit selected rows (1)" }),
    );

    await waitFor(() =>
      expect(
        calls.some((call) => call.operation === "imports.commitOrderExport"),
      ).toBe(true),
    );
    const importsCalls = calls.filter((call) =>
      call.operation.startsWith("imports."),
    );
    expect(importsCalls.map((call) => call.operation)).toEqual([
      "imports.previewOrderExport",
      "imports.commitOrderExport",
    ]);
    expect(importsCalls[0]?.input).toEqual({ csv: csvText, page: 0 });
    expect(importsCalls[1]?.input).toEqual({
      csv: csvText,
      page: 0,
      fingerprint: FINGERPRINT,
      selected: [
        {
          key: "order:111-222",
          targetFingerprint: TARGET_FINGERPRINT,
        },
      ],
    } satisfies OrderExportCommitInput);
  });
});
