import { lazy } from "react";

import { named } from "~/domains/plugin-helpers";
import { captureRequest } from "~/entity/editing/editor-requests";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";

export const plugin = defineEntityWebPlugin("outing")({
  detailSlots: {
    "outing-sets-attendance": implemented({
      component: lazy(() =>
        named(import("./slots"), "OutingSetsAttendanceSlot"),
      ),
      create: ({ id }) => captureRequest("expense", { outingId: id }),
      createLabel: "Add expense",
    }),
  },
});
