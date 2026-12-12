import { defineEntityWebPlugin } from "~/entity/plugin-types";

import { detailSlot, named } from "../plugin-helpers";

export const plugin = defineEntityWebPlugin("deviceInstall")({
  detailSlots: {
    notifications: detailSlot(() =>
      named(import("../device/notifications"), "DeviceInstallNotifications"),
    ),
  },
});
