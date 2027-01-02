import type { EntityRef } from "@cubby/schemas/entity";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { useCallback, useMemo } from "react";

import type { ScheduleRow } from "~/domains/schedule/ui/schedule-grid";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import {
  entityDisplayImageKey,
  useEntityDisplayImages,
} from "~/entity/entity-media/entity-display-images";
import { plantingGuides } from "~/lib/garden-guides";
import { ExternalLinkText } from "~/ui/primitives/external-link";

export function usePlantingScheduleLabel(
  rows: readonly ScheduleRow[],
  plantings: readonly (Pick<ListRowOf<"planting">, "id"> & {
    fields: Pick<ListRowOf<"planting">["fields"], "displayImages">;
  })[],
) {
  const seeded = useMemo(
    () =>
      Object.fromEntries(
        plantings.map((planting) => [
          entityDisplayImageKey({
            entityKind: "planting",
            entityId: planting.id,
          }),
          fieldValueOf(planting.fields.displayImages)?.[0] ?? null,
        ]),
      ),
    [plantings],
  );
  const refs = useMemo<EntityRef[]>(
    () =>
      rows.flatMap((row) =>
        row.id.startsWith("location:") && row.id !== "location:unplaced"
          ? [{ entityKind: "location", entityId: row.id.slice(9) }]
          : [],
      ),
    [rows],
  );
  const images = useEntityDisplayImages(refs, seeded);
  return useCallback(
    (row: ScheduleRow) => {
      if (row.id.startsWith("guide:")) {
        const source = plantingGuides.sources.find(
          (entry) => entry.id === row.id.split(":")[2],
        );
        if (source)
          return (
            <ExternalLinkText
              href={source.url}
              truncate
              title={source.name}
              className="text-link hover:text-link hover:underline focus-visible:underline"
            >
              {row.name}
            </ExternalLinkText>
          );
      }
      if (row.id.startsWith("planting:")) {
        const id = row.id.slice("planting:".length);
        return (
          <EntityRefLink
            entity="planting"
            data={{ id, name: row.name }}
            displayImage={
              images[
                entityDisplayImageKey({ entityKind: "planting", entityId: id })
              ] ?? null
            }
          />
        );
      }
      if (row.id.startsWith("location:") && row.id !== "location:unplaced") {
        const id = row.id.slice("location:".length);
        return (
          <EntityRefLink
            entity="location"
            data={{ id, name: row.name }}
            displayImage={
              images[
                entityDisplayImageKey({ entityKind: "location", entityId: id })
              ] ?? null
            }
          />
        );
      }
      return row.name;
    },
    [images],
  );
}
