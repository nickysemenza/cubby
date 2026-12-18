import { detailSlot, named } from "~/domains/plugin-helpers";
import { defineEntityWebPlugin } from "~/entity/plugin-types";

export const plugin = defineEntityWebPlugin("place")({
  detailSlots: {
    "place-outings": detailSlot(() =>
      named(import("./slots"), "PlaceOutingsSlot"),
    ),
  },
});
