import type {
  PlotBucket,
  PlotQueryOutput,
  PlotSeriesOut,
} from "@cubby/schemas/plot";

export function bucket(
  key: string,
  start: string,
  end: string,
  isPartial = false,
) {
  return { key, label: key, start, end, isPartial } satisfies PlotBucket;
}

const BUCKETS = [
  bucket("2030-01", "2030-01-01", "2030-01-31"),
  bucket("2030-02", "2030-02-01", "2030-02-28"),
  bucket("2030-03", "2030-03-01", "2030-03-31", true),
];

export const MARCH_BUCKET: PlotBucket = {
  ...bucket("2030-03", "2030-03-01", "2030-03-31"),
  label: "Mar 2030",
};

/** The provenance note every synthetic report carries. */
export const SYNTHETIC_HOW_CALCULATED = {
  formula: "Synthetic test formula",
  source: "Synthetic source",
  dateBasis: "2025-01-01 to 2025-12-31",
  exclusions: [],
};

export function series(overrides: Partial<PlotSeriesOut>): PlotSeriesOut {
  return {
    id: "s",
    requestId: "r0",
    metric: "expense.spending_net",
    label: "Series",
    unit: "currency_cents",
    missingPolicy: "zero",
    aggregation: "sum",
    role: "named",
    rank: 0,
    additive: true,
    countNoun: ["expense", "expenses"],
    semanticTone: null,
    breakdownKey: "a",
    breakdownLabel: "A",
    emoji: null,
    values: [100, 200, 50],
    compareValues: null,
    total: 350,
    compareTotal: null,
    count: 3,
    drill: null,
    meta: undefined,
    ...overrides,
  };
}

export function data(seriesList: PlotSeriesOut[]): PlotQueryOutput {
  return {
    dateFrom: "2030-01-01",
    dateTo: "2030-03-15",
    granularity: "month",
    compare: "previous_period",
    compareRange: null,
    buckets: BUCKETS,
    series: seriesList,
    warnings: [],
  };
}
