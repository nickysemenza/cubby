import {
  collectionAction,
  detailSlot,
  listSlotsFrom,
  named,
} from "~/domains/plugin-helpers";
import {
  defineEntityAction,
  lazyEntityActionModule,
} from "~/entity/actions/entity-action-definition";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";

import { locationListRenderers } from "./list-renderers";

const locationList = listSlotsFrom(() =>
  import("./list-slots").then((m) => m.locationListSlots),
);

const inventoryLocation = lazyEntityActionModule(
  () => import("~/domains/inventory/ui/inventory-location-entity-actions"),
);

export const locationEntityActions = [
  defineEntityAction({
    id: "print-location-labels",
    readFields: ["type"],
    verb: "printLabel",
    entities: ["location"],
    arity: "both",
    surfaces: ["row", "selection", "inspector", "detail"],
    group: "organize",
    priority: 100,
    placement: { inspector: "overflow", detail: "overflow" },
    preserveSelection: true,
    ...inventoryLocation((m) => m.usePrintLocationLabelsAction),
  }),
  defineEntityAction({
    id: "move-location-under",
    readFields: ["parent"],
    verb: "moveUnder",
    entities: ["location"],
    arity: "both",
    surfaces: ["row", "selection"],
    group: "organize",
    priority: 200,
    ...inventoryLocation((m) => m.useMoveLocationUnderAction),
  }),
] as const;

export const plugin = defineEntityWebPlugin("location")({
  detailSlots: {
    "contents-valuation": detailSlot(() =>
      named(import("./slots"), "LocationContentsValuation"),
    ),
    "ai-description": detailSlot(() =>
      named(import("./slots"), "LocationAiDescription"),
    ),
  },
  listSlots: {
    gallery: locationList("gallery"),
    visualizations: locationList("visualizations"),
  },
  collectionActions: {
    analyzeLocation: collectionAction<"location">(() =>
      named(import("./slots"), "AnalyzeLocationAction"),
    ),
  },
  listRenderers: {
    "product-link": implemented(locationListRenderers["product-link"]),
    "valuation-summary": implemented(
      locationListRenderers["valuation-summary"],
    ),
  },
  entityActions: locationEntityActions,
});
