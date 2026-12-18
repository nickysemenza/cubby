import {
  outingReportIdSchema,
  plotOutingsInputSchema,
  plotRankingsInputSchema,
} from "@cubby/schemas/plot";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useMemo } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { Picker } from "~/ui/forms/picker";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Switch } from "~/ui/primitives/switch";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { QueryErrorSheet } from "./analytics-chrome";
import { wellnessQueryWindow } from "./event-wellness";
import type { ExploreHighlight, ExploreReportFilter } from "./explore-state";
import {
  evaluateReportFilters,
  filterEntertainmentSpendingReport,
  resolveReportHighlight,
  type ReportFilterResolution,
  type ReportHighlightResolution,
} from "./plot-report-linking";
import {
  plotReportStateSchema,
  type PlotReportState,
} from "./plot-report-state";

const Outings = lazy(async () => ({
  default: (await import("./outings")).OutingReport,
}));
const Rankings = lazy(async () => ({
  default: (await import("./rankings")).RankingReport,
}));
const Wellness = lazy(async () => ({
  default: (await import("./event-insights")).EventWellness,
}));

const MAX_INLINE_EVIDENCE_DRILLS = 8;

export interface PlotReportProps {
  state: PlotReportState;
  dateFrom: string;
  dateTo: string;
  onChange: (next: PlotReportState) => void;
  /** Active Explore report filters; compatible criteria apply, incompatible scopes are disclosed. */
  filters?: readonly ExploreReportFilter[];
  /** Active transient Explore highlight; highlights matching rows and surfaces evidence drills. */
  highlight?: ExploreHighlight | null;
  /** Optional callback to clear the active transient highlight. */
  onClearHighlight?: () => void;
}

export function PlotReport({
  state,
  dateFrom,
  dateTo,
  onChange,
  filters = [],
  highlight = null,
  onClearHighlight,
}: PlotReportProps) {
  const { id } = state;
  const outingId = outingReportIdSchema.safeParse(id);
  const wellness = id === "festival-activity" || id === "sleep-after-concerts";

  const filterResolution = useMemo(
    () => evaluateReportFilters(state, filters, dateFrom, dateTo),
    [state, filters, dateFrom, dateTo],
  );
  const {
    effectiveDateFrom,
    effectiveDateTo,
    effectiveMember,
    effectiveProjectId,
    effectiveSpendingCategoryId,
  } = filterResolution;

  const outings = useQuery({
    ...plot.outings.queryOptions(
      plotOutingsInputSchema.parse({
        ...state,
        member: effectiveMember,
        dateFrom: effectiveDateFrom,
        dateTo: effectiveDateTo,
        report: outingId.data,
      }),
    ),
    enabled: outingId.success,
  });
  const rankings = useQuery({
    ...plot.rankings.queryOptions(
      plotRankingsInputSchema.parse({
        member: effectiveMember,
        recipePool: state.recipePool,
        dateFrom: effectiveDateFrom,
        dateTo: effectiveDateTo,
        scope:
          id === "food-favorites" || id === "forgotten-favorites"
            ? "recipes"
            : state.scope,
      }),
    ),
    enabled: !wellness && !outingId.success,
  });
  const events = useQuery({
    ...plot.events.queryOptions({
      ...wellnessQueryWindow(
        id === "festival-activity" ? id : "sleep-after-concerts",
        effectiveDateFrom,
        effectiveDateTo,
      ),
      member: effectiveMember,
    }),
    enabled: wellness,
  });

  const effectiveOutingsData = useMemo(() => {
    if (!outings.data) return undefined;
    if (
      id === "entertainment_spending" &&
      outings.data.entertainmentSpending &&
      (effectiveProjectId || effectiveSpendingCategoryId)
    ) {
      return {
        ...outings.data,
        entertainmentSpending: filterEntertainmentSpendingReport(
          outings.data.entertainmentSpending,
          {
            projectId: effectiveProjectId,
            spendingCategoryId: effectiveSpendingCategoryId,
          },
        ),
      };
    }
    return outings.data;
  }, [outings.data, id, effectiveProjectId, effectiveSpendingCategoryId]);

  const highlightResolution = useMemo(
    () =>
      resolveReportHighlight(state, highlight, {
        outings: effectiveOutingsData,
        rankings: rankings.data,
        events: events.data,
      }),
    [state, highlight, effectiveOutingsData, rankings.data, events.data],
  );

  const current = wellness ? events : outingId.success ? outings : rankings;
  const change = (
    key: keyof PlotReportState,
    value: string | boolean | null | undefined,
  ) =>
    onChange(
      plotReportStateSchema.parse({
        ...state,
        [key]: value === "" ? undefined : (value ?? undefined),
      }),
    );
  const switchReport = (next: string) =>
    onChange(plotReportStateSchema.parse({ id: next, member: state.member }));
  const status = useQuery({
    ...health.status.queryOptions({ member: effectiveMember }),
    enabled: wellness,
  });
  const members = wellness
    ? (status.data?.members ?? [])
    : (outings.data?.members ?? []);
  const pick = (
    key: keyof PlotReportState,
    label: string,
    items: readonly { id: string; name: string }[],
    fallback?: string,
  ) =>
    items.length > 0 ? (
      <Picker
        mode="choose"
        label={label}
        value={String(state[key] ?? fallback ?? "")}
        options={items.map((item) => ({ value: item.id, label: item.name }))}
        onValueChange={(v) => change(key, v)}
      />
    ) : null;
  const memberControls = () => (
    <>
      {id === "our_taste" ? (
        <>
          {pick(
            "compareMemberA",
            "First member",
            members,
            outings.data?.ourTaste?.memberA?.id,
          )}
          {pick(
            "compareMemberB",
            "Second member",
            members,
            outings.data?.ourTaste?.memberB?.id,
          )}
        </>
      ) : (
        pick(
          "member",
          "Member",
          members,
          wellness
            ? status.data?.member
            : (outings.data?.member?.id ?? rankings.data?.member.id),
        )
      )}
    </>
  );
  const ticketControls = () => (
    <>
      {id === "worth_it" && (
        <>
          {pick("tier", "Ticket tier", [
            { id: "", name: "All tiers" },
            { id: "ga", name: "General admission" },
            { id: "vip", name: "VIP" },
          ])}
          <label
            htmlFor="festival-only"
            className="inline-flex items-center gap-2 text-sm"
          >
            <Switch
              id="festival-only"
              checked={state.festivalsOnly ?? false}
              onCheckedChange={(checked) => change("festivalsOnly", checked)}
            />{" "}
            Festivals only
          </label>
          <label
            htmlFor="historical-prices"
            className="inline-flex items-center gap-2 text-sm"
          >
            <Switch
              id="historical-prices"
              checked={state.includeHistoricalTicketFallback ?? true}
              onCheckedChange={(checked) =>
                change("includeHistoricalTicketFallback", checked)
              }
            />{" "}
            Use historical prices when ledger prices are missing
          </label>
        </>
      )}
    </>
  );

  const loading = <Skeleton className="h-64 w-full" />;
  if (current.error)
    return <QueryErrorSheet label="Report" error={current.error} />;
  if (current.isLoading) return loading;

  return (
    <Suspense fallback={loading}>
      <Stack gap="sm">
        <Row className="flex-wrap" gap="sm">
          {memberControls()}
          {id === "festival_recap" &&
            pick(
              "festivalId",
              "Festival",
              outings.data?.festivalRecap?.availableFestivals ?? [],
              outings.data?.festivalRecap?.selectedFestival?.id,
            )}
          {id === "artist_history" &&
            pick(
              "artistId",
              "Artist",
              outings.data?.artistHistory?.availableArtists ?? [],
              outings.data?.artistHistory?.selectedArtist?.id,
            )}
          {[
            "artist_history",
            "collection_overlap",
            "year_in_music",
            "festival_recap",
          ].includes(id) &&
            pick(
              "creditConvention",
              "Artist credits",
              [
                { id: "billed", name: "Billed artists" },
                { id: "include_group_members", name: "Include group members" },
              ],
              "billed",
            )}
          {id === "our_taste" && (
            <>
              {pick(
                "tasteScoreMode",
                "Rating basis",
                [
                  { id: "direct", name: "Direct ratings" },
                  { id: "fitted", name: "Fitted preference" },
                ],
                "direct",
              )}
              {pick(
                "tasteSort",
                "Sort by",
                [
                  { id: "gap", name: "Largest differences" },
                  { id: "agreement", name: "Closest ratings" },
                  { id: "consensus", name: "Consensus" },
                ],
                "gap",
              )}
            </>
          )}
          {ticketControls()}
          {id === "entertainment_spending" &&
            pick(
              "spendingDateBasis",
              "Group spending by",
              [
                { id: "outing", name: "Outing date" },
                { id: "purchase", name: "Purchase date" },
              ],
              "outing",
            )}
        </Row>

        <ReportScopeBanner resolution={filterResolution} />
        <ReportHighlightBanner
          resolution={highlightResolution}
          onClearHighlight={onClearHighlight}
        />

        {wellness && events.data ? (
          <Wellness
            highlightedRowKeys={highlightResolution.matchedRowKeys}
            data={events.data}
            report={id}
            member={effectiveMember}
            dateFrom={effectiveDateFrom}
            dateTo={effectiveDateTo}
          />
        ) : outingId.success && effectiveOutingsData ? (
          <Outings
            data={effectiveOutingsData}
            report={id}
            onChangeReport={switchReport}
            tasteScoreMode={state.tasteScoreMode ?? "direct"}
            tasteSort={state.tasteSort}
            collectionStatus={state.collectionStatus ?? "all"}
            onChangeCollectionStatus={(next) =>
              change("collectionStatus", next === "all" ? undefined : next)
            }
            highlightedRowKeys={highlightResolution.matchedRowKeys}
          />
        ) : rankings.data ? (
          <Rankings
            highlightedRowKeys={highlightResolution.matchedRowKeys}
            data={rankings.data}
            criteria={state}
            onChangeCriteria={(criteria) => onChange({ ...state, ...criteria })}
            onChangeMember={(nextMember) =>
              onChange({ ...state, member: nextMember })
            }
            onChangeScope={(scope) => onChange({ ...state, scope })}
            onChangeRecipePool={(recipePool) =>
              onChange({ ...state, recipePool })
            }
            report={id}
            onChangeReport={switchReport}
          />
        ) : null}
      </Stack>
    </Suspense>
  );
}

function ReportScopeBanner({
  resolution,
}: {
  resolution: ReportFilterResolution;
}) {
  if (
    resolution.appliedFilters.length === 0 &&
    resolution.unaffectedFilters.length === 0 &&
    resolution.conflicts.length === 0
  ) {
    return null;
  }
  return (
    <Panel
      tone={resolution.conflicts.length > 0 ? "warning" : "muted"}
      flush
      className="space-y-1.5 p-2.5 text-xs"
      aria-label="Linked report filter scope"
    >
      {resolution.appliedFilters.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="info" size="xs">
            Following {resolution.appliedFilters.length}{" "}
            {resolution.appliedFilters.length === 1 ? "filter" : "filters"}
          </Badge>
          {resolution.appliedFilters.map((f) => (
            <Badge key={f.id} variant="secondary" size="xs">
              {f.label}
            </Badge>
          ))}
        </div>
      ) : null}
      {resolution.unaffectedFilters.map(({ filter, reason }) => (
        <div
          key={filter.id}
          className="flex flex-wrap items-center gap-1.5 text-muted-foreground"
        >
          <Badge variant="outline" size="xs">
            Unfiltered · {filter.label}
          </Badge>
          <span>{reason}</span>
        </div>
      ))}
      {resolution.conflicts.map(({ filter, reason }) => (
        <div
          key={filter.id}
          className="flex flex-wrap items-center gap-1.5 text-foreground"
        >
          <Badge variant="warning" size="xs">
            Scope conflict · {filter.label}
          </Badge>
          <span>{reason}</span>
        </div>
      ))}
    </Panel>
  );
}

function ReportHighlightBanner({
  resolution,
  onClearHighlight,
}: {
  resolution: ReportHighlightResolution;
  onClearHighlight?: () => void;
}) {
  if (resolution.status === "compatible" && resolution.summary) {
    const visibleEvidence = resolution.evidenceItems.slice(
      0,
      MAX_INLINE_EVIDENCE_DRILLS,
    );
    const hiddenEvidenceCount = Math.max(
      0,
      resolution.evidenceItems.length - visibleEvidence.length,
    );
    return (
      <Panel
        tone="muted"
        flush
        className="space-y-2 p-2.5 text-xs"
        aria-label="Highlighted report evidence"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="info" size="xs">
              Linked highlight
            </Badge>
            <span className="font-medium text-foreground-strong">
              {resolution.summary}
            </span>
          </div>
          {onClearHighlight ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={onClearHighlight}
            >
              Clear highlight
            </Button>
          ) : null}
        </div>
        {visibleEvidence.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {visibleEvidence.map((item) =>
              item.entity && item.id ? (
                <span key={item.key} className="inline-flex items-center gap-1">
                  <EntityRefLink
                    entity={item.entity}
                    id={item.id}
                    name={item.label}
                  />
                  {item.date ? (
                    <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                      {formatCalendarDay(item.date, "dateShort")}
                    </span>
                  ) : null}
                </span>
              ) : (
                <Badge key={item.key} variant="secondary" size="xs">
                  {item.label}
                  {item.date
                    ? ` · ${formatCalendarDay(item.date, "dateShort")}`
                    : ""}
                </Badge>
              ),
            )}
            {hiddenEvidenceCount > 0 ? (
              <span className="text-muted-foreground">
                +{hiddenEvidenceCount} more
              </span>
            ) : null}
          </div>
        ) : null}
      </Panel>
    );
  }

  if (resolution.status === "incompatible" && resolution.incompatibleReason) {
    return (
      <Panel
        tone="muted"
        flush
        className="flex flex-wrap items-center justify-between gap-2 p-2.5 text-xs"
        aria-label="Incompatible linked highlight"
      >
        <div className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
          <Badge variant="outline" size="xs">
            Highlight not linked
          </Badge>
          <span>{resolution.incompatibleReason}</span>
        </div>
        {onClearHighlight ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={onClearHighlight}
          >
            Clear highlight
          </Button>
        ) : null}
      </Panel>
    );
  }

  return null;
}
