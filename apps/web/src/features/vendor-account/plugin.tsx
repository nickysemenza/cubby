import { defineEntityWebPlugin } from "~/entity/plugin-types";

import { detailSlot, headerAction, named } from "../plugin-helpers";

export const plugin = defineEntityWebPlugin("vendorAccount")({
  detailSlots: {
    "browser-capture": detailSlot<"vendorAccount">(() =>
      named(
        import("../browser-companion/vendor-account-browser-capture"),
        "VendorAccountBrowserCapture",
      ),
    ),
  },
  headerAction: headerAction<"vendorAccount">(() =>
    named(import("../email/import-mail-history"), "VendorAccountMailHistory"),
  ),
});
