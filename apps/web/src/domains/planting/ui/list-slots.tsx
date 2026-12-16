import type { ListSlotId } from "@cubby/schemas/entity-manifest";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";

import { entityCalendar } from "~/domains/calendar/ui/entity-calendar";
import {
  plantingScheduleRows,
  yearWindow,
} from "~/domains/garden/ui/garden-schedule";
import { usePlantingScheduleLabel } from "~/domains/garden/ui/planting-schedule-label";
import { ScheduleGrid } from "~/domains/schedule/ui/schedule-grid";
import type {
  ListSlotComponent,
  ListSlotProps,
} from "~/entity/entity-list/list-slot-types";
import { useAllEntityRecords } from "~/entity/hooks/use-all-entity-records";
import { usePageCount } from "~/entity/page/page";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { PrevNextButtons } from "~/ui/surfaces/prev-next-buttons";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

function searchYear(value: ListSlotProps["search"]["year"]): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 2000 && parsed <= 2100
    ? parsed
    : new Date().getUTCFullYear();
}

function PlantingsScheduleSlot({ search, navigate }: ListSlotProps) {
  const year = searchYear(search.year);
  const plantingRead = useAllEntityRecords("planting");
  const plantRead = useAllEntityRecords("plant");
  usePageCount(plantingRead.totalCount);
  const guideKeyByPlant = useMemo(
    () =>
      new Map(
        plantRead.records.map((plant) => [plant.id, plant.gardenGuideKey]),
      ),
    [plantRead.records],
  );
  const rows = useMemo(
    () => plantingScheduleRows(plantingRead.records, year, guideKeyByPlant),
    [plantingRead.records, year, guideKeyByPlant],
  );
  const window = useMemo(() => yearWindow(year), [year]);
  const scheduleLabel = usePlantingScheduleLabel(rows, plantingRead.records);

  return (
    <Stack gap="md">
      <Row align="center" justify="between" className="flex-wrap gap-2">
        <div>
          <h2 className="text-sm font-semibold">Planting schedule</h2>
          <Description size="xs">
            Grouped by current location. Recorded dates, expected harvests,
            cited recommendations, and free-text plans stay distinct.
          </Description>
        </div>
        <Row align="center" gap="sm">
          <PrevNextButtons
            previous={{
              label: "Previous year",
              disabled: year <= 2000,
              onClick: () => navigate({ year: year - 1 }),
            }}
            next={{
              label: "Next year",
              disabled: year >= 2100,
              onClick: () => navigate({ year: year + 1 }),
            }}
          >
            <span className="min-w-12 text-center text-sm tabular-nums">
              {year}
            </span>
          </PrevNextButtons>
          <Button
            variant="outline"
            size="sm"
            render={<Link to="/garden" search={{ year }} />}
          >
            Garden workbench
          </Button>
        </Row>
      </Row>
      {plantingRead.error || plantRead.error ? (
        <ErrorDisplay
          error={plantingRead.error ?? plantRead.error}
          title="garden records"
          onRetry={() => {
            void plantingRead.refetch();
            void plantRead.refetch();
          }}
        />
      ) : plantingRead.isLoading || plantRead.isLoading ? (
        <p className="text-sm text-muted-foreground">
          Loading the complete schedule… {plantingRead.records.length}
          {plantingRead.totalCount != null
            ? ` of ${plantingRead.totalCount}`
            : ""}{" "}
          plantings
        </p>
      ) : (
        <>
          <ScheduleGrid
            rows={rows}
            window={window}
            ariaLabel={`Planting schedule for ${year}`}
            renderLabel={scheduleLabel}
          />
        </>
      )}
    </Stack>
  );
}

export const plantingListSlots = {
  calendar: entityCalendar("planting"),
  schedule: PlantingsScheduleSlot,
} satisfies Record<ListSlotId<"planting">, ListSlotComponent>;
