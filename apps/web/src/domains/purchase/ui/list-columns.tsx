import type { PurchaseFilters } from "@cubby/schemas/purchase";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { defineListOverride } from "~/entity/list-columns/types";

const purchaseList = { list: { deletable: true as const } };

export const purchaseListOverride = defineListOverride<
  PurchaseOut,
  PurchaseFilters
>({
  use() {
    return purchaseList;
  },
});

type PurchaseOut = DetailRecordOf<"purchase">;
