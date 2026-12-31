import type { CalendarDaySummary, CalendarItem } from "@cubby/schemas/calendar";
import type { ProductColorFact } from "@cubby/schemas/color";
import type { DiaryWeekOut } from "@cubby/schemas/diary";
import {
  ingredientShortcode,
  ledgerPartyShortcode,
} from "@cubby/schemas/identifiers";
import {
  productColorFamily,
  standardProductSwatch,
} from "@cubby/schemas/product-color";
import type { ExpenseMonthlyAggregate } from "@cubby/schemas/project";
import { useState } from "react";

import { CalendarAgenda } from "~/domains/calendar/ui/calendar-agenda";
import { ColorLabel, ColorSwatch } from "~/domains/color/ui/color-swatch";
import { MonthlySpend } from "~/domains/expense/ui/charts/monthly-spend";
import { ExpenseSummaryStrip } from "~/domains/expense/ui/expense-summary-strip";
import {
  type GardenMode,
  GardenWorkbench,
} from "~/domains/garden/ui/garden-workbench";
import {
  HomeCard,
  HomeLedgerLine,
  HomeList,
  HomeRow,
  HomeRowsLoading,
  TodaySection,
} from "~/domains/home/ui/home-list";
import { DiaryWeekStrip } from "~/domains/meal/ui/diary-week-strip";
import { ShoppingCard } from "~/domains/meal/ui/shopping-card";
import type { ShoppingRow } from "~/domains/meal/ui/shopping-model";
import { ReconciliationStatus } from "~/domains/purchase/ui/purchase-reconciliation";
import { RecipeScaleControl } from "~/domains/recipe/ui/recipe-scale-control";
import { RecipeTagList } from "~/domains/recipe/ui/recipe-tag";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCount } from "~/lib/number-format";
import { toggleInSet } from "~/lib/toggle-in-set";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import {
  DEFAULT_DENSE_CELL,
  DenseCellContext,
} from "~/ui/data-ink/stacked-value";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";

import { useFixture } from "./sandbox-context";
import { Demo, type SpecimenRenderers } from "./specimen-kit";
import { accountSiteSpecimens } from "./specimens-account-site";
import { analyticsSpecimens } from "./specimens-analytics";
import { recordSpecimens } from "./specimens-records";
import { systemSpecimens } from "./specimens-system";

function interceptLinks(event: React.MouseEvent) {
  if (event.target instanceof Element && event.target.closest("a")) {
    event.preventDefault();
  }
}

function TodayHomeCardsSpecimen() {
  const f = useFixture();
  return (
    <div
      className="grid min-w-0 gap-4 lg:grid-cols-2"
      onClickCapture={interceptLinks}
    >
      <TodaySection
        id="catalog-today-next"
        title="Next up"
        count={
          <Badge
            variant="secondary"
            size="xs"
            className="font-mono tabular-nums"
          >
            3
          </Badge>
        }
        action={<a href="#tasks">All tasks</a>}
      >
        <HomeCard>
          <HomeList label="Upcoming tasks">
            <HomeRow
              leading="Today"
              trailing={
                <Badge variant="urgency" size="xs">
                  Overdue
                </Badge>
              }
            >
              <EntityRefLink
                bare
                entity="task"
                id="TSK-4M7Q"
                name="Swap furnace filter"
              />
            </HomeRow>
            <HomeRow
              leading="Thu"
              trailing={
                <EntityRefLink
                  entity="project"
                  id="PRJ-2K8D"
                  name="Spring garden"
                />
              }
            >
              <EntityRefLink
                bare
                entity="task"
                id="TSK-8R2P"
                name="Order spring seed trays"
              />
            </HomeRow>
            <HomeRow
              leading="Sat"
              trailing={<CurrencyValue value={f.amount} interactive={false} />}
            >
              <EntityRefLink
                bare
                entity="product"
                id={f.productCode}
                name={f.productShort}
              />
            </HomeRow>
          </HomeList>
        </HomeCard>
      </TodaySection>
      <TodaySection id="catalog-today-ledger" title="Household digest">
        <HomeCard>
          <HomeList label="Digest lines">
            <HomeLedgerLine
              name="Month spend"
              digest="18 expenses · 2 committed"
              figure={
                <CurrencyValue value={f.amount * 24} interactive={false} />
              }
            />
            <HomeLedgerLine
              name="Pantry coverage"
              digest="Low stock on 3 staples"
              figure={
                <span className="font-mono text-xs">
                  {formatCount(f.bigCount)}
                </span>
              }
            />
          </HomeList>
          <div className="mt-2 border-t border-border pt-2">
            <HomeRowsLoading label="Loading sample rows" rows={2} />
          </div>
        </HomeCard>
      </TodaySection>
    </div>
  );
}

const SAMPLE_MEMBER_ID = ledgerPartyShortcode.parse("LPY-2D9F");
const SAMPLE_INGREDIENT_OIL_ID = ingredientShortcode.parse("ING-5H4P");
const SAMPLE_INGREDIENT_THYME_ID = ingredientShortcode.parse("ING-9R2K");

const SAMPLE_CALENDAR_ITEMS: readonly CalendarItem[] = [
  {
    kind: "event",
    id: "evt-dentist",
    title: "Dentist checkup",
    startDate: "2026-12-17",
    endDateExclusive: "2026-12-18",
    interaction: "read-only",
    allDay: false,
    recurring: false,
    startAt: "2026-12-17T17:30:00.000Z",
    endAt: "2026-12-17T18:30:00.000Z",
    timeZone: "America/Los_Angeles",
    location: "Downtown Clinic",
    htmlLink: null,
    calendars: [
      {
        id: "cal-home",
        name: "Household",
        color: "#22633d",
        memberId: SAMPLE_MEMBER_ID,
      },
    ],
    memberIds: [SAMPLE_MEMBER_ID],
    shared: true,
  },
  {
    kind: "event",
    id: "evt-farmers-market",
    title: "Farmers market pickup",
    startDate: "2026-12-18",
    endDateExclusive: "2026-12-19",
    interaction: "read-only",
    allDay: true,
    recurring: true,
    startAt: null,
    endAt: null,
    timeZone: null,
    location: "Civic Plaza",
    htmlLink: null,
    calendars: [
      {
        id: "cal-home",
        name: "Household",
        color: "#466e1b",
        memberId: null,
      },
    ],
    memberIds: [],
    shared: true,
  },
];

const EMPTY_KCAL = {
  status: "complete" as const,
  lower: 0,
  upper: null,
  coverage: { covered: 0, total: 0 },
};

const SAMPLE_SUMMARIES: Record<string, CalendarDaySummary> = {
  "2026-12-17": {
    actualSpend: 42.5,
    plannedSpend: 18,
    mealKcal: {
      status: "complete",
      lower: 1850,
      upper: null,
      coverage: { covered: 3, total: 3 },
    },
    taskCount: 3,
    openTaskCount: 1,
    mealCount: 2,
    dinnerCount: 1,
    unslottedMealCount: 0,
    itemIds: ["event:evt-dentist"],
  },
  "2026-12-18": {
    actualSpend: 0,
    plannedSpend: 65,
    mealKcal: EMPTY_KCAL,
    taskCount: 1,
    openTaskCount: 1,
    mealCount: 0,
    dinnerCount: 0,
    unslottedMealCount: 0,
    itemIds: ["event:evt-farmers-market"],
  },
};

function CalendarAgendaSpecimen() {
  const [selected, setSelected] = useState<string>("Click a day or event");
  return (
    <div className="max-w-xl space-y-2">
      <p className="font-mono text-2xs text-muted-foreground">{selected}</p>
      <CalendarAgenda
        items={SAMPLE_CALENDAR_ITEMS}
        includesDay={(item, day) =>
          item.startDate <= day && day < item.endDateExclusive
        }
        range={{ startDate: "2026-12-17", endDateExclusive: "2026-12-20" }}
        today="2026-12-17"
        summaries={SAMPLE_SUMMARIES}
        lateKeys={new Set()}
        lateOverflow={0}
        showAllDays
        onPlanDinner={(day) => setSelected(`Plan dinner on ${day}`)}
        onDayClick={(day) => setSelected(`Selected day ${day}`)}
        onInspect={(item, day) => setSelected(`Inspect ${item.title} (${day})`)}
        emptyMessage="Nothing scheduled."
      />
    </div>
  );
}

function ExpenseSummaryStripSpecimen() {
  const f = useFixture();
  const sample = {
    actual: f.amount * 42,
    committed: 320,
    credits: Math.abs(f.negativeAmount) * 10,
    net: f.amount * 42 + 320 - Math.abs(f.negativeAmount) * 10,
    count: f.count + 14,
  };
  return (
    <div className="grid min-w-0 gap-4">
      <Demo label="Ledger basis" stack>
        <ExpenseSummaryStrip summary={sample} basis="ledger" />
      </Demo>
      <Demo label="Allocation basis" stack>
        <ExpenseSummaryStrip summary={sample} basis="allocation" />
      </Demo>
      <Demo label="Project basis" stack>
        <ExpenseSummaryStrip summary={sample} basis="project" />
      </Demo>
      <Demo label="No expense has an amount" stack>
        <ExpenseSummaryStrip
          summary={{
            actual: 0,
            committed: 0,
            credits: 0,
            net: 0,
            count: f.count,
            unpricedCount: f.count,
          }}
        />
      </Demo>
      <Demo label="Loading" stack>
        <ExpenseSummaryStrip loading />
      </Demo>
    </div>
  );
}

const SAMPLE_MONTHLY: ExpenseMonthlyAggregate[] = [
  {
    month: "2026-07",
    actual: 1120,
    committed: 0,
    credits: 45,
    net: 1075,
    count: 24,
  },
  {
    month: "2026-08",
    actual: 1460,
    committed: 0,
    credits: 120,
    net: 1340,
    count: 29,
  },
  {
    month: "2026-09",
    actual: 980,
    committed: 0,
    credits: 0,
    net: 980,
    count: 21,
  },
  {
    month: "2026-10",
    actual: 420,
    committed: 0,
    credits: 560,
    net: -140,
    count: 14,
  },
  {
    month: "2026-11",
    actual: 1580,
    committed: 180,
    credits: 30,
    net: 1730,
    count: 33,
  },
  {
    month: "2026-12",
    actual: 910,
    committed: 420,
    credits: 0,
    net: 1330,
    count: 19,
  },
];

function SpendChartsSpecimen() {
  return (
    <Demo label="MonthlySpend (settled, credit month, hatched committed)" stack>
      <MonthlySpend monthly={SAMPLE_MONTHLY} compact />
    </Demo>
  );
}

function PurchaseReconciliationSpecimen() {
  const cases = [
    { name: "Matched", status: "match", label: "Reconciles" },
    { name: "Mismatch", status: "mismatch", label: "Needs review −$6.50" },
    {
      name: "Refund adjusted",
      status: "refund_adjusted",
      label: "Refund-adjusted −$20",
    },
    { name: "Unknown", status: "unknown", label: "Nothing to reconcile" },
  ] as const;
  return (
    <div className="grid min-w-0 gap-4">
      <Demo label="Detail pill view">
        {cases.map((entry) => (
          <ReconciliationStatus
            key={entry.name}
            status={entry.status}
            label={entry.label}
          />
        ))}
      </Demo>
      <Demo label="Dense table-cell view">
        <DenseCellContext value={DEFAULT_DENSE_CELL}>
          <div className="flex flex-wrap items-center gap-4">
            {cases.map((entry) => (
              <span
                key={entry.name}
                className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
              >
                <span>{entry.name}:</span>
                <ReconciliationStatus
                  status={entry.status}
                  label={entry.label}
                />
              </span>
            ))}
          </div>
        </DenseCellContext>
      </Demo>
    </div>
  );
}

function makeDiaryDay(
  date: string,
  kcal: number,
  options: {
    status?: DiaryWeekOut["days"][number]["status"];
    eaten?: number;
    planned?: number;
    incomplete?: boolean;
    hasEstimates?: boolean;
  } = {},
): DiaryWeekOut["days"][number] {
  const measure = (value: number) => ({
    lower: value,
    upper: null,
    partial: options.incomplete ?? false,
  });
  const macros = {
    kcal: measure(kcal),
    protein: measure(Math.round(kcal * 0.06)),
    carbs: measure(Math.round(kcal * 0.1)),
    fat: measure(Math.round(kcal * 0.03)),
    fiber: measure(Math.round(kcal * 0.015)),
  };
  return {
    date,
    status: options.status ?? "logged",
    entries: (options.eaten ?? 2) + (options.planned ?? 0),
    eaten: options.eaten ?? 2,
    planned: options.planned ?? 0,
    skipped: 0,
    hasEstimates: options.hasEstimates ?? false,
    projectedHasEstimates: options.hasEstimates ?? false,
    nutrition: macros,
    projectedNutrition: macros,
    mealTypes: [{ mealType: "dinner", entries: 1 }],
    review: null,
    targets: { kcal: 2100, protein: 140, carbs: 220, fat: 70 },
  };
}

const SAMPLE_DIARY_WEEK: DiaryWeekOut = {
  ledgerPartyId: SAMPLE_MEMBER_ID,
  from: "2026-12-14",
  to: "2026-12-20",
  today: "2026-12-17",
  asOf: new Date("2026-12-17T19:00:00.000Z"),
  nextTransitionAt: null,
  days: [
    makeDiaryDay("2026-12-14", 2040, { status: "logged", eaten: 3 }),
    makeDiaryDay("2026-12-15", 1920, {
      status: "logged",
      eaten: 3,
      hasEstimates: true,
    }),
    makeDiaryDay("2026-12-16", 1410, {
      status: "partial",
      eaten: 2,
      incomplete: true,
    }),
    makeDiaryDay("2026-12-17", 1280, {
      status: "partial",
      eaten: 2,
      planned: 1,
    }),
    makeDiaryDay("2026-12-18", 680, {
      status: "planned",
      eaten: 0,
      planned: 1,
    }),
    makeDiaryDay("2026-12-19", 0, { status: "empty", eaten: 0, planned: 0 }),
    makeDiaryDay("2026-12-20", 0, { status: "empty", eaten: 0, planned: 0 }),
  ],
};

function DiaryWeekStripSpecimen() {
  const f = useFixture();
  const [date, setDate] = useState("2026-12-17");
  return (
    <DiaryWeekStrip
      date={date}
      today="2026-12-17"
      from="2026-12-14"
      members={[{ id: SAMPLE_MEMBER_ID, name: f.personName }]}
      weeks={[{ data: SAMPLE_DIARY_WEEK, isError: false }]}
      onSelect={setDate}
    />
  );
}

function ShoppingCardSpecimen() {
  const f = useFixture();
  const [checkedIds, setCheckedIds] = useState<ReadonlySet<string>>(
    () => new Set(["ING-9R2K"]),
  );
  const toggle = (key: string) =>
    setCheckedIds((current) => toggleInSet(current, key));

  const rows: ShoppingRow[] = [
    {
      key: SAMPLE_INGREDIENT_OIL_ID,
      need: 500,
      shortfall: 350,
      status: "short",
      isChecked: checkedIds.has(SAMPLE_INGREDIENT_OIL_ID),
      item: {
        key: SAMPLE_INGREDIENT_OIL_ID,
        ingredientId: SAMPLE_INGREDIENT_OIL_ID,
        name: f.productName,
        categoryName: "Pantry",
        basisUnit: "ml",
        needValue: 500,
        haveValue: 150,
        status: "short",
        usuallyOnHand: false,
        covered: false,
        availabilitySource: "inventory",
        quantityIssues: [],
        shortfall: 350,
        estimatedCost: 6.4,
        checkoutCost: 14.99,
        presentation: null,
        membership: "buy",
        perMeal: [],
      },
    },
    {
      key: SAMPLE_INGREDIENT_THYME_ID,
      need: 2,
      shortfall: 2,
      status: "missing",
      isChecked: checkedIds.has(SAMPLE_INGREDIENT_THYME_ID),
      item: {
        key: SAMPLE_INGREDIENT_THYME_ID,
        ingredientId: SAMPLE_INGREDIENT_THYME_ID,
        name: "Fresh thyme bunches",
        categoryName: "Produce",
        basisUnit: "count",
        needValue: 2,
        haveValue: 0,
        status: "missing",
        usuallyOnHand: false,
        covered: false,
        availabilitySource: "inventory",
        quantityIssues: [],
        shortfall: 2,
        estimatedCost: 4.5,
        checkoutCost: 4.5,
        presentation: null,
        membership: "buy",
        perMeal: [],
      },
    },
  ];

  return (
    <div
      className="grid max-w-xl min-w-0 gap-2"
      onClickCapture={interceptLinks}
    >
      {rows.map((row) => (
        <ShoppingCard
          key={row.key}
          row={row}
          excluded={new Set()}
          onToggleCheck={() => toggle(row.key)}
        />
      ))}
    </div>
  );
}

const SAMPLE_RECIPE = {
  sections: [
    {
      ingredients: [
        {
          id: "line-1",
          type: "ingredient" as const,
          ingredient: { id: SAMPLE_INGREDIENT_THYME_ID, name: "Red lentils" },
          amounts: [{ value: 300, unit: "g" }],
        },
        {
          id: "line-2",
          type: "ingredient" as const,
          ingredient: { id: SAMPLE_INGREDIENT_OIL_ID, name: "Olive oil" },
          amounts: [{ value: 45, unit: "ml" }],
        },
      ],
    },
  ],
};

function RecipeTagsScaleSpecimen() {
  const [tags, setTags] = useState<string[]>([
    "cuisine:mediterranean",
    "meal:dinner",
    "diet:vegan",
    "method:stovetop",
    "weeknight",
  ]);
  const [factor, setFactor] = useState(1);
  return (
    <div className="grid min-w-0 gap-4" onClickCapture={interceptLinks}>
      <Demo label="RecipeTagList (prefix themes, removable)">
        <RecipeTagList
          tags={tags}
          onRemove={(tag) => setTags((list) => list.filter((t) => t !== tag))}
        />
        {tags.length < 5 ? (
          <Button
            size="xs"
            variant="ghost"
            onClick={() =>
              setTags([
                "cuisine:mediterranean",
                "meal:dinner",
                "diet:vegan",
                "method:stovetop",
                "weeknight",
              ])
            }
          >
            Restore tags
          </Button>
        ) : null}
      </Demo>
      <Demo label="RecipeScaleControl (interactive multiplier & anchor popover)">
        <RecipeScaleControl
          recipe={SAMPLE_RECIPE}
          totals={null}
          missingWeightLinks={[]}
          factor={factor}
          onFactorChange={setFactor}
        />
      </Demo>
    </div>
  );
}

function GardenWorkbenchSpecimen() {
  const [mode, setMode] = useState<GardenMode>("timing");
  const [year, setYear] = useState(2026);
  return (
    <GardenWorkbench
      mode={mode === "plan" ? "timing" : mode}
      year={year}
      onModeChange={(next) => setMode(next === "plan" ? "timing" : next)}
      onYearChange={setYear}
      onCropChange={() => {}}
      onLocationChange={() => {}}
    />
  );
}

const COLOR_STATES: readonly {
  readonly label: string;
  readonly color: Pick<
    ProductColorFact,
    "name" | "pattern" | "hexes" | "drawing"
  >;
}[] = [
  {
    label: "Solid",
    color: { name: "Marine Blue", pattern: "solid", hexes: ["#0078BF"] },
  },
  {
    label: "Split, two colors",
    color: {
      name: "Black / Gold",
      pattern: "split",
      hexes: ["#242428", "#B69542"],
    },
  },
  {
    label: "Pale, on light",
    color: { name: "Alabaster", pattern: "solid", hexes: ["#F5F5F3"] },
  },
  {
    label: "Near-black, on dark",
    color: { name: "True Black", pattern: "solid", hexes: ["#1A1A1C"] },
  },
  {
    label: "Clear",
    color: {
      name: "Clear",
      pattern: "unknown",
      hexes: [],
      drawing: { kind: "clear", hexes: [] },
    },
  },
  {
    label: "Segments, three",
    color: {
      name: "Black/White/Navy",
      pattern: "many",
      hexes: [],
      drawing: { kind: "segments", hexes: ["#242428", "#F5F5F3", "#273C60"] },
    },
  },
  {
    label: "Segments, four",
    color: {
      name: "White, green, silver, navy",
      pattern: "many",
      hexes: [],
      drawing: {
        kind: "segments",
        hexes: ["#F5F5F3", "#50804C", "#A7A9AD", "#273C60"],
      },
    },
  },
  {
    label: "Rainbow",
    color: {
      name: "Multicolor",
      pattern: "many",
      hexes: [],
      drawing: { kind: "rainbow", hexes: [] },
    },
  },
  {
    label: "Stripe",
    color: {
      name: "Mint stripe",
      pattern: "unknown",
      hexes: [],
      drawing: { kind: "stripe", hexes: ["#9ED9B0", "#F5F5F3"] },
    },
  },
  {
    label: "Plaid",
    color: {
      name: "Black plaid",
      pattern: "unknown",
      hexes: [],
      drawing: { kind: "plaid", hexes: ["#242428", "#A7A9AD"] },
    },
  },
  {
    label: "Dots, light",
    color: {
      name: "Pink with white dots",
      pattern: "unknown",
      hexes: [],
      drawing: { kind: "dots", hexes: ["#CF7596", "#F5F5F3"] },
    },
  },
  {
    label: "Dots, dark",
    color: {
      name: "White with dark dots",
      pattern: "unknown",
      hexes: [],
      drawing: { kind: "dots", hexes: ["#F5F5F3", "#242428"] },
    },
  },
  {
    label: "Leopard",
    color: {
      name: "Leopard",
      pattern: "unknown",
      hexes: [],
      drawing: { kind: "leopard", hexes: ["#D2A565", "#5B3A22"] },
    },
  },
  {
    label: "Snake",
    color: {
      name: "Snake print",
      pattern: "unknown",
      hexes: [],
      drawing: { kind: "snake", hexes: ["#D2A565", "#5B3A22"] },
    },
  },
  {
    label: "Unknown, name only",
    color: { name: "Driftwood", pattern: "unknown", hexes: [] },
  },
  {
    label: "Many, text only",
    color: { name: "Red / White / Blue", pattern: "many", hexes: [] },
  },
];

function ProductColorSpecimen() {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-[repeat(auto-fill,minmax(11.5rem,1fr))] gap-4">
        {COLOR_STATES.map(({ label, color }) => {
          const fact = { ...color, hexes: [...color.hexes], families: [] };
          return (
            <Demo key={label} label={label} stack>
              <span className="text-sm">
                <ColorLabel color={fact} />
              </span>
              <span className="text-sm">
                <ColorLabel color={fact} size="sm" />
              </span>
              {color.pattern === "many" && !color.drawing ? null : (
                <ColorSwatch color={fact} size="lg" />
              )}
            </Demo>
          );
        })}
      </div>
      <Demo label="Family palette" className="gap-x-4">
        {productColorFamily.options.map((family) => (
          <span key={family} className="text-sm">
            <ColorLabel
              color={{
                name: family,
                families: [family],
                pattern: "solid",
                hexes: [standardProductSwatch(family)],
              }}
            />
          </span>
        ))}
      </Demo>
    </div>
  );
}

export const domainWidgetSpecimens: SpecimenRenderers<"domain-widgets"> = {
  "today-home-cards": TodayHomeCardsSpecimen,
  "calendar-agenda": CalendarAgendaSpecimen,
  "expense-summary-strip": ExpenseSummaryStripSpecimen,
  "spend-charts": SpendChartsSpecimen,
  "purchase-reconciliation": PurchaseReconciliationSpecimen,
  "diary-week-strip": DiaryWeekStripSpecimen,
  "shopping-card": ShoppingCardSpecimen,
  "recipe-tags-scale": RecipeTagsScaleSpecimen,
  "garden-workbench": GardenWorkbenchSpecimen,
  "product-color": ProductColorSpecimen,
  ...accountSiteSpecimens,
  ...analyticsSpecimens,
  ...recordSpecimens,
  ...systemSpecimens,
};
