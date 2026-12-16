import { lazy } from "react";

import { detailSlot, headerAction, named } from "~/domains/plugin-helpers";
import { defineEntityAction } from "~/entity/actions/entity-action-definition";
import { useDeleteCookbookEntityAction } from "~/entity/actions/specialist-lifecycle-entity-actions";
import { defineEntityWebPlugin } from "~/entity/plugin-types";

export const plugin = defineEntityWebPlugin("cookbook")({
  detailSlots: {
    toc: detailSlot(() => named(import("./slots"), "CookbookContents")),
    "import-progress": detailSlot(() =>
      named(import("./slots"), "CookbookImportProgress"),
    ),
  },
  headerAction: headerAction<"cookbook">(() =>
    named(import("./slots"), "CookbookActions"),
  ),
  detailEditOverride: lazy(() =>
    named(import("./cookbook-edit-dialog"), "CookbookEditDialog"),
  ),
  entityActions: [
    defineEntityAction({
      verb: "delete",
      entities: ["cookbook"],
      arity: "single",
      surfaces: ["row", "selection", "inspector", "detail"],
      group: "destructive",
      priority: 100,
      use: () => useDeleteCookbookEntityAction(),
    }),
  ],
});
