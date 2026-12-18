import { detailSlot, named } from "~/domains/plugin-helpers";
import { defineEntityWebPlugin } from "~/entity/plugin-types";

export const plugin = defineEntityWebPlugin("outing")({
  detailSlots: {
    "outing-sets-attendance": detailSlot(() =>
      named(import("./slots"), "OutingSetsAttendanceSlot"),
    ),
  },
});
