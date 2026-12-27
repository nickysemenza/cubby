import {
  type GardenCropKey,
  type GardenPracticeEntry,
  gardenCropKey,
  gardenCropKeys,
} from "@cubby/schemas/garden-guide";
import { cn } from "cn";
import { type ReactNode, useMemo } from "react";

import { ScheduleCounts } from "~/domains/schedule/ui/schedule-counts";
import {
  ScheduleGrid,
  type ScheduleRow,
} from "~/domains/schedule/ui/schedule-grid";
import {
  type AllEntityRecords,
  useAllEntityRecords,
} from "~/entity/hooks/use-all-entity-records";
import { plantingGuides } from "~/lib/garden-guides";
import { gardenPractice, gardenPracticeSources } from "~/lib/garden-practice";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { CalendarIcon } from "~/ui/icons/calendar.gen";
import { PlantingIcon } from "~/ui/icons/planting.gen";
import { TaskIcon } from "~/ui/icons/task.gen";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";
import { Toolbar } from "~/ui/surfaces/toolbar";

import {
  cropName,
  guideScheduleRows,
  plantingScheduleRows,
  shortGuideSourceName,
  yearWindow,
} from "./garden-schedule";
import { usePlantingScheduleLabel } from "./planting-schedule-label";

export type GardenMode = "timing" | "practice" | "plan";

const modes: readonly (PickerOption & { value: GardenMode })[] = [
  {
    value: "timing",
    label: "Timing",
    icon: <CalendarIcon className="size-4" />,
  },
  {
    value: "practice",
    label: "Practice",
    icon: <TaskIcon className="size-4" />,
  },
  { value: "plan", label: "Plan", icon: <PlantingIcon className="size-4" /> },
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

/** One compact toolbar control with its visible name inline, never stacked. */
function ToolbarField({
  label,
  className,
  children,
}: {
  label: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("flex min-w-0 items-center gap-1.5", className)}>
      <span className="shrink-0 text-xs text-muted-foreground">{label}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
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
      className="text-link hover:underline"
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
  const withSuccession = rows.filter(
    ({ practice }) => practice.successionWeeks,
  ).length;
  const withMaturity = rows.filter(({ practice }) => practice.maturity).length;
  return (
    <Section
      headingAs="h2"
      title="Household practice"
      caption="Start methods and succession intervals are household choices. Maturity ranges cite a source or say they are estimates."
      actions={
        <ScheduleCounts
          label="Practice summary"
          items={[
            { value: rows.length, one: "crop", many: "crops" },
            {
              value: withSuccession,
              one: "succession",
              many: "successions",
            },
            {
              value: withMaturity,
              one: "maturity range",
              many: "maturity ranges",
            },
          ]}
        />
      }
    >
      <ul className="divide-y divide-border border-b border-border md:hidden">
        {rows.map(({ key, practice }) => (
          <li key={key} className="grid gap-0.5 py-2.5 text-sm">
            <h3 className="flex items-baseline justify-between gap-3 font-semibold">
              <span className="min-w-0 truncate">{cropName(key)}</span>
              <span className="shrink-0 text-xs font-normal text-muted-foreground">
                {practice.successionWeeks
                  ? `Every ${practice.successionWeeks} wk`
                  : "No succession"}
              </span>
            </h3>
            <p>
              {practice.starts.map((start) => startLabels[start]).join(" · ")}
            </p>
            <p className="text-muted-foreground">
              {maturityText(practice.maturity)}
            </p>
            {practice.maturity?.source && (
              <p className="text-xs text-muted-foreground">
                <MaturityBasis sourceId={practice.maturity.source} />
              </p>
            )}
          </li>
        ))}
      </ul>
      <StaticTable
        className="hidden md:table"
        rows={rows}
        rowKey={({ key }) => key}
        columns={(col) => [
          col.text("Crop", ({ key }) => cropName(key), {
            headClassName: "w-[20%]",
            cellClassName: "font-medium",
          }),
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
            cellClassName: "font-mono tabular-nums",
            cell: ({ practice }) =>
              practice.successionWeeks
                ? `Every ${practice.successionWeeks} weeks`
                : "—",
          },
          col.text(
            "First harvest",
            ({ practice }) => maturityText(practice.maturity),
            { headClassName: "w-[27%]", cellClassName: "whitespace-normal" },
          ),
          {
            id: "column-4",
            header: "Maturity basis",
            headClassName: "w-[15%]",
            cellClassName: "whitespace-normal text-muted-foreground",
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

function citedSources(rows: readonly ScheduleRow[]) {
  const sourceIds = new Set(
    rows.flatMap((row) => {
      const source = sourceFromRow(row);
      return source ? [source.id] : [];
    }),
  );
  return plantingGuides.sources.filter((source) => sourceIds.has(source.id));
}

function SourceNotes({ rows }: { rows: readonly ScheduleRow[] }) {
  const sources = citedSources(rows);
  if (sources.length === 0) return null;
  return (
    <Section
      headingAs="h3"
      compact
      title="Guide sources"
      count={sources.length}
    >
      <ul className="divide-y divide-border text-xs">
        {sources.map((source) => (
          <li
            key={source.id}
            className="flex flex-col gap-0.5 py-1.5 sm:flex-row sm:items-baseline sm:gap-3"
          >
            <a
              href={source.url}
              target="_blank"
              rel="noreferrer"
              className="min-w-0 font-medium text-link hover:underline sm:max-w-[45%] sm:shrink-0 sm:truncate"
              title={source.name}
            >
              {source.name}
            </a>
            <span className="min-w-0 text-muted-foreground">
              {[
                source.publishedOrRevised,
                `Reviewed ${source.reviewedAt}`,
                source.basedOn.length > 0
                  ? `Based on ${source.basedOn.join(", ")}`
                  : undefined,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </li>
        ))}
      </ul>
    </Section>
  );
}

function TimingView({
  year,
  crop,
  onOpenPractice,
}: {
  year: number;
  crop?: GardenCropKey;
  onOpenPractice: () => void;
}) {
  const rows = useMemo(() => guideScheduleRows(year, crop), [year, crop]);
  const window = useMemo(() => yearWindow(year), [year]);
  const baseScheduleLabel = usePlantingScheduleLabel(rows, EMPTY_PLANTINGS);
  const scheduleLabel = (row: ScheduleRow) => {
    const source = sourceFromRow(row);
    if (source) {
      return (
        <a
          href={source.url}
          target="_blank"
          rel="noreferrer"
          title={source.name}
          className="min-w-0 truncate text-primary hover:underline focus-visible:underline"
        >
          {shortGuideSourceName(source.id, source.name)}
        </a>
      );
    }
    return baseScheduleLabel(row);
  };
  const stats = useMemo(
    () => [
      {
        value: rows.filter((row) => row.group).length,
        one: "crop",
        many: "crops",
      },
      {
        value: rows.filter((row) => row.id.startsWith("guide:")).length,
        one: "window",
        many: "windows",
      },
      { value: citedSources(rows).length, one: "source", many: "sources" },
    ],
    [rows],
  );
  return (
    <Section
      headingAs="h2"
      title="Cited planting windows"
      caption="Each row keeps one source’s method, microclimate, and month or half-month precision. The year only places recurring windows on an axis; they are not dated household plans."
      actions={<ScheduleCounts label="Timing summary" items={stats} />}
    >
      {rows.length === 0 ? (
        <EmptyState
          size="inline"
          action={
            <Button
              type="button"
              variant="link"
              size="sm"
              onClick={onOpenPractice}
            >
              Open Practice
            </Button>
          }
        >
          {crop ? cropName(crop) : "This crop"} has no cited window in the sunny
          or Bay Area calendars. Its household practice still lists start
          methods and maturity.
        </EmptyState>
      ) : (
        <ScheduleGrid
          rows={rows}
          window={window}
          ariaLabel={`Garden guide windows in ${year}`}
          renderLabel={scheduleLabel}
        />
      )}
      <SourceNotes rows={rows} />
    </Section>
  );
}

export function gardenPlanRows({
  year,
  crop,
  location,
  plantings,
  plants,
}: {
  year: number;
  crop?: GardenCropKey;
  location?: string;
  plantings: readonly AllEntityRecords<"planting">["records"][number][];
  plants: readonly Pick<
    AllEntityRecords<"plant">["records"][number],
    "id" | "gardenGuideKey"
  >[];
}): ScheduleRow[] {
  const keyByPlant = new Map(
    plants.map((plant) => [plant.id, plant.gardenGuideKey]),
  );
  const selected = plantings.filter(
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
  // Keep cited growing guides available even in an empty garden with zero plantings.
  const guide =
    guideKeys.length > 0
      ? guideKeys.flatMap((key) => guideScheduleRows(year, key))
      : crop
        ? []
        : guideScheduleRows(year);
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
}

function PlanView({
  year,
  crop,
  location,
  plantings,
  plants,
  onCropChange,
  onLocationChange,
}: {
  year: number;
  crop?: GardenCropKey;
  location?: string;
  plantings: AllEntityRecords<"planting">;
  plants: AllEntityRecords<"plant">;
  onCropChange: (crop?: GardenCropKey) => void;
  onLocationChange: (location?: string) => void;
}) {
  const rows = useMemo(
    () =>
      gardenPlanRows({
        year,
        crop,
        location,
        plantings: plantings.records,
        plants: plants.records,
      }),
    [crop, location, plantings.records, plants.records, year],
  );
  const window = useMemo(() => yearWindow(year), [year]);
  const baseScheduleLabel = usePlantingScheduleLabel(rows, plantings.records);
  const scheduleLabel = (row: ScheduleRow) => {
    const source = sourceFromRow(row);
    if (source) {
      return (
        <a
          href={source.url}
          target="_blank"
          rel="noreferrer"
          title={source.name}
          className="min-w-0 truncate text-primary hover:underline focus-visible:underline"
        >
          {shortGuideSourceName(source.id, source.name)}
        </a>
      );
    }
    return baseScheduleLabel(row);
  };
  const error = plantings.error ?? plants.error;
  const loading = plantings.isLoading || plants.isLoading;
  const stats = useMemo(() => {
    const recorded = rows.filter((row) => row.id.startsWith("planting:"));
    const dated = recorded.filter((row) => row.segments.length > 0).length;
    return [
      { value: recorded.length, one: "planting", many: "plantings" },
      { value: dated, many: "dated" },
      {
        value: recorded.length - dated,
        one: "undated plan",
        many: "undated plans",
      },
      {
        value: rows.filter((row) => row.id.startsWith("guide:")).length,
        one: "guide window",
        many: "guide windows",
      },
    ];
  }, [rows]);
  const filtered = crop != null || location != null;
  return (
    <Section
      headingAs="h2"
      title="Plan comparison"
      caption="Guide windows are cited reference ranges. Sown, transplanted, and finished marks are recorded dates; harvest ranges are derived expectations. Free-text planned windows stay in the undated lane."
      actions={
        error || loading ? undefined : (
          <div className="max-sm:max-w-52">
            <ScheduleCounts label="Plan summary" items={stats} />
          </div>
        )
      }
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
      ) : loading ? (
        <output className="block text-sm text-muted-foreground">
          Loading the complete comparison…{" "}
          <span className="font-mono tabular-nums">
            {plantings.records.length}
            {plantings.totalCount != null ? ` of ${plantings.totalCount}` : ""}
          </span>{" "}
          plantings,{" "}
          <span className="font-mono tabular-nums">
            {plants.records.length}
            {plants.totalCount != null ? ` of ${plants.totalCount}` : ""}
          </span>{" "}
          plants
        </output>
      ) : (
        <>
          <ScheduleGrid
            rows={rows}
            window={window}
            ariaLabel={`Garden plan comparison in ${year}`}
            renderLabel={scheduleLabel}
          />
          {!rows.some((row) => row.id.startsWith("planting:")) && (
            <EmptyState
              size="inline"
              action={
                // One search change per click: widening crop first, then
                // location, never two navigations racing in one handler.
                crop != null ? (
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    onClick={() => onCropChange(undefined)}
                  >
                    Show all crops
                  </Button>
                ) : location != null ? (
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    onClick={() => onLocationChange(undefined)}
                  >
                    Show all locations
                  </Button>
                ) : undefined
              }
            >
              {filtered
                ? `No plantings dated in ${year} or undated plans match these filters.`
                : `No plantings dated in ${year} and no undated plans yet. Record a planting to compare it with the guide windows.`}
            </EmptyState>
          )}
          <SourceNotes rows={rows} />
        </>
      )}
    </Section>
  );
}

interface GardenWorkbenchProps {
  mode: GardenMode;
  year: number;
  crop?: GardenCropKey;
  location?: string;
  onModeChange: (mode: GardenMode) => void;
  onYearChange: (year: number) => void;
  onCropChange: (crop?: GardenCropKey) => void;
  onLocationChange: (location?: string) => void;
}

function GardenToolbar({
  mode,
  year,
  crop,
  onModeChange,
  onYearChange,
  onCropChange,
  extra,
}: Pick<
  GardenWorkbenchProps,
  "mode" | "year" | "crop" | "onModeChange" | "onYearChange" | "onCropChange"
> & { extra?: ReactNode }) {
  const yearOptions = useMemo(
    (): PickerOption[] =>
      Array.from({ length: 7 }, (_, index) => year - 3 + index)
        .filter((choice) => choice >= 2000 && choice <= 2100)
        .map((choice) => ({ value: String(choice), label: String(choice) })),
    [year],
  );
  return (
    <Toolbar
      label="Garden workbench"
      className="border-b border-border pb-2.5"
      start={
        <div className="flex w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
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
          <ToolbarField label="Year" className="w-32 shrink-0">
            <Picker
              mode="choose"
              label="Year"
              options={yearOptions}
              value={String(year)}
              onValueChange={(next) => {
                if (next) onYearChange(Number(next));
              }}
            />
          </ToolbarField>
          <ToolbarField
            label="Crop"
            className="min-w-36 flex-1 basis-36 sm:max-w-60"
          >
            <Picker
              label="Crop"
              options={CROP_OPTIONS}
              value={crop ?? ""}
              onValueChange={(next) => {
                const parsed = gardenCropKey.safeParse(next);
                onCropChange(parsed.success ? parsed.data : undefined);
              }}
            />
          </ToolbarField>
          {extra}
        </div>
      }
    />
  );
}

/** Plan mode alone needs live planting/plant metadata and records. */
function GardenPlanWorkbench({
  mode,
  year,
  crop,
  location,
  onModeChange,
  onYearChange,
  onCropChange,
  onLocationChange,
}: GardenWorkbenchProps) {
  const plantings = useAllEntityRecords("planting");
  const plants = useAllEntityRecords("plant");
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

  return (
    <Stack gap="lg" className="max-md:px-2">
      <GardenToolbar
        mode={mode}
        year={year}
        crop={crop}
        onModeChange={onModeChange}
        onYearChange={onYearChange}
        onCropChange={onCropChange}
        extra={
          <ToolbarField
            label="Location"
            className="min-w-52 flex-1 sm:max-w-64"
          >
            <Picker
              label="Current location"
              options={locationOptions}
              value={location ?? ""}
              onValueChange={(next) => onLocationChange(next || undefined)}
            />
          </ToolbarField>
        }
      />
      <PlanView
        year={year}
        crop={crop}
        location={location}
        plantings={plantings}
        plants={plants}
        onCropChange={onCropChange}
        onLocationChange={onLocationChange}
      />
    </Stack>
  );
}

export function GardenWorkbench(props: GardenWorkbenchProps) {
  if (props.mode === "plan") return <GardenPlanWorkbench {...props} />;
  return (
    <Stack gap="lg" className="max-md:px-2">
      <GardenToolbar
        mode={props.mode}
        year={props.year}
        crop={props.crop}
        onModeChange={props.onModeChange}
        onYearChange={props.onYearChange}
        onCropChange={props.onCropChange}
      />
      {props.mode === "timing" ? (
        <TimingView
          year={props.year}
          crop={props.crop}
          onOpenPractice={() => props.onModeChange("practice")}
        />
      ) : (
        <PracticeView crop={props.crop} />
      )}
    </Stack>
  );
}
