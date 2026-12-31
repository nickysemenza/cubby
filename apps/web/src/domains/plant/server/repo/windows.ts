/**
 * Sow/transplant recommendations derived on read from a Plant's crop key
 * (`gardenGuideKey`), for the household's own microclimate (falling back to
 * the region-wide calendar). The guide data itself (`plantingGuides`) is
 * curated reference data in `~/lib/garden-guides`; household practice
 * (start routes, crop maturity) is in `~/lib/garden-practice`. This
 * module only resolves both for one household and formats them for display.
 */
import {
  type GardenCropKey,
  type GardenGuideMethod,
  type GardenGuideMicroclimate,
  gardenCropKeys,
  gardenCropLabel,
} from "@cubby/schemas/garden-guide";
import { type SQL, sql } from "drizzle-orm";

import { formatCalendarDay } from "~/lib/date-format";
import { plantingGuides } from "~/lib/garden-guides";
import { gardenPractice, gardenPracticeSources } from "~/lib/garden-practice";
import { shiftPlainDate } from "~/lib/household-date";

export type GardenGuideKey = GardenCropKey;

const gardenCropKeySet = new Set<string>(gardenCropKeys);

/**
 * Loosely parses a DB `text` column into a known crop key — `null` for
 * unset, legacy, or otherwise-invalid data rather than throwing, since this
 * runs on every read.
 */
export function resolveGardenGuideKey(
  value: string | null | undefined,
): GardenGuideKey | null {
  // SAFETY: `gardenCropKeySet` is built from `gardenCropKeys`, the exact
  // literal union `GardenGuideKey` is derived from, so membership in the set
  // proves `value` is one of those literals.
  return value != null && gardenCropKeySet.has(value)
    ? (value as GardenGuideKey)
    : null;
}

/** `"<name> · <crop label>"`, or `name` alone without a crop or when the name
 * already is the crop label. Shared with Planting's title; it lives here, not
 * in `repo/plant`, so the garden readers import no repo module (a cycle). */
export const plantDisplayName = (
  name: string,
  gardenGuideKey: string | null,
): string => {
  const key = resolveGardenGuideKey(gardenGuideKey);
  if (key === null) return name;
  const label = gardenCropLabel(key);
  return label.toLowerCase() === name.toLowerCase()
    ? name
    : `${name} · ${label}`;
};

const cropLabelsJson = JSON.stringify(
  Object.fromEntries(gardenCropKeys.map((key) => [key, gardenCropLabel(key)])),
);

/** `gardenCropLabel` for a stored `gardenGuideKey` column (`NULL` when unset or unknown). */
export const gardenCropLabelSql = (gardenGuideKey: SQL): SQL<string | null> =>
  sql<string | null>`(${cropLabelsJson}::jsonb ->> ${gardenGuideKey})`;

/** `plantDisplayName` for labels composed in the database. */
export const plantTitleSql = (name: SQL, gardenGuideKey: SQL): SQL<string> => {
  const label = gardenCropLabelSql(gardenGuideKey);
  return sql<string>`${name} || CASE WHEN lower(${label}) <> lower(${name}) THEN ' · ' || ${label} ELSE '' END`;
};

/** The planting's Plant display name — the canonical planting identity, shared
 * by `planting.displayName`, garden-entry planting references, and the
 * calendar's planting item title (`repo/calendar-plantings.ts`). */
export const plantingDisplayName = (
  row: { name: string; gardenGuideKey: string | null } | null,
) => (row ? plantDisplayName(row.name, row.gardenGuideKey) : "Unknown plant");

/** The household's own growing conditions; every other window falls back to
 * the regional calendar below. */
const HOUSEHOLD_MICROCLIMATE: GardenGuideMicroclimate = "sunny";
const FALLBACK_MICROCLIMATE: GardenGuideMicroclimate = "bay-area";

const SOW_METHODS: readonly GardenGuideMethod[] = ["sow", "direct-sow"];
const TRANSPLANT_METHODS: readonly GardenGuideMethod[] = ["transplant"];

/** A month number (1–12) as its short name: `2` -> `"Feb"`. */
const monthLabel = (month: number): string =>
  formatCalendarDay(`2000-${String(month).padStart(2, "0")}-01`, "monthShort");

const guidesByKey = new Map<string, (typeof plantingGuides.guides)[number]>(
  plantingGuides.guides.map((guide) => [guide.key, guide]),
);

/**
 * The recommended months for `key`'s `methods` (deduped, ascending),
 * preferring windows whose `microclimate` equals the household's; if none
 * qualify, falling back to windows for the region-wide microclimate; if
 * still none, `null`. Exported alongside {@link guideWindowsFor}'s formatted
 * text so a caller that needs an actual dated interval (the planting
 * timeline's recommended-sow band) can build one from the same resolved
 * months instead of re-parsing formatted text.
 */
function guideMonthsFor(
  key: GardenGuideKey | null,
  methods: readonly GardenGuideMethod[],
): number[] | null {
  if (key === null) return null;
  const guide = guidesByKey.get(key);
  if (!guide) return null;
  const candidates = guide.windows.filter((window) =>
    methods.includes(window.method),
  );
  if (candidates.length === 0) return null;
  const preferred = candidates.filter(
    (window) => window.microclimate === HOUSEHOLD_MICROCLIMATE,
  );
  const chosen =
    preferred.length > 0
      ? preferred
      : candidates.filter(
          (window) => window.microclimate === FALLBACK_MICROCLIMATE,
        );
  if (chosen.length === 0) return null;
  return [...new Set(chosen.flatMap((window) => window.months))].sort(
    (a, b) => a - b,
  );
}

/** The resolved months per guide method — a named contract for the planting
 * timeline's recommended bands (one band per method that has a window). */
export type GuideBandMonths = {
  sow: number[] | null;
  transplant: number[] | null;
};

export const guideBandMonthsFor = (
  key: GardenGuideKey | null,
): GuideBandMonths => ({
  sow: guideMonthsFor(key, SOW_METHODS),
  transplant: guideMonthsFor(key, TRANSPLANT_METHODS),
});

/** `[2, 3, 4]` -> `"Feb–Apr"`; non-contiguous runs join with `", "`
 * (`[8, 9, 10, 1]` -> `"Aug–Oct, Jan"`). Assumes months are 1–12 and does not
 * wrap Dec into Jan. */
function formatMonths(months: readonly number[]): string {
  const sorted = [...months].sort((a, b) => a - b);
  const runs: number[][] = [];
  for (const month of sorted) {
    const current = runs.at(-1);
    const last = current?.at(-1);
    if (current && last !== undefined && month === last + 1) {
      current.push(month);
    } else {
      runs.push([month]);
    }
  }
  return runs
    .map((run) => {
      const start = monthLabel(run[0]!);
      const end = monthLabel(run.at(-1)!);
      return run.length === 1 ? start : `${start}–${end}`;
    })
    .join(", ");
}

/** The formatted `guideWindowsFor` result — a named contract so its return
 * type carries evidence instead of an inline object-literal type. */
export type GuideWindows = {
  sow: string | null;
  transplant: string | null;
};

/**
 * Formatted sow/transplant recommendation, derived on read from an
 * plant's crop key. `null` on either side when the crop has no
 * guide, or no window of that method for the household's or the fallback
 * microclimate.
 */
export function guideWindowsFor(key: GardenGuideKey | null): GuideWindows {
  const sowMonths = guideMonthsFor(key, SOW_METHODS);
  const transplantMonths = guideMonthsFor(key, TRANSPLANT_METHODS);
  return {
    sow: sowMonths ? formatMonths(sowMonths) : null,
    transplant: transplantMonths ? formatMonths(transplantMonths) : null,
  };
}

const monthsText = (months: number[] | null): string | null =>
  months ? formatMonths(months) : null;

const START_LABELS = {
  direct: "Direct sow",
  tray: "Start in tray",
  indoor: "Start indoors",
  bought: "Buy starts",
} as const;

/**
 * One clause per declared start route, read against this month: seed routes
 * (`direct`, `tray`, `indoor`) against the sow window, `bought` against the
 * transplant window, and seed routes other than `direct` also report where
 * they plant out. `null` when the crop has no practice entry.
 */
export function plantRoutesFor(
  key: GardenGuideKey | null,
  month: number,
): string | null {
  if (key === null) return null;
  const { sow, transplant } = guideBandMonthsFor(key);
  const windowLabel = (months: number[] | null) =>
    months === null
      ? "no guide window"
      : months.includes(month)
        ? "now"
        : formatMonths(months);
  const clause = (label: string, months: number[] | null) =>
    months === null
      ? `${label} (no guide window)`
      : `${label} ${windowLabel(months)}`;
  return gardenPractice[key].starts
    .map((start) => {
      const heading = START_LABELS[start];
      if (start === "bought")
        return `${heading}: ${clause("plant out", transplant)}`;
      if (start === "direct") return `${heading}: ${windowLabel(sow)}`;
      const sowing = clause("sow", sow);
      if (transplant === null) return `${heading}: ${sowing}`;
      return `${heading}: ${sowing}, plant out ${monthsText(transplant)}`;
    })
    .join(" · ");
}

type DayRange = readonly [number | null, number | null];

/** Cultivar days from the Plant's packet fields; either side may be unset. */
export type PlantMaturityDays = {
  daysFromSowMin: number | null;
  daysFromSowMax: number | null;
  daysFromTransplantMin: number | null;
  daysFromTransplantMax: number | null;
};

export type ExpectedHarvest = {
  start: string | null;
  end: string | null;
  startSource: string | null;
  endSource: string | null;
  summary: string;
};

const packetRange = (min: number | null, max: number | null): DayRange | null =>
  min === null && max === null ? null : [min, max];

const formatDay = (date: string): string => formatCalendarDay(date, "monthDay");

/** A crop range's basis: its cited source's name, else "crop estimate". */
const cropBasis = (source: string | undefined): string =>
  gardenPracticeSources.find((cited) => cited.id === source)?.name ??
  "crop estimate";

/**
 * Days a tray seedling has already grown when it goes out: the "transplants
 * mature 14 days sooner" rule the kale and sorrel sources state. It turns a
 * from-sowing range into a from-transplant one for crops that record only the
 * former.
 */
const TRANSPLANT_NURSERY_DAYS = 14;

const shiftRange = ([min, max]: DayRange, by: number): DayRange => [
  min === null ? null : Math.max(1, min + by),
  max === null ? null : Math.max(1, max + by),
];

/**
 * The expected first-harvest range: the latest of `sowedOn` plus the sow
 * range and `transplantedOn` plus the transplant range, so every known date
 * counts and a later date never pulls the harvest earlier. Cultivar packet
 * days win over the crop-level practice estimate for the same anchor. A crop
 * with only sow days counts them from the transplant less
 * `TRANSPLANT_NURSERY_DAYS`. A bought seedling is just a planting with
 * `transplantedOn` and no `sowedOn`. `null` without a real date or any
 * matching days.
 */
export function expectedHarvestFor(args: {
  key: GardenGuideKey | null;
  plant: PlantMaturityDays | null;
  sowedOn: string | null;
  transplantedOn: string | null;
}): ExpectedHarvest | null {
  const maturity = args.key ? gardenPractice[args.key].maturity : null;
  const cropSource = cropBasis(maturity?.source);
  const sowPacket = args.plant
    ? packetRange(args.plant.daysFromSowMin, args.plant.daysFromSowMax)
    : null;
  const transplantPacket = args.plant
    ? packetRange(
        args.plant.daysFromTransplantMin,
        args.plant.daysFromTransplantMax,
      )
    : null;
  const sowRange: { range: DayRange; basis: string } | null = sowPacket
    ? { range: sowPacket, basis: "cultivar packet" }
    : maturity?.fromSow
      ? { range: maturity.fromSow, basis: cropSource }
      : null;
  const transplantRange: { range: DayRange; basis: string } | null =
    transplantPacket
      ? { range: transplantPacket, basis: "cultivar packet" }
      : maturity?.fromTransplant
        ? { range: maturity.fromTransplant, basis: cropSource }
        : sowRange
          ? {
              range: shiftRange(sowRange.range, -TRANSPLANT_NURSERY_DAYS),
              basis: `${sowRange.basis}, less ${TRANSPLANT_NURSERY_DAYS} nursery days`,
            }
          : null;
  const anchors = [
    { date: args.sowedOn, days: sowRange, label: "sowing" },
    {
      date: args.transplantedOn,
      days: transplantRange,
      label: "transplanting",
    },
  ];
  const latestBound = (index: 0 | 1) =>
    anchors
      .flatMap(({ date, days, label }) => {
        const offset = days?.range[index];
        return date && days && offset != null
          ? [
              {
                date: shiftPlainDate(date, offset),
                source: `${label} · ${days.basis}`,
              },
            ]
          : [];
      })
      .sort((left, right) => right.date.localeCompare(left.date))[0];
  const earliest = latestBound(0);
  const latest = latestBound(1);
  if (!earliest && !latest) return null;
  const start = earliest?.date ?? null;
  // A maximum from an earlier anchor cannot bound a later minimum.
  const end = latest && (!start || latest.date >= start) ? latest.date : null;
  const startSource = earliest?.source ?? null;
  const endSource = end ? (latest?.source ?? null) : null;
  const span =
    start && end
      ? start === end
        ? formatDay(start)
        : `${formatDay(start)} – ${formatDay(end)}`
      : start
        ? `From ${formatDay(start)}`
        : `By ${formatDay(end!)}`;
  const sources =
    startSource && endSource && startSource !== endSource
      ? `Earliest from ${startSource}. Latest from ${endSource}`
      : (startSource ?? endSource);
  const conflict =
    latest && start && !end
      ? ` The latest date from ${latest.source} (${formatDay(latest.date)}) falls before the earliest date, so the window has no upper bound.`
      : "";
  return {
    start,
    end,
    startSource,
    endSource,
    summary: `${span} (${sources})${conflict}`,
  };
}
