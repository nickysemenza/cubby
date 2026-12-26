import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  type GardenCropKey,
  type GardenGuideWindow,
  gardenCropLabel,
} from "@cubby/schemas/garden-guide";

import type {
  ScheduleRow,
  ScheduleSegment,
  ScheduleWindow,
} from "~/domains/schedule/ui/schedule-grid";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import { plantingGuides } from "~/lib/garden-guides";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";

export const yearWindow = (year: number): ScheduleWindow => ({
  startDate: `${year}-01-01`,
  endDate: `${year}-12-31`,
});

const pad = (value: number) => String(value).padStart(2, "0");
const isoDate = (year: number, month: number, day: number) =>
  `${year}-${pad(month)}-${pad(day)}`;

const lastDay = (year: number, month: number) =>
  new Date(Date.UTC(year, month, 0)).getUTCDate();

const methodLabels = {
  sow: "Sow",
  "direct-sow": "Direct sow",
  transplant: "Transplant",
  root: "Plant roots",
  set: "Plant sets",
  tuber: "Plant tubers",
  rhizome: "Plant rhizomes",
  "bare-root": "Plant bare roots",
  unspecified: "Method unspecified",
} satisfies Record<GardenGuideWindow["method"], string>;

const GUIDE_SOURCE_SHORT_NAMES: Readonly<Record<string, string>> = {
  "uc-sunny": "UC MG (Sunny)",
  "uc-foggy": "UC MG (Foggy)",
  "sf-bay-gardening": "SF Bay Gardening",
  sloat: "Sloat Garden Ctr",
};

export function shortGuideSourceName(
  sourceId: string,
  fullName: string,
): string {
  const mapped = GUIDE_SOURCE_SHORT_NAMES[sourceId];
  if (mapped) return mapped;
  const colonIdx = fullName.indexOf(":");
  if (colonIdx > 0 && colonIdx <= 24) return fullName.slice(0, colonIdx).trim();
  return fullName;
}

/** Keep each source's precision and disjoint month runs; never average sources. */
export function guideWindowSegments(
  window: GardenGuideWindow,
  year: number,
  id: string,
): ScheduleSegment[] {
  const spans = [...window.months]
    .sort((a, b) => a - b)
    .map((month) => ({
      start: isoDate(year, month, window.monthPart === "weeks-3-4" ? 16 : 1),
      end: isoDate(
        year,
        month,
        window.monthPart === "weeks-1-2" ? 15 : lastDay(year, month),
      ),
    }));
  const runs: Array<{ start: string; end: string }> = [];
  for (const span of spans) {
    const previous = runs.at(-1);
    if (previous && shiftPlainDate(previous.end, 1) === span.start) {
      previous.end = span.end;
    } else {
      runs.push({ ...span });
    }
  }
  const precision = window.monthPart
    ? window.monthPart === "weeks-1-2"
      ? "first half of month"
      : "second half of month"
    : "whole month";
  return runs.map((run, index) => ({
    id: `${id}-${index}`,
    label: `${methodLabels[window.method]} · ${precision}${window.notes ? ` · ${window.notes}` : ""}`,
    startDate: run.start,
    endDate: run.end,
    variant: "reference",
    color: "var(--brand-domain-garden)",
  }));
}

const relevantClimate = (climate: GardenGuideWindow["microclimate"]) =>
  climate === "sunny" || climate === "bay-area" || climate === "unspecified";

export function guideScheduleRows(
  year: number,
  crop?: GardenCropKey,
): ScheduleRow[] {
  const guides = crop
    ? plantingGuides.guides.filter((guide) => guide.key === crop)
    : plantingGuides.guides;
  return guides.flatMap((guide) => {
    const windows = guide.windows.filter((window) =>
      relevantClimate(window.microclimate),
    );
    if (windows.length === 0) return [];
    const rows: ScheduleRow[] = [
      {
        id: `crop:${guide.key}`,
        name: guide.name,
        depth: 0,
        group: true,
        segments: [],
      },
    ];
    for (const [index, window] of windows.entries()) {
      const source = plantingGuides.sources.find(
        (candidate) => candidate.id === window.sourceId,
      );
      const id = `guide:${guide.key}:${window.sourceId}:${index}`;
      const fullName = source?.name ?? window.sourceId;
      rows.push({
        id,
        name: shortGuideSourceName(window.sourceId, fullName),
        depth: 1,
        meta: `${fullName} · ${methodLabels[window.method]} · ${window.microclimate}${window.monthPart ? " · half-month precision" : " · month precision"}`,
        metaShort: methodLabels[window.method],
        segments: guideWindowSegments(window, year, id),
      });
    }
    return rows;
  });
}

const plantingSegments = (
  planting: PlantingOut,
  today: string,
): ScheduleSegment[] => {
  const effectivePlantingExpectedHarvestStart = fieldValueOf(
    planting.fields.expectedHarvestStart,
  );
  const effectivePlantingExpectedHarvest = fieldValueOf(
    planting.fields.expectedHarvest,
  );
  const effectiveStatus = fieldValueOf(planting.fields.status);

  const segments: ScheduleSegment[] = [];
  if (planting.season?.start) {
    segments.push({
      id: `${planting.id}:sowed`,
      label: `Sowed · ${planting.season?.start}`,
      startDate: planting.season?.start,
      variant: "milestone",
    });
  }
  if (planting.transplantedOn) {
    segments.push({
      id: `${planting.id}:transplanted`,
      label: `Transplanted · ${planting.transplantedOn}`,
      startDate: planting.transplantedOn,
      variant: "milestone",
    });
  }
  const harvestEnd = planting.expectedHarvestEnd;
  const harvestDay = effectivePlantingExpectedHarvestStart ?? harvestEnd;
  if (harvestDay) {
    segments.push({
      id: `${planting.id}:harvest`,
      label: effectivePlantingExpectedHarvest
        ? `Expected harvest · ${effectivePlantingExpectedHarvest}`
        : "Expected harvest",
      startDate: harvestDay,
      ...(effectivePlantingExpectedHarvestStart && harvestEnd
        ? { endDate: harvestEnd, variant: "reference" }
        : { variant: "milestone" }),
    });
  }
  if (planting.season?.end) {
    segments.push({
      id: `${planting.id}:finished`,
      label: `Finished · ${planting.season?.end}`,
      startDate: planting.season?.end,
      variant: "milestone",
    });
  }
  // Planned transplant is a dated commitment, kept distinct from recorded milestones.
  if (planting.plannedTransplantOn && !planting.transplantedOn) {
    segments.push({
      id: `${planting.id}:plannedTransplant`,
      label: `Planned transplant · ${planting.plannedTransplantOn}`,
      startDate: planting.plannedTransplantOn,
      variant: "reference",
    });
  }
  // Keep multi-year plantings visible in years they straddle without inventing dates.
  const seasonStart = planting.season?.start ?? planting.transplantedOn;
  const seasonEnd =
    planting.season?.end ?? (effectiveStatus === "finished" ? null : today);
  if (seasonStart && seasonEnd && seasonStart < seasonEnd) {
    segments.push({
      id: `${planting.id}:season`,
      label: planting.season?.end
        ? `In the ground · ${seasonStart} to ${planting.season.end}`
        : `In the ground · since ${seasonStart}`,
      startDate: seasonStart,
      endDate: seasonEnd,
      variant: "range",
    });
  }
  return segments;
};

/** Current location is a grouping key, never a reconstructed location history. */
export function plantingScheduleRows(
  plantings: readonly PlantingOut[],
  year: number,
  guideKeyByPlant?: ReadonlyMap<string, GardenCropKey | null>,
  today = householdLocalDate(),
): ScheduleRow[] {
  const window = yearWindow(year);
  const visible = plantings
    .map((planting) => ({
      planting,
      segments: plantingSegments(planting, today),
    }))
    .filter(
      ({ segments }) =>
        segments.length === 0 ||
        segments.some(
          (segment) =>
            segment.startDate <= window.endDate &&
            (segment.endDate ?? segment.startDate) >= window.startDate,
        ),
    );
  const locations = new Map<string, typeof visible>();
  for (const entry of visible) {
    const key = entry.planting.locationId ?? "unplaced";
    const current = locations.get(key) ?? [];
    current.push(entry);
    locations.set(key, current);
  }
  return [...locations.entries()]
    .sort(([a, aRows], [b, bRows]) =>
      (
        aRows[0]?.planting.locationName ??
        (a === "unplaced" ? "No current location" : a)
      ).localeCompare(
        bRows[0]?.planting.locationName ??
          (b === "unplaced" ? "No current location" : b),
      ),
    )
    .flatMap(([locationId, entries]) => {
      const cropKeys = new Set(
        entries.flatMap(({ planting }) => {
          const key = guideKeyByPlant?.get(planting.plantId);
          return key ? [key] : [];
        }),
      );
      const guideRows = [...cropKeys]
        .sort((a, b) => cropName(a).localeCompare(cropName(b)))
        .flatMap((key) =>
          guideScheduleRows(year, key).map((row) => ({
            ...row,
            id: `${row.id}:location:${locationId}`,
            name: row.group ? `Guide: ${row.name}` : row.name,
            depth: row.depth + 1,
          })),
        );
      return [
        {
          id: `location:${locationId}`,
          name:
            entries[0]?.planting.locationName ??
            (locationId === "unplaced" ? "No current location" : locationId),
          depth: 0,
          group: true,
          segments: [],
        },
        ...entries
          .sort((a, b) =>
            a.planting.displayName.localeCompare(b.planting.displayName),
          )
          .map(({ planting, segments }) => {
            const effectivePlantingStatus = fieldValueOf(
              planting.fields.status,
            );
            return {
              id: `planting:${planting.id}`,
              name: planting.displayName,
              depth: 1,
              meta: `${effectivePlantingStatus}${planting.plannedWindow ? ` · Planned window: ${planting.plannedWindow}` : ""}`,
              metaShort: (effectivePlantingStatus ?? "Unknown").replaceAll(
                "_",
                " ",
              ),
              segments,
              noDateLabel:
                segments.length === 0
                  ? planting.plannedWindow
                    ? `Planned window: ${planting.plannedWindow}`
                    : "No dated milestones"
                  : undefined,
            };
          }),
        ...guideRows,
      ];
    });
}

export const cropName = (key: GardenCropKey) => gardenCropLabel(key);

type PlantingOut = ListRowOf<"planting">;
