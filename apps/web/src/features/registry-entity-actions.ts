import { use } from "react";

import {
  INVENTORY_DIALOG_READ_FIELDS,
  EXPENSE_MARK_PURCHASED_READ_FIELDS,
  EXPENSE_RECEIVE_READ_FIELDS,
} from "~/entity/actions/action-read-fields";
import { defineEntityAction } from "~/entity/actions/entity-action-definition";
import type { EntityActionHandles } from "~/entity/actions/entity-actions";

function actionModule<M>(load: () => Promise<M>) {
  let module: M | undefined;
  let pending: Promise<M> | undefined;
  const preload = () =>
    (pending ??= load().then((loaded) => (module = loaded)));
  return (hook: (module: M) => () => EntityActionHandles) => ({
    preload,
    use: () => hook(module ?? use(preload()))(),
  });
}

// Query planning needs readFields synchronously. Load the hooks and dialogs
// only when the matching entity actually mounts its actions.
const recipe = actionModule(() => import("./recipe/recipe-entity-actions"));
const recipeEntityActionDefinitions = [
  defineEntityAction({
    verb: "duplicate",
    entities: ["recipe"],
    arity: "single",
    surfaces: ["row", "inspector", "detail"],
    group: "primary",
    priority: 100,
    ...recipe((m) => m.useDuplicateRecipeEntityAction),
  }),
] as const;

const inventoryLocation = actionModule(
  () => import("./inventory/inventory-location-entity-actions"),
);
const inventoryLocationEntityActionDefinitions = [
  defineEntityAction({
    id: "move-inventory",
    readFields: INVENTORY_DIALOG_READ_FIELDS,
    verb: "moveTo",
    entities: ["inventory"],
    arity: "both",
    surfaces: ["row", "selection", "inspector", "detail"],
    group: "organize",
    priority: 100,
    ...inventoryLocation((m) => m.useMoveInventoryEntityAction),
  }),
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

const discard = actionModule(
  () => import("./inventory/discard-inventory-action"),
);
const discardInventoryActionDefinition = defineEntityAction({
  readFields: INVENTORY_DIALOG_READ_FIELDS,
  verb: "discard",
  // `inventory`, not `product`: an entry names its amount and its shelf, so a
  // selection of entries is already a complete instruction. A product row is
  // not — a product on two shelves still owes a per-row choice — which is why
  // `productlist` keeps its own single-row discard and this never reaches it.
  entities: ["inventory"],
  arity: "both",
  group: "lifecycle",
  priority: 100,
  // Cancelling staged discard details leaves selection intact.
  preserveSelection: true,
  ...discard((m) => m.useDiscardInventoryAction),
});

const receive = actionModule(() => import("./expense/receive-expense-action"));
const receiveExpenseActionDefinition = defineEntityAction({
  verb: "receive",
  entities: ["expense"],
  arity: "single",
  surfaces: ["row", "inspector", "detail"],
  group: "primary",
  priority: 45,
  readFields: EXPENSE_RECEIVE_READ_FIELDS,
  ...receive((m) => m.useReceiveExpenseAction),
});

const tracker = actionModule(() => import("./task/tracker-entity-actions"));
const markExpensePurchasedActionDefinition = defineEntityAction({
  readFields: EXPENSE_MARK_PURCHASED_READ_FIELDS,
  verb: "markPurchased",
  entities: ["expense"],
  arity: "single",
  surfaces: ["row", "inspector", "detail"],
  group: "primary",
  priority: 50,
  ...tracker((m) => m.useMarkExpensePurchasedAction),
});

const createProjectFromTasksActionDefinition = defineEntityAction({
  id: "create-project",
  verb: "createProjectFrom",
  entities: ["task"],
  arity: "both",
  surfaces: ["selection"],
  group: "organize",
  priority: 500,
  preserveSelection: true,
  ...tracker((m) => m.useCreateProjectFromTasksAction),
});

const addToInventory = actionModule(
  () => import("./product/add-to-inventory-action"),
);
const addToInventoryActionDefinition = defineEntityAction({
  verb: "addToInventory",
  entities: ["product"],
  // A selection shares its location while retaining per-row quantities.
  arity: "both",
  // Cancelling the staged location and quantities leaves selection intact.
  preserveSelection: true,
  group: "primary",
  priority: 100,
  surfaces: ["row", "selection", "inspector", "detail", "palette-quick"],
  ...addToInventory((m) => m.useAddToInventoryAction),
});

export const featureEntityActions = {
  addToInventory: addToInventoryActionDefinition,
  discardInventory: discardInventoryActionDefinition,
  recipe: recipeEntityActionDefinitions,
  inventoryLocation: inventoryLocationEntityActionDefinitions,
  markExpensePurchased: markExpensePurchasedActionDefinition,
  receiveExpense: receiveExpenseActionDefinition,
  createProjectFromTasks: createProjectFromTasksActionDefinition,
};
