import { defineEntityWebPlugin } from "~/entity/plugin-types";

import { detailSlot, named } from "../plugin-helpers";

export const plugin = defineEntityWebPlugin("device")({
  detailSlots: {
    installs: detailSlot(() => named(import("./installs"), "DeviceInstalls")),
    notifications: detailSlot(() =>
      named(import("./notifications"), "DeviceNotifications"),
    ),
  },
});
