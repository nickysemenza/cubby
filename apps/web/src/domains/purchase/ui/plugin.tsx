import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { mergePurchasesOut } from "@cubby/schemas/purchase";
import { lazy } from "react";
import { z } from "zod";

import { receiptInvestigationActions } from "~/domains/browser-companion/ui/receipt-investigation";
import {
  detailSlot,
  headerAction,
  named,
  sectionAction,
} from "~/domains/plugin-helpers";
import { defineEntityAction } from "~/entity/actions/entity-action-definition";
import type { EntityActionHandles } from "~/entity/actions/entity-actions";
import {
  kernelMerge,
  useStagedMerge,
} from "~/entity/actions/merge-entity-actions";
import { renderSpendingCategorySummary } from "~/entity/display/detail-field-renderers/spending-category-summary";
import type { ListRenderer } from "~/entity/display/list-renderer-types";
import { categorySummaryListRenderer } from "~/entity/display/list-renderers/spending-category-summary";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import {
  type EntityMergeResult,
  entityMergeMutationOptions,
} from "~/entity/entity-mutation";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { useMergeUndo } from "~/entity/merge/merge-undo";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";

import { purchaseListRenderers } from "./list-renderers";

const purchaseMergeRowSchema = z.object({ vendorId: z.string() }).passthrough();
const purchaseMergeDonorsSchema = mergePurchasesOut.shape.mergeSummary.pick({
  deletedIds: true,
});

function useMergePurchasesEntityAction(): EntityActionHandles {
  const mergeUndo = useMergeUndo();
  const mutation = useActionMutation({
    mutationFn: entityMergeMutationOptions("purchase"),
    onSuccess: (result: EntityMergeResult<"purchase">) => {
      const donors = purchaseMergeDonorsSchema.safeParse(result.mergeSummary);
      void mergeUndo.notifyMergeSuccess({
        entity: "purchase",
        survivorId: result.item.id,
        deletedIds: donors.data?.deletedIds,
        message: "Purchases merged",
      });
    },
  });
  const action = useStagedMerge("purchase", kernelMerge("purchase", mutation));
  const baseAvailability = action.availability;
  return {
    ...action,
    availability: (context) => {
      const base = baseAvailability?.(context);
      if (base && base.status !== "available") return base;
      if (context.rows.length < 2) return { status: "available" };
      const vendorIds = context.rows.map((row) => {
        const parsed = purchaseMergeRowSchema.safeParse(row);
        return parsed.success ? parsed.data.vendorId : null;
      });
      return vendorIds.every(
        (vendorId) => vendorId !== null && vendorId === vendorIds[0],
      )
        ? { status: "available" }
        : {
            status: "disabled",
            reason: "Purchases must share a vendor before they can be merged.",
          };
    },
  };
}

export const purchaseMergeEntityActionDefinition = defineEntityAction({
  verb: "merge",
  entities: ["purchase"],
  arity: "both",
  minSelection: 2,
  group: "organize",
  priority: 100,
  use: useMergePurchasesEntityAction,
});

export const plugin = defineEntityWebPlugin("purchase")({
  detailSlots: {
    "project-allocation": detailSlot<"purchase">(
      () =>
        named(
          import("./project-allocation-table"),
          "PurchaseProjectAllocation",
        ),
      (purchase) => (fieldValueOf(purchase.fields.expenseCount) ?? 0) > 0,
    ),
    receiving: detailSlot(() =>
      named(import("./receive-purchase-section"), "PurchaseReceiving"),
    ),
    // The page notice says each mismatch once, with the amount.
    reconciliation: implemented({
      component: lazy(() => named(import("./slots"), "PurchaseReconciliation")),
      statedChecks: ["paperwork_mismatch"],
    }),
    "financial-settlement": implemented({
      component: lazy(() =>
        named(
          import("./financial-settlement-body"),
          "PurchaseFinancialSettlement",
        ),
      ),
      statedChecks: ["settlement_mismatch"],
    }),
  },
  headerAction: headerAction<"purchase">(() =>
    named(
      import("~/domains/browser-companion/ui/chrome-actions"),
      "PurchaseHeaderActions",
    ),
  ),
  sectionActions: {
    assignLinePerson: sectionAction(() =>
      named(import("./purchase-line-people"), "PurchaseLinePeopleAction"),
    ),
    matchStatement: sectionAction(() =>
      named(import("./section-actions"), "MatchStatementAction"),
    ),
    linkExpenses: sectionAction(() =>
      named(import("./section-actions"), "LinkExpensesAction"),
    ),
    linkProducts: sectionAction(() =>
      named(import("./section-actions"), "LinkProductsAction"),
    ),
  },
  detailFieldRenderers: {
    "spending-category-summary": implemented(
      (record: DetailRecordOf<"purchase">) => {
        const effectiveRecordSpendingCategorySummary = fieldValueOf(
          record.fields.spendingCategorySummary,
        );
        return {
          value: renderSpendingCategorySummary(
            effectiveRecordSpendingCategorySummary,
          ),
        };
      },
    ),
  },
  listRenderers: {
    "spending-category-summary": implemented<ListRenderer<"purchase">>(
      categorySummaryListRenderer,
    ),
    "vendor-cell": implemented(purchaseListRenderers["vendor-cell"]),
    "order-link": implemented(purchaseListRenderers["order-link"]),
    "financial-settlement": implemented(
      purchaseListRenderers["financial-settlement"],
    ),
    "reconciliation-status": implemented(
      purchaseListRenderers["reconciliation-status"],
    ),
  },
  entityActions: [
    ...receiptInvestigationActions("purchase"),
    purchaseMergeEntityActionDefinition,
  ],
});
