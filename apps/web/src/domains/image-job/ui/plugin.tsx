import { reportDetailSlot } from "~/domains/plugin-helpers";
import { defineEntityWebPlugin } from "~/entity/plugin-types";

export const plugin = defineEntityWebPlugin("imageJob")({
  detailSlots: {
    attempts: reportDetailSlot<"imageJob">("imageJob.attempts"),
  },
});
