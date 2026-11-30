import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { Link } from "@tanstack/react-router";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { createCubbyColumnCollection } from "~/ui/data-table/table-features";
import { ChipCluster } from "~/ui/records/chip-cluster";
import { Badge } from "~/ui/reui/badge";
import { NoneValue } from "~/ui/text/none-value";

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
          meta: { className: "w-40", mobile: { slot: "meta", priority: 60 } },
          cell: (info) => {
            const tags = info.getValue();
            if (!tags.length) return <NoneValue />;
            return (
              <ChipCluster
                lines={1}
                limit={2}
                // `stopPropagation`: rows carry the preview onRowClick and
                // TanStack's Link preventDefaults without stopping propagation,
                // so the chip would also open the sheet.
                items={tags.map((tag) => ({
                  key: tag,
                  label: tag,
                  node: (
                    <Link
                      to="/products"
                      search={{ tags: tag }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <Badge variant="outline">{tag}</Badge>
                    </Link>
                  ),
                }))}
              />
            );
          },
        },
      ),
    );
  });

export const productListRenderers = {
  "usda-food-link": usdaFoodLink,
  "tag-links": tagLinks,
} as const;
