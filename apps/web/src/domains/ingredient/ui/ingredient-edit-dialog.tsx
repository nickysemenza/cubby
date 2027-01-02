import { FoodEditImpactBanner } from "~/domains/nutrition/ui/food-edit-impact-banner";
import { FoodEditUndoBanner } from "~/domains/nutrition/ui/food-edit-undo-banner";
import { EntityEditDialog } from "~/entity/editing/entity-edit-dialog";
import type { DetailEditOverride } from "~/entity/entity-detail/detail-edit-overrides";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { Stack } from "~/ui/surfaces/stack";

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
      <Stack gap="sm">
        <FoodEditImpactBanner
          subject={{ kind: "ingredient", ingredientId: record.id }}
        />
        <FoodEditUndoBanner
          subject={{ kind: "ingredient", ingredientId: record.id }}
        />
      </Stack>
    }
  />
);
