import { formatCalendarDay } from "~/lib/date-format";
import {
  plainDateDaysBetween,
  shiftPlainDate,
  shiftPlainDateMonths,
} from "~/lib/household-date";
import { formatCount, formatCurrency } from "~/lib/number-format";

import {
  type ChapterPeriod,
  type DateRange,
  daysInPeriod,
  type Evidence,
  inPeriod,
  type Measure,
  type ReviewSection,
  type Unit,
} from "../review";
import {
  type AttendedSet,
  confirmedVisitDays,
  isShow,
  type Visit,
} from "./attendance";
import type {
  Expense,
  ExpenseShare,
  Garden,
  Meal,
  Order,
  ProjectActivity,
  Run,
} from "./records.server";

type Daily = Map<string, number>;

const sum = (values: number[]) =>
  values.reduce((total, value) => total + value, 0);
const mean = (values: number[]) =>
  values.length ? sum(values) / values.length : null;
function median(values: number[]) {
  if (!values.length) return null;
  const ordered = values.toSorted((a, b) => a - b);
  return (
    (ordered[Math.floor((ordered.length - 1) / 2)]! +
      ordered[Math.floor(ordered.length / 2)]!) /
    2
  );
}

function groups<T>(rows: T[], key: (row: T) => string | null) {
  const result = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    if (id === null) continue;
    const group = result.get(id) ?? [];
    group.push(row);
    result.set(id, group);
  }
  return result;
}

function distinct<T>(rows: T[], key: (row: T) => string): T[] {
  return [...new Map(rows.map((row) => [key(row), row])).values()];
}

const measure = (
  label: string,
  value: number | null,
  evidence: Evidence[] = [],
  unit: Unit = "count",
  coverage?: string,
): Measure => ({
  label,
  value,
  unit,
  coverage,
  evidence: distinct(
    evidence,
    ({ day, ref, label, detail }) =>
      `${day}/${ref?.id ?? label}/${detail ?? ""}`,
  )
    .toSorted(
      (a, b) => b.day.localeCompare(a.day) || a.label.localeCompare(b.label),
    )
    .slice(0, 8),
});

const count = (label: string, evidence: Evidence[]) =>
  measure(label, evidence.length || null, evidence);

const section = (
  label: string,
  rows: Measure[],
  note?: string,
): ReviewSection => ({ label, rows, note });

const ranked = (rows: Measure[]) =>
  rows.toSorted(
    (a, b) => (b.value ?? 0) - (a.value ?? 0) || a.label.localeCompare(b.label),
  );

const chapter = (
  measures: Measure[],
  sections: ReviewSection[] = [],
): ChapterPeriod => ({ measures, sections });

type RecordRow = { id: string; day: string; label: string };
const evidence = (
  entity: NonNullable<Evidence["ref"]>["entity"],
  row: RecordRow,
  detail?: string,
): Evidence => ({
  day: row.day,
  label: row.label,
  detail,
  ref: { entity, id: row.id },
});

export function summarizeAttendance(
  { visits, sets }: { visits: Visit[]; sets: AttendedSet[] },
  range: DateRange,
) {
  const byVisit = groups(sets, (set) => set.visit);
  const annotated = visits.map((visit) => {
    const performances = byVisit.get(visit.id) ?? [];
    return {
      ...visit,
      sets: performances,
      days: confirmedVisitDays(visit, performances).filter((day) =>
        inPeriod(day, range),
      ),
    };
  });
  const shows = annotated.filter(isShow);
  const showSets = shows.flatMap((show) => show.sets);
  const showById = new Map(annotated.map((visit) => [visit.id, visit]));
  const visitEvidence = (visit: Visit, day: string, detail?: string) =>
    evidence("outing", { id: visit.id, day, label: visit.name }, detail);
  const setEvidence = (set: AttendedSet) =>
    visitEvidence(
      showById.get(set.visit)!,
      set.day,
      [set.label, set.venueName].filter(Boolean).join(" · "),
    );
  const showDays = groups(
    shows.flatMap((show) => show.days.map((day) => ({ day, show }))),
    (item) => item.day,
  );
  const venues = groups(
    [
      ...showSets,
      ...shows
        .filter((show) => show.attended && !show.sets.length)
        .map((show) => ({
          visit: show.id,
          venue: show.venue,
          venueName: show.venueName,
          day: show.start,
        })),
    ],
    ({ venue }) => venue,
  );
  const datedPlaces = distinct(
    annotated.flatMap((visit) =>
      visit.days.flatMap((day) => {
        const places = visit.sets.filter((set) => set.day === day);
        return (places.length ? places : [visit]).map((place) => ({
          venue: place.venue,
          name: place.venueName,
          city: place.city,
          day,
          visit,
        }));
      }),
    ),
    ({ venue, day, visit }) => `${venue}/${day}/${visit.id}`,
  );
  const places = groups(datedPlaces, ({ venue }) => venue);
  const cityVisits = distinct(
    datedPlaces.filter(({ city }) => city !== null),
    ({ city, day, visit }) => `${city}/${day}/${visit.id}`,
  );
  const cities = groups(cityVisits, ({ city }) => city);
  const attendedDates = new Map(
    [...showDays].map(([day, rows]) => [
      day,
      rows.map(({ show }) => visitEvidence(show, day)),
    ]),
  );
  const traveledDates = distinct(
    datedPlaces.filter(({ venue }) => venue !== null),
    ({ day }) => day,
  );
  const ratings = showSets.filter(({ rating }) => rating !== null);
  return {
    attendedDates,
    shows: chapter(
      [
        count("Attended sets", showSets.map(setEvidence)),
        count(
          "Confirmed show days",
          [...attendedDates.values()].map(([first]) => first!),
        ),
        count(
          "Known venues",
          [...venues.values()].map(([first]) =>
            visitEvidence(
              showById.get(first!.visit)!,
              first!.day,
              first!.venueName ?? undefined,
            ),
          ),
        ),
        count(
          "Attended outings",
          shows.map((show) =>
            visitEvidence(
              show,
              show.days[0] ?? show.start,
              show.days.length
                ? undefined
                : "Visit recorded · exact day unavailable",
            ),
          ),
        ),
      ],
      [
        section(
          "Venues",
          ranked(
            [...venues].map(([key, rows]) => ({
              ...count(
                rows[0]!.venueName!,
                distinct(rows, ({ visit }) => visit).map((row) =>
                  visitEvidence(showById.get(row.visit)!, row.day),
                ),
              ),
              key,
            })),
          ),
          "Counts attended outings at each venue.",
        ),
        section(
          "Festival dates",
          shows
            .filter(({ kind }) => kind === "festival")
            .map((show) => ({
              ...measure(
                show.name,
                show.days.length || null,
                show.days.map((day) =>
                  visitEvidence(
                    show,
                    day,
                    `${formatCount(show.sets.filter((set) => set.day === day).length)} recorded sets`,
                  ),
                ),
              ),
              key: show.id,
            })),
          "Festival date ranges describe the event. Set attendance or a single-day attendance record confirms a day.",
        ),
        section(
          "Recorded set ratings",
          ranked(
            ratings.map((set) => ({
              ...measure(set.label, set.rating, [setEvidence(set)], "decimal"),
              key: `${set.day}/${set.label}`,
            })),
          ),
          "Personal ratings are out of 10.",
        ),
      ],
    ),
    travel: chapter(
      [
        count(
          "Cities with a recorded visit",
          [...cities.values()].map(([item]) =>
            visitEvidence(item!.visit, item!.day, item!.city ?? undefined),
          ),
        ),
        count(
          "Located visit days",
          traveledDates.map(({ day, visit, name }) =>
            visitEvidence(visit, day, name ?? undefined),
          ),
        ),
      ],
      [
        section(
          "Visits by city",
          ranked(
            [...cities].map(([city, rows]) =>
              count(
                city,
                rows.map(({ day, visit }) => visitEvidence(visit, day)),
              ),
            ),
          ),
        ),
        section(
          "Visits by place",
          ranked(
            [...places].map(([key, rows]) => ({
              ...count(
                rows[0]!.name!,
                rows.map(({ day, visit }) => visitEvidence(visit, day)),
              ),
              key,
            })),
          ),
        ),
        section("Confirmed days without a city", [
          count(
            "Unlocated visits",
            annotated.flatMap((visit) =>
              visit.days
                .filter(
                  (day) =>
                    !cityVisits.some(
                      (row) => row.day === day && row.visit.id === visit.id,
                    ),
                )
                .map((day) => visitEvidence(visit, day)),
            ),
          ),
        ]),
      ],
    ),
  };
}

const dayEvidence = (day: string, value: number, unit: Unit): Evidence => ({
  day,
  label:
    unit === "hours"
      ? `${formatCount(value, 1)} h`
      : unit === "minutes"
        ? `${formatCount(value, 1)} min`
        : formatCount(value, unit === "decimal" ? 1 : 0),
});

function dailyMeasure(
  label: string,
  days: Daily,
  expected: number,
  unit: Unit,
  reduce: (values: number[]) => number | null = mean,
) {
  return measure(
    label,
    reduce([...days.values()]),
    [...days].map(([day, value]) => dayEvidence(day, value, unit)),
    unit,
    expected > 0
      ? `${formatCount(days.size)} of ${formatCount(expected)} days measured`
      : undefined,
  );
}

function monthly(days: Daily, range: DateRange, unit: Unit) {
  return [...groups([...days], ([day]) => day.slice(5, 7))]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, samples]) => {
      const from = `${range.from.slice(0, 4)}-${month}-01`;
      const through = shiftPlainDate(shiftPlainDateMonths(from, 1), -1);
      return {
        ...dailyMeasure(
          formatCalendarDay(from, "monthShort"),
          new Map(samples),
          daysInPeriod({ from, to: through < range.to ? through : range.to }),
          unit,
        ),
        key: month,
      };
    });
}

export function summarizeHealth(
  range: DateRange,
  attended: Map<string, Evidence[]>,
  steps: Daily,
  sleep: Daily,
  exercise: Daily,
  energy: Daily,
  precedingShow = false,
) {
  const elapsed = daysInPeriod(range);
  const showDays = new Map([...steps].filter(([day]) => attended.has(day)));
  const nonShowDays = new Map([...steps].filter(([day]) => !attended.has(day)));
  const nextMorning = new Set(
    [...attended.keys()]
      .map((day) => shiftPlainDate(day, 1))
      .filter((day) => inPeriod(day, range)),
  );
  if (precedingShow) nextMorning.add(range.from);
  const after = new Map([...sleep].filter(([day]) => nextMorning.has(day)));
  const other = new Map([...sleep].filter(([day]) => !nextMorning.has(day)));
  const peak = [...steps]
    .sort(([aDay, a], [bDay, b]) => b - a || aDay.localeCompare(bDay))
    .slice(0, 10)
    .map(([day, value]) => ({
      ...measure(
        formatCalendarDay(day, "monthDay"),
        value,
        attended.get(day) ?? [dayEvidence(day, value, "count")],
      ),
      key: day.slice(5),
      coverage: attended.has(day) ? "Confirmed show day" : undefined,
    }));
  return {
    walking: chapter(
      [
        dailyMeasure("Average steps per measured day", steps, elapsed, "count"),
        dailyMeasure(
          "Average steps on show days",
          showDays,
          attended.size,
          "count",
        ),
        dailyMeasure(
          "Average steps on other days",
          nonShowDays,
          elapsed - attended.size,
          "count",
        ),
      ],
      [
        section(
          "Highest measured days",
          peak,
          "Step totals cover the whole day, including time away from venues.",
        ),
        section("Average daily steps by month", monthly(steps, range, "count")),
      ],
    ),
    sleep: chapter(
      [
        dailyMeasure(
          "Median sleep per measured wake date",
          sleep,
          elapsed,
          "hours",
          median,
        ),
        dailyMeasure(
          "Median sleep after a show",
          after,
          nextMorning.size,
          "hours",
          median,
        ),
        dailyMeasure(
          "Median sleep on other wake dates",
          other,
          elapsed - nextMorning.size,
          "hours",
          median,
        ),
      ],
      [
        section(
          "Average nightly sleep by wake month",
          monthly(sleep, range, "hours"),
        ),
      ],
    ),
    health: chapter(
      [
        dailyMeasure(
          "Average exercise minutes per measured day",
          exercise,
          elapsed,
          "minutes",
        ),
        dailyMeasure(
          "Average active energy per measured day (kcal)",
          energy,
          elapsed,
          "count",
        ),
      ],
      [
        section(
          "Average daily exercise by month (minutes)",
          monthly(exercise, range, "minutes"),
        ),
        section(
          "Average daily active energy by month (kcal)",
          monthly(energy, range, "count"),
        ),
      ],
    ),
  };
}

function expenseEvidence(row: Pick<Expense, "id" | "day" | "label" | "cents">) {
  return evidence(
    "expense",
    row,
    row.cents === null ? undefined : formatCurrency(row.cents / 100),
  );
}

function cash(
  label: string,
  rows: Pick<Expense, "id" | "day" | "label" | "cents">[],
) {
  const priced = rows.filter(({ cents }) => cents !== null);
  return measure(
    label,
    priced.length ? sum(priced.map(({ cents }) => cents!)) / 100 : null,
    priced.map(expenseEvidence),
    "currency",
  );
}

function repeatedDays(dates: string[]) {
  const days = [...new Set(dates)].sort();
  const gaps = days
    .slice(1)
    .map((day, index) => plainDateDaysBetween(days[index]!, day));
  return (
    gaps.length >= 2 &&
    [
      [6, 8],
      [13, 15],
      [27, 33],
      [85, 97],
    ].some(([min, max]) => gaps.every((gap) => gap >= min! && gap <= max!))
  );
}

export function summarizeMoney({
  orders,
  expenses,
}: {
  orders: Order[];
  expenses: Expense[];
}) {
  const priced = expenses.filter(({ cents }) => cents !== null);
  const shares = priced.flatMap(({ id, day, label, shares }) =>
    shares.map((share): ExpenseShare => ({ id, day, label, ...share })),
  );
  const categories = groups(
    shares,
    ({ category }) => category ?? "unclassified",
  );
  const personal = expenses.filter(({ personalOrder }) => personalOrder);
  const resales = personal.filter(({ sale }) => sale);
  const saleOrders = new Set(resales.map(({ order }) => order));
  const actualOrders = orders.filter(({ id }) => !saleOrders.has(id));
  const productOrders = groups(
    personal.filter(
      (line) =>
        line.principal &&
        !line.sale &&
        line.order !== null &&
        ((line.cents !== null && line.cents > 0) ||
          (line.quantity !== null && line.quantity > 0)),
    ),
    ({ product }) => product,
  );
  const returns = personal.filter(
    (line) =>
      !line.sale &&
      line.quantity !== null &&
      line.quantity < 0 &&
      (line.offset || line.bookingKind === "refund"),
  );
  const refunds = personal.filter(
    (line) =>
      !line.sale &&
      line.cents !== null &&
      line.cents < 0 &&
      (line.offset || line.bookingKind === "refund") &&
      (line.principal || line.bookingKind === "refund"),
  );
  const charges = groups(
    expenses.filter(
      (line) =>
        line.principal && line.cents !== null && line.cents > 0 && !line.offset,
    ),
    ({ id, vendor, product, label }) =>
      `${vendor ?? product ?? id}/${product ?? label.trim().toLowerCase()}`,
  );
  const subscriptions = [...charges].filter(([, rows]) =>
    rows.some(
      ({ label, productName }) =>
        /\bsubscription\b/iu.test(label) ||
        /\bsubscription\b/iu.test(productName ?? ""),
    ),
  );
  const projectCosts = groups(shares, ({ project }) => project);
  return {
    projectCosts,
    spending: chapter(
      [
        cash("Net recorded expenses", priced),
        count("Priced expense lines", priced.map(expenseEvidence)),
      ],
      [
        section(
          "Net by spending category",
          ranked(
            [...categories].map(([key, rows]) => ({
              ...cash(rows[0]!.categoryName ?? "Unclassified", rows),
              key,
            })),
          ),
        ),
        section(
          "Regularly spaced charges",
          [...charges].flatMap(([key, rows]) =>
            repeatedDays(rows.map(({ day }) => day))
              ? [{ ...cash(rows[0]!.productName ?? rows[0]!.label, rows), key }]
              : [],
          ),
          "At least three charge dates with regular weekly, two-week, monthly or quarterly spacing.",
        ),
        section(
          "Charges labeled as subscriptions",
          subscriptions.map(([key, rows]) => ({
            ...cash(rows[0]!.productName ?? rows[0]!.label, rows),
            key,
          })),
          "Subscription labels come from the recorded item or product. The records shown establish charges.",
        ),
      ],
    ),
    purchases: chapter(
      [
        count(
          "Recorded orders",
          actualOrders.map((row) => evidence("purchase", row)),
        ),
        count(
          "Products bought on multiple orders",
          [...productOrders.values()].flatMap((rows) => {
            const orders = distinct(rows, (row) => row.order!);
            return orders.length >= 2 ? [expenseEvidence(orders[0]!)] : [];
          }),
        ),
        count("Recorded return lines", returns.map(expenseEvidence)),
        cash("Recorded refunds", refunds),
        cash(
          "Booked resale proceeds",
          resales.map((row) => ({ ...row, cents: -(row.cents ?? 0) })),
        ),
      ],
      [
        section(
          "Repeat product buys",
          ranked(
            [...productOrders].flatMap(([key, rows]) => {
              const orders = distinct(rows, (row) => row.order!);
              return orders.length < 2
                ? []
                : [
                    {
                      ...count(
                        rows[0]!.productName!,
                        orders.map(expenseEvidence),
                      ),
                      key,
                    },
                  ];
            }),
          ),
          "Counts distinct orders with a recorded acquisition of the same product.",
        ),
        section(
          "Orders by vendor",
          ranked(
            [...groups(actualOrders, ({ vendor }) => vendor)].map(
              ([key, rows]) => ({
                ...count(
                  rows[0]!.vendorName,
                  rows.map((row) => evidence("purchase", row)),
                ),
                key,
              }),
            ),
          ),
        ),
        section(
          "Returns, refunds and resales",
          [
            count(
              "Return lines with a recorded quantity exit",
              returns.map(expenseEvidence),
            ),
            count(
              "Refund lines with linked evidence",
              refunds.map(expenseEvidence),
            ),
            count("Resale lines", resales.map(expenseEvidence)),
          ],
          "Return lines establish a quantity exit. A return can also have a recorded refund.",
        ),
      ],
    ),
  };
}

export function summarizeHousehold(
  {
    meals,
    garden,
    projects,
  }: { meals: Meal[]; garden: Garden[]; projects: ProjectActivity[] },
  projectCosts: Map<string, ExpenseShare[]>,
) {
  const mealsOnce = distinct(meals, ({ id }) => id);
  const recipes = groups(meals, ({ recipe }) => recipe);
  const mealEvidence = (row: Meal) =>
    evidence("meal", row, row.recipeName ?? undefined);
  const gardenEvidence = (row: Garden) =>
    evidence(row.kind === "harvest" ? "gardenEntry" : "planting", row);
  const harvests = garden.filter(({ kind }) => kind === "harvest");
  const datedHarvests = harvests.toSorted((a, b) => a.day.localeCompare(b.day));
  const crops = groups(garden, ({ crop }) => crop);
  const projectActivities = groups(projects, ({ project }) => project);
  const projectEvidence = (row: ProjectActivity) =>
    evidence(
      row.kind === "task" ? "task" : "project",
      row,
      row.kind === "task" ? row.projectName : undefined,
    );
  return {
    food: chapter(
      [
        count(
          "Meals with a preparation or food record",
          mealsOnce.map(mealEvidence),
        ),
        count(
          "Recipes repeated across meals",
          [...recipes.values()].flatMap((rows) =>
            distinct(rows, ({ id }) => id).length >= 2
              ? [mealEvidence(rows[0]!)]
              : [],
          ),
        ),
      ],
      [
        section(
          "Repeated recipes",
          ranked(
            [...recipes].flatMap(([key, rows]) => {
              const occasions = distinct(rows, ({ id }) => id);
              return occasions.length < 2
                ? []
                : [
                    {
                      ...count(
                        rows[0]!.recipeName!,
                        occasions.map(mealEvidence),
                      ),
                      key,
                    },
                  ];
            }),
          ),
        ),
        section(
          "Meal types",
          [...groups(mealsOnce, ({ kind }) => kind)].map(([kind, rows]) =>
            count(
              (
                {
                  cooked: "Cooked",
                  leftovers: "Leftovers",
                  eating_out: "Eating out",
                  takeout: "Takeout",
                } as Record<string, string>
              )[kind] ?? "Other",
              rows.map(mealEvidence),
            ),
          ),
        ),
      ],
    ),
    garden: chapter(
      [
        count(
          "Plantings with dated activity",
          distinct(
            garden.filter(({ kind }) => kind !== "harvest"),
            ({ id }) => id,
          ).map(gardenEvidence),
        ),
        count(
          "Recorded sowings",
          garden.filter(({ kind }) => kind === "sowed").map(gardenEvidence),
        ),
        count(
          "Recorded transplants",
          garden
            .filter(({ kind }) => kind === "transplanted")
            .map(gardenEvidence),
        ),
        count("Recorded harvests", harvests.map(gardenEvidence)),
        measure(
          "Days from first to last recorded harvest",
          datedHarvests.length
            ? plainDateDaysBetween(
                datedHarvests[0]!.day,
                datedHarvests.at(-1)!.day,
              )
            : null,
          datedHarvests.length
            ? distinct(
                [datedHarvests[0]!, datedHarvests.at(-1)!],
                ({ id }) => id,
              ).map(gardenEvidence)
            : [],
        ),
      ],
      [
        section(
          "Planting activity by crop",
          ranked(
            [...crops].map(([key, rows]) => ({
              ...count(
                rows[0]!.label,
                distinct(rows, ({ id }) => id).map(gardenEvidence),
              ),
              key,
            })),
          ),
        ),
      ],
    ),
    projects: chapter(
      [
        count(
          "Project starts",
          projects
            .filter(({ kind }) => kind === "started")
            .map(projectEvidence),
        ),
        count(
          "Projects finished",
          projects
            .filter(({ kind }) => kind === "finished")
            .map(projectEvidence),
        ),
        count(
          "Completed project tasks",
          projects.filter(({ kind }) => kind === "task").map(projectEvidence),
        ),
        cash("Net project expenses", [...projectCosts.values()].flat()),
      ],
      [
        section(
          "Dated activity by project",
          ranked(
            [...projectActivities].map(([key, rows]) => ({
              ...count(rows[0]!.projectName, rows.map(projectEvidence)),
              key,
            })),
          ),
        ),
        section(
          "Attributed costs by project",
          ranked(
            [...projectCosts].map(([key, rows]) => ({
              ...cash(rows[0]!.projectName!, rows),
              key,
            })),
          ),
        ),
      ],
    ),
  };
}

export function summarizeRuns(
  runs: Run[],
  statusLabel: (status: string) => string,
) {
  const runEvidence = (row: Run) =>
    evidence(
      "run",
      {
        ...row,
        label: row.purpose.replaceAll(/[_-]/gu, " "),
      },
      statusLabel(row.status),
    );
  return chapter(
    [
      count("Recorded automation runs", runs.map(runEvidence)),
      count(
        "Completed runs",
        runs.filter(({ status }) => status === "completed").map(runEvidence),
      ),
    ],
    [
      section(
        "Run outcomes",
        ranked(
          [...groups(runs, ({ status }) => status)].map(([status, rows]) =>
            count(statusLabel(status), rows.map(runEvidence)),
          ),
        ),
      ),
      section(
        "Run purposes",
        ranked(
          [...groups(runs, ({ purpose }) => purpose)].map(([purpose, rows]) =>
            count(purpose.replaceAll(/[_-]/gu, " "), rows.map(runEvidence)),
          ),
        ),
      ),
    ],
  );
}
