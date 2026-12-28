import { lazy } from "react";

import { named } from "~/domains/plugin-helpers";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";

export const plugin = defineEntityWebPlugin("place")({
  detailSlots: {
    "place-outings": implemented({
      component: lazy(() => named(import("./slots"), "PlaceOutingsSlot")),
      create: ({ id }) => ({
        entity: "outing",
        operation: "create",
        intent: "full",
        seed: { placeId: id },
      }),
    }),
  },
});
