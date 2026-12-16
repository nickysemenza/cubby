import { headerAction, named } from "~/domains/plugin-helpers";
import { defineEntityWebPlugin } from "~/entity/plugin-types";

export const plugin = defineEntityWebPlugin("vendorAccount")({
  headerAction: headerAction<"vendorAccount">(() =>
    named(
      import("~/domains/browser-companion/ui/chrome-actions"),
      "VendorAccountHeaderActions",
    ),
  ),
});
