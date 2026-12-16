import { detailSlot, named } from "~/domains/plugin-helpers";
import { defineEntityWebPlugin } from "~/entity/plugin-types";

export const plugin = defineEntityWebPlugin("device")({
  detailSlots: {
    installs: detailSlot(() => named(import("./installs"), "DeviceInstalls")),
    notifications: detailSlot(() =>
      named(import("./notifications"), "DeviceNotifications"),
    ),
  },
});
