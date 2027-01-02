import type { ListSlotId } from "@cubby/schemas/entity-manifest";
import type { GardenCropKey } from "@cubby/schemas/garden-guide";
import {
  locationShortcode,
  plantShortcode,
  type PlantShortcode,
} from "@cubby/schemas/identifiers";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo } from "react";

import { entityCalendar } from "~/domains/calendar/ui/entity-calendar";
import { entityDetailFor } from "~/entity/entity-detail";
import type {
  ListSlotComponent,
  ListSlotProps,
} from "~/entity/entity-list/list-slot-types";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Stack } from "~/ui/surfaces/stack";

function parseYear(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 2000 && parsed <= 2100
    ? parsed
    : undefined;
}

function yearFromDate(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^(\d{4})-\d{2}-\d{2}$/.exec(value);
  return match ? parseYear(match[1]) : undefined;
}

function singleSearchToken(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    return value.length === 1 && typeof value[0] === "string"
      ? value[0]
      : undefined;
  }
  if (typeof value !== "string") return undefined;
  const parts = value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length === 1 ? parts[0] : undefined;
}

export function gardenPlanHandoffSearch(
  search: ListSlotProps["search"],
  options?: { crop?: GardenCropKey; currentYear?: number },
): {
  mode: "plan";
  year: number;
  location?: ReturnType<typeof locationShortcode.parse>;
  crop?: GardenCropKey;
} {
  const year =
    parseYear(search.year) ??
    yearFromDate(search.sowedFrom) ??
    yearFromDate(search.activeFrom) ??
    options?.currentYear ??
    new Date().getUTCFullYear();
  const locationCandidate = singleSearchToken(
    search.locationId ?? search.location,
  );
  const location = locationShortcode.safeParse(locationCandidate).data;
  return {
    mode: "plan",
    year,
    ...(location ? { location } : {}),
    ...(options?.crop ? { crop: options.crop } : {}),
  };
}

function PlantingsScheduleHandoffView({
  search,
  crop,
  ready,
}: {
  search: ListSlotProps["search"];
  crop: GardenCropKey | undefined;
  ready: boolean;
}) {
  const navigate = useNavigate();
  const target = useMemo(
    () => gardenPlanHandoffSearch(search, { crop }),
    [crop, search],
  );

  useEffect(() => {
    if (!ready) return;
    void navigate({
      to: "/garden",
      search: target,
      replace: true,
    });
  }, [navigate, ready, target]);

  return (
    <Stack gap="sm" className="py-4">
      <Description>
        The annual planting plan lives in Garden → Plan for {target.year}.
      </Description>
      <div>
        <Button
          variant="outline"
          size="sm"
          render={<Link to="/garden" search={target} />}
        >
          Open Garden plan ({target.year})
        </Button>
      </div>
    </Stack>
  );
}

function PlantingsScheduleHandoffWithPlant({
  search,
  plantId,
}: {
  search: ListSlotProps["search"];
  plantId: PlantShortcode;
}) {
  const plantQuery = useQuery(entityDetailFor("plant").queryOptions(plantId));
  return (
    <PlantingsScheduleHandoffView
      search={search}
      crop={plantQuery.data?.gardenGuideKey ?? undefined}
      ready={!plantQuery.isPending}
    />
  );
}

/**
 * Plantings no longer renders a second ScheduleGrid. Selecting Schedule hands
 * off to Garden → Plan while preserving the selected year and active bed/crop.
 */
export function PlantingsScheduleHandoff({ search }: ListSlotProps) {
  const singlePlantId = useMemo(
    () => plantShortcode.safeParse(singleSearchToken(search.plantId)).data,
    [search.plantId],
  );
  if (singlePlantId) {
    return (
      <PlantingsScheduleHandoffWithPlant
        search={search}
        plantId={singlePlantId}
      />
    );
  }
  return (
    <PlantingsScheduleHandoffView search={search} crop={undefined} ready />
  );
}

export const plantingListSlots = {
  calendar: entityCalendar("planting"),
  schedule: PlantingsScheduleHandoff,
} satisfies Record<ListSlotId<"planting">, ListSlotComponent>;
