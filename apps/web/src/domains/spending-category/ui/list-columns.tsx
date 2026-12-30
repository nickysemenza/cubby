import { spendingCategoryShortcode } from "@cubby/schemas/identifiers";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { defineCategoryListOverride } from "~/domains/finance/ui/category-list-override";
import { ContributingCategories } from "~/domains/product-category/ui/mapping-workspace";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityDetailFor } from "~/entity/entity-detail";
import { EntityRecordFields } from "~/entity/entity-detail/entity-record-fields";
import type { EntityPreviewRendererProps } from "~/entity/hooks/use-entity-preview";
import { Description } from "~/ui/primitives/description";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Section } from "~/ui/surfaces/section";
import { SidePanel } from "~/ui/surfaces/side-panel";
import { Stack } from "~/ui/surfaces/stack";

function SpendingCategoryInspector({
  preview,
  onClose,
}: EntityPreviewRendererProps) {
  const id = spendingCategoryShortcode.parse(preview.id);
  const record = useQuery(entityDetailFor("spendingCategory").queryOptions(id));
  const bucket = useMemo(
    () => ({
      key: id,
      label: preview.name ?? "Spending category",
      filter: { spendingCategory: id, includeSubSpendingCategories: "true" },
    }),
    [id, preview.name],
  );
  const mappings = record.data ? (record.data.productCategories ?? []) : [];
  return (
    <SidePanel
      label="Spending category inspector"
      title={preview.name ?? "Spending category"}
      onClose={onClose}
    >
      <Stack gap="md" className="p-4">
        <Description>
          All history, including planned. Contributions include this category
          and its descendants.
        </Description>
        <ContributingCategories key={id} bucket={bucket} />
        <Section
          title="Configured incoming mappings"
          headingAs="h3"
          caption="Defaults configured for this category itself. Explicit Expense choices and merchant context can send money elsewhere."
        >
          {record.isPending && <LoadingLine label="Loading category…" />}
          {record.error && <QueryError query={record} />}
          {record.data &&
            (mappings.length ? (
              <ul className="space-y-2 text-sm">
                {mappings.map((mapping) => (
                  <li key={mapping.id}>
                    <EntityRefLink
                      entity="productCategory"
                      id={mapping.id}
                      name={mapping.name}
                    />
                    {!mapping.inherited ? (
                      <>
                        {" "}
                        <span className="text-muted-foreground">Direct</span>
                      </>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <Description>
                No Item categories map directly or by inheritance to this
                category.
              </Description>
            ))}
        </Section>
        {record.data && (
          <Section title="Category and policies" headingAs="h3">
            <EntityRecordFields
              entity="spendingCategory"
              record={record.data}
              fields={[
                "name",
                "parentId",
                "itemizationExpectation",
                "productExpectation",
                "stockTracked",
                "groupOnly",
              ]}
            />
          </Section>
        )}
      </Stack>
    </SidePanel>
  );
}
const PREVIEW = {
  responsiveInspector: true,
  mobileBehavior: "sheet",
  renderInspector: (props: EntityPreviewRendererProps) => (
    <SpendingCategoryInspector {...props} />
  ),
} as const;

export const spendingCategoryListOverride = defineCategoryListOverride({
  entity: "spendingCategory",
  preview: PREVIEW,
  description: (
    <>
      All history, including planned. Net spending includes descendants.
      Mappings counts configured Item categories for each category itself.
    </>
  ),
  columnsBeforeNet: (add, helper) =>
    add(
      helper.accessor((row) => row.productCategories?.length ?? 0, {
        id: "incomingMappings",
        header: "Mappings",
        enableSorting: false,
        meta: { provenance: null, numeric: true },
        cell: ({ getValue }) => getValue(),
      }),
    ),
});
