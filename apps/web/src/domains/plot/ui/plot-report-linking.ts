import type { Entity } from "@cubby/schemas/entity";
import {
  ledgerPartyShortcode,
  projectShortcode,
  spendingCategoryShortcode,
  type LedgerPartyShortcode,
  type ProjectShortcode,
  type SpendingCategoryShortcode,
} from "@cubby/schemas/identifiers";
import type {
  EntertainmentSpendingReport,
  PlotEventsOutput,
  PlotOutingsOutput,
  PlotRankingsOutput,
} from "@cubby/schemas/plot";

import {
  classifyForgottenFavorite,
  forgottenFavoriteCriteria,
} from "~/domains/plot/forgotten-favorites-model";
import { formatDecimal } from "~/lib/number-format";

import {
  EXPLORE_DATE_BASIS_LABELS,
  EXPLORE_GROUP_BY_LABELS,
  type ExploreDateBasis,
  type ExploreHighlight,
  type ExploreReportFilter,
} from "./explore-state";
import { reportTitles, type PlotReportState } from "./plot-report-state";

const OTHER_KEY = "__other__";
const NONE_KEY = "__none__";

export interface ReportDateBasisInfo {
  basis: ExploreDateBasis;
  label: string;
}

interface ReportUnaffectedFilter {
  filter: ExploreReportFilter;
  reason: string;
}

interface ReportFilterConflict {
  filter: ExploreReportFilter;
  reason: string;
}

export interface ReportFilterResolution {
  appliedFilters: ExploreReportFilter[];
  unaffectedFilters: ReportUnaffectedFilter[];
  conflicts: ReportFilterConflict[];
  effectiveDateFrom: string;
  effectiveDateTo: string;
  effectiveMember: LedgerPartyShortcode | undefined;
  effectiveProjectId: ProjectShortcode | undefined;
  effectiveSpendingCategoryId: SpendingCategoryShortcode | undefined;
  dateBasis: ExploreDateBasis;
  dateBasisLabel: string;
}

interface ReportHighlightEvidenceItem {
  key: string;
  entity?: Entity;
  id?: string;
  label: string;
  detail?: string;
  date?: string | null;
}

export interface ReportHighlightResolution {
  status: "none" | "compatible" | "incompatible";
  incompatibleReason: string | null;
  matchedRowKeys: ReadonlySet<string>;
  evidenceItems: readonly ReportHighlightEvidenceItem[];
  summary: string | null;
}

export interface ReportDataBundle {
  outings?: PlotOutingsOutput;
  rankings?: PlotRankingsOutput;
  events?: PlotEventsOutput;
}

/**
 * Resolve the single compatible Explore date basis for a specialized report.
 * Never bridges unlike date bases (e.g. shipment activity vs outing date).
 */
export function reportCompatibleDateBasis(
  state: Pick<PlotReportState, "id" | "spendingDateBasis">,
): ReportDateBasisInfo {
  if (state.id === "sleep-after-concerts" || state.id === "festival-activity") {
    return {
      basis: "health_day",
      label: EXPLORE_DATE_BASIS_LABELS.health_day,
    };
  }
  if (
    state.id === "entertainment_spending" &&
    state.spendingDateBasis === "purchase"
  ) {
    return {
      basis: "expense",
      label: EXPLORE_DATE_BASIS_LABELS.expense,
    };
  }
  return {
    basis: "entity_record",
    label: EXPLORE_DATE_BASIS_LABELS.entity_record,
  };
}

/**
 * Evaluate explicit Explore report filters against the active specialized report.
 * Applies only compatible member, project, spending-category, and matching-basis
 * date-span criteria; explicitly discloses incompatible and conflicting scopes.
 */
export function evaluateReportFilters(
  state: PlotReportState,
  filters: readonly ExploreReportFilter[],
  sharedDateFrom: string,
  sharedDateTo: string,
): ReportFilterResolution {
  const { basis: dateBasis, label: dateBasisLabel } =
    reportCompatibleDateBasis(state);
  const title = reportTitles[state.id];

  const appliedFilters: ExploreReportFilter[] = [];
  const unaffectedFilters: ReportUnaffectedFilter[] = [];
  const conflicts: ReportFilterConflict[] = [];

  let effectiveDateFrom = sharedDateFrom;
  let effectiveDateTo = sharedDateTo;
  let effectiveMember = state.member;
  let effectiveProjectId: ProjectShortcode | undefined;
  let effectiveSpendingCategoryId: SpendingCategoryShortcode | undefined;

  for (const filter of filters) {
    let appliedValue = false;
    let appliedDate = false;
    let hadConflict = false;
    const incompatibleReasons: string[] = [];

    if (filter.filterKey && filter.value !== undefined) {
      if (
        filter.filterKey === "member" ||
        filter.filterKey === "ledgerPartyId"
      ) {
        if (state.id === "our_taste") {
          incompatibleReasons.push(
            `${title} compares two members; a single-member filter does not narrow the pair.`,
          );
        } else {
          const parsed = ledgerPartyShortcode.safeParse(filter.value);
          if (!parsed.success) {
            hadConflict = true;
            conflicts.push({
              filter,
              reason: `Filter "${filter.label}" does not identify a single member for ${title}.`,
            });
          } else if (
            effectiveMember !== undefined &&
            effectiveMember !== parsed.data
          ) {
            hadConflict = true;
            conflicts.push({
              filter,
              reason: `Cannot apply "${filter.label}" because ${title} is already scoped to another member.`,
            });
          } else {
            effectiveMember = parsed.data;
            appliedValue = true;
          }
        }
      } else if (filter.filterKey === "project") {
        if (state.id === "entertainment_spending") {
          const parsed = projectShortcode.safeParse(filter.value);
          if (!parsed.success) {
            hadConflict = true;
            conflicts.push({
              filter,
              reason: `Filter "${filter.label}" does not identify a valid project for ${title}.`,
            });
          } else if (
            effectiveProjectId !== undefined &&
            effectiveProjectId !== parsed.data
          ) {
            hadConflict = true;
            conflicts.push({
              filter,
              reason: `Cannot apply "${filter.label}" because ${title} is already filtered to another project.`,
            });
          } else {
            effectiveProjectId = parsed.data;
            appliedValue = true;
          }
        } else {
          incompatibleReasons.push(`${title} does not filter by project.`);
        }
      } else if (filter.filterKey === "spendingCategory") {
        if (state.id === "entertainment_spending") {
          const parsed = spendingCategoryShortcode.safeParse(filter.value);
          if (!parsed.success) {
            hadConflict = true;
            conflicts.push({
              filter,
              reason: `Filter "${filter.label}" does not identify a valid category for ${title}.`,
            });
          } else if (
            effectiveSpendingCategoryId !== undefined &&
            effectiveSpendingCategoryId !== parsed.data
          ) {
            hadConflict = true;
            conflicts.push({
              filter,
              reason: `Cannot apply "${filter.label}" because ${title} is already filtered to another spending category.`,
            });
          } else {
            effectiveSpendingCategoryId = parsed.data;
            appliedValue = true;
          }
        } else {
          incompatibleReasons.push(
            `${title} does not filter by spending category.`,
          );
        }
      } else if (filter.filterKey === "spendingCategoryParent") {
        incompatibleReasons.push(
          `${title} cannot resolve parent-category rollups without child category membership.`,
        );
      } else {
        incompatibleReasons.push(
          `${title} does not support ${filter.filterKey} filters.`,
        );
      }
    }

    if (filter.dateSpan) {
      if (filter.dateSpan.basis === dateBasis) {
        const nextFrom =
          filter.dateSpan.from > effectiveDateFrom
            ? filter.dateSpan.from
            : effectiveDateFrom;
        const nextTo =
          filter.dateSpan.to < effectiveDateTo
            ? filter.dateSpan.to
            : effectiveDateTo;
        if (nextFrom > nextTo) {
          hadConflict = true;
          conflicts.push({
            filter,
            reason: `Date filter "${filter.label}" does not overlap the active window (${effectiveDateFrom} to ${effectiveDateTo}).`,
          });
        } else {
          effectiveDateFrom = nextFrom;
          effectiveDateTo = nextTo;
          appliedDate = true;
        }
      } else {
        incompatibleReasons.push(
          `Uses ${EXPLORE_DATE_BASIS_LABELS[filter.dateSpan.basis]}; ${title} uses ${dateBasisLabel}.`,
        );
      }
    }

    if (appliedValue || appliedDate) {
      appliedFilters.push(filter);
      if (incompatibleReasons.length > 0) {
        unaffectedFilters.push({
          filter,
          reason: incompatibleReasons.join(" "),
        });
      }
    } else if (!hadConflict) {
      unaffectedFilters.push({
        filter,
        reason:
          incompatibleReasons.join(" ") ||
          `${title} cannot follow this filter criterion.`,
      });
    }
  }

  return {
    appliedFilters,
    unaffectedFilters,
    conflicts,
    effectiveDateFrom,
    effectiveDateTo,
    effectiveMember,
    effectiveProjectId,
    effectiveSpendingCategoryId,
    dateBasis,
    dateBasisLabel,
  };
}

/**
 * Recompute Entertainment spending totals, monthly buckets, and rows under
 * compatible applied project/spending-category filters without mutating input.
 */
export function filterEntertainmentSpendingReport(
  report: EntertainmentSpendingReport,
  criteria: {
    projectId?: ProjectShortcode;
    spendingCategoryId?: SpendingCategoryShortcode;
  },
): EntertainmentSpendingReport {
  if (!criteria.projectId && !criteria.spendingCategoryId) {
    return report;
  }

  const rows = report.rows.filter((row) => {
    if (criteria.projectId && row.project?.id !== criteria.projectId) {
      return false;
    }
    if (
      criteria.spendingCategoryId &&
      row.spendingCategory?.id !== criteria.spendingCategoryId
    ) {
      return false;
    }
    return true;
  });

  const byMonth = new Map<
    string,
    {
      month: string;
      ticketsCents: number;
      travelCents: number;
      lodgingCents: number;
      otherTripCents: number;
      totalCents: number;
    }
  >();

  let totalCents = 0;
  let ticketsCents = 0;
  let travelCents = 0;
  let lodgingCents = 0;
  let otherTripCents = 0;
  let deduplicatedOverlapCount = 0;

  for (const row of rows) {
    totalCents += row.costCents;
    if (row.bucket === "tickets") ticketsCents += row.costCents;
    else if (row.bucket === "travel") travelCents += row.costCents;
    else if (row.bucket === "lodging") lodgingCents += row.costCents;
    else otherTripCents += row.costCents;

    if (row.linkSource === "both_outing_and_project") {
      deduplicatedOverlapCount += 1;
    }

    if (row.effectiveDate) {
      const month = row.effectiveDate.slice(0, 7);
      const entry = byMonth.get(month) ?? {
        month,
        ticketsCents: 0,
        travelCents: 0,
        lodgingCents: 0,
        otherTripCents: 0,
        totalCents: 0,
      };
      entry.totalCents += row.costCents;
      if (row.bucket === "tickets") entry.ticketsCents += row.costCents;
      else if (row.bucket === "travel") entry.travelCents += row.costCents;
      else if (row.bucket === "lodging") entry.lodgingCents += row.costCents;
      else entry.otherTripCents += row.costCents;
      byMonth.set(month, entry);
    }
  }

  const monthly = [...byMonth.values()].sort((a, b) =>
    a.month.localeCompare(b.month),
  );

  return {
    ...report,
    summary: {
      ...report.summary,
      totalCents,
      ticketsCents,
      travelCents,
      lodgingCents,
      otherTripCents,
      expenseCount: rows.length,
      deduplicatedOverlapCount,
    },
    monthly,
    rows,
  };
}

function dateInSpan(
  date: string | null | undefined,
  start: string,
  end: string,
): boolean {
  if (!date) return false;
  return date >= start && date <= end;
}

function spanOverlaps(
  aStart: string,
  aEnd: string,
  bStart: string,
  bEnd: string,
): boolean {
  return aStart <= bEnd && bStart <= aEnd;
}

function yearOverlapsSpan(year: string, start: string, end: string): boolean {
  return spanOverlaps(`${year}-01-01`, `${year}-12-31`, start, end);
}

interface HighlightMatchContext {
  bucketStart: string | null;
  bucketEnd: string | null;
  memberKey?: string;
  projectKey?: string;
  categoryKey?: string;
}

interface HighlightMatchSink {
  matchedRowKeys: Set<string>;
  evidenceItems: ReportHighlightEvidenceItem[];
}

function matchesDateSpan(
  date: string | null | undefined,
  ctx: HighlightMatchContext,
): boolean {
  return ctx.bucketStart && ctx.bucketEnd
    ? dateInSpan(date, ctx.bucketStart, ctx.bucketEnd)
    : true;
}

function overlapsDateSpan(
  start: string | null | undefined,
  end: string | null | undefined,
  ctx: HighlightMatchContext,
): boolean {
  if (!ctx.bucketStart || !ctx.bucketEnd) return true;
  if (!start) return false;
  return spanOverlaps(start, end ?? start, ctx.bucketStart, ctx.bucketEnd);
}

function checkHighlightCompatibility(
  state: PlotReportState,
  highlight: ExploreHighlight,
): string | null {
  const title = reportTitles[state.id];
  const { basis: reportBasis, label: reportBasisLabel } =
    reportCompatibleDateBasis(state);

  const reasons: string[] = [];
  if (highlight.dimension !== undefined && highlight.key !== undefined) {
    const dim = highlight.dimension;
    const key = highlight.key;
    const dimLabel = EXPLORE_GROUP_BY_LABELS[dim] ?? dim;
    if (key === OTHER_KEY || key === NONE_KEY) {
      reasons.push(
        `Highlight "${highlight.label}" is a rolled-up or unresolved ${dimLabel.toLowerCase()} group and cannot match records in ${title}.`,
      );
    } else if (
      dim === "ledgerPartyId" &&
      (state.id === "sleep-after-concerts" || state.id === "festival-activity")
    ) {
      reasons.push(
        `${title} cannot verify that its outings match the highlighted member.`,
      );
    } else if (
      dim !== "ledgerPartyId" &&
      !(
        (dim === "project" || dim === "spendingCategory") &&
        state.id === "entertainment_spending"
      )
    ) {
      reasons.push(
        `${title} does not share the ${dimLabel.toLowerCase()} dimension ("${highlight.label}").`,
      );
    }
  }

  if (highlight.bucket && highlight.dateBasis !== reportBasis) {
    reasons.push(
      `Highlight "${highlight.label}" uses ${EXPLORE_DATE_BASIS_LABELS[highlight.dateBasis]}; ${title} uses ${reportBasisLabel}.`,
    );
  }

  if (highlight.bucket && state.id === "collection_overlap") {
    reasons.push(
      `${title} compares live history against current owned media and does not index individual dates.`,
    );
  }

  return reasons.length > 0 ? reasons.join(" ") : null;
}

type OutingCollector = (
  outings: PlotOutingsOutput,
  ctx: HighlightMatchContext,
  sink: HighlightMatchSink,
) => void;

function reportMemberMatches(
  outings: PlotOutingsOutput,
  ctx: HighlightMatchContext,
): boolean {
  return (
    !ctx.memberKey ||
    outings.member === null ||
    outings.member.id === ctx.memberKey
  );
}

const OUTING_HIGHLIGHT_COLLECTORS: Partial<
  Record<PlotReportState["id"], OutingCollector>
> = {
  year_in_music(outings, ctx, sink) {
    if (!outings.yearInMusic || !reportMemberMatches(outings, ctx)) return;
    for (const outing of outings.yearInMusic.outings) {
      if (!overlapsDateSpan(outing.startDate, outing.endDate, ctx)) continue;
      sink.matchedRowKeys.add(outing.id);
      sink.evidenceItems.push({
        key: outing.id,
        entity: "outing",
        id: outing.id,
        label: outing.name,
        detail: `${outing.setCount} sets`,
        date: outing.startDate,
      });
    }
  },
  festival_recap(outings, ctx, sink) {
    if (!outings.festivalRecap) return;
    for (const setRow of outings.festivalRecap.sets) {
      const memberOk =
        !ctx.memberKey ||
        setRow.attendees.some((a) => a.member.id === ctx.memberKey);
      if (!memberOk || !matchesDateSpan(setRow.date, ctx)) continue;
      sink.matchedRowKeys.add(setRow.setKey);
      const firstArtist = setRow.artists[0];
      sink.evidenceItems.push({
        key: setRow.setKey,
        entity: firstArtist ? "artist" : undefined,
        id: firstArtist?.id,
        label: setRow.label,
        detail: setRow.stageLabel,
        date: setRow.date,
      });
    }
  },
  artist_history(outings, ctx, sink) {
    if (!outings.artistHistory) return;
    for (const app of outings.artistHistory.appearances) {
      const memberOk =
        !ctx.memberKey ||
        outings.member?.id === ctx.memberKey ||
        app.ratings.some((r) => r.member.id === ctx.memberKey);
      if (!memberOk || !matchesDateSpan(app.date, ctx)) continue;
      sink.matchedRowKeys.add(app.setKey);
      sink.evidenceItems.push({
        key: app.setKey,
        entity: "outing",
        id: app.outing.id,
        label: app.outing.name,
        detail: app.effectivePlace?.name ?? app.setType,
        date: app.date,
      });
    }
  },
  our_taste(outings, ctx, sink) {
    const taste = outings.ourTaste;
    if (!taste) return;
    const pairOk =
      !ctx.memberKey ||
      taste.memberA?.id === ctx.memberKey ||
      taste.memberB?.id === ctx.memberKey;
    if (!pairOk) return;
    for (const row of taste.rows) {
      if (!matchesDateSpan(row.date, ctx)) continue;
      sink.matchedRowKeys.add(row.setKey);
      sink.evidenceItems.push({
        key: row.setKey,
        entity: "outing",
        id: row.outing.id,
        label: `${row.label} · ${row.outing.name}`,
        detail: row.setType,
        date: row.date,
      });
    }
  },
  worth_it(outings, ctx, sink) {
    if (!outings.worthIt) return;
    for (let idx = 0; idx < outings.worthIt.rows.length; idx++) {
      const row = outings.worthIt.rows[idx]!;
      const memberOk =
        !ctx.memberKey ||
        row.member?.id === ctx.memberKey ||
        (row.member === null && outings.member?.id === ctx.memberKey);
      if (
        !memberOk ||
        !overlapsDateSpan(row.outing.startDate, row.outing.endDate, ctx)
      ) {
        continue;
      }
      const rowKey = `${row.outing.id}:${row.member?.id ?? idx}`;
      sink.matchedRowKeys.add(rowKey);
      sink.evidenceItems.push({
        key: rowKey,
        entity: "outing",
        id: row.outing.id,
        label: row.outing.name,
        detail:
          row.rating !== null
            ? `${formatDecimal(row.rating, 1)}/10`
            : undefined,
        date: row.outing.startDate,
      });
    }
  },
  places(outings, ctx, sink) {
    if (!outings.places || !reportMemberMatches(outings, ctx)) return;
    for (const venue of outings.places.venues) {
      if (!overlapsDateSpan(venue.firstVisitDate, venue.lastVisitDate, ctx)) {
        continue;
      }
      sink.matchedRowKeys.add(venue.place.id);
      sink.evidenceItems.push({
        key: venue.place.id,
        entity: "place",
        id: venue.place.id,
        label: venue.place.name,
        detail: `${venue.visitCount} visits`,
        date: venue.lastVisitDate,
      });
    }
  },
  taste_over_time(outings, ctx, sink) {
    if (!outings.tasteOverTime || !reportMemberMatches(outings, ctx)) return;
    for (const bucket of outings.tasteOverTime.byAttendanceYear) {
      if (
        ctx.bucketStart &&
        ctx.bucketEnd &&
        !yearOverlapsSpan(bucket.key, ctx.bucketStart, ctx.bucketEnd)
      ) {
        continue;
      }
      sink.matchedRowKeys.add(bucket.key);
      sink.evidenceItems.push({
        key: bucket.key,
        label: `${bucket.label} (${bucket.count} ratings)`,
      });
    }
  },
  entertainment_spending(outings, ctx, sink) {
    if (!outings.entertainmentSpending || !reportMemberMatches(outings, ctx)) {
      return;
    }
    for (const row of outings.entertainmentSpending.rows) {
      if (ctx.projectKey && row.project?.id !== ctx.projectKey) continue;
      if (ctx.categoryKey && row.spendingCategory?.id !== ctx.categoryKey) {
        continue;
      }
      if (!matchesDateSpan(row.effectiveDate, ctx)) continue;
      sink.matchedRowKeys.add(row.expenseId);
      sink.evidenceItems.push({
        key: row.expenseId,
        entity: "expense",
        id: row.expenseId,
        label: row.name,
        detail: row.outing?.name ?? row.project?.name,
        date: row.effectiveDate,
      });
    }
  },
  collection_overlap(outings, ctx, sink) {
    if (!outings.collectionOverlap || !reportMemberMatches(outings, ctx)) {
      return;
    }
    for (const row of outings.collectionOverlap.rows) {
      sink.matchedRowKeys.add(row.artist.id);
      sink.evidenceItems.push({
        key: row.artist.id,
        entity: "artist",
        id: row.artist.id,
        label: row.artist.name,
        detail: row.status.replace("_", " "),
      });
    }
  },
};

function collectRankingHighlightMatches(
  state: PlotReportState,
  rankings: PlotRankingsOutput,
  ctx: HighlightMatchContext,
  sink: HighlightMatchSink,
): void {
  const reportId = state.id;
  if (ctx.memberKey && rankings.member.id !== ctx.memberKey) return;

  if (reportId === "ranking-evolution") {
    for (const session of rankings.evolution.sessions) {
      if (!matchesDateSpan(session.date, ctx)) continue;
      sink.matchedRowKeys.add(session.id);
      sink.evidenceItems.push({
        key: session.id,
        label: `Session #${session.sessionIndex}`,
        detail: `${session.activeComparisons} comparisons`,
        date: session.date,
      });
    }
    return;
  }

  const items = rankings.foodFavorites.items;
  const criteria =
    reportId === "forgotten-favorites"
      ? forgottenFavoriteCriteria(rankings.forgottenFavorites.criteria, state)
      : null;
  const rankedItems = criteria
    ? items.filter(
        (item) => classifyForgottenFavorite(item, criteria) === "forgotten",
      )
    : reportId === "food-favorites"
      ? items
      : [];
  for (const item of rankedItems) {
    if (!matchesDateSpan(item.lastEatenDate, ctx)) continue;
    sink.matchedRowKeys.add(item.target.id);
    sink.evidenceItems.push({
      key: item.target.id,
      entity: item.target.entityRef ? item.target.entityKind : undefined,
      id: item.target.entityRef ?? undefined,
      label: item.target.label,
      detail: `#${item.rank}`,
      date: item.lastEatenDate,
    });
  }

  if (reportId === "method-comparison") {
    for (const row of rankings.methodComparison.rows) {
      if (!matchesDateSpan(row.target.date, ctx)) continue;
      sink.matchedRowKeys.add(row.target.id);
      sink.evidenceItems.push({
        key: row.target.id,
        entity: row.target.entityRef ? row.target.entityKind : undefined,
        id: row.target.entityRef ?? undefined,
        label: row.target.label,
        date: row.target.date,
      });
    }
  }
}

function collectEventHighlightMatches(
  events: PlotEventsOutput,
  ctx: HighlightMatchContext,
  sink: HighlightMatchSink,
): void {
  for (const ev of events.events) {
    if (!overlapsDateSpan(ev.start, ev.end, ctx)) continue;
    sink.matchedRowKeys.add(ev.outingId);
    sink.evidenceItems.push({
      key: ev.outingId,
      entity: "outing",
      id: ev.outingId,
      label: ev.name,
      date: ev.start,
    });
  }
}

/**
 * Resolve a transient Explore highlight against the active specialized report.
 * Never mutates totals or denominators; returns matched row keys and typed
 * evidence drill records, or an explicit incompatibility disclosure.
 */
export function resolveReportHighlight(
  state: PlotReportState,
  highlight: ExploreHighlight | null | undefined,
  data: ReportDataBundle,
): ReportHighlightResolution {
  if (!highlight) {
    return {
      status: "none",
      incompatibleReason: null,
      matchedRowKeys: new Set(),
      evidenceItems: [],
      summary: null,
    };
  }

  const incompatibleReason = checkHighlightCompatibility(state, highlight);
  if (incompatibleReason) {
    return {
      status: "incompatible",
      incompatibleReason,
      matchedRowKeys: new Set(),
      evidenceItems: [],
      summary: null,
    };
  }

  const ctx: HighlightMatchContext = {
    bucketStart: highlight.bucket?.start ?? null,
    bucketEnd: highlight.bucket?.end ?? null,
    memberKey:
      highlight.dimension === "ledgerPartyId" ? highlight.key : undefined,
    projectKey: highlight.dimension === "project" ? highlight.key : undefined,
    categoryKey:
      highlight.dimension === "spendingCategory" ? highlight.key : undefined,
  };

  const sink: HighlightMatchSink = {
    matchedRowKeys: new Set<string>(),
    evidenceItems: [],
  };

  if (data.outings) {
    OUTING_HIGHLIGHT_COLLECTORS[state.id]?.(data.outings, ctx, sink);
  }
  if (data.rankings) {
    collectRankingHighlightMatches(state, data.rankings, ctx, sink);
  }
  if (
    data.events &&
    (state.id === "sleep-after-concerts" || state.id === "festival-activity")
  ) {
    collectEventHighlightMatches(data.events, ctx, sink);
  }

  const title = reportTitles[state.id];
  const count = sink.evidenceItems.length;
  const summary =
    count > 0
      ? `${count} matching ${count === 1 ? "record" : "records"} in ${title} for ${highlight.label}`
      : `No matching records in ${title} for ${highlight.label}`;

  return {
    status: "compatible",
    incompatibleReason: null,
    matchedRowKeys: sink.matchedRowKeys,
    evidenceItems: sink.evidenceItems,
    summary,
  };
}
