import type { AuditLogListOut } from "@cubby/schemas/audit";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type {
  LatestUndoableMergeOut,
  UndoMergeOut,
} from "~/contracts/merge-undo.contract";
import { AuditRecordRow } from "~/entity/audit-log/audit-log-entry";
import { foldAuditEntries } from "~/entity/audit-log/audit-log-fold";
import {
  MergeUndoRefusalNotice,
  type MergeUndoOperations,
  useMergeUndo,
} from "~/entity/merge/merge-undo";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import { RecordList } from "~/ui/domain/record-list";
import { Toaster } from "~/ui/primitives/sonner";

const RECEIPT_VENDOR = "00000000-0000-4000-8000-000000000801";
const RECEIPT_PRODUCT = "00000000-0000-4000-8000-000000000802";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;

afterEach(() => {
  toast.dismiss();
  harness?.dispose();
});

function makeAuditEntry(
  overrides: Partial<AuditLogListOut["entries"][number]> = {},
): AuditLogListOut["entries"][number] {
  return {
    entryKey: "entry-1",
    entityKind: "vendor",
    entityId: "VEN-2A3B",
    canonicalEntityId: null,
    entityName: "North Bakery",
    displayImage: null,
    action: "update",
    channel: "web",
    writeSource: null,
    clientName: null,
    oauthClient: null,
    device: null,
    runId: null,
    source: { icon: "web", label: "Web" },
    userId: "user-1",
    user: {
      id: "user-1",
      name: "Alex",
      email: "alex@example.com",
      image: null,
    },
    changes: {
      mergedFrom: { from: null, to: ["VEN-4C5D"] },
      mergeReceiptId: { from: null, to: RECEIPT_VENDOR },
    },
    references: {},
    provenance: null,
    createdAt: new Date("2026-12-10T18:00:00.000Z"),
    ...overrides,
  };
}

function ToastTriggerHarness({
  operations,
  onTrigger,
}: {
  operations: MergeUndoOperations;
  onTrigger: (api: ReturnType<typeof useMergeUndo>) => void;
}) {
  const mergeUndo = useMergeUndo({ operations });
  return (
    <button type="button" onClick={() => onTrigger(mergeUndo)}>
      Trigger toast
    </button>
  );
}

describe("Shared merge undo hook, toast, and /work/handled audit row", () => {
  it.each(["audit", "toast"] as const)(
    "requires a fresh spending preview and confirmation for Purchase separation from %s",
    async (surface) => {
      harness = createBrowserTestHarness();
      const latestUndoableMerge =
        vi.fn<NonNullable<MergeUndoOperations["latestUndoableMerge"]>>();
      const undoMerge = vi.fn(async (): Promise<UndoMergeOut> => ({
        status: "undone",
        entity: "purchase",
        id: "PUR-2A3B",
        receiptId: RECEIPT_VENDOR,
        alreadyUndone: false,
        restoredRows: 2,
        deletedRows: 0,
        reinsertedRows: 0,
        restoredDecisions: 0,
        appendedDecisions: 1,
      }));
      const operation = {
        entity: "purchase",
        survivorId: "PUR-2A3B",
        receiptId: RECEIPT_VENDOR,
      } as const;
      const previews: unknown[] = [];
      const restore = overrideOperationDispatch(async (name, input) => {
        if (name !== "financialTransaction.previewPurchaseSeparation") {
          throw new Error(`Unexpected operation: ${name}`);
        }
        previews.push(input);
        return {
          ok: true,
          data: {
            beforeMinor: "1250",
            afterMinor: previews.length === 1 ? "2500" : "2550",
            expectedState: `audit-preview-${previews.length}`,
          },
        };
      });
      try {
        render(
          <>
            {surface === "audit" ? (
              <RecordList variant="timeline" aria-label="Activity">
                <AuditRecordRow
                  showEntityLink
                  group={[
                    makeAuditEntry({
                      entityKind: operation.entity,
                      entityId: operation.survivorId,
                      changes: {
                        mergedFrom: { from: null, to: ["PUR-4C5D"] },
                        mergeReceiptId: { from: null, to: operation.receiptId },
                      },
                    }),
                  ]}
                  mergeUndoOperations={{ undoMerge }}
                />
              </RecordList>
            ) : (
              <ToastTriggerHarness
                operations={{ latestUndoableMerge, undoMerge }}
                onTrigger={(api) => {
                  // A generic Undo call must refuse a Purchase without a quote.
                  void api.undo(operation);
                  void api.notifyMergeSuccess({
                    ...operation,
                    message: "Purchases merged",
                  });
                }}
              />
            )}
            <Toaster />
          </>,
          { wrapper: harness.wrapper },
        );
        if (surface === "toast") {
          fireEvent.click(
            screen.getByRole("button", { name: "Trigger toast" }),
          );
        }
        const trigger = await screen.findByRole("button", {
          name: "Separate purchases",
        });
        expect(previews).toEqual([]);
        expect(undoMerge).not.toHaveBeenCalled();
        fireEvent.click(trigger);
        const dialog = within(await screen.findByRole("dialog"));
        expect(
          await dialog.findByText("Spending increases by $12.50."),
        ).toBeVisible();
        fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
        expect(undoMerge).not.toHaveBeenCalled();
        fireEvent.click(trigger);
        const reopened = within(await screen.findByRole("dialog"));
        expect(await reopened.findByText("+$25.50")).toBeVisible();
        expect(undoMerge).not.toHaveBeenCalled();
        fireEvent.click(
          reopened.getByRole("button", { name: "Separate purchases" }),
        );
        expect(await screen.findByText("Purchases separated.")).toBeVisible();
        expect(undoMerge).toHaveBeenCalledExactlyOnceWith({
          entity: "purchase",
          id: operation.survivorId,
          receiptId: operation.receiptId,
          expectedState: "audit-preview-2",
        });
        expect(previews).toEqual(
          Array.from({ length: 2 }, () => ({
            purchaseId: operation.survivorId,
            receiptId: operation.receiptId,
          })),
        );
        expect(latestUndoableMerge).not.toHaveBeenCalled();
      } finally {
        restore();
      }
    },
  );

  it.each([
    { donorIds: ["PUR-6E7F", "PUR-4C5D"], matches: true },
    { donorIds: ["PUR-4C5D", "PUR-8G9H"], matches: false },
    { donorIds: ["PUR-4C5D"], matches: false },
    { donorIds: [], matches: false },
  ])(
    "offers Purchase separation only if the latest receipt matches the merge result ($donorIds)",
    async ({ donorIds, matches }) => {
      harness = createBrowserTestHarness();
      const lookup = Promise.withResolvers<LatestUndoableMergeOut>();
      const latestUndoableMerge = vi.fn(() => lookup.promise);
      render(
        <>
          <ToastTriggerHarness
            operations={{ latestUndoableMerge }}
            onTrigger={(api) => {
              void api.notifyMergeSuccess({
                entity: "purchase",
                survivorId: "PUR-2A3B",
                message: "Purchases merged",
                deletedIds: ["PUR-4C5D", "PUR-6E7F"],
              });
            }}
          />
          <Toaster />
        </>,
        { wrapper: harness.wrapper },
      );
      fireEvent.click(screen.getByRole("button", { name: "Trigger toast" }));
      expect(latestUndoableMerge).toHaveBeenCalledExactlyOnceWith({
        entity: "purchase",
        id: "PUR-2A3B",
      });
      lookup.resolve({
        status: "undoable",
        entity: "purchase",
        id: "PUR-2A3B",
        receiptId: RECEIPT_PRODUCT,
        createdAt: "2026-12-10T18:00:00.000Z",
        donorIds,
      });
      expect(await screen.findByText("Purchases merged")).toBeVisible();
      expect(
        screen.queryAllByRole("button", { name: "Separate purchases" }),
      ).toHaveLength(matches ? 1 : 0);
    },
  );

  it("adds Undo on merge dialog success toast via latestUndoableMerge for undoable types and omits Undo for non-undoable types", async () => {
    harness = createBrowserTestHarness();
    const latestUndoableMerge = vi.fn(
      async (): Promise<LatestUndoableMergeOut> => ({
        status: "undoable",
        entity: "product",
        id: "PRD-2A3B",
        receiptId: RECEIPT_PRODUCT,
        createdAt: "2026-12-10T18:00:00.000Z",
        donorIds: ["PRD-4C5D"],
      }),
    );
    const undoMerge = vi.fn(async (): Promise<UndoMergeOut> => ({
      status: "undone",
      entity: "product",
      id: "PRD-2A3B",
      receiptId: RECEIPT_PRODUCT,
      alreadyUndone: false,
      restoredRows: 2,
      deletedRows: 0,
      reinsertedRows: 0,
      restoredDecisions: 0,
      appendedDecisions: 1,
    }));

    const view = render(
      <>
        <ToastTriggerHarness
          operations={{ latestUndoableMerge, undoMerge }}
          onTrigger={(api) => {
            void api.notifyMergeSuccess({
              entity: "product",
              survivorId: "PRD-2A3B",
              message: "Products merged",
            });
          }}
        />
        <Toaster />
      </>,
      { wrapper: harness.wrapper },
    );

    fireEvent.click(screen.getByRole("button", { name: "Trigger toast" }));

    const toastText = await screen.findByText("Products merged");
    const toastEl = toastText.closest("li") ?? document.body;
    const undoBtn = within(toastEl).getByRole("button", { name: "Undo" });
    fireEvent.click(undoBtn);

    await waitFor(() => {
      expect(undoMerge).toHaveBeenCalledWith({
        entity: "product",
        id: "PRD-2A3B",
        receiptId: RECEIPT_PRODUCT,
      });
    });

    // Non-undoable entity (`ingredient`) never calls latestUndoableMerge and shows no Undo button.
    latestUndoableMerge.mockClear();
    view.rerender(
      <>
        <ToastTriggerHarness
          operations={{ latestUndoableMerge, undoMerge }}
          onTrigger={(api) => {
            void api.notifyMergeSuccess({
              entity: "ingredient",
              survivorId: "ING-2A3B",
              message: "Ingredients merged",
            });
          }}
        />
        <Toaster />
      </>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Trigger toast" }));
    const ingredientToast = await screen.findByText("Ingredients merged");
    expect(latestUndoableMerge).not.toHaveBeenCalled();
    expect(
      within(ingredientToast.closest("li") ?? document.body).queryByRole(
        "button",
        { name: "Undo" },
      ),
    ).toBeNull();
  });

  it("renders Undo on merged items in /work/handled, hides raw receipt UUIDs, and shows refusal with EntityRefLink", async () => {
    harness = createBrowserTestHarness();
    const undoMerge = vi.fn(async (): Promise<UndoMergeOut> => ({
      status: "refused",
      entity: "vendor",
      id: "VEN-2A3B",
      receiptId: RECEIPT_VENDOR,
      reason: "A record from this merge was edited afterward.",
      changedRecords: [
        {
          tableName: "Expense",
          record: "Expense EXP-3K4M",
          reason: "column_changed",
          detail: "Edited after this merge",
          entity: "expense",
          id: "EXP-3K4M",
          label: "Morning pastries",
        },
      ],
    }));

    const mergeEntry = makeAuditEntry();
    const followUpEdit = makeAuditEntry({
      entryKey: "entry-2",
      changes: { website: { from: null, to: "https://northbakery.example" } },
      createdAt: new Date("2026-12-10T18:01:00.000Z"),
    });
    // Merge entries never fold into adjacent updates.
    expect(foldAuditEntries([followUpEdit, mergeEntry])).toHaveLength(2);

    const { container } = render(
      <>
        <RecordList variant="timeline" aria-label="Activity">
          <AuditRecordRow
            group={[mergeEntry]}
            showEntityLink
            mergeUndoOperations={{ undoMerge }}
          />
        </RecordList>
        <Toaster />
      </>,
      { wrapper: harness.wrapper },
    );

    // Raw receipt UUID is hidden from the rendered timeline row.
    expect(container.textContent).toContain("merged in 1 vendor");
    expect(container.textContent).not.toContain(RECEIPT_VENDOR);

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));

    await waitFor(() => {
      expect(undoMerge).toHaveBeenCalledWith({
        entity: "vendor",
        id: "VEN-2A3B",
        receiptId: RECEIPT_VENDOR,
      });
    });

    const refusals = await screen.findAllByTestId("merge-undo-refusal");
    expect(refusals.length).toBeGreaterThanOrEqual(1);
    const inlineRefusal = refusals[0]!;
    expect(inlineRefusal).toHaveTextContent(
      "A record from this merge was edited afterward.",
    );
    const expenseLink = within(inlineRefusal).getByRole("link", {
      name: /Morning pastries/,
    });
    expect(expenseLink).toHaveAttribute("href", "/finance/expenses/EXP-3K4M");
    expect(inlineRefusal.textContent).not.toContain("EXP-3K4M");
    expect(inlineRefusal.textContent).not.toContain("Expense");
    expect(inlineRefusal.textContent).not.toContain(RECEIPT_VENDOR);
  });

  it("never renders raw table names, shortcodes, or UUIDs for unlinked refusal records", () => {
    harness = createBrowserTestHarness();
    render(
      <MergeUndoRefusalNotice
        refusal={{
          reason: "Undoing this merge conflicts with current records.",
          changedRecords: [
            {
              tableName: "InventoryStockCare",
              record: "InventoryStockCare 00000000-0000-4000-8000-000000000123",
              reason: "constraint_violation",
              detail: "Conflicts with current records",
            },
          ],
        }}
      />,
      { wrapper: harness.wrapper },
    );

    const refusal = screen.getByTestId("merge-undo-refusal");
    expect(refusal).toHaveTextContent(
      "Undoing this merge conflicts with current records.",
    );
    expect(refusal.textContent).not.toContain("InventoryStockCare");
    expect(refusal.textContent).not.toContain(
      "00000000-0000-4000-8000-000000000123",
    );
  });

  it("renders both linked records and unlinked details when a refusal contains both", () => {
    harness = createBrowserTestHarness();
    render(
      <MergeUndoRefusalNotice
        refusal={{
          reason: "Undoing this merge conflicts with current records.",
          changedRecords: [
            {
              tableName: "Expense",
              record: "Expense EXP-3K4M",
              reason: "column_changed",
              detail: "Edited after this merge",
              entity: "expense",
              id: "EXP-3K4M",
              label: "Morning pastries",
            },
            {
              tableName: "InventoryStockCare",
              record: "InventoryStockCare 00000000-0000-4000-8000-000000000123",
              reason: "constraint_violation",
              detail: "Conflicts with current records",
            },
          ],
        }}
      />,
      { wrapper: harness.wrapper },
    );

    const refusal = screen.getByTestId("merge-undo-refusal");
    expect(
      within(refusal).getByRole("link", { name: /Morning pastries/ }),
    ).toBeVisible();
    expect(within(refusal).getByText("Edited after this merge")).toBeVisible();
    expect(
      within(refusal).getByText("Conflicts with current records"),
    ).toBeVisible();
  });
});
