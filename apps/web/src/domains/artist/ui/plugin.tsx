import { detailSlot, named } from "~/domains/plugin-helpers";
import { defineEntityWebPlugin } from "~/entity/plugin-types";

export const plugin = defineEntityWebPlugin("artist")({
  detailSlots: {
    "artist-activity": detailSlot(() =>
      named(import("./slots"), "ArtistActivitySlot"),
    ),
  },
});
