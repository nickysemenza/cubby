import { defineEntityWebPlugin } from "~/entity/plugin-types";

import { headerAction, named } from "../plugin-helpers";

export const plugin = defineEntityWebPlugin("vendorAccount")({
  headerAction: headerAction<"vendorAccount">(() =>
    named(import("../email/import-mail-history"), "VendorAccountMailHistory"),
  ),
});
