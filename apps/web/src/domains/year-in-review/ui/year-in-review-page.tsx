import { getRouteApi, Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useEffect, useRef } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { Page } from "~/entity/page/page";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { MeterBar } from "~/ui/data-ink/meter-bar";
import { Picker } from "~/ui/forms/picker";
import { buttonVariants } from "~/ui/primitives/button";
import { Disclosure } from "~/ui/surfaces/disclosure";

import {
  chapterFromSearch,
  type Chapter,
  type ChapterId,
  chapters,
  type Measure,
  type Review,
  type Unit,
} from "../review";

const route = getRouteApi("/_authenticated/year-in-review");
const index = [["overview", "Overview"], ...chapters] as const;

const chapterCopy: Record<
  ChapterId,
  { description: string; empty: string; source: string }
> = {
  shows: {
    description: "Sets and dates with a personal attendance record.",
    empty: "Mark a visit or set you attended in Outings to include it here.",
    source: "Open Rankings",
  },
  walking: {
    description:
      "Daily step totals from Health, alongside confirmed show dates. Each total covers the whole day.",
    empty: "Connect Health in the Cubby app to see days with recorded steps.",
    source: "Open Health",
  },
  sleep: {
    description:
      "Sleep counts on the morning you woke up. A night after a show pairs with the preceding calendar date.",
    empty:
      "Connect Health in the Cubby app to see recorded sleep by wake date.",
    source: "Open Health",
  },
  health: {
    description:
      "Exercise and active energy on measured days. The monthly rows show how much of each month was measured.",
    empty:
      "Connect Health in the Cubby app to see days with exercise or active energy records.",
    source: "Open Health",
  },
  spending: {
    description:
      "Visible household vendor expenses and booked credits. Totals use the expense ledger once.",
    empty: "Check Spending for dated, priced expenses you can view.",
    source: "Open Spending",
  },
  purchases: {
    description:
      "Orders and dated purchase activity evidenced by records in your scope.",
    empty:
      "Check that your orders in Purchases have the right date and purchaser.",
    source: "Open Purchases",
  },
  food: {
    description:
      "Meals with a recorded preparation, confirmed portion or logged food.",
    empty: "Log a food or record a preparation in Meals to include it here.",
    source: "Open Meals",
  },
  garden: {
    description: "Dated sowings, transplants and recorded harvests.",
    empty:
      "Record a sowing, transplant or harvest in Garden to include it here.",
    source: "Open Garden",
  },
  projects: {
    description:
      "Recorded project dates, completed tasks and visible expenses attributed to projects.",
    empty:
      "Record project dates, complete a project task or link a booked expense to a project.",
    source: "Open Projects",
  },
  travel: {
    description: "Places and cities evidenced by dated outings you attended.",
    empty:
      "Record an outing you attended and link its venue to include the visit.",
    source: "Open Outings",
  },
  automation: {
    description:
      "Recorded scheduled and discovery runs in your scope. Run outcomes reflect the status recorded today.",
    empty:
      "Open Runs to see what Cubby has recorded for your connected sources.",
    source: "Open Runs",
  },
};

function formatted(value: number | null | undefined, unit: Unit) {
  if (value == null) return "—";
  switch (unit) {
    case "currency":
      return formatCurrency(value);
    case "hours":
      return `${formatCount(value, 1)} h`;
    case "minutes":
      return `${formatCount(value, 1)} min`;
    case "decimal":
      return formatCount(value, 1);
    case "count":
      return formatCount(value);
  }
}

function ChapterLink({
  year,
  chapter,
  children,
  className,
  active,
}: {
  year: number;
  chapter: Chapter;
  children: React.ReactNode;
  className?: string;
  active?: boolean;
}) {
  return (
    <Link
      to="/year-in-review"
      search={{ year, chapter }}
      className={className}
      aria-current={active ? "page" : undefined}
    >
      {children}
    </Link>
  );
}

function ChapterIndex({ year, chapter }: { year: number; chapter: Chapter }) {
  return (
    <nav aria-label="Chapters">
      <ul className="grid gap-0.5">
        {index.map(([id, title]) => (
          <li key={id}>
            <ChapterLink
              year={year}
              chapter={id}
              active={id === chapter}
              className={cn(
                buttonVariants({
                  variant: "ghost",
                  size: "sm",
                  mobileSize: "compact",
                }),
                "min-h-8 w-full justify-start px-2.5 font-normal",
                id === chapter && "bg-fill-2 font-medium text-foreground",
              )}
            >
              {title}
            </ChapterLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}

function EvidenceList({ measure }: { measure?: Measure }) {
  if (!measure?.evidence.length) return null;
  return (
    <ul className="divide-y divide-hairline">
      {measure.evidence.map(({ day, label, ref, detail }) => (
        <li
          key={`${day}/${ref?.id ?? label}/${detail ?? ""}`}
          className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 py-1.5"
        >
          <time
            dateTime={day}
            className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums"
          >
            {formatCalendarDay(day, "monthDay")}
          </time>
          {ref ? (
            <EntityRefLink entity={ref.entity} id={ref.id} name={label} />
          ) : (
            <span>{label}</span>
          )}
          {detail && (
            <span className="min-w-0 text-xs text-muted-foreground">
              {detail}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

function Comparison({
  years,
  current,
  prior,
  chart,
}: {
  years: [number, number];
  current?: Measure;
  prior?: Measure;
  chart?: boolean;
}) {
  const metric = current ?? prior;
  if (!metric) return null;
  const both = [current, prior] as const;
  const max = Math.max(current?.value ?? 0, prior?.value ?? 0);
  const canChart =
    chart && max > 0 && both.every((row) => (row?.value ?? 0) >= 0);
  const body = (
    <div className="grid min-w-0 gap-1 text-sm">
      {both.map((row, i) => (
        <div
          key={years[i]}
          className={cn(
            "grid min-w-0 items-center gap-x-2",
            canChart
              ? "grid-cols-[3rem_minmax(0,1fr)_auto]"
              : "grid-cols-[3rem_1fr]",
          )}
        >
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {years[i]}
          </span>
          {canChart && (
            <span className="min-w-0 pr-1">
              {row?.value != null && (
                <MeterBar
                  value={row.value}
                  max={max}
                  color={
                    i
                      ? "var(--brand-graphite-secondary)"
                      : "var(--brand-interaction)"
                  }
                />
              )}
            </span>
          )}
          <span
            className={cn(
              "font-mono tabular-nums",
              row?.value == null && "text-muted-foreground",
            )}
            aria-label={row?.value == null ? "No recorded value" : undefined}
          >
            {formatted(row?.value, metric.unit)}
          </span>
          {row?.coverage && (
            <span className="col-span-full col-start-2 text-xs text-muted-foreground">
              {row.coverage}
            </span>
          )}
        </div>
      ))}
    </div>
  );
  return (
    <div className={cn("min-w-0 py-3", chart && "rounded-well bg-fill-1 px-3")}>
      <p className="mb-1.5 text-sm font-medium">{metric.label}</p>
      {body}
      {metric.unit === "currency" &&
        current?.value != null &&
        prior?.value != null && (
          <p className="mt-1 text-xs text-muted-foreground">
            Change in recorded amount{" "}
            <span className="font-mono tabular-nums">
              {formatCurrency(current.value - prior.value)}
            </span>
          </p>
        )}
      {both.some((row) => row?.evidence.length) && (
        <Disclosure
          className="mt-2"
          summary={
            <span className="text-xs text-link">View recent evidence</span>
          }
        >
          <div className="grid gap-3 text-sm sm:grid-cols-2">
            {both.map((row, i) =>
              row?.evidence.length ? (
                <section key={years[i]}>
                  <h3 className="text-xs font-medium text-muted-foreground">
                    {years[i]}
                  </h3>
                  <EvidenceList measure={row} />
                </section>
              ) : null,
            )}
          </div>
        </Disclosure>
      )}
    </div>
  );
}

function pairMeasures(
  current: Measure[],
  prior: Measure[],
  includeCoverage = false,
) {
  const key = (row: Measure) => row.key ?? row.label;
  const rows = new Map<string, [Measure?, Measure?]>();
  for (const row of current) rows.set(key(row), [row, undefined]);
  for (const row of prior) rows.set(key(row), [rows.get(key(row))?.[0], row]);
  return [...rows].filter(
    ([, [a, b]]) =>
      a?.value != null ||
      b?.value != null ||
      (includeCoverage && Boolean(a?.coverage || b?.coverage)),
  );
}

function Overview({ review }: { review: Review }) {
  const { year, reviews } = review;
  const highlights = chapters.flatMap(([id, name, scope]) => {
    const headline = reviews[0][id].measures.find(
      ({ value }) => value !== null,
    );
    if (!headline) return [];
    const prior = reviews[1][id].measures.find(
      (metric) =>
        (metric.key ?? metric.label) === (headline.key ?? headline.label) &&
        metric.unit === headline.unit,
    );
    return [{ id, name, scope, headline, prior }];
  });
  return (
    <>
      <h1
        className="mt-1 text-3xl leading-tight font-semibold tracking-tight text-foreground-strong sm:text-4xl"
        tabIndex={-1}
        id="review-heading"
      >
        {year} in review
      </h1>
      <p className="mt-2 max-w-prose text-sm text-muted-foreground">
        {highlights.length > 0
          ? "Revisit the year through your records and the household activity you can see."
          : "Chapters will fill in as dated records are available."}
      </p>
      {highlights.length > 0 && (
        <ul
          aria-label="Highlights"
          className="mt-5 divide-y divide-hairline border-y border-hairline"
        >
          {highlights.map(({ id, name, scope, headline, prior }) => (
            <li key={id}>
              <ChapterLink
                year={year}
                chapter={id}
                className="group flex min-h-15 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 py-2.5 text-foreground focus-visible:outline-ring"
              >
                <span className="min-w-0">
                  <span className="block text-xs text-muted-foreground">
                    {name} · {scope}
                  </span>
                  <span className="group-hover:text-link">
                    {headline.label}
                  </span>
                </span>
                <span className="ml-auto flex items-center gap-2.5 text-right font-mono text-sm tabular-nums">
                  {prior?.value != null ? (
                    <>
                      <span className="font-medium text-link">
                        <span className="block text-xs font-normal text-muted-foreground">
                          {year}
                        </span>
                        {formatted(headline.value, headline.unit)}
                      </span>
                      <span className="text-muted-foreground">
                        <span className="block text-xs">{year - 1}</span>
                        {formatted(prior.value, prior.unit)}
                      </span>
                    </>
                  ) : (
                    <span className="font-medium text-link">
                      {formatted(headline.value, headline.unit)}
                    </span>
                  )}
                  <span aria-hidden className="text-link">
                    →
                  </span>
                </span>
              </ChapterLink>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function ChapterContent({
  chapter,
  review,
}: {
  chapter: ChapterId;
  review: Review;
}) {
  const { description, empty, source } = chapterCopy[chapter];
  const [, title, scope, href] = chapters.find(([id]) => id === chapter)!;
  const [current, prior] = review.reviews.map((period) => period[chapter]);
  const years: [number, number] = [review.year, review.year - 1];
  const hasMeasurements = [current!, prior!].some(({ measures }) =>
    measures.some(({ value }) => value !== null),
  );
  const metrics = pairMeasures(
    current!.measures,
    prior!.measures,
    hasMeasurements,
  );
  const sections = new Map(
    current!.sections.map((group) => [group.label, group]),
  );
  for (const group of prior!.sections)
    if (!sections.has(group.label)) sections.set(group.label, group);

  return (
    <>
      <p className="text-xs font-medium text-link">{scope}</p>
      <h1
        className="mt-1 text-3xl leading-tight font-semibold tracking-tight text-foreground-strong sm:text-4xl"
        tabIndex={-1}
        id="review-heading"
      >
        {title}
      </h1>
      <p className="mt-2 max-w-prose text-sm text-muted-foreground">
        {description}
      </p>
      {!current!.measures.some(({ value }) => value !== null) && (
        <p className="mt-5 rounded-well bg-fill-1 p-3 text-sm">{empty}</p>
      )}
      {metrics.length > 0 && (
        <div className="mt-5 grid items-start gap-2 sm:grid-cols-2">
          {metrics.map(([key, [a, b]]) => (
            <Comparison key={key} years={years} current={a} prior={b} chart />
          ))}
        </div>
      )}
      {[...sections].map(([title, group]) => {
        const rows = pairMeasures(
          current!.sections.find(({ label }) => label === title)?.rows ?? [],
          prior!.sections.find(({ label }) => label === title)?.rows ?? [],
        );
        if (!rows.length) return null;
        return (
          <Disclosure
            key={title}
            className="mt-4 border-t border-hairline pt-3"
            summary={title}
          >
            {group.note && (
              <p className="mb-1 text-xs text-muted-foreground">{group.note}</p>
            )}
            <div className="divide-y divide-hairline">
              {rows.map(([key, [a, b]]) => (
                <Comparison key={key} years={years} current={a} prior={b} />
              ))}
            </div>
          </Disclosure>
        );
      })}
      <div className="mt-5 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-hairline pt-2">
        <Link
          to={href}
          preload={false}
          className={buttonVariants({ variant: "link", size: "sm" })}
        >
          {source} <span aria-hidden>↗</span>
        </Link>
        {metrics.length > 0 && (
          <p className="text-xs text-muted-foreground">
            A dash marks a period without a recorded value.
          </p>
        )}
      </div>
    </>
  );
}

export function YearInReviewPage() {
  const review = route.useLoaderData();
  const { chapter } = route.useSearch();
  const navigate = route.useNavigate();
  const { year, options, periods } = review;
  const current = index.findIndex(([id]) => id === chapter);
  const prev = index[current - 1];
  const next = index[current + 1];
  const mounted = useRef(false);
  useEffect(() => {
    if (mounted.current)
      document.getElementById("review-heading")?.focus({ preventScroll: true });
    mounted.current = true;
  }, [chapter]);
  return (
    <Page variant="bare" layout="contained" canvas>
      <div className="@container/review mx-auto max-w-5xl px-0 pt-3 pb-6 sm:pt-6">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-hairline pb-2">
          <div className="flex flex-wrap items-center gap-x-3">
            <Link
              to="/"
              className={cn(
                buttonVariants({ variant: "ghost", size: "sm" }),
                "px-0 [@media(pointer:coarse)]:min-h-11",
              )}
            >
              ← Today
            </Link>
            <span className="hidden text-sm font-medium text-muted-foreground sm:inline">
              Year in Review
            </span>
          </div>
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <span aria-hidden>Year</span>
            <Picker
              mode="choose"
              label="Year"
              className="w-32"
              options={options.map((option) => ({
                value: String(option),
                label: String(option),
              }))}
              value={String(year)}
              onValueChange={(value) => {
                if (value !== null)
                  void navigate({ search: { year: Number(value), chapter } });
              }}
            />
          </div>
        </div>
        <p className="my-3 flex flex-wrap gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
          <span>Jan 1 – {formatCalendarDay(periods[0].to, "dateShort")}</span>
          <span>
            vs. Jan 1 – {formatCalendarDay(periods[1].to, "dateShort")}
          </span>
        </p>
        <div className="grid items-start gap-3 @min-[44rem]/review:grid-cols-[10rem_minmax(0,1fr)]">
          <aside className="hidden @min-[44rem]/review:block">
            <ChapterIndex year={year} chapter={chapter} />
          </aside>
          <div className="flex items-center gap-2 text-sm text-muted-foreground @min-[44rem]/review:hidden">
            <span aria-hidden>Chapters</span>
            <Picker
              mode="choose"
              label="Chapters"
              className="min-w-40 flex-1"
              options={index.map(([id, title]) => ({
                value: id,
                label: title,
              }))}
              value={chapter}
              onValueChange={(value) => {
                if (value !== null)
                  void navigate({
                    search: { year, chapter: chapterFromSearch(value) },
                  });
              }}
            />
          </div>
          <article
            className="min-w-0 rounded-sheet bg-sheet p-4 shadow-(--brand-elevation-sheet) sm:p-6"
            aria-labelledby="review-heading"
          >
            {chapter === "overview" ? (
              <Overview review={review} />
            ) : (
              <ChapterContent key={chapter} chapter={chapter} review={review} />
            )}
            <nav
              aria-label="Chapter sequence"
              className="mt-5 flex flex-wrap justify-between gap-2 border-t border-hairline pt-3"
            >
              {prev ? (
                <ChapterLink
                  year={year}
                  chapter={prev[0]}
                  className={cn(
                    buttonVariants({ variant: "ghost", size: "sm" }),
                    "min-h-9 [@media(pointer:coarse)]:min-h-11",
                  )}
                >
                  ← {prev[1]}
                </ChapterLink>
              ) : (
                <span />
              )}
              {next && (
                <ChapterLink
                  year={year}
                  chapter={next[0]}
                  className={cn(
                    buttonVariants({ size: "sm" }),
                    "min-h-9 [@media(pointer:coarse)]:min-h-11",
                  )}
                >
                  {chapter === "overview" ? "Start with shows" : next[1]} →
                </ChapterLink>
              )}
            </nav>
          </article>
        </div>
      </div>
    </Page>
  );
}
