import { ledgerTransferDetailFields } from "~/entity/display/detail-field-renderers/ledger-transfer";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";

export const plugin = defineEntityWebPlugin("ledgerTransfer")({
  detailFieldRenderers: {
    "ledger-transfer-classification": implemented(
      ledgerTransferDetailFields["ledger-transfer-classification"],
    ),
  },
});
