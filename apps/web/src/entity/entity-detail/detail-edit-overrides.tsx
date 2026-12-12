import { useNavigate } from "@tanstack/react-router";
import { type ComponentType, useEffect } from "react";

import { entityDetailParams } from "~/entity/entities";
import { getEntityWebPlugin } from "~/entity/plugin-registry";

import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";

/** Rendered while the hero's Edit action is open; the override owns the surface. */
export type DetailEditOverride<TRecord> = ComponentType<{
  record: TRecord;
  onClose: () => void;
}>;

/**
 * Recipe editing is a page-level workflow (`?edit=true` on the recipe route
 * swaps the whole body for `EditRecipeForm`), not a dialog.
 */
export function RecipeEditRedirect({
  record,
  onClose,
}: {
  record: DetailRecordOf<"recipe">;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  useEffect(() => {
    void navigate({
      to: "/recipes/$shortcode",
      params: entityDetailParams(record.id),
      search: { edit: true },
    });
    onClose();
  }, [navigate, onClose, record.id]);
  return null;
}

/** The edit override for one entity, read from its loaded `EntityWebPlugin`. */
export const detailEditOverrideFor = (
  entity: GenericDetailEntity,
): DetailEditOverride<never> | undefined =>
  getEntityWebPlugin(entity)?.detailEditOverride;
