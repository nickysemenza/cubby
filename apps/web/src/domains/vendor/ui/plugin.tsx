import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { MergeVendorsInput } from "@cubby/schemas/vendor";
import { lazy, Suspense, useState } from "react";

import { detailSlot, headerAction, named } from "~/domains/plugin-helpers";
import { ProductPurchasedCell } from "~/domains/product/ui/product-purchased";
import { defineEntityAction } from "~/entity/actions/entity-action-definition";
import type { EntityActionHandles } from "~/entity/actions/entity-actions";
import { useStagedMerge } from "~/entity/actions/merge-entity-actions";
import { vendorLogoEntityActionDefinitions } from "~/entity/actions/vendor-logo-entity-action";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { Overlay } from "~/ui/surfaces/overlay";

const spending = () => import("./vendor-spending");

const VendorMergeReview = lazy(() =>
  named(import("./vendor-problem-actions"), "VendorMergeReview"),
);

function useMergeVendorsEntityAction(): EntityActionHandles {
  const [review, setReview] = useState<MergeVendorsInput | null>(null);
  const action = useStagedMerge("vendor", {
    isPending: false,
    mutateAsync: async ({ keepId, mergeIds }) => {
      setReview({
        keepId: parseShortcodeFor("vendor", keepId),
        mergeIds: mergeIds.map((id) => parseShortcodeFor("vendor", id)),
      });
    },
  });
  const close = () => setReview(null);
  return {
    ...action,
    dialog: (
      <>
        {action.dialog}
        {review && (
          <Overlay
            open
            title="Review Vendor merge"
            description="Decide which Purchases share an order before merging Vendors."
            onCancel={close}
            onOpenChange={(open) => {
              if (!open) close();
            }}
          >
            <Suspense fallback={null}>
              <VendorMergeReview input={review} close={close} />
            </Suspense>
          </Overlay>
        )}
      </>
    ),
  };
}

export const plugin = defineEntityWebPlugin("vendor")({
  purchasedRelationCell: ProductPurchasedCell,
  detailSlots: {
    "mail-search": detailSlot<"vendor">(() =>
      named(import("./vendor-mail-search"), "VendorMailSearch"),
    ),
    "spending-classification": detailSlot<"vendor">(
      () => named(spending(), "VendorSpending"),
      undefined,
      () => named(spending(), "ChangeVendorSpending"),
    ),
  },
  headerAction: headerAction<"vendor">(() =>
    named(
      import("~/domains/browser-companion/ui/chrome-actions"),
      "VendorHeaderActions",
    ),
  ),
  entityActions: [
    defineEntityAction({
      verb: "merge",
      entities: ["vendor"],
      arity: "both",
      minSelection: 2,
      group: "organize",
      priority: 100,
      use: useMergeVendorsEntityAction,
    }),
    ...vendorLogoEntityActionDefinitions,
  ],
});
