import { listSlotsFrom } from "~/domains/plugin-helpers";
import { defineEntityWebPlugin } from "~/entity/plugin-types";

const plantingList = listSlotsFrom(() =>
  import("./list-slots").then((m) => m.plantingListSlots),
);

export const plugin = defineEntityWebPlugin("planting")({
  listSlots: {
    calendar: plantingList("calendar"),
    schedule: plantingList("schedule"),
  },
});
