import { financialAccountDetailFields } from "~/entity/display/detail-field-renderers/financial-account";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";

export const plugin = defineEntityWebPlugin("financialAccount")({
  detailFieldRenderers: {
    "financial-account-identity": implemented(
      financialAccountDetailFields["financial-account-identity"],
    ),
  },
});
