import { detailSlot, named } from "~/domains/plugin-helpers";
import { defineEntityWebPlugin } from "~/entity/plugin-types";

export const plugin = defineEntityWebPlugin("deviceInstall")({
  detailSlots: {
    notifications: detailSlot(() =>
      named(
        import("~/domains/device/ui/notifications"),
        "DeviceInstallNotifications",
      ),
    ),
  },
});
