import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { useQueryClient } from "@tanstack/react-query";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { entityLabel } from "~/entity/entities";
import { entityDetailFor } from "~/entity/entity-detail";
import { entityMetadataQueryOptions } from "~/entity/metadata";
import type { ComboboxItem, PickerEntity } from "~/ui/forms/combobox-types";

import {
  buildPickerDetailItem,
  pickerDetailUsesMetadata,
} from "./combobox-builders";

/**
 * A roster row can stand for the selection only when it is the record's own
 * row: an AI suggestion seed or a `{ id, name: id }` placeholder lacks the
 * picture (and a placeholder lacks the name), so it is resolved too.
 */
function isComplete(
  item: ComboboxItem | undefined,
  id: string,
  entity: PickerEntity,
) {
  // Only a code of this entity is resolvable; a name-keyed row (the expense
  // vendor) stands for itself.
  if (parseShortcode(id)?.type !== entity) return true;
  if (!item || item.pending || item.name === item.id) return false;
  return item.thumb != null;
}

/**
 * The selected records for stored ids, never their codes. Rows the caller
 * already holds are used as-is; every other id is read by its detail query
 * (cached and batched by the operation transport) and built with the entity's
 * own picker builder, independent of any candidate scope. While a read is in
 * flight the row is `pending`; a failed read names the failure without
 * dropping the stored id. A row the caller held keeps its `presentation`
 * (e.g. a pinned "Suggested" group) on the resolved record.
 */
export function useSelectedPickerItems(
  entity: PickerEntity | undefined,
  ids: readonly string[],
  known: readonly ComboboxItem[],
): ComboboxItem[] {
  const queryClient = useQueryClient();
  const byId = useMemo(
    () => new Map(known.map((item) => [item.id, item])),
    [known],
  );
  const unresolved = entity
    ? [...new Set(ids)].filter((id) => !isComplete(byId.get(id), id, entity))
    : [];
  const needsMetadata =
    entity !== undefined && pickerDetailUsesMetadata(entity);
  const metadata = useQuery({
    ...entityMetadataQueryOptions(entity ?? "product"),
    enabled: needsMetadata && unresolved.length > 0,
  });
  const results = useQueries({
    queries: entity
      ? unresolved.map((id) => entityDetailFor(entity).queryOptions(id))
      : [],
    combine: (entries) =>
      entries.map(({ data, isError, error }) => ({ data, isError, error })),
  });
  return ids.map((id) => {
    const held = byId.get(id);
    const index = unresolved.indexOf(id);
    if (!entity || index < 0) return held ?? { id, name: id };
    const result = results[index];
    // A detail read answers `null` for a record that no longer exists (a
    // stale suggestion, a deleted reference): name the gap, keep the id.
    if (result?.data === null) {
      return {
        id,
        unavailable: true,
        name: `Missing ${entityLabel(entity).toLowerCase()}`,
        presentation: held?.presentation,
      };
    }
    if ((!needsMetadata || metadata.data) && result?.data !== undefined) {
      const built = buildPickerDetailItem(queryClient, entity, result.data);
      return held?.presentation
        ? { ...built, presentation: held.presentation }
        : built;
    }
    const heldName = held && held.name !== held.id ? held : null;
    const error = result?.error ?? (needsMetadata ? metadata.error : null);
    if (error) {
      return {
        ...heldName,
        id,
        unavailable: true,
        pending: false,
        name:
          heldName?.name ??
          `Couldn't load ${entityLabel(entity).toLowerCase()}`,
        detail: error.message,
        presentation: held?.presentation,
      };
    }
    return heldName ?? { id, name: "", pending: true };
  });
}
