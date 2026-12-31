import type { CoachingOverviewOut } from "@cubby/schemas/coaching";
import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import {
  PLOT_METRICS,
  PLOT_PRESETS,
  SHIPPED_PLOT_STARTERS,
  plotQueryInputSchema,
  plotQueryOutputSchema,
  type PlotCompareMode,
  type PlotGranularity,
  type PlotGroupBy,
  type PlotQueryInput,
  type PlotSeriesRequest,
} from "@cubby/schemas/plot";
import type { ShipmentObservationInput } from "@cubby/schemas/shipment-evidence";
import { testShortcode } from "@cubby/schemas/testing";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it } from "vite-plus/test";

import { createDatabase } from "~/server/db/database-runtime";
import { createAppError } from "~/server/errors/app-error";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import { executePlotQuery, getPlotCatalog } from "./engine";

const ALL_GRANULARITIES: readonly PlotGranularity[] = ["day", "week", "month"];
const COMPARE_MODES: readonly PlotCompareMode[] = [
  "previous_period",
  "prior_year",
];
const ALL_GROUP_BYS: readonly PlotGroupBy[] = [
  "spendingCategory",
  "vendor",
  "project",
  "costType",
  "trade",
  "carrier",
  "shipmentStatus",
  "sleepStage",
  "aiFeature",
  "aiModel",
  "aiProvider",
  "aiTransport",
  "purpose",
  "trigger",
  "status",
  "routine",
  "ledgerPartyId",
  "vendorId",
  "classification",
  "importOutcome",
  "plantId",
  "locationId",
  "outcome",
  "accountId",
  "kind",
  "proofTier",
];

const SYNTHETIC_MEMBER_ID = "00000000-0000-4000-8000-000000000010";
const SYNTHETIC_MEMBER_CODE = testShortcode("ledgerParty", "member-a");
const SYNTHETIC_USER_ID = "00000000-0000-4000-8000-000000000099";

function makeSyntheticObservation(
  kind: ShipmentObservationInput["kind"],
  value: string,
): ShipmentObservationInput {
  return {
    kind,
    time: { kind: "instant", value },
    timeBasis: "stated_event",
    sourceEventKey: null,
    rawStatus: "Synthetic milestone",
    location: null,
    carrierId: null,
    carrierName: null,
    trackingNumber: "SYN-TRACK-001",
  };
}

interface SyntheticDbOptions {
  readonly healthAuthorized?: boolean;
  readonly emptyData?: boolean;
}

/**
 * Synthetic in-memory Drizzle client serving deterministic, schema-valid rows
 * for every plot provider (expense, entity, shipment, health, ai).
 */
function createSyntheticPlotContext(options: SyntheticDbOptions = {}): {
  context: AuthenticatedOperationContext;
  loadCoachingOverview: (
    actor: AuthenticatedOperationContext["actorContext"],
    input: { memberId?: string; asOfDate?: string; rangeDays: number },
  ) => Promise<CoachingOverviewOut>;
} {
  const healthAuthorized = options.healthAuthorized ?? true;
  const emptyData = options.emptyData ?? false;

  const client = drizzle({
    client: {
      query: async (query: { text: string }) => {
        const sqlText = query.text;

        // 1. Health member lookup (currentMemberLedgerParty via client.execute)
        if (sqlText.includes('FROM "LedgerParty" lp')) {
          if (!healthAuthorized) return { rows: [], rowCount: 0 };
          return {
            rows: [
              {
                id: SYNTHETIC_MEMBER_ID,
                shortcode: SYNTHETIC_MEMBER_CODE,
                name: "Synthetic Member",
              },
            ],
            rowCount: 1,
          };
        }

        // 2. AI usage summary (summarizeAiUsage via client.execute)
        if (
          sqlText.includes('"AiUsage"') ||
          sqlText.includes('"AiUsageDailyRollup"')
        ) {
          if (emptyData) return { rows: [], rowCount: 0 };
          return {
            rows: [
              {
                day: "2026-01-10",
                feature: "synthetic-chat",
                provider: "synthetic-provider",
                model: "synthetic-model",
                operation: "chat",
                jobKind: null,
                jobId: null,
                cacheStatus: "miss",
                applicationCacheStatus: "miss",
                transport: "direct",
                inputTokens: 1000,
                outputTokens: 500,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                standardCost: 0.05,
                chargedCost: 0.04,
                standardUnpricedCount: 0,
                chargedUnpricedCount: 0,
                savings: 0.01,
                comparedCalls: 2,
                count: 2,
                failedWithoutUsageCount: 0,
                reasons: [],
                splitInput: 1000,
                splitCacheWrite: 0,
                splitCacheRead: 0,
                splitOutput: 500,
                unsplitCost: 0,
                unsplitCount: 0,
                savedPlan: 0,
                savedSubscriberCredit: 0,
                savedCache: 0,
                savedDiscount: 0.01,
                durationMs: 120,
              },
              {
                day: "2026-01-12",
                feature: "synthetic-enrich",
                provider: "synthetic-provider",
                model: "synthetic-model",
                operation: "enrich",
                jobKind: null,
                jobId: null,
                cacheStatus: "hit",
                applicationCacheStatus: "miss",
                transport: "gateway",
                inputTokens: 2000,
                outputTokens: 600,
                cacheReadTokens: 500,
                cacheWriteTokens: 0,
                standardCost: 0.1,
                chargedCost: 0.06,
                standardUnpricedCount: 0,
                chargedUnpricedCount: 0,
                savings: 0.04,
                comparedCalls: 4,
                count: 4,
                failedWithoutUsageCount: 0,
                reasons: [],
                splitInput: 2000,
                splitCacheWrite: 0,
                splitCacheRead: 500,
                splitOutput: 600,
                unsplitCost: 0,
                unsplitCount: 0,
                savedPlan: 0,
                savedSubscriberCredit: 0,
                savedCache: 0.02,
                savedDiscount: 0.02,
                durationMs: 240,
              },
            ],
            rowCount: 2,
          };
        }

        // 3. Health streams (sleep vs daily quantities)
        if (sqlText.includes('from "HealthStream"')) {
          if (emptyData) return { rows: [], rowCount: 0 };
          // Sleep stream selects only { id } (1 column); quantity stream selects { id, active } (2 columns).
          if (
            sqlText.includes("HKCategoryTypeIdentifierSleepAnalysis") ||
            !sqlText.includes('"isPrimary"')
          ) {
            return { rows: [["stream-sleep-1", true]], rowCount: 1 };
          }
          return { rows: [["stream-qty-1", true]], rowCount: 1 };
        }

        // 3b. Health archive segments / tombstones (unit matrix uses hot readings only)
        if (
          sqlText.includes('from "HealthArchiveSegment"') ||
          sqlText.includes('from "HealthReadingTombstone"') ||
          sqlText.includes('from "HealthReadingLocator"')
        ) {
          return { rows: [], rowCount: 0 };
        }

        // 4. Health sleep readings (Drizzle decodes PostgreSQL timestamptz strings)
        if (sqlText.includes('from "HealthReading"')) {
          if (emptyData) return { rows: [], rowCount: 0 };
          const rows = [
            ["2026-01-10 06:00:00+00", "2026-01-10 08:00:00+00", "asleepDeep"],
            ["2026-01-10 08:00:00+00", "2026-01-10 11:30:00+00", "asleepCore"],
            ["2026-01-10 11:30:00+00", "2026-01-10 13:30:00+00", "asleepREM"],
            ["2026-01-11 06:00:00+00", "2026-01-11 08:00:00+00", "asleepDeep"],
            ["2026-01-11 08:00:00+00", "2026-01-11 12:00:00+00", "asleepCore"],
            ["2026-01-11 12:00:00+00", "2026-01-11 13:30:00+00", "asleepREM"],
          ];
          return { rows, rowCount: rows.length };
        }

        // 5. Health daily rollups (HealthDay)
        if (sqlText.includes('from "HealthDay"')) {
          if (emptyData) return { rows: [], rowCount: 0 };
          const rows = [
            [
              "2026-01-10",
              {
                preferredWeightKg: 76.5,
                bySourceUnit: [
                  { source: "Watch", unit: "count", sum: 8200, count: 1 },
                  { source: "Watch", unit: "kcal", sum: 450, count: 1 },
                  { source: "Watch", unit: "count/min", sum: 58, count: 1 },
                  { source: "Watch", unit: "ms", sum: 64, count: 1 },
                  { source: "Watch", unit: "min", sum: 35, count: 1 },
                  { source: "Scale", unit: "%", sum: 18.5, count: 1 },
                  { source: "Scale", unit: "kg", sum: 62.4, count: 1 },
                ],
              },
            ],
            [
              "2026-01-11",
              {
                preferredWeightKg: 76.2,
                bySourceUnit: [
                  { source: "Watch", unit: "count", sum: 9400, count: 1 },
                  { source: "Watch", unit: "kcal", sum: 520, count: 1 },
                  { source: "Watch", unit: "count/min", sum: 56, count: 1 },
                  { source: "Watch", unit: "ms", sum: 70, count: 1 },
                  { source: "Watch", unit: "min", sum: 42, count: 1 },
                  { source: "Scale", unit: "%", sum: 18.4, count: 1 },
                  { source: "Scale", unit: "kg", sum: 62.2, count: 1 },
                ],
              },
            ],
          ];
          return { rows, rowCount: rows.length };
        }

        // 6. Shipment timing observations
        if (sqlText.includes('from "ShipmentObservation"')) {
          if (emptyData) return { rows: [], rowCount: 0 };
          const rows = [
            [
              "obs-1-notice",
              "shp-1",
              makeSyntheticObservation(
                "vendor_shipped",
                "2026-01-08T18:00:00Z",
              ),
            ],
            [
              "obs-1-poss",
              "shp-1",
              makeSyntheticObservation(
                "carrier_possession",
                "2026-01-09T18:00:00Z",
              ),
            ],
            [
              "obs-1-del",
              "shp-1",
              makeSyntheticObservation("delivered", "2026-01-11T18:00:00Z"),
            ],
            [
              "obs-2-notice",
              "shp-2",
              makeSyntheticObservation(
                "vendor_shipped",
                "2026-01-08T18:00:00Z",
              ),
            ],
            [
              "obs-2-poss",
              "shp-2",
              makeSyntheticObservation(
                "carrier_possession",
                "2026-01-09T18:00:00Z",
              ),
            ],
            [
              "obs-2-del",
              "shp-2",
              makeSyntheticObservation("delivered", "2026-01-12T18:00:00Z"),
            ],
          ];
          return { rows, rowCount: rows.length };
        }

        // 7. Shipment timing parent rows (not entity grouped query)
        if (
          sqlText.includes('from "Shipment"') &&
          !sqlText.includes("json_build_object") &&
          !sqlText.includes("LIMIT")
        ) {
          if (emptyData) return { rows: [], rowCount: 0 };
          // Column order matches queryShipmentTimingFacts select:
          // [id, createdAt, carrierCode, carrierName, purchaseDate, shortcode, name, trackingNumber, purpose,
          //  carrierLogoKey, merchantCode, merchantName, merchantLogoKey, purchaseShortcode, extraOrderDates, itemMerchantCount]
          const rows = [
            [
              "shp-1",
              "2026-01-08T16:00:00Z",
              "VEN-CAR1",
              "Synthetic Carrier A",
              "2026-01-07",
              "SHP-SYN1",
              "Synthetic Package 1",
              "SYN-TRACK-001",
              "incoming",
              null,
              null,
              null,
              null,
              "PUR-SYN1",
              null,
              0,
            ],
            [
              "shp-2",
              "2026-01-08T16:00:00Z",
              "VEN-CAR2",
              "Synthetic Carrier B",
              "2026-01-06",
              "SHP-SYN2",
              "Synthetic Package 2",
              "SYN-TRACK-002",
              "incoming",
              null,
              null,
              null,
              null,
              "PUR-SYN2",
              null,
              0,
            ],
          ];
          return { rows, rowCount: rows.length };
        }

        // 8. Expense pivot queries (executeExpenseDerivedBatch / Batches via client.execute)
        if (sqlText.includes("expense_derived_allocation")) {
          const isMonth = sqlText.includes("'YYYY-MM'");
          const isWeek = sqlText.includes("date_trunc(");
          const b0 = isMonth ? "2026-01" : isWeek ? "2026-01-05" : "2026-01-10";
          const b1 = isMonth ? "2026-01" : isWeek ? "2026-01-12" : "2026-01-11";
          const mkRow = (
            depth: number,
            bucketKey: string | null,
            k0: string | null,
            l0: string | null,
            k1: string | null,
            l1: string | null,
            k2: string | null,
            l2: string | null,
            grossCents: number,
            creditsCents: number,
            netCents: number,
            grossCount: number,
            creditsCount: number,
            netCount: number,
          ) => ({
            depth,
            bucketKey,
            k0,
            l0,
            k1,
            l1,
            k2,
            l2,
            grossCents,
            creditsCents,
            netCents,
            grossCount,
            creditsCount,
            netCount,
            unpricedCount: 0,
          });
          const buildRows = () => {
            if (emptyData) return [];
            const rows = [
              mkRow(
                0,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                15000,
                -3000,
                12000,
                3,
                1,
                4,
              ),
              mkRow(
                0,
                b0,
                null,
                null,
                null,
                null,
                null,
                null,
                10000,
                -2000,
                8000,
                2,
                1,
                3,
              ),
            ];
            if (!isMonth) {
              rows.push(
                mkRow(
                  0,
                  b1,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  5000,
                  -1000,
                  4000,
                  1,
                  0,
                  1,
                ),
              );
            }
            if (sqlText.includes("GROUPING SETS")) {
              rows.push(
                mkRow(
                  1,
                  null,
                  "KEY-A",
                  "Synthetic Group A",
                  null,
                  null,
                  null,
                  null,
                  15000,
                  -3000,
                  12000,
                  3,
                  1,
                  4,
                ),
                mkRow(
                  1,
                  b0,
                  "KEY-A",
                  "Synthetic Group A",
                  null,
                  null,
                  null,
                  null,
                  10000,
                  -2000,
                  8000,
                  2,
                  1,
                  3,
                ),
                mkRow(
                  2,
                  null,
                  "KEY-A",
                  "Synthetic Group A",
                  "KEY-B",
                  "Synthetic Group B",
                  null,
                  null,
                  15000,
                  -3000,
                  12000,
                  3,
                  1,
                  4,
                ),
                mkRow(
                  2,
                  b0,
                  "KEY-A",
                  "Synthetic Group A",
                  "KEY-B",
                  "Synthetic Group B",
                  null,
                  null,
                  10000,
                  -2000,
                  8000,
                  2,
                  1,
                  3,
                ),
                mkRow(
                  3,
                  null,
                  "KEY-A",
                  "Synthetic Group A",
                  "KEY-B",
                  "Synthetic Group B",
                  "KEY-C",
                  "Synthetic Group C",
                  15000,
                  -3000,
                  12000,
                  3,
                  1,
                  4,
                ),
                mkRow(
                  3,
                  b0,
                  "KEY-A",
                  "Synthetic Group A",
                  "KEY-B",
                  "Synthetic Group B",
                  "KEY-C",
                  "Synthetic Group C",
                  10000,
                  -2000,
                  8000,
                  2,
                  1,
                  3,
                ),
              );
            }
            return rows;
          };
          const rows = buildRows().map((row) => ({ ...row, previous: false }));
          if (/union all/i.test(sqlText)) {
            rows.push(
              ...buildRows().map((row) => ({ ...row, previous: true })),
            );
          }
          const payload = { rows };
          return { rows: [payload], rowCount: 1 };
        }

        // 9. Emoji / shortcode lookup queries (SpendingCategory / Project / Vendor)
        if (
          sqlText.includes('from "SpendingCategory"') ||
          sqlText.includes('from "Project"') ||
          sqlText.includes('from "Vendor"')
        ) {
          return { rows: [], rowCount: 0 };
        }

        // 10. Entity kernel grouped queries (readGroupedQuery)
        if (sqlText.includes("LIMIT") && sqlText.includes("OFFSET")) {
          if (emptyData) {
            return {
              rows: [
                [
                  {
                    ids: [],
                    count: 0,
                    membershipCount: 0,
                    memberships: [],
                    groups: [],
                    margins: [],
                    metrics: {},
                  },
                ],
              ],
              rowCount: 1,
            };
          }
          const bucketDate = "2026-01-05";
          const mkGroup = (path: string[], label: string, count: number) => ({
            key: JSON.stringify(path),
            path,
            label,
            count,
            parentCount: 3,
            fraction: count / 3,
            overlapping: false,
            subtree: false,
            metrics: {},
          });
          // Count grouped dimension columns emitted by readGroupedQuery (k0, k1, k2, k3).
          const dimCols = [0, 1, 2, 3].filter((i) =>
            new RegExp(`(?:"k${i}"|\\bk${i}\\b)`).test(sqlText),
          ).length;
          // Last dimension is always the date bucket; categoricalDims = max(0, dimCols - 1).
          const catDims = Math.max(0, dimCols - 1);
          const groups =
            catDims === 0
              ? [mkGroup([bucketDate], bucketDate, 3)]
              : catDims === 1
                ? [
                    mkGroup(["SYN-A"], "Synthetic A", 2),
                    mkGroup(["SYN-A", bucketDate], bucketDate, 2),
                    mkGroup([FILTER_NONE], "None", 1),
                    mkGroup([FILTER_NONE, bucketDate], bucketDate, 1),
                  ]
                : catDims === 2
                  ? [
                      mkGroup(["SYN-A"], "Synthetic A", 3),
                      mkGroup(["SYN-A", "SYN-B"], "Synthetic B", 3),
                      mkGroup(["SYN-A", "SYN-B", bucketDate], bucketDate, 3),
                    ]
                  : [
                      mkGroup(["SYN-A"], "Synthetic A", 3),
                      mkGroup(["SYN-A", "SYN-B"], "Synthetic B", 3),
                      mkGroup(["SYN-A", "SYN-B", "SYN-C"], "Synthetic C", 3),
                      mkGroup(
                        ["SYN-A", "SYN-B", "SYN-C", bucketDate],
                        bucketDate,
                        3,
                      ),
                    ];
          const margins =
            catDims === 0
              ? []
              : [
                  {
                    dimensions: [catDims],
                    path: [bucketDate],
                    count: 3,
                    metrics: {},
                  },
                ];
          return {
            rows: [
              [
                {
                  ids: [],
                  count: 3,
                  membershipCount: 3,
                  memberships: [],
                  groups,
                  margins,
                  metrics: {},
                },
              ],
            ],
            rowCount: 1,
          };
        }

        return { rows: [], rowCount: 0 };
      },
    } as never,
  });

  const db = createDatabase(() => ({
    client,
    withConnection: (fn) => fn(client),
  }));

  const context = {
    db,
    actorContext: healthAuthorized
      ? { channel: "web", userId: SYNTHETIC_USER_ID }
      : { channel: "mcp", userId: SYNTHETIC_USER_ID, runId: "run-denied-1" },
  } as unknown as AuthenticatedOperationContext;

  const loadCoachingOverview = async () => {
    if (!healthAuthorized) {
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "Health data access is not granted.",
      );
    }
    if (emptyData) {
      return { series: [] } as unknown as CoachingOverviewOut;
    }
    // 14 consecutive synthetic days so 7-day rolling means and 7-day change evaluate cleanly.
    const series = Array.from({ length: 14 }, (_, idx) => {
      const day = String(idx + 1).padStart(2, "0");
      return {
        date: `2026-01-${day}`,
        trendWeightKg: 75 - idx * 0.05,
        scaleWeightKg: idx % 3 === 0 ? null : 75.2 - idx * 0.04,
        expenditureKcal: 2400,
        intakeKcal: 2100 + idx * 10,
        intakeProteinG: 150 + idx,
        intakeCarbsG: 200,
        intakeFatG: 70,
        intakeFiberG: 30,
        dayCompleteness: "complete",
      };
    });
    return { series } as unknown as CoachingOverviewOut;
  };

  return { context, loadCoachingOverview };
}

describe("Catalog programmatic matrix (metric × interval × comparison × dimension)", () => {
  it(
    "validates every catalog metric across all granularities (supported & unsupported)",
    { timeout: 30000 },
    async () => {
      const { context, loadCoachingOverview } = createSyntheticPlotContext();
      const violations: string[] = [];

      for (const metric of PLOT_METRICS) {
        for (const granularity of ALL_GRANULARITIES) {
          const result = await executePlotQuery(
            context,
            {
              dateFrom: "2026-01-01",
              dateTo: "2026-01-14",
              granularity,
              compare: "none",
              series: [{ metric: metric.id }],
            },
            { loadCoachingOverview },
          );

          if (!plotQueryOutputSchema.safeParse(result).success) {
            violations.push(
              `${metric.id} @ ${granularity}: output schema invalid`,
            );
            continue;
          }

          if (metric.supportedGranularities.includes(granularity)) {
            const capWarnings = result.warnings.filter((w) =>
              w.includes("does not support"),
            );
            if (capWarnings.length > 0) {
              violations.push(
                `${metric.id} @ ${granularity}: unexpected warnings ${capWarnings.join("; ")}`,
              );
            }
            if (result.series.length < 1) {
              violations.push(
                `${metric.id} @ ${granularity}: expected >= 1 series`,
              );
            }
            for (const s of result.series) {
              if (s.values.length !== result.buckets.length) {
                violations.push(
                  `${metric.id} @ ${granularity}: bucket/value length mismatch`,
                );
              }
              if (
                s.unit !== metric.unit ||
                s.missingPolicy !== metric.missingPolicy
              ) {
                violations.push(
                  `${metric.id} @ ${granularity}: unit/missingPolicy mismatch`,
                );
              }
            }
          } else {
            if (result.series.length !== 0) {
              violations.push(
                `${metric.id} @ ${granularity}: expected empty series for unsupported granularity`,
              );
            }
            if (
              !result.warnings.some((w) =>
                w.includes(`does not support granularity=${granularity}`),
              )
            ) {
              violations.push(
                `${metric.id} @ ${granularity}: missing unsupported granularity warning`,
              );
            }
          }
        }
      }

      expect(violations).toEqual([]);
    },
  );

  it("validates every catalog metric across comparison modes (supported & unsupported)", async () => {
    const { context, loadCoachingOverview } = createSyntheticPlotContext();
    const violations: string[] = [];

    for (const metric of PLOT_METRICS) {
      const granularity = metric.supportedGranularities[0]!;
      for (const compare of COMPARE_MODES) {
        const result = await executePlotQuery(
          context,
          {
            dateFrom: "2026-01-01",
            dateTo: "2026-01-14",
            granularity,
            compare,
            series: [{ metric: metric.id }],
          },
          { loadCoachingOverview },
        );

        if (!plotQueryOutputSchema.safeParse(result).success) {
          violations.push(`${metric.id} compare=${compare}: schema invalid`);
          continue;
        }

        if (metric.supportsCompare) {
          if (result.compareRange === null) {
            violations.push(
              `${metric.id} compare=${compare}: missing compareRange`,
            );
          }
          if (
            result.warnings.some((w) => w.includes("does not support compare"))
          ) {
            violations.push(
              `${metric.id} compare=${compare}: unexpected compare warning`,
            );
          }
        } else {
          if (
            !result.warnings.some((w) =>
              w.includes(`does not support compare=${compare}`),
            )
          ) {
            violations.push(
              `${metric.id} compare=${compare}: missing unsupported compare warning`,
            );
          }
          for (const s of result.series) {
            if (s.compareValues !== null || s.compareTotal !== null) {
              violations.push(
                `${metric.id} compare=${compare}: expected null compareValues/compareTotal`,
              );
            }
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("validates every catalog metric across supported dimensions, unsupported dimensions, and multi-way pivots", async () => {
    const { context, loadCoachingOverview } = createSyntheticPlotContext();
    const violations: string[] = [];

    for (const metric of PLOT_METRICS) {
      const granularity = metric.supportedGranularities.includes("month")
        ? "month"
        : metric.supportedGranularities[0]!;

      // 1. Every declared supportedGroupBy must execute cleanly.
      for (const groupBy of metric.supportedGroupBys) {
        const result = await executePlotQuery(
          context,
          {
            dateFrom: "2026-01-01",
            dateTo: "2026-01-31",
            granularity,
            compare: "none",
            series: [{ metric: metric.id, groupBy, topN: 5 }],
          },
          { loadCoachingOverview },
        );
        if (!plotQueryOutputSchema.safeParse(result).success) {
          violations.push(`${metric.id} groupBy=${groupBy}: schema invalid`);
        }
        if (result.warnings.some((w) => w.includes("does not support"))) {
          violations.push(
            `${metric.id} groupBy=${groupBy}: unexpected capability warning`,
          );
        }
      }

      // 2. Multi-way pivot (2-way and 3-way dimensions) for metrics supporting multiple dimensions
      //    (excluding AI source which only folds single groupBy).
      if (metric.source !== "ai" && metric.supportedGroupBys.length >= 2) {
        const twoDims = metric.supportedGroupBys.slice(0, 2);
        const twoWay = await executePlotQuery(
          context,
          {
            dateFrom: "2026-01-01",
            dateTo: "2026-01-31",
            granularity,
            compare: "none",
            series: [{ metric: metric.id, dimensions: twoDims, topN: 3 }],
          },
          { loadCoachingOverview },
        );
        if (!plotQueryOutputSchema.safeParse(twoWay).success) {
          violations.push(
            `${metric.id} dimensions=${twoDims.join(",")}: schema invalid`,
          );
        }
        if (twoWay.warnings.some((w) => w.includes("does not support"))) {
          violations.push(
            `${metric.id} dimensions=${twoDims.join(",")}: unexpected capability warning`,
          );
        }

        if (metric.supportedGroupBys.length >= 3) {
          const threeDims = metric.supportedGroupBys.slice(0, 3);
          const threeWay = await executePlotQuery(
            context,
            {
              dateFrom: "2026-01-01",
              dateTo: "2026-01-31",
              granularity,
              compare: "none",
              series: [{ metric: metric.id, dimensions: threeDims, topN: 2 }],
            },
            { loadCoachingOverview },
          );
          if (!plotQueryOutputSchema.safeParse(threeWay).success) {
            violations.push(
              `${metric.id} dimensions=${threeDims.join(",")}: schema invalid`,
            );
          }
        }
      }

      // 3. Unsupported groupBy must return empty series + explicit warning.
      const unsupportedGroup = ALL_GROUP_BYS.find(
        (g) => !metric.supportedGroupBys.includes(g),
      );
      if (unsupportedGroup) {
        const badGroup = await executePlotQuery(
          context,
          {
            dateFrom: "2026-01-01",
            dateTo: "2026-01-31",
            granularity,
            compare: "none",
            series: [{ metric: metric.id, groupBy: unsupportedGroup }],
          },
          { loadCoachingOverview },
        );
        if (badGroup.series.length !== 0) {
          violations.push(
            `${metric.id} groupBy=${unsupportedGroup}: expected empty series`,
          );
        }
        if (
          !badGroup.warnings.some((w) =>
            w.includes(`does not support groupBy=${unsupportedGroup}`),
          )
        ) {
          violations.push(
            `${metric.id} groupBy=${unsupportedGroup}: missing unsupported groupBy warning`,
          );
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("rejects synthetic invalid queries at schema validation and engine capability boundaries", async () => {
    // Reversed date range
    expect(
      plotQueryInputSchema.safeParse({
        dateFrom: "2026-02-01",
        dateTo: "2026-01-01",
        granularity: "day",
        compare: "none",
        series: [{ metric: "expense.spending_net" }],
      }).success,
    ).toBe(false);

    // Date range exceeding 7305 days
    expect(
      plotQueryInputSchema.safeParse({
        dateFrom: "2000-01-01",
        dateTo: "2026-01-01",
        granularity: "month",
        compare: "none",
        series: [{ metric: "expense.spending_net" }],
      }).success,
    ).toBe(false);

    // Both groupBy and dimensions specified
    expect(
      plotQueryInputSchema.safeParse({
        dateFrom: "2026-01-01",
        dateTo: "2026-01-31",
        granularity: "month",
        compare: "none",
        series: [
          {
            metric: "expense.spending_net",
            groupBy: "vendor",
            dimensions: ["vendor", "project"],
          },
        ],
      }).success,
    ).toBe(false);

    // Duplicate dimensions
    expect(
      plotQueryInputSchema.safeParse({
        dateFrom: "2026-01-01",
        dateTo: "2026-01-31",
        granularity: "month",
        compare: "none",
        series: [
          {
            metric: "expense.spending_net",
            dimensions: ["vendor", "vendor"],
          },
        ],
      }).success,
    ).toBe(false);

    // Formula referencing missing requestId
    expect(
      plotQueryInputSchema.safeParse({
        dateFrom: "2026-01-01",
        dateTo: "2026-01-31",
        granularity: "month",
        compare: "none",
        series: [{ seriesKey: "a", metric: "expense.spending_net" }],
        formulas: [
          {
            id: "f1",
            label: "Missing ref",
            expression: { nodes: [{ op: "ref", requestId: "missing" }] },
          },
        ],
      }).success,
    ).toBe(false);

    // Engine boundary: unsupported filter & unknown metric
    const { context, loadCoachingOverview } = createSyntheticPlotContext();
    const badFilter = await executePlotQuery(
      context,
      {
        dateFrom: "2026-01-01",
        dateTo: "2026-01-31",
        granularity: "month",
        compare: "none",
        series: [
          {
            metric: "ai.charged_cost",
            filters: {
              carrier: testShortcode("vendor", "c1"),
            },
          },
        ],
      },
      { loadCoachingOverview },
    );
    expect(badFilter.series).toEqual([]);
    expect(
      badFilter.warnings.some((w) => w.includes("does not support filter(s)")),
    ).toBe(true);

    const unknownMetric = await executePlotQuery(
      context,
      {
        dateFrom: "2026-01-01",
        dateTo: "2026-01-31",
        granularity: "month",
        compare: "none",
        series: [{ metric: "unknown.metric" as PlotSeriesRequest["metric"] }],
      },
      { loadCoachingOverview },
    );
    expect(unknownMetric.series).toEqual([]);
    expect(unknownMetric.warnings).toContain("Unknown metric: unknown.metric");
  });
});

describe("Starter & preset server resolution", () => {
  it("resolves every shipped starter through executePlotQuery with valid series and formula evaluation", async () => {
    const { context, loadCoachingOverview } = createSyntheticPlotContext();

    for (const starter of SHIPPED_PLOT_STARTERS) {
      const dateFrom =
        starter.granularity === "week" ? "2025-12-01" : "2026-01-01";
      const dateTo =
        starter.granularity === "day" ? "2026-01-14" : "2026-01-31";

      const queryInput: PlotQueryInput = {
        dateFrom,
        dateTo,
        granularity: starter.granularity,
        compare: starter.compare,
        series: starter.series.map((s) => ({
          ...(s.seriesKey ? { seriesKey: s.seriesKey } : {}),
          metric: s.metric as PlotSeriesRequest["metric"],
          ...(s.groupBy ? { groupBy: s.groupBy } : {}),
          ...(s.topN !== undefined ? { topN: s.topN } : {}),
        })),
        formulas:
          starter.formulas.length > 0 ? [...starter.formulas] : undefined,
      };

      const result = await executePlotQuery(context, queryInput, {
        loadCoachingOverview,
      });

      expect(
        plotQueryOutputSchema.safeParse(result).success,
        `starter ${starter.id}: output schema failed`,
      ).toBe(true);
      expect(
        result.warnings,
        `starter ${starter.id}: unexpected warnings ${JSON.stringify(result.warnings)}`,
      ).toEqual([]);
      expect(
        result.series.length,
        `starter ${starter.id}: expected series`,
      ).toBeGreaterThanOrEqual(starter.series.length);

      const formulaErrors: string[] = [];
      if (starter.formulas.length > 0) {
        if ((result.formulas?.length ?? 0) !== starter.formulas.length) {
          formulaErrors.push(
            `starter ${starter.id}: expected ${starter.formulas.length} formulas`,
          );
        }
        for (const formulaOut of result.formulas ?? []) {
          if (formulaOut.formula.status === "unavailable") {
            formulaErrors.push(
              `starter ${starter.id}/${formulaOut.id} unavailable: ${formulaOut.formula.reasonCode} (${formulaOut.formula.reason})`,
            );
          }
          if (
            !formulaOut.formula.dependencies.every((d) => d.status === "ok")
          ) {
            formulaErrors.push(
              `starter ${starter.id}/${formulaOut.id}: non-ok dependency`,
            );
          }
          if (
            starter.id !== "money-daily-pace-28d" &&
            !formulaOut.values.some((v) => v !== null && Number.isFinite(v))
          ) {
            formulaErrors.push(
              `starter ${starter.id}/${formulaOut.id}: expected at least one finite value`,
            );
          }
        }
      }
      expect(formulaErrors).toEqual([]);
    }
  });

  it("resolves every PLOT_PRESETS entry cleanly through executePlotQuery", async () => {
    const { context, loadCoachingOverview } = createSyntheticPlotContext();

    for (const preset of PLOT_PRESETS) {
      const result = await executePlotQuery(
        context,
        {
          dateFrom: "2026-01-01",
          dateTo: "2026-01-31",
          granularity: preset.granularity,
          compare: preset.compare,
          series: preset.series,
        },
        { loadCoachingOverview },
      );
      expect(
        plotQueryOutputSchema.safeParse(result).success,
        `preset ${preset.id}: schema invalid`,
      ).toBe(true);
      expect(
        result.warnings.filter((w) => w.includes("does not support")),
        `preset ${preset.id}: unexpected capability warning`,
      ).toEqual([]);
    }
  });
});

describe("Dependency denial, catalog authorization, and missingness", () => {
  it("filters health metrics and presets out of getPlotCatalog when caller lacks health access", async () => {
    const denied = createSyntheticPlotContext({ healthAuthorized: false });
    const deniedCatalog = await getPlotCatalog(denied.context);
    expect(deniedCatalog.healthAuthorized).toBe(false);
    const expectedPublicMetricIds = PLOT_METRICS.filter(
      (m) => !m.requiresHealthAccess,
    ).map((m) => m.id);
    expect(deniedCatalog.metrics.map((m) => m.id)).toEqual(
      expectedPublicMetricIds,
    );
    const allowedIds = new Set(expectedPublicMetricIds);
    const expectedPublicPresetIds = PLOT_PRESETS.filter((p) =>
      p.series.every((s) => allowedIds.has(s.metric)),
    ).map((p) => p.id);
    expect(deniedCatalog.presets.map((p) => p.id)).toEqual(
      expectedPublicPresetIds,
    );

    const allowed = createSyntheticPlotContext({ healthAuthorized: true });
    const fullCatalog = await getPlotCatalog(allowed.context);
    expect(fullCatalog.healthAuthorized).toBe(true);
    expect(fullCatalog.metrics.length).toBe(PLOT_METRICS.length);
    expect(fullCatalog.presets.length).toBe(PLOT_PRESETS.length);
  });

  it("propagates denied formula dependencies without leaking data and throws when all series are denied", async () => {
    const { context, loadCoachingOverview } = createSyntheticPlotContext({
      healthAuthorized: false,
    });

    // Mixed query: public spend succeeds, health sleep is denied -> formula becomes unavailable(denied_dependency)
    const mixed = await executePlotQuery(
      context,
      {
        dateFrom: "2026-01-10",
        dateTo: "2026-01-11",
        granularity: "day",
        compare: "none",
        series: [
          { seriesKey: "spend", metric: "expense.spending_net" },
          { seriesKey: "sleep", metric: "health.sleep_duration" },
        ],
        formulas: [
          {
            id: "spend-per-hour",
            label: "Spend per sleep hour",
            expression: {
              nodes: [
                { op: "ref", requestId: "spend" },
                { op: "ref", requestId: "sleep" },
                {
                  op: "ratio",
                  numerator: 0,
                  denominator: 1,
                  mode: "ratio_of_sums",
                  scale: "unit",
                },
              ],
              root: 2,
            },
          },
        ],
      },
      { loadCoachingOverview },
    );

    expect(mixed.series.map((s) => s.metric)).toEqual(["expense.spending_net"]);
    expect(
      mixed.warnings.some((w) =>
        w.includes("Access denied for Sleep duration"),
      ),
    ).toBe(true);
    expect(mixed.formulas?.[0]?.formula.status).toBe("unavailable");
    expect(mixed.formulas?.[0]?.formula.reasonCode).toBe("denied_dependency");
    expect(mixed.formulas?.[0]?.values).toEqual([null, null]);
    expect(mixed.formulas?.[0]?.total).toBeNull();
    expect(mixed.formulas?.[0]?.formula.dependencies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ requestId: "sleep", status: "denied" }),
      ]),
    );

    // All-denied query must reject with AppError
    await expect(
      executePlotQuery(
        context,
        {
          dateFrom: "2026-01-10",
          dateTo: "2026-01-11",
          granularity: "day",
          compare: "none",
          series: [{ seriesKey: "sleep", metric: "health.sleep_duration" }],
        },
        { loadCoachingOverview },
      ),
    ).rejects.toThrow("Health");
  });

  it("distinguishes observed zero from missing data across gap vs zero-filled sources and formula ratios", async () => {
    const empty = createSyntheticPlotContext({ emptyData: true });

    const emptyResult = await executePlotQuery(
      empty.context,
      {
        dateFrom: "2026-01-10",
        dateTo: "2026-01-11",
        granularity: "day",
        compare: "none",
        series: [
          { seriesKey: "spend", metric: "expense.spending_net" },
          { seriesKey: "gross", metric: "expense.spending_gross" },
          { seriesKey: "credits", metric: "expense.spending_credits" },
          { seriesKey: "scale", metric: "coaching.scale_weight" },
        ],
        formulas: [
          {
            id: "refund-rate",
            label: "Refund rate",
            expression: {
              nodes: [
                { op: "ref", requestId: "credits" },
                { op: "abs", input: 0 },
                { op: "ref", requestId: "gross" },
                {
                  op: "ratio",
                  numerator: 1,
                  denominator: 2,
                  mode: "ratio_of_sums",
                  scale: "percent",
                },
              ],
              root: 3,
            },
          },
        ],
      },
      { loadCoachingOverview: empty.loadCoachingOverview },
    );

    // Zero-filled expense series emits 0s; gap coaching series emits nulls.
    const spend = emptyResult.series.find((s) => s.requestId === "spend");
    const scale = emptyResult.series.find((s) => s.requestId === "scale");
    expect(spend?.values).toEqual([0, 0]);
    expect(scale?.values).toEqual([null, null]);

    // 0 / 0 ratio yields unavailable with division_by_zero per bucket, never NaN or 0%.
    const refund = emptyResult.formulas?.[0];
    expect(refund?.values).toEqual([null, null]);
    expect(refund?.total).toBeNull();
    expect(refund?.formula.bucketReasons).toEqual([
      "division_by_zero",
      "division_by_zero",
    ]);

    // Coaching fasting day (observed 0 kcal) vs incomplete day (missing null)
    const { context } = createSyntheticPlotContext();
    const fastingVsMissing = await executePlotQuery(
      context,
      {
        dateFrom: "2026-01-10",
        dateTo: "2026-01-12",
        granularity: "day",
        compare: "none",
        series: [{ seriesKey: "intake", metric: "coaching.intake" }],
      },
      {
        loadCoachingOverview: async () =>
          ({
            series: [
              {
                date: "2026-01-10",
                intakeKcal: 0,
                dayCompleteness: "fasting",
              },
              {
                date: "2026-01-11",
                intakeKcal: 500,
                dayCompleteness: "incomplete",
              },
              {
                date: "2026-01-12",
                intakeKcal: 2100,
                dayCompleteness: "complete",
              },
            ],
          }) as unknown as CoachingOverviewOut,
      },
    );

    expect(fastingVsMissing.series[0]?.values).toEqual([0, null, 2100]);
    expect(fastingVsMissing.series[0]?.total).toBe(1050);
    expect(fastingVsMissing.series[0]?.count).toBe(2);
  });
});
