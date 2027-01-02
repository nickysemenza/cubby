import {
  OUTING_REPORT_IDS,
  type CollectionOverlapStatus,
  type OutingReportId,
  type PlotOutingsOutput,
} from "@cubby/schemas/plot";

import { formatCalendarDay } from "~/lib/date-format";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Panel } from "~/ui/surfaces/panel";

import {
  ArtistHistoryView,
  FestivalRecapView,
  OurTasteView,
  PlacesView,
  WorthItView,
  YearInMusicView,
} from "./reports-core";
import {
  CollectionOverlapView,
  EntertainmentSpendingView,
  TasteOverTimeView,
} from "./reports-cross-domain";

interface OutingReportDescriptor {
  id: OutingReportId;
  title: string;
  subtitle: string;
}

/**
 * Curated report & cross-domain analysis catalog for Explore discovery.
 */
const OUTING_REPORTS: readonly OutingReportDescriptor[] = [
  {
    id: "year_in_music",
    title: "My year in music",
    subtitle: "Monthly shows, festivals, sets, first sightings, and repeats",
  },
  {
    id: "festival_recap",
    title: "Festival recap",
    subtitle:
      "Day × stage heatmap, recorded set order, favorites, and discoveries",
  },
  {
    id: "artist_history",
    title: "Artist history",
    subtitle:
      "Appearance timeline, solo vs joint bills, live vs DJ, group credits",
  },
  {
    id: "our_taste",
    title: "Our taste",
    subtitle:
      "Paired set ratings, agreement vs gap, fitted preference, and consensus",
  },
  {
    id: "worth_it",
    title: "Was it worth it?",
    subtitle:
      "Net ticket cost vs rating, GA/VIP filters, and cost per attended set",
  },
  {
    id: "places",
    title: "Places we’ve been",
    subtitle:
      "Offline venue map, city & venue rankings, repeat visits, and rollups",
  },
  {
    id: "taste_over_time",
    title: "Taste over time",
    subtitle:
      "Retrospective rating distributions by year & set type vs voting activity",
  },
  {
    id: "entertainment_spending",
    title: "Entertainment spending",
    subtitle:
      "Deduplicated tickets, travel, lodging, and trip costs by date basis",
  },
  {
    id: "collection_overlap",
    title: "Collection overlap",
    subtitle: "Artists seen live intersected with owned physical media",
  },
] as const;

interface OutingReportProps {
  data: PlotOutingsOutput;
  report: string;
  onChangeReport: (id: string) => void;
  tasteScoreMode?: "direct" | "fitted";
  tasteSort?: "gap" | "agreement" | "consensus";
  collectionStatus?: "all" | CollectionOverlapStatus;
  onChangeCollectionStatus?: (next: "all" | CollectionOverlapStatus) => void;
  highlightedRowKeys?: ReadonlySet<string>;
}

function isOutingReportId(value: string): value is OutingReportId {
  return (OUTING_REPORT_IDS as readonly string[]).includes(value);
}

/**
 * Primary Orchard report host for Section 3A Outings, Artists, Places & Rankings
 * reports. Root supplies query data, URL state, and panel mounting.
 */
export function OutingReport({
  data,
  report,
  onChangeReport,
  tasteScoreMode,
  tasteSort,
  collectionStatus,
  onChangeCollectionStatus,
  highlightedRowKeys,
}: OutingReportProps) {
  const activeId: OutingReportId = isOutingReportId(report)
    ? report
    : "year_in_music";
  const activeDescriptor =
    OUTING_REPORTS.find((item) => item.id === activeId) ?? OUTING_REPORTS[0]!;

  return (
    <section
      aria-label={`Outing report: ${activeDescriptor.title}`}
      className="space-y-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold tracking-[-0.02em] text-foreground-strong">
            {activeDescriptor.title}
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {activeDescriptor.subtitle} ·{" "}
            <span className="font-mono tabular-nums">
              {formatCalendarDay(data.dateFrom, "dateShort")} –{" "}
              {formatCalendarDay(data.dateTo, "dateShort")}
            </span>
            {data.member
              ? ` · ${data.member.name}`
              : " · All household members"}
          </p>
        </div>

        <nav
          aria-label="Outings reports"
          className="flex flex-wrap items-center gap-1"
        >
          {OUTING_REPORTS.map((item) => {
            const active = item.id === activeId;
            return (
              <Button
                key={item.id}
                type="button"
                size="xs"
                variant={active ? "secondary" : "ghost"}
                aria-pressed={active}
                onClick={() => onChangeReport(item.id)}
                className="rounded-full"
              >
                {item.title}
              </Button>
            );
          })}
        </nav>
      </div>

      {data.warnings.length > 0 ? (
        <Panel
          tone="warning"
          flush
          className="flex flex-wrap items-center gap-2 p-2.5 text-xs"
        >
          <Badge variant="warning" size="xs">
            Notice
          </Badge>
          <span>{data.warnings.join(" · ")}</span>
        </Panel>
      ) : null}

      {activeId === "year_in_music" ? (
        data.yearInMusic ? (
          <YearInMusicView
            report={data.yearInMusic}
            dateFrom={data.dateFrom}
            dateTo={data.dateTo}
            highlightedRowKeys={highlightedRowKeys}
          />
        ) : (
          <ReportPendingPanel title={activeDescriptor.title} />
        )
      ) : activeId === "festival_recap" ? (
        data.festivalRecap ? (
          <FestivalRecapView
            report={data.festivalRecap}
            highlightedRowKeys={highlightedRowKeys}
          />
        ) : (
          <ReportPendingPanel title={activeDescriptor.title} />
        )
      ) : activeId === "artist_history" ? (
        data.artistHistory ? (
          <ArtistHistoryView
            report={data.artistHistory}
            highlightedRowKeys={highlightedRowKeys}
          />
        ) : (
          <ReportPendingPanel title={activeDescriptor.title} />
        )
      ) : activeId === "our_taste" ? (
        data.ourTaste ? (
          <OurTasteView
            report={data.ourTaste}
            scoreMode={tasteScoreMode}
            sortMode={tasteSort}
            highlightedRowKeys={highlightedRowKeys}
          />
        ) : (
          <ReportPendingPanel title={activeDescriptor.title} />
        )
      ) : activeId === "worth_it" ? (
        data.worthIt ? (
          <WorthItView
            report={data.worthIt}
            highlightedRowKeys={highlightedRowKeys}
          />
        ) : (
          <ReportPendingPanel title={activeDescriptor.title} />
        )
      ) : activeId === "places" ? (
        data.places ? (
          <PlacesView
            report={data.places}
            highlightedRowKeys={highlightedRowKeys}
          />
        ) : (
          <ReportPendingPanel title={activeDescriptor.title} />
        )
      ) : activeId === "taste_over_time" ? (
        data.tasteOverTime ? (
          <TasteOverTimeView report={data.tasteOverTime} />
        ) : (
          <ReportPendingPanel title={activeDescriptor.title} />
        )
      ) : activeId === "entertainment_spending" ? (
        data.entertainmentSpending ? (
          <EntertainmentSpendingView
            report={data.entertainmentSpending}
            highlightedRowKeys={highlightedRowKeys}
          />
        ) : (
          <ReportPendingPanel title={activeDescriptor.title} />
        )
      ) : data.collectionOverlap ? (
        <CollectionOverlapView
          report={data.collectionOverlap}
          statusFilter={collectionStatus}
          onChangeStatusFilter={onChangeCollectionStatus}
          highlightedRowKeys={highlightedRowKeys}
        />
      ) : (
        <ReportPendingPanel title={activeDescriptor.title} />
      )}
    </section>
  );
}

function ReportPendingPanel({ title }: { title: string }) {
  return (
    <Panel tone="muted" flush className="p-6">
      <LoadingLine align="center" label={`Loading ${title}…`} />
    </Panel>
  );
}
