import { shortcode } from "@cubby/schemas/identifiers";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";

import { InventoryRecordExpenseAction } from "./inventory-expense";

installFeatures();

const INVENTORY_ID = shortcode("INV-4K7M");
const PRODUCT_ID = shortcode("PRD-4K7M");
const OWNER_ID = shortcode("LPY-4K7M");
const CONTEXT_OWNER_ID = shortcode("LPY-8N2R");

function makeRecord(owner: string | null): DetailRecordOf<"inventory"> {
  return {
    id: INVENTORY_ID,
    product: { id: PRODUCT_ID },
    fields: {
      ownerLedgerPartyId: {
        field: "ownerLedgerPartyId",
        value: owner,
        result: {
          kind: "live",
          decision: owner
            ? { outcome: { kind: "value", value: owner } }
            : { outcome: { kind: "empty" } },
        },
      },
    },
  } as unknown as DetailRecordOf<"inventory">;
}

let harness: ReturnType<typeof createBrowserTestHarness>;
let restoreDispatch: () => void;
const calls: Array<{ operation: string; input: unknown }> = [];

beforeEach(() => {
  harness = createBrowserTestHarness();
  calls.length = 0;
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    calls.push({ operation, input });
    if (operation === "expense.inventoryOwnershipContext") {
      return {
        ok: true,
        data: {
          inventoryEntryId: INVENTORY_ID,
          effectiveOwnership: {
            mode: "explicit",
            explicitOwner: {
              id: CONTEXT_OWNER_ID,
              name: "Context Member",
              kind: "member",
            },
            effectiveOwner: {
              id: CONTEXT_OWNER_ID,
              name: "Context Member",
              kind: "member",
            },
            inheritedOwner: null,
            source: "explicit",
            evidence: null,
            evidenceFingerprint: "fp-1",
            matchesInheritedOwner: false,
          },
          suggestedBeneficiaries: [{ partyId: CONTEXT_OWNER_ID, weight: 1 }],
        },
      };
    }
    if (operation === "entity.list") {
      return {
        ok: true,
        data: {
          action: "list",
          entity: (input as { entity: string }).entity,
          items: [],
          totalCount: 0,
        },
      };
    }
    if (operation === "entity.detail") {
      return { ok: true, data: null };
    }
    return { ok: true, data: null };
  });
});

afterEach(() => {
  restoreDispatch();
  harness.dispose();
});

// The first click loads the editor chunk before the form can mount.
const findExpenseEditor = () =>
  screen.findByRole("heading", { name: "New Expense" }, { timeout: 5000 });

describe("InventoryRecordExpenseAction", () => {
  it("keeps Record expense enabled and defers inventoryOwnershipContext until clicked", async () => {
    render(<InventoryRecordExpenseAction record={makeRecord(OWNER_ID)} />, {
      wrapper: harness.wrapper,
    });

    const button = screen.getByRole("button", { name: "Record expense" });
    expect(button).toBeEnabled();
    expect(calls).toHaveLength(0);
    expect(screen.queryByRole("heading", { name: "New Expense" })).toBeNull();

    fireEvent.click(button);

    expect(await findExpenseEditor()).toBeInTheDocument();
    expect(
      calls.filter(
        (call) => call.operation === "expense.inventoryOwnershipContext",
      ),
    ).toEqual([
      {
        operation: "expense.inventoryOwnershipContext",
        input: { inventoryEntryId: INVENTORY_ID },
      },
    ]);
  });

  it("supports retry and fallback continuation when inventoryOwnershipContext fails", async () => {
    let attempt = 0;
    restoreDispatch();
    restoreDispatch = overrideOperationDispatch(async (operation, input) => {
      calls.push({ operation, input });
      if (operation === "expense.inventoryOwnershipContext") {
        attempt += 1;
        return {
          ok: false,
          error: { code: "INTERNAL", message: `Failure ${attempt}` },
        };
      }
      return { ok: true, data: null };
    });

    render(<InventoryRecordExpenseAction record={makeRecord(OWNER_ID)} />, {
      wrapper: harness.wrapper,
    });

    fireEvent.click(screen.getByRole("button", { name: "Record expense" }));
    const retry = await screen.findByRole("button", { name: "Retry" });
    fireEvent.click(retry);
    await waitFor(() =>
      expect(
        calls.filter(
          (call) => call.operation === "expense.inventoryOwnershipContext",
        ),
      ).toHaveLength(2),
    );

    fireEvent.click(screen.getByRole("button", { name: "Continue anyway" }));
    expect(await findExpenseEditor()).toBeInTheDocument();
  });
});
