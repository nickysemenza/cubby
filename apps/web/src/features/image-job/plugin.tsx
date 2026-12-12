import { defineEntityWebPlugin } from "~/entity/plugin-types";

import { reportDetailSlot } from "../plugin-helpers";

export const plugin = defineEntityWebPlugin("imageJob")({
  detailSlots: {
    attempts: reportDetailSlot<"imageJob">("imageJob.attempts"),
  },
});
