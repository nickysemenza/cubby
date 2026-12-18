import { fieldValueOf } from "@cubby/schemas/field-envelope";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { TagPills } from "~/entity/components/tag-pills";
import { createCubbyColumnCollection } from "~/ui/data-ink/table/table-features";
import { NoneValue } from "~/ui/primitives/none-value";

import type { ListRenderer } from "../list-renderer-types";

const usdaFoodLink: ListRenderer<"product"> = (helper) =>
  createCubbyColumnCollection((add) => {
    add(
      helper.display({
        id: "food",
        header: "USDA Food",
        // No mobile slot: a display column escapes the model's empty-value
        // check, and most products have no USDA link.
        meta: { className: "w-32" },
        cell: ({ row }) => {
          const food = fieldValueOf(row.original.fields.food);
          return food ? (
            <EntityRefLink entity="usda-food" data={food} />
          ) : (
            <NoneValue />
          );
        },
      }),
    );
  });

// Read-only: the Tags filter spec declares `columnId: "tags"`, and the
// header-filter machinery needs a real column to hang on.
const tagLinks: ListRenderer<"product"> = (helper) =>
  createCubbyColumnCollection((add) => {
    add(
      helper.accessor(
        (row) => {
          // SAFETY: a row from a narrower projection (a relation preview, a
          // search hit) carries no tags field; it reads as no tags.
          const tags = row.fields.tags as typeof row.fields.tags | undefined;
          return (tags && fieldValueOf(tags)) ?? [];
        },
        {
          id: "tags",
          header: "Tags",
          meta: { className: "w-40" },
          cell: (info) => {
            const tags = info.getValue();
            if (!tags.length) return <NoneValue />;
            return <TagPills tags={tags} entity="product" surface="list" />;
          },
        },
      ),
    );
  });

export const productListRenderers = {
  "usda-food-link": usdaFoodLink,
  "tag-links": tagLinks,
} as const;
