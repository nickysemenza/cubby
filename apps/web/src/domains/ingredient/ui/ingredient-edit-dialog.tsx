import { FoodEditImpactBanner } from "~/domains/nutrition/ui/food-edit-impact-banner";
import { EntityEditDialog } from "~/entity/editing/entity-edit-dialog";
import type { DetailEditOverride } from "~/entity/entity-detail/detail-edit-overrides";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";

export const IngredientEditDialog: DetailEditOverride<
  DetailRecordOf<"ingredient">
> = ({ record, onClose }) => (
  <EntityEditDialog<"ingredient">
    open
    onOpenChange={(open) => {
      if (!open) onClose();
    }}
    request={{
      entity: "ingredient",
      operation: "update",
      intent: "full",
      record,
    }}
    evidence={
      <FoodEditImpactBanner
        subject={{ kind: "ingredient", ingredientId: record.id }}
      />
    }
  />
);
