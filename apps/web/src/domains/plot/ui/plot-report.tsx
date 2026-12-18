import {
  outingReportIdSchema,
  plotOutingsInputSchema,
  plotRankingsInputSchema,
} from "@cubby/schemas/plot";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense } from "react";

import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { Picker } from "~/ui/forms/picker";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Switch } from "~/ui/primitives/switch";
import { Row } from "~/ui/surfaces/row";

import { QueryErrorSheet } from "./analytics-chrome";
import { wellnessQueryWindow } from "./event-wellness";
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

interface Props {
  state: PlotReportState;
  dateFrom: string;
  dateTo: string;
  onChange: (next: PlotReportState) => void;
}
export function PlotReport({ state, dateFrom, dateTo, onChange }: Props) {
  const { id, member } = state;
  const outingId = outingReportIdSchema.safeParse(id);
  const wellness = id === "festival-activity" || id === "sleep-after-concerts";
  const outings = useQuery({
    ...plot.outings.queryOptions(
      plotOutingsInputSchema.parse({
        ...state,
        dateFrom,
        dateTo,
        report: outingId.data,
      }),
    ),
    enabled: outingId.success,
  });
  const rankings = useQuery({
    ...plot.rankings.queryOptions(
      plotRankingsInputSchema.parse({
        member,
        recipePool: state.recipePool,
        dateFrom,
        dateTo,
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
        dateFrom,
        dateTo,
      ),
      member,
    }),
    enabled: wellness,
  });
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
    onChange(plotReportStateSchema.parse({ id: next, member }));
  const status = useQuery({
    ...health.status.queryOptions({ member }),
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
      <Row className="flex-wrap" gap="sm">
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
        {id === "our_taste" &&
          pick(
            "tasteSort",
            "Sort by",
            [
              { id: "gap", name: "Largest differences" },
              { id: "agreement", name: "Closest ratings" },
              { id: "consensus", name: "Consensus" },
            ],
            "gap",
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
      {wellness && events.data ? (
        <Wellness
          data={events.data}
          report={id}
          member={member}
          dateFrom={dateFrom}
          dateTo={dateTo}
        />
      ) : outingId.success && outings.data ? (
        <Outings
          data={outings.data}
          report={id}
          onChangeReport={switchReport}
        />
      ) : rankings.data ? (
        <Rankings
          data={rankings.data}
          criteria={state}
          onChangeCriteria={(criteria) => onChange({ ...state, ...criteria })}
          onChangeMember={(member) => onChange({ ...state, member })}
          onChangeScope={(scope) => onChange({ ...state, scope })}
          onChangeRecipePool={(recipePool) =>
            onChange({ ...state, recipePool })
          }
          report={id}
          onChangeReport={switchReport}
        />
      ) : null}
    </Suspense>
  );
}
