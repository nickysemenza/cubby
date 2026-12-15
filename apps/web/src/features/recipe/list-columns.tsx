import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { recipeServingBoundsForRead } from "@cubby/schemas/recipe-shared";

import type { ListRowOf } from "~/entity/display/list-renderer-types";
type RecipeListItem = ListRowOf<"recipe">;
import { countLabel } from "@cubby/shared/pluralize";
import { useMemo } from "react";

import { entityMutationOptionsFactory } from "~/entity/entity-contracts";
import { useUpdateMutation } from "~/entity/hooks/use-update-mutation";
import type { EntityListParamsByEntity } from "~/entity/model/list-contracts";
import { buildRecipeKicker } from "~/entity/presentation/recipe-utils";
import { formatYield } from "~/entity/presentation/recipe-yield";
import { EditableCell } from "~/entity/table/editable-cell";
import { EditableTagsCell } from "~/features/recipe/editable-tags-cell";
import { RecipeTag } from "~/features/recipe/recipe-tag";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { ChipCluster } from "~/ui/domain/chip-cluster";
import { NoneValue } from "~/ui/primitives/none-value";

import { defineListOverride } from "../../entity/list-columns/types";

type RecipeFilters = EntityListParamsByEntity["recipe"]["filters"];

const columnHelper = createCubbyColumnHelper<RecipeListItem>();

export const recipeListOverride = defineListOverride<
  RecipeListItem,
  RecipeFilters
>({
  use() {
    const updateRecipeMutation = useUpdateMutation({
      mutationFn: entityMutationOptionsFactory("recipe", "update"),
      entity: "recipe",
    });

    const overrides = useMemo(() => {
      const saveTags = async (
        row: RecipeListItem,
        nextTags: string[] | null,
      ) => {
        await updateRecipeMutation.mutateAsync({
          id: row.id,
          data: { tags: nextTags },
        });
      };
      // Yield falls back to inline-editable `servings` only when the recipe
      // has no structured yield.
      const saveServings = async (
        row: RecipeListItem,
        value: number | null,
      ) => {
        if (row.yield) {
          throw new Error(
            "This recipe has a structured yield — edit servings on its detail page.",
          );
        }
        await updateRecipeMutation.mutateAsync({
          id: row.id,
          data: { servings: value === null ? null : Math.round(value) },
        });
      };
      const renderTags = (tags: string[] | null) => {
        if (!tags?.length) return <NoneValue />;
        return (
          <ChipCluster
            lines={1}
            limit={2}
            items={tags.map((tag) => ({
              key: tag,
              label: tag,
              // The badge never shrinks by default, so a long tag overran
              // its chip slot and the cell clipped both pill edges; let it
              // shrink to the slot and ellipsize its label instead.
              node: (
                <RecipeTag
                  tag={tag}
                  size="sm"
                  className="max-w-full min-w-0 shrink"
                />
              ),
            }))}
          />
        );
      };
      return createCubbyColumnCollection<RecipeListItem>((add) => {
        add(
          columnHelper.accessor((row) => fieldValueOf(row.fields.tags) ?? [], {
            id: "tags",
            header: "Tags",
            enableSorting: true,
            meta: attachCubbyColumnMeta({
              className: "w-48",
            }),
            cell: (info) => {
              const recipe = info.row.original;
              return (
                <EditableTagsCell
                  value={fieldValueOf(recipe.fields.tags) ?? null}
                  renderValue={renderTags}
                  onSave={(nextTags) => saveTags(recipe, nextTags)}
                />
              );
            },
          }),
        );
        // Accessor (not display) so it sorts server-side on `servings`.
        add(
          columnHelper.accessor(
            (row) => {
              const effectiveRowServings = fieldValueOf(row.fields.servings);
              return effectiveRowServings ?? undefined;
            },
            {
              id: "servings",
              meta: attachCubbyColumnMeta({
                numeric: true,
                className: "w-24",
              }),
              cell: (info) => {
                const recipe = info.row.original;
                // A structured yield is owned by the detail page's editor.
                if (recipe.yield) {
                  const servings = recipeServingBoundsForRead(recipe);
                  if (!servings) return formatYield(recipe.yield);
                  return buildRecipeKicker({
                    yield: recipe.yield,
                    servings,
                  }).join(" · ");
                }
                return (
                  <EditableCell
                    value={fieldValueOf(recipe.fields.servings)}
                    config={{ type: "number" }}
                    renderValue={(servings) =>
                      servings == null ? (
                        <NoneValue />
                      ) : (
                        countLabel(servings, "serving")
                      )
                    }
                    onSave={(newValue) => saveServings(recipe, newValue)}
                  />
                );
              },
            },
          ),
        );
      });
      // oxlint-disable-next-line react/exhaustive-deps -- updateRecipeMutation changes every render but is functionally stable
    }, []);

    const list = useMemo(
      () => ({
        deletable: true as const,
      }),
      [],
    );
    return { overrides, list };
  },
});
