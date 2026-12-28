import { ChangeSpending } from "~/domains/finance/ui/change-spending";
import { ProductCategoryClassification } from "~/domains/finance/ui/spending-classification-review";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { InheritedMarker } from "~/entity/fields/field-resolution";
import { SpendingCategoryLabel } from "~/entity/presentation/spending-category-label";

type CategorySlot = DetailSlotComponent<"productCategory">;

/** Where a category's spending goes, and which category decided it. */
export const CategorySpending: CategorySlot = ({ record }) => {
  const mapping = record.spendingCategoryMapping;
  const category = mapping?.category;
  const source = mapping?.state === "inherited" ? mapping.source : null;
  return (
    <div className="grid min-w-0 justify-items-start gap-1 text-sm">
      {category ? (
        <SpendingCategoryLabel
          id={category.id}
          name={category.name}
          emoji={category.emoji}
        />
      ) : null}
      <span className="text-xs text-muted-foreground">
        {source ? (
          <>
            <InheritedMarker /> Inherited from{" "}
            <EntityRefLink
              entity="productCategory"
              id={source.id}
              name={source.name}
              bare
              className="text-link hover:underline"
            />
          </>
        ) : mapping?.state === "blocked" ? (
          "No spending category, kept unresolved here"
        ) : mapping?.state === "direct" ? (
          "Set on this category"
        ) : (
          "None set here or on a category above"
        )}
      </span>
    </div>
  );
};

export const ChangeCategorySpending: CategorySlot = ({ record }) => (
  <ChangeSpending>
    <ProductCategoryClassification record={record} />
  </ChangeSpending>
);
