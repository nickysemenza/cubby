import type { Entity } from "@cubby/schemas/entity";

import { plainDateDaysBetween } from "~/lib/household-date";

export const chapters = [
  ["shows", "Shows", "Personal", "/rankings"],
  ["walking", "Walking", "Personal", "/health"],
  ["sleep", "Sleep", "Personal", "/health"],
  ["health", "Health", "Personal", "/health"],
  ["spending", "Spending", "Household", "/finance/spending"],
  ["purchases", "Purchases", "Personal", "/purchases"],
  ["food", "Food", "Household", "/meals"],
  ["garden", "Garden", "Household", "/garden"],
  ["projects", "Projects", "Household", "/projects"],
  ["travel", "Travel", "Personal", "/outings"],
  ["automation", "Automation", "Personal", "/system/runs"],
] as const;

export type ChapterId = (typeof chapters)[number][0];
export type Chapter = ChapterId | "overview";

export function chapterFromSearch(value: unknown): Chapter {
  return chapters.find(([id]) => id === value)?.[0] ?? "overview";
}

export type DateRange = { from: string; to: string };

export function availableYears(
  years: number[],
  today: string,
  requested?: number,
) {
  const current = Number(today.slice(0, 4));
  const recorded = [...new Set(years)]
    .filter((year) => year <= current)
    .sort((a, b) => b - a);
  const options = recorded.length ? recorded : [current];
  const defaultYear = recorded.find((year) => year < current) ?? options[0]!;
  return {
    options,
    year:
      requested !== undefined && options.includes(requested)
        ? requested
        : defaultYear,
  };
}

export function reviewPeriods(
  year: number,
  today: string,
): [DateRange, DateRange] {
  const monthDay = today.startsWith(`${year}-`) ? today.slice(5) : "12-31";
  const previous = year - 1;
  const leap =
    previous % 4 === 0 && (previous % 100 !== 0 || previous % 400 === 0);
  return [
    { from: `${year}-01-01`, to: `${year}-${monthDay}` },
    {
      from: `${previous}-01-01`,
      to: `${previous}-${monthDay === "02-29" && !leap ? "02-28" : monthDay}`,
    },
  ];
}

export function inPeriod(day: string, range: DateRange) {
  return range.from <= day && day <= range.to;
}

export const daysInPeriod = ({ from, to }: DateRange) =>
  plainDateDaysBetween(from, to) + 1;

export type Evidence = {
  day: string;
  label: string;
  detail?: string;
  ref?: { entity: Entity; id: string };
};
export type Unit = "count" | "currency" | "hours" | "minutes" | "decimal";
export type Measure = {
  key?: string;
  label: string;
  unit: Unit;
  value: number | null;
  coverage?: string;
  evidence: Evidence[];
};
export type ReviewSection = { label: string; rows: Measure[]; note?: string };
export type ChapterPeriod = {
  measures: Measure[];
  sections: ReviewSection[];
};
export type ReviewPeriod = Record<ChapterId, ChapterPeriod>;
export type Review = {
  year: number;
  options: number[];
  periods: [DateRange, DateRange];
  reviews: [ReviewPeriod, ReviewPeriod];
};
