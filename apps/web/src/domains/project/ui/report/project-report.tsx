import type { ProjectShortcode } from "@cubby/schemas/identifiers";
import { publicImageUrl } from "@cubby/schemas/image-summary";
import type {
  ProjectReportDraftKind,
  ProjectReportOut,
  ProjectReportOutline,
  ProjectReportPhase,
} from "@cubby/schemas/project-report";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Fragment, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { MarkdownText } from "~/entity/prose/markdown";
import { project } from "~/integrations/tanstack-query/generated/domains/project.gen";
import { copyTextWithToast } from "~/lib/clipboard";
import { formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Image } from "~/ui/domain/image";
import { Button } from "~/ui/primitives/button";
import { ErrorDisplay } from "~/ui/primitives/error-display";

import type { parseProjectNotes } from "../project-notes-parser";
import { ReportCover, type CoverFigure } from "./cover";
import { EvidenceSection } from "./evidence";
import { MoneyMatrix } from "./money-matrix";
import { PhaseEditor, PhaseGrid } from "./phases";
import { bridgeSteps, comparedRange, reportBuckets } from "./report-figures";
import {
  Bar,
  ESTIMATE_COLOR,
  money,
  moneyRange,
  PAID_COLOR,
  ReportSection,
} from "./report-parts";
import { photosOf, type ReportPhoto } from "./report-photos";
import { ReportTimeline, type TimelineRow } from "./timeline";

/** Budget facts the project's own report blocks already state. */
interface ReportBudget {
  estimate: number | null;
  estimateUpper: number | null;
  actual: number;
  committed: number;
  credits: number;
  remaining: number | null;
}

export interface ProjectReportProps {
  projectId: ProjectShortcode;
  name: string;
  /** Status, dates and progress, drawn on the cover. */
  meta: ReactNode;
  report: ProjectReportOut;
  budget: ReportBudget | null;
  budgetNotes: ReactNode;
  /** Sub-projects or dated tasks, shown while no phases are saved. */
  recordedRows: readonly TimelineRow[];
  photos: readonly ReportPhoto[];
  notes: ReturnType<typeof parseProjectNotes>;
  decisionDelta: (value: number) => ReactNode;
  vendors: ReactNode;
  funding: ReactNode;
  /** A residence's running finances, above the project-shaped sections. */
  residence: ReactNode;
  expenseCount: number;
  taskCount: number;
  onOpenPhotos: () => void;
}

interface Chapter {
  id: string;
  title: string;
  lead?: ReactNode;
  aside?: ReactNode;
  body: ReactNode;
}

/**
 * One project as a shareholder-style report. Every project gets the ledger
 * chapters; phases, photos in context and the hands-off comparison join when
 * an outline and estimate are saved.
 */
export function ProjectReport(props: ProjectReportProps) {
  const { projectId, report, budget, photos, notes } = props;
  const root = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState<{
    phase: ProjectReportPhase;
    /** What the editor opened on; a newer save refuses this one as stale. */
    revision: number;
    outline: ProjectReportOutline;
  } | null>(null);
  const outline = report.outline?.content ?? null;
  const { comparison } = report;
  const photoById = useMemo(
    () => new Map(photos.map((photo) => [String(photo.id), photo])),
    [photos],
  );
  const drafts = useReportDrafts(projectId);
  const window = useMemo(() => {
    if (!outline) return null;
    const starts = outline.phases.map((phase) => phase.startDate).sort();
    const ends = outline.phases.map((phase) => phase.endDate).sort();
    return { start: starts[0]!, end: ends.at(-1)! };
  }, [outline]);
  const recorded = props.recordedRows;
  const buckets = useMemo(() => {
    if (window) return reportBuckets(report.months, window);
    // Without phases the axis holds all spend and every recorded date.
    const months = [
      ...report.months,
      ...recorded.flatMap((row) => [
        row.start.slice(0, 7),
        row.end.slice(0, 7),
      ]),
    ].sort();
    const [start] = months;
    const end = months.at(-1);
    return start && end ? reportBuckets(report.months, { start, end }) : [];
  }, [report.months, window, recorded]);

  const reveal = (selector: string) =>
    root.current
      ?.querySelector(selector)
      ?.scrollIntoView({ behavior: "smooth", block: "start" });
  const [hero] = photosOf(photoById, [
    outline?.photos.hero ?? null,
    outline?.photos.after ?? null,
    ...photos.slice(0, 1).map((photo) => photo.id),
  ]);

  const rows: readonly TimelineRow[] = outline
    ? outline.phases.map((phase) => ({
        key: phase.key,
        name: phase.name,
        start: phase.startDate,
        end: phase.endDate,
        net: report.phases.find((row) => row.key === phase.key)?.net ?? 0,
        workedBy: phase.workedBy,
        photo: photosOf(photoById, phase.imageIds)[0],
        onSelect: () => reveal(`[data-report-phase="${phase.key}"]`),
      }))
    : recorded;
  const paidLabel = report.committed > 0 ? "Spent so far" : "Spent";
  const figures: CoverFigure[] = [
    {
      key: "spent",
      label: `${paidLabel}, net of credits`,
      value: money(report.net),
      hint:
        report.committed > 0
          ? `${money(report.committed)} more is planned`
          : undefined,
    },
    ...(comparison
      ? [
          {
            key: "direct",
            label: "Hiring each trade, estimated",
            value: money(comparison.direct.likely),
            hint: moneyRange(comparison.direct),
          },
          {
            key: "gc",
            label: "With a general contractor, estimated",
            value: money(comparison.withGc.likely),
            hint: moneyRange(comparison.withGc),
          },
        ]
      : []),
    ...budgetFigures(budget),
  ];

  const actions = (
    <>
      <CopyForClaude projectId={projectId} />
      <Button variant="outline" onClick={() => globalThis.print()}>
        Print or save PDF
      </Button>
    </>
  );
  const chapters: Chapter[] = [
    ...beforeAfterChapter(outline, photoById, photos, props.onOpenPhotos),
    ...(comparison
      ? [
          {
            id: "worth",
            title: "Cost of hiring it out",
            lead: "Each step is the difference between what you paid for a trade and what a contractor may have charged. Dotted bars are estimates.",
            body: <WorthBridge report={report} />,
          },
        ]
      : []),
    ...(buckets.length > 0
      ? [
          {
            id: "timeline",
            title: "Timeline",
            lead: outline
              ? "Select a phase to go to it. Cubby assigns costs to phases by trade and date."
              : undefined,
            body: (
              <ReportTimeline report={report} buckets={buckets} rows={rows} />
            ),
          },
        ]
      : []),
    ...(report.trades.length > 0
      ? [
          {
            id: "money",
            title: "Spend by trade",
            lead: "US dollars paid, after credits. An outlined cell is a net refund.",
            body: (
              <MoneyMatrix
                report={report}
                buckets={buckets}
                photos={photoById}
              />
            ),
          },
        ]
      : []),
    ...(outline
      ? [
          {
            id: "phases",
            title: "Phases",
            body: (
              <PhaseGrid
                report={report}
                outline={outline}
                photos={photoById}
                onEdit={(phase) =>
                  setEditing({
                    phase,
                    revision: report.outline!.revision,
                    outline,
                  })
                }
              />
            ),
          },
        ]
      : []),
    ...(props.vendors || props.funding
      ? [
          {
            id: "paid",
            title: "Vendors",
            body: (
              <div className="grid min-w-0 gap-8 @4xl:grid-cols-[3fr_2fr]">
                <div className="min-w-0">{props.vendors}</div>
                {props.funding ? (
                  <div className="flex min-w-0 flex-col gap-3">
                    <h4 className="font-editorial text-xl font-medium">
                      Funding
                    </h4>
                    {props.funding}
                  </div>
                ) : null}
              </div>
            ),
          },
        ]
      : []),
    ...(notes.body || notes.decisions.length > 0
      ? [
          {
            id: "notes",
            title: "Notes and decisions",
            body: <Notes notes={notes} decisionDelta={props.decisionDelta} />,
          },
        ]
      : []),
    ...(report.trades.length > 0 || props.budgetNotes
      ? [
          {
            id: "costs",
            title: "Cost statement",
            body: (
              <StatementOfCosts
                report={report}
                budget={budget}
                notes={props.budgetNotes}
              />
            ),
          },
        ]
      : []),
    outline || report.estimate
      ? {
          id: "evidence",
          title: "Sources and method",
          body: (
            <EvidenceSection
              report={report}
              expenseCount={props.expenseCount}
              taskCount={props.taskCount}
              actions={actions}
              onUndo={(kind, revision) =>
                void drafts.undo(kind, revision).catch(() => {
                  // SILENT: the global MutationCache toasts the refusal.
                })
              }
            />
          ),
        }
      : {
          id: "story",
          title: "Add phases and an estimate",
          lead: "Copy this project into Claude or ChatGPT. It can draft the phases and research contractor prices. It needs Cubby access to save them here.",
          body: (
            <div className="flex flex-wrap gap-2 print:hidden">{actions}</div>
          ),
        },
  ];

  const savePhases = async (phases: ProjectReportPhase[]) => {
    if (!editing) return;
    await drafts.saveOutline(editing.revision, { ...editing.outline, phases });
    setEditing(null);
  };

  return (
    <div ref={root} className="flex min-w-0 flex-col gap-6">
      <ReportCover
        name={props.name}
        meta={props.meta}
        lead={outline?.lead}
        figures={figures}
        photo={hero}
        report={report}
        estimate={budget?.estimate ?? null}
      />
      {report.unreadable.length > 0 ? (
        <p className="text-sm text-warning-ink">
          A saved{" "}
          {report.unreadable
            .map(({ kind }) => (kind === "outline" ? "phase outline" : kind))
            .join(" and ")}{" "}
          no longer matches this version of Cubby. Copy the project for Claude
          and save it again.
        </p>
      ) : null}
      {props.residence}
      <div className="grid min-w-0 gap-x-10 @5xl:grid-cols-[10.5rem_minmax(0,1fr)]">
        <nav
          aria-label="Report contents"
          className="hidden pt-2 @5xl:block print:hidden"
        >
          <ul className="sticky top-[calc(var(--app-chrome-top)+1.5rem)] m-0 flex list-none flex-col gap-0.5 p-0 text-sm">
            {chapters.map((chapter) => (
              <li key={chapter.id}>
                <button
                  type="button"
                  onClick={() =>
                    reveal(`[data-report-section="${chapter.id}"]`)
                  }
                  className="rounded-chip py-1 text-left text-foreground-secondary outline-none hover:text-link focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {chapter.title}
                </button>
              </li>
            ))}
          </ul>
        </nav>
        <div className="flex max-w-[66rem] min-w-0 flex-col gap-12 print:block print:space-y-10">
          {chapters.map(({ body, ...chapter }) => (
            <ReportSection key={chapter.id} {...chapter}>
              {body}
            </ReportSection>
          ))}
        </div>
      </div>
      {editing ? (
        <PhaseEditor
          key={editing.phase.key}
          phase={editing.phase}
          canRemove={editing.outline.phases.length > 1}
          onClose={() => setEditing(null)}
          onSave={(next) =>
            savePhases(
              editing.outline.phases.map((phase) =>
                phase.key === next.key ? next : phase,
              ),
            )
          }
          onRemove={() =>
            savePhases(
              editing.outline.phases.filter(
                (phase) => phase.key !== editing.phase.key,
              ),
            )
          }
        />
      ) : null}
    </div>
  );
}

function budgetFigures(budget: ReportBudget | null): CoverFigure[] {
  if (budget?.estimate == null) return [];
  const { remaining } = budget;
  return [
    {
      key: "estimate",
      label: "Your budget",
      value: money(budget.estimate),
      hint:
        budget.estimateUpper == null
          ? undefined
          : `up to ${money(budget.estimateUpper)}`,
    },
    ...(remaining == null
      ? []
      : [
          {
            key: "remaining",
            label: remaining < 0 ? "Over budget" : "Budget left",
            value: money(Math.abs(remaining)),
          },
        ]),
  ];
}

/** Save and undo, each refreshing the report and offering the way back. */
function useReportDrafts(projectId: ProjectShortcode) {
  const save = useMutation(project.saveProjectReportDraft.mutationOptions());
  const revert = useMutation(project.undoProjectReportDraft.mutationOptions());
  const undo = async (kind: ProjectReportDraftKind, revision: number) => {
    const result = await revert.mutateAsync({ projectId, kind, revision });
    toast.success(
      result.revision === null
        ? `Removed the saved ${kind}`
        : `Restored ${kind} revision ${result.revision}`,
    );
  };
  return {
    undo,
    saveOutline: async (
      replacesRevision: number,
      content: ProjectReportOutline,
    ) => {
      const saved = await save.mutateAsync({
        projectId,
        kind: "outline",
        replacesRevision,
        content,
      });
      toast.success("Saved the phases", {
        action: {
          label: "Undo",
          onClick: () => {
            if (saved.revision !== null)
              void undo("outline", saved.revision).catch(() => {
                // SILENT: the global MutationCache toasts the refusal.
              });
          },
        },
      });
    },
  };
}

/** The packet loads as the pointer arrives, so the copy keeps its click. */
function CopyForClaude({ projectId }: { projectId: ProjectShortcode }) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<unknown>(null);
  const packet = project.projectReportPacket.queryOptions({ projectId });
  const warm = () => void queryClient.prefetchQuery(packet);
  return (
    <>
      <Button
        onPointerEnter={warm}
        onFocus={warm}
        onClick={async () => {
          setError(null);
          try {
            const { markdown } = await queryClient.fetchQuery({
              ...packet,
              staleTime: 60_000,
            });
            await copyTextWithToast(
              markdown,
              `Copied ${formatCount(Math.ceil(markdown.length / 1_000))}k characters for Claude`,
            );
          } catch (failure) {
            setError(failure);
          }
        }}
      >
        Copy for Claude
      </Button>
      {error ? <ErrorDisplay error={error} /> : null}
    </>
  );
}

function beforeAfterChapter(
  outline: ProjectReportOutline | null,
  photoById: ReadonlyMap<string, ReportPhoto>,
  photos: readonly ReportPhoto[],
  onOpenPhotos: () => void,
): Chapter[] {
  const more =
    photos.length > 0 ? (
      <Button
        variant="ghost"
        size="sm"
        className="print:hidden"
        onClick={onOpenPhotos}
      >
        See {countLabel(photos.length, "photo")}
      </Button>
    ) : null;
  const chosen = outline
    ? (["before", "during", "after"] as const).flatMap((moment) =>
        photosOf(photoById, [outline.photos[moment]]).map((photo) => ({
          photo,
          caption: { before: "Before", during: "During", after: "After" }[
            moment
          ],
        })),
      )
    : photos.slice(0, 4).map((photo) => ({ photo, caption: "" }));
  if (chosen.length === 0) return [];
  return [
    {
      id: "photos",
      title: outline ? "Before and after" : "Photos",
      aside: more,
      body: (
        <div
          className="max-@2xl:grid-cols-1! grid gap-1.5"
          style={{
            gridTemplateColumns: `repeat(${chosen.length}, minmax(0, 1fr))`,
          }}
        >
          {chosen.map(({ photo, caption }) => (
            <figure key={photo.id} className="m-0 min-w-0">
              <Image
                src={publicImageUrl(photo)}
                alt={caption ? `${caption}: ${photo.filename}` : photo.filename}
                displayWidth={800}
                preview={false}
                fit="cover"
                className="aspect-[4/3] w-full rounded-well"
              />
              {caption ? (
                <figcaption className="pt-1.5 text-xs text-muted-foreground">
                  {caption}
                </figcaption>
              ) : null}
            </figure>
          ))}
        </div>
      ),
    },
  ];
}

function WorthBridge({ report }: { report: ProjectReportOut }) {
  const steps = bridgeSteps(report);
  const comparison = report.comparison!;
  const labor = report.outline?.content.labor;
  const ends = steps.flatMap(({ from, to }) => [from, to]);
  const scale = Math.max(1, ...ends);
  const floor = Math.min(0, ...ends);
  const saved = comparison.savedAfterTools;
  const unpriced = report.net - comparison.paid;
  const hourly =
    labor && labor.hoursLow > 0 && saved.likely > 0
      ? `, or ${money(saved.likely / labor.hoursHigh)} to ${money(saved.likely / labor.hoursLow)} for each of your estimated ${formatCount(labor.hoursLow)} to ${formatCount(labor.hoursHigh)} hours`
      : "";
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <ol className="m-0 flex list-none flex-col gap-1 p-0">
        {steps.map((step) => {
          const total = step.kind !== "gap";
          const change = step.to - step.from;
          return (
            <li
              key={step.key}
              className="grid break-inside-avoid grid-cols-[7.5rem_minmax(0,1fr)_5.5rem] items-center gap-3 text-sm @2xl:grid-cols-[11rem_minmax(0,1fr)_6.5rem]"
            >
              <span className={total ? "font-medium" : undefined}>
                {step.label}
              </span>
              <span className="relative h-6">
                <Bar
                  from={step.from}
                  to={step.to}
                  scale={scale}
                  floor={floor}
                  color={step.kind === "paid" ? PAID_COLOR : ESTIMATE_COLOR}
                  pattern={step.kind === "paid" ? undefined : "dots"}
                />
              </span>
              <span className="text-right font-mono tabular-nums">
                {total ? "" : change > 0 ? "+" : ""}
                {money(total ? step.to : change)}
              </span>
            </li>
          );
        })}
      </ol>
      <p className="max-w-[64ch] text-base text-pretty">
        Doing it yourself likely saved {money(saved.likely)} against hiring each
        trade{hourly}.{" "}
        <span className="text-foreground-secondary">
          The range is {moneyRange(saved)}.
          {comparison.tools > 0
            ? ` You also bought ${money(comparison.tools)} of tools. Leaving them out raises the saving to ${money(comparison.savedBeforeTools.likely)}.`
            : ""}
          {Math.abs(unpriced) >= 1
            ? ` The estimate does not cover ${money(unpriced)} of what you paid, so this leaves it out.`
            : ""}
          {report.committed > 0
            ? ` It also leaves out ${money(report.committed)} of planned spend.`
            : ""}
        </span>
      </p>
    </div>
  );
}

function Notes({
  notes,
  decisionDelta,
}: {
  notes: ProjectReportProps["notes"];
  decisionDelta: (value: number) => ReactNode;
}) {
  return (
    <div className="grid min-w-0 gap-8 @4xl:grid-cols-[3fr_2fr]">
      {notes.body ? (
        <MarkdownText className="max-w-prose min-w-0 text-base/relaxed text-foreground">
          {notes.body}
        </MarkdownText>
      ) : null}
      {notes.decisions.length > 0 ? (
        <ol className="m-0 flex min-w-0 list-none flex-col p-0 text-sm">
          {notes.decisions.map((decision) => (
            <li
              key={decision.id}
              className="flex flex-col gap-0.5 border-t border-hairline-soft py-2"
            >
              {decision.label ? (
                <span className="text-xs text-muted-foreground">
                  {decision.label}
                </span>
              ) : null}
              <span>{decision.text}</span>
              {decision.costDelta != null
                ? decisionDelta(decision.costDelta)
                : null}
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}

function StatementOfCosts({
  report,
  budget,
  notes,
}: {
  report: ProjectReportOut;
  budget: ReportBudget | null;
  notes: ReactNode;
}) {
  const sum = (key: "materials" | "services" | "tools") => {
    const total = report.trades.reduce((value, row) => value + row[key], 0);
    return total === 0 ? "–" : money(total);
  };
  const { comparison } = report;
  const facts = [
    ...(budget
      ? [
          ["Recorded charges", money(budget.actual)],
          ...(budget.credits > 0
            ? [["Credits and refunds", money(-budget.credits)]]
            : []),
        ]
      : []),
    ["Spent, net of credits", money(report.net)],
    ...(report.committed > 0
      ? [["Planned, not in any total", money(report.committed)]]
      : []),
  ];
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <StaticTable
        aria-label="Costs by trade"
        className="text-sm"
        rows={report.trades}
        rowKey={(row) => row.trade ?? "none"}
        stickyFirstColumn
        footerClassName="border-t border-foreground font-semibold"
        columns={[
          {
            id: "trade",
            header: "Trade",
            rowHeader: true,
            cell: (row) => row.label,
            footer: "Total",
          },
          ...(["materials", "services", "tools"] as const).map((key) => ({
            id: key,
            header: {
              materials: "Materials",
              services: "Services",
              tools: "Tools",
            }[key],
            numeric: true,
            cell: (row: ProjectReportOut["trades"][number]) =>
              row[key] === 0 ? (
                <span className="text-muted-foreground">–</span>
              ) : (
                money(row[key])
              ),
            footer: sum(key),
          })),
          {
            id: "net",
            header: "Paid",
            numeric: true,
            cell: (row) => money(row.net),
            footer: money(report.net),
          },
          ...(comparison
            ? [
                {
                  id: "handsOff",
                  header: "Hands-off, estimated",
                  numeric: true,
                  cell: (row: ProjectReportOut["trades"][number]) => {
                    const value = comparedRange(row, comparison)?.likely;
                    return value ? (
                      money(value)
                    ) : (
                      <span className="text-muted-foreground">–</span>
                    );
                  },
                  footer: money(comparison.direct.likely),
                },
              ]
            : []),
        ]}
      />
      <dl className="m-0 grid max-w-md grid-cols-[minmax(0,1fr)_auto] gap-x-6 gap-y-1 text-sm">
        {facts.map(([label, value]) => (
          <Fragment key={label}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="text-right font-mono tabular-nums">{value}</dd>
          </Fragment>
        ))}
      </dl>
      {notes}
    </div>
  );
}
