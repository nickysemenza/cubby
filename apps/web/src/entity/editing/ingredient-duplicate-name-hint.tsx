import { useDebouncedValue } from "@tanstack/react-pacer";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityListFor } from "~/entity/entity-list";
import {
  entityDisplayImageKey,
  useEntityDisplayImages,
} from "~/entity/entity-media/entity-display-images";
import { Description } from "~/ui/primitives/description";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import type { EntityEditorFieldsProps } from "./editor-presentations";

/**
 * Live duplicate-name check for ingredient CREATE only — an edit dialog
 * watches the same field but starting from the record's own name, which
 * would otherwise flag itself as a duplicate on every keystroke. Reuses
 * `ingredient.list`'s name filter (the same fuzzy search the pickers use).
 */
export function IngredientDuplicateNameHint({ form }: EntityEditorFieldsProps) {
  const name = z.string().catch("").parse(form.watch("name"));
  const [debouncedName] = useDebouncedValue(name, { wait: 300 });
  const trimmed = debouncedName.trim();
  const enabled = trimmed.length >= 2;

  const { data } = useQuery({
    ...entityListFor("ingredient").queryOptions({
      filters: { nameFilter: trimmed },
      pagination: { pageIndex: 0, pageSize: 5 },
    }),
    enabled,
  });

  const matches = useMemo(() => data?.items ?? [], [data?.items]);
  const matchRefs = useMemo(
    () =>
      matches.map((match) => ({
        entityKind: "ingredient" as const,
        entityId: match.id,
      })),
    [matches],
  );
  const displayImages = useEntityDisplayImages(matchRefs);
  if (!enabled || matches.length === 0) return null;

  const lower = trimmed.toLowerCase();
  const exact = matches.some(
    (m) =>
      m.name.toLowerCase() === lower ||
      m.aliases.some((a) => a.toLowerCase() === lower),
  );

  return (
    <Stack gap="xs">
      <Description size="xs" className={exact ? "text-warning-ink" : undefined}>
        {exact
          ? "An ingredient with this name already exists — did you mean to use it?"
          : "Similar ingredients already exist. Use one of these instead of creating a duplicate?"}
      </Description>
      <Row gap="xs" wrap>
        {matches.map((m) => (
          <EntityRefLink
            displayImage={
              displayImages[
                entityDisplayImageKey({
                  entityKind: "ingredient",
                  entityId: m.id,
                })
              ] ?? null
            }
            key={m.id}
            entity="ingredient"
            data={{ name: m.name, id: m.id }}
          />
        ))}
      </Row>
    </Stack>
  );
}
