import { fieldValueOf } from "@cubby/schemas/field-envelope";

import { FieldEnumValue } from "~/domains/fields/ui/field-enum-value";
import { ChangeSpending } from "~/domains/finance/ui/change-spending";
import { VendorClassification } from "~/domains/finance/ui/spending-classification-review";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { SpendingCategoryLabel } from "~/entity/presentation/spending-category-label";
import { Facts } from "~/ui/domain/facts";
import { NoneValue } from "~/ui/primitives/none-value";

type VendorSlot = DetailSlotComponent<"vendor">;

/** What kind of merchant this is, and the category its expenses can inherit. */
export const VendorSpending: VendorSlot = ({ record }) => {
  const category = fieldValueOf(record.fields.defaultSpendingCategoryId);
  return (
    <Facts
      layout="list"
      facts={[
        {
          label: "Default category",
          value: category ? (
            <SpendingCategoryLabel
              id={category}
              name={record.defaultSpendingCategoryName}
              emoji={record.defaultSpendingCategoryEmoji}
            />
          ) : (
            <NoneValue />
          ),
        },
        {
          label: "Merchant context",
          value: (
            <FieldEnumValue
              entity="vendor"
              field="spendingProfile"
              value={
                fieldValueOf(record.fields.spendingProfile) ?? "unspecified"
              }
            />
          ),
        },
      ]}
    />
  );
};

export const ChangeVendorSpending: VendorSlot = ({ record }) => (
  <ChangeSpending>
    <VendorClassification record={record} />
  </ChangeSpending>
);
