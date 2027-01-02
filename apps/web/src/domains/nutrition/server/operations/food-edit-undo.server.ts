import { foodEditUndoContract } from "~/domains/nutrition/food-edit-undo.contract";
import {
  inspectLatestFoodEditUndo,
  retryFoodEditRecalculation,
  undoFoodEditReceipt,
} from "~/domains/nutrition/server/repo/food-edit-undo-engine";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const foodEditUndoHandlers = implementOperationDomain(
  foodEditUndoContract,
  {
    latestFoodEdit: (context, input) =>
      inspectLatestFoodEditUndo(context.db, input.subject),
    undoFoodEdit: (context, input) =>
      undoFoodEditReceipt(
        context.db,
        input,
        context.actorContext,
        context.services,
      ),
    retryFoodEditRecalculation: (context, input) =>
      retryFoodEditRecalculation(context.db, input.subject, context.services),
  },
);
