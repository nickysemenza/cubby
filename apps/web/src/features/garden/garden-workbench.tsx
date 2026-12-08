import {
  type GardenCropKey,
  type GardenPracticeEntry,
  gardenCropKey,
  gardenCropKeys,
} from "@cubby/schemas/garden-guide";
import { CalendarBlankIcon } from "@phosphor-icons/react/dist/csr/CalendarBlank";
import { ListChecksIcon } from "@phosphor-icons/react/dist/csr/ListChecks";
import { PlantIcon } from "@phosphor-icons/react/dist/csr/Plant";
import { useMemo } from "react";

import {
  type AllEntityRecords,
  useAllEntityRecords,
} from "~/entity/hooks/use-all-entity-records";
import {
  ScheduleGrid,
  type ScheduleRow,
} from "~/features/schedule/schedule-grid";
import { plantingGuides } from "~/lib/garden-guides";
import { gardenPractice, gardenPracticeSources } from "~/lib/garden-practice";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { EmptyState } from "~/ui/primitives/empty-state";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";
import { Toolbar } from "~/ui/surfaces/toolbar";

import {
  cropName,
  guideScheduleRows,
  plantingScheduleRows,
  yearWindow,
} from "./garden-schedule";
import { usePlantingScheduleLabel } from "./planting-schedule-label";

export type GardenMode = "timing" | "practice" | "plan";

const modes: readonly (PickerOption & { value: GardenMode })[] = [
  {
    value: "timing",
    label: "Timing",
    icon: <CalendarBlankIcon className="size-4" />,
  },
  {
    value: "practice",
    label: "Practice",
    icon: <ListChecksIcon className="size-4" />,
  },
  { value: "plan", label: "Plan", icon: <PlantIcon className="size-4" /> },
];

const crops = [...gardenCropKeys].sort((a, b) =>
  cropName(a).localeCompare(cropName(b)),
);
const CROP_OPTIONS: readonly PickerOption[] = [
  { value: "", label: "All crops" },
  ...crops.map((key) => ({ value: key, label: cropName(key) })),
];
const EMPTY_PLANTINGS = [] as const;

const startLabels = {
  direct: "Direct sow",
  tray: "Start in trays",
  indoor: "Start indoors",
  bought: "Buy plants",
} as const;

function maturityText(maturity: GardenPracticeEntry["maturity"]) {
  if (!maturity) return "No estimate";
  const ranges = [
    maturity.fromSow &&
      `${maturity.fromSow[0]}–${maturity.fromSow[1]} days from sow`,
    maturity.fromTransplant &&
      `${maturity.fromTransplant[0]}–${maturity.fromTransplant[1]} days from transplant`,
  ].filter(Boolean);
  return ranges.join("; ") || "No estimate";
}

function MaturityBasis({ sourceId }: { sourceId: string | undefined }) {
  if (!sourceId) return null;
  if (sourceId === "estimate") return <>Household estimate</>;
  const source = gardenPracticeSources.find((entry) => entry.id === sourceId);
  return source ? (
    <a
      href={source.url}
      target="_blank"
      rel="noreferrer"
      className="text-primary hover:underline"
    >
      {source.name}
    </a>
  ) : (
    <>{sourceId}</>
  );
}

function PracticeView({ crop }: { crop?: GardenCropKey }) {
  const selected = crop ? [crop] : crops;
  const rows = selected.map((key) => {
    const practice: GardenPracticeEntry = gardenPractice[key];
    return { key, practice };
  });
  return (
    <Section
      headingAs="h2"
      title="Household practice"
      caption="Start methods and succession intervals are household choices. Maturity ranges cite their own source or say when they are estimates."
    >
      <div className="divide-y divide-border border-y border-border md:hidden">
        {rows.map(({ key, practice }) => (
          <div key={key} className="space-y-1 py-3 text-sm">
            <h3 className="font-semibold">{cropName(key)}</h3>
            <p>
              {practice.starts.map((start) => startLabels[start]).join(" · ")}
            </p>
            <p className="text-muted-foreground">
              {practice.successionWeeks
                ? `Succession every ${practice.successionWeeks} weeks`
                : "No succession interval"}
            </p>
            <p>{maturityText(practice.maturity)}</p>
            <p className="text-xs text-muted-foreground">
              <MaturityBasis sourceId={practice.maturity?.source} />
            </p>
          </div>
        ))}
      </div>
      <StaticTable
        className="hidden md:table"
        rows={rows}
        rowKey={({ key }) => key}
        columns={[
          {
            id: "column-0",
            header: "Crop",
            headClassName: "w-[20%]",
            cellClassName: "font-medium",
            cell: ({ key }) => cropName(key),
          },
          {
            id: "column-1",
            header: "Starts",
            headClassName: "w-[22%]",
            cellClassName: "whitespace-normal",
            cell: ({ practice }) =>
              practice.starts.map((start) => startLabels[start]).join(" · "),
          },
          {
            id: "column-2",
            header: "Succession",
            headClassName: "w-[16%]",
            cell: ({ practice }) =>
              practice.successionWeeks
                ? `Every ${practice.successionWeeks} weeks`
                : "—",
          },
          {
            id: "column-3",
            header: "First harvest",
            headClassName: "w-[27%]",
            cellClassName: "whitespace-normal",
            cell: ({ practice }) => maturityText(practice.maturity),
          },
          {
            id: "column-4",
            header: "Maturity basis",
            headClassName: "w-[15%]",
            cellClassName: "whitespace-normal",
            cell: ({ practice }) => (
              <MaturityBasis sourceId={practice.maturity?.source} />
            ),
          },
        ]}
      />
    </Section>
  );
}

function sourceFromRow(row: ScheduleRow) {
  if (!row.id.startsWith("guide:")) return undefined;
  const sourceId = row.id.split(":")[2];
  return plantingGuides.sources.find((source) => source.id === sourceId);
}

function SourceNotes({ rows }: { rows: readonly ScheduleRow[] }) {
  const sourceIds = new Set(
    rows.flatMap((row) => {
      const source = sourceFromRow(row);
      return source ? [source.id] : [];
    }),
  );
  const sources = plantingGuides.sources.filter((source) =>
    sourceIds.has(source.id),
  );
  if (sources.length === 0) return null;
  return (
    <Section headingAs="h3" title="Guide sources">
      <ul className="space-y-2 text-xs text-muted-foreground">
        {sources.map((source) => (
          <li key={source.id}>
            <a
              href={source.url}
              target="_blank"
              rel="noreferrer"
              className="text-primary hover:underline"
            >
              {source.name}
            </a>
            {source.publishedOrRevised ? ` · ${source.publishedOrRevised}` : ""}
            {` · Reviewed ${source.reviewedAt}`}
            {source.basedOn.length > 0
              ? ` · Based on ${source.basedOn.join(", ")}`
              : ""}
          </li>
        ))}
      </ul>
    </Section>
  );
}

function TimingView({ year, crop }: { year: number; crop?: GardenCropKey }) {
  const rows = useMemo(() => guideScheduleRows(year, crop), [year, crop]);
  const window = useMemo(() => yearWindow(year), [year]);
  const scheduleLabel = usePlantingScheduleLabel(rows, EMPTY_PLANTINGS);
  return (
    <Section
      headingAs="h2"
      title="Cited planting windows"
      caption="Each row preserves one source’s method, microclimate, and month or half-month precision. The year places recurring windows on an axis; it does not turn them into dated household plans."
    >
      <ScheduleGrid
        rows={rows}
        window={window}
        ariaLabel={`Garden guide windows in ${year}`}
        renderLabel={scheduleLabel}
      />
      {rows.length === 0 && (
        <EmptyState size="inline">
          This crop has no cited window for the sunny or Bay Area calendar. Its
          household practice is still available in Practice.
        </EmptyState>
      )}
      <SourceNotes rows={rows} />
    </Section>
  );
}

function PlanView({
  year,
  crop,
  location,
  plantings,
  plants,
}: {
  year: number;
  crop?: GardenCropKey;
  location?: string;
  plantings: AllEntityRecords<"planting">;
  plants: AllEntityRecords<"plant">;
}) {
  const rows = useMemo(() => {
    const keyByPlant = new Map(
      plants.records.map((plant) => [plant.id, plant.gardenGuideKey]),
    );
    const selected = plantings.records.filter(
      (planting) =>
        (!location || planting.locationId === location) &&
        (!crop || keyByPlant.get(planting.plantId) === crop),
    );
    const recorded = plantingScheduleRows(selected, year);
    const guideKeys = crop
      ? [crop]
      : [
          ...new Set(
            selected.flatMap((planting) => {
              const key = keyByPlant.get(planting.plantId);
              return key ? [key] : [];
            }),
          ),
        ];
    const guide = guideKeys.flatMap((key) => guideScheduleRows(year, key));
    return [
      ...(guide.length > 0
        ? [
            {
              id: "section:guide",
              name: "Cited guide windows",
              depth: 0,
              group: true,
              segments: [],
            } satisfies ScheduleRow,
            ...guide.map((row) => ({ ...row, depth: row.depth + 1 })),
          ]
        : []),
      {
        id: "section:recorded",
        name: "Household plantings by current location",
        depth: 0,
        group: true,
        segments: [],
      } satisfies ScheduleRow,
      ...recorded.map((row) => ({ ...row, depth: row.depth + 1 })),
    ];
  }, [crop, location, plantings.records, plants.records, year]);
  const window = useMemo(() => yearWindow(year), [year]);
  const scheduleLabel = usePlantingScheduleLabel(rows, plantings.records);
  const error = plantings.error ?? plants.error;
  return (
    <Section
      headingAs="h2"
      title="Plan comparison"
      caption="Guide windows are cited reference ranges. Sown, transplanted, and finished marks are recorded dates; harvest ranges are derived expectations. Free-text planned windows remain in the undated lane."
    >
      {error ? (
        <ErrorDisplay
          error={error}
          title="garden records"
          onRetry={() => {
            void plantings.refetch();
            void plants.refetch();
          }}
        />
      ) : plantings.isLoading || plants.isLoading ? (
        <p className="text-sm text-muted-foreground">
          Loading the complete comparison… {plantings.records.length}
          {plantings.totalCount != null
            ? ` of ${plantings.totalCount}`
            : ""}{" "}
          plantings, {plants.records.length}
          {plants.totalCount != null ? ` of ${plants.totalCount}` : ""} plants
        </p>
      ) : (
        <>
          <ScheduleGrid
            rows={rows}
            window={window}
            ariaLabel={`Garden plan comparison in ${year}`}
            renderLabel={scheduleLabel}
          />
          {!rows.some((row) => row.id.startsWith("planting:")) && (
            <EmptyState size="inline">
              No plantings with dates in {year} or undated plans match these
              filters.
            </EmptyState>
          )}
          <SourceNotes rows={rows} />
        </>
      )}
    </Section>
  );
}

export function GardenWorkbench({
  mode,
  year,
  crop,
  location,
  onModeChange,
  onYearChange,
  onCropChange,
  onLocationChange,
}: {
  mode: GardenMode;
  year: number;
  crop?: GardenCropKey;
  location?: string;
  onModeChange: (mode: GardenMode) => void;
  onYearChange: (year: number) => void;
  onCropChange: (crop?: GardenCropKey) => void;
  onLocationChange: (location?: string) => void;
}) {
  const planActive = mode === "plan";
  const plantings = useAllEntityRecords("planting", undefined, {
    enabled: planActive,
  });
  const plants = useAllEntityRecords("plant", undefined, {
    enabled: planActive,
  });
  const locationOptions = useMemo((): PickerOption[] => {
    // Location ids are record codes and never shown; a nameless or unloaded
    // location reads as a generic label instead.
    const choices = new Map<string, string>();
    for (const planting of plantings.records) {
      if (planting.locationId)
        choices.set(
          planting.locationId,
          planting.locationName ?? "Unnamed location",
        );
    }
    if (location && !choices.has(location))
      choices.set(location, "Selected location");
    return [
      { value: "", label: "All locations" },
      ...[...choices.entries()]
        .sort((a, b) => a[1].localeCompare(b[1]))
        .map(([id, name]) => ({ value: id, label: name })),
    ];
  }, [location, plantings.records]);
  const yearOptions = useMemo(
    (): PickerOption[] =>
      Array.from({ length: 7 }, (_, index) => year - 3 + index)
        .filter((choice) => choice >= 2000 && choice <= 2100)
        .map((choice) => ({ value: String(choice), label: String(choice) })),
    [year],
  );

  return (
    <Stack gap="lg">
      <Toolbar
        label="Garden workbench"
        className="border-b border-border pb-3"
        start={
          <div className="flex min-w-0 flex-wrap items-end gap-3">
            <Picker
              mode="segmented"
              label="Switch view"
              options={modes}
              value={mode}
              onValueChange={(next) => {
                const choice = modes.find((option) => option.value === next);
                if (choice) onModeChange(choice.value);
              }}
              iconOnlyOnPhone
            />
            <div className="grid min-w-24 gap-1 text-xs text-muted-foreground">
              <span>Year</span>
              <Picker
                mode="choose"
                label="Year"
                options={yearOptions}
                value={String(year)}
                onValueChange={(next) => {
                  if (next) onYearChange(Number(next));
                }}
              />
            </div>
            <div className="grid min-w-44 flex-1 gap-1 text-xs text-muted-foreground md:max-w-60">
              <span>Crop</span>
              <Picker
                label="Crop"
                options={CROP_OPTIONS}
                value={crop ?? ""}
                onValueChange={(next) => {
                  const parsed = gardenCropKey.safeParse(next);
                  onCropChange(parsed.success ? parsed.data : undefined);
                }}
              />
            </div>
            <div className="grid min-w-44 flex-1 gap-1 text-xs text-muted-foreground md:max-w-60">
              <span>Current location</span>
              <Picker
                label="Current location"
                options={locationOptions}
                value={location ?? ""}
                disabled={!planActive}
                onValueChange={(next) => onLocationChange(next || undefined)}
              />
            </div>
          </div>
        }
      />
      {mode === "timing" ? (
        <TimingView year={year} crop={crop} />
      ) : mode === "practice" ? (
        <PracticeView crop={crop} />
      ) : (
        <PlanView
          year={year}
          crop={crop}
          location={location}
          plantings={plantings}
          plants={plants}
        />
      )}
    </Stack>
  );
}
