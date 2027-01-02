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
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { MarkdownText } from "~/entity/prose/markdown";
import { project } from "~/integrations/tanstack-query/generated/domains/project.gen";
import { copyTextWithToast } from "~/lib/clipboard";
import { formatCount } from "~/lib/number-format";
import { Image } from "~/ui/domain/image";
import { Alert, AlertDescription } from "~/ui/primitives/alert";
import { Button } from "~/ui/primitives/button";
import { InlineLoadFailure } from "~/ui/primitives/error-display";

import type { parseProjectNotes } from "../project-notes-parser";
import { CostStatement } from "./cost-statement";
import { ReportCover, type CoverFigure } from "./cover";
import { EvidenceSection } from "./evidence";
import { HireOutCost } from "./hire-out-cost";
import { MoneyMatrix } from "./money-matrix";
import { PhaseEditor, PhaseGrid } from "./phases";
import { reportBuckets, withoutPlanning } from "./report-figures";
import {
  money,
  ReportSection,
  roundedMoney,
  roundedRange,
} from "./report-parts";
import { photosOf, type PhotoById, type ReportPhoto } from "./report-photos";
import { Takeaway } from "./takeaway";
import { ReportTimeline, type TimelineRow } from "./timeline";

/** Budget facts the project's own report blocks already state. */
export interface ReportBudget {
  estimate: number | null;
  estimateUpper: number | null;
  actual: number;
  committed: number;
  credits: number;
  remaining: number | null;
}

interface ProjectReportProps {
  projectId: ProjectShortcode;
  name: string;
  /** Status, dates and progress, drawn on the cover. */
  meta: ReactNode;
  report: ProjectReportOut;
  budget: ReportBudget | null;
  budgetNotes: ReactNode;
  /** Sub-projects or dated tasks, shown while no phases are saved. */
  recordedRows: readonly TimelineRow[];
  /** Held-rows footnote shown under recordedRows when dated tasks are capped. */
  timelineFootnote?: ReactNode;
  photos: readonly ReportPhoto[];
  notes: ReturnType<typeof parseProjectNotes>;
  decisionDelta: (value: number) => ReactNode;
  vendors: ReactNode;
  funding: ReactNode;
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

function ReportContentsNav({
  chapters,
  onSelect,
}: {
  chapters: readonly Chapter[];
  onSelect: (id: string) => void;
}) {
  return (
    <nav
      aria-label="Report contents"
      className="hidden pt-2 @5xl:block print:hidden"
    >
      <ul className="sticky top-[calc(var(--app-chrome-top)+1.5rem)] m-0 flex list-none flex-col gap-0.5 p-0 text-sm">
        {chapters.map((chapter) => (
          <li key={chapter.id}>
            <button
              type="button"
              onClick={() => onSelect(chapter.id)}
              className="rounded-chip py-1 text-left text-foreground-secondary outline-none hover:text-link focus-visible:ring-2 focus-visible:ring-ring"
            >
              {chapter.title}
            </button>
          </li>
        ))}
      </ul>
    </nav>
  );
}

function TimelineChapter({
  report,
  buckets,
  rows,
  showFootnote,
  footnote,
}: {
  report: ProjectReportOut;
  buckets: ReturnType<typeof reportBuckets>;
  rows: readonly TimelineRow[];
  showFootnote: boolean;
  footnote: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <ReportTimeline report={report} buckets={buckets} rows={rows} />
      {showFootnote ? footnote : null}
    </div>
  );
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
  const photoById = useMemo<PhotoById>(
    () => new Map(photos.map((photo) => [photo.id, photo])),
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

  const reveal = (selector: string) => {
    const target = root.current?.querySelector<HTMLElement>(selector);
    if (!target) return;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ behavior: "instant", block: "start" });
  };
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
  const ownPlans = withoutPlanning(report);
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
            key: "gc",
            label: ownPlans
              ? "General contractor with design, estimated"
              : "With a general contractor, estimated",
            value: roundedMoney(comparison.withGc.likely),
            hint: roundedRange(comparison.withGc),
          },
          ...(ownPlans
            ? [
                {
                  key: "gc-own-plans",
                  label: "General contractor without design, estimated",
                  value: roundedMoney(ownPlans.price.likely),
                  hint: roundedRange(ownPlans.price),
                },
              ]
            : []),
          {
            key: "direct",
            label: "Hiring each trade, estimated",
            value: roundedMoney(comparison.direct.likely),
            hint: roundedRange(comparison.direct),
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
    ...(comparison
      ? [
          {
            id: "takeaway",
            title: "Takeaway",
            body: <Takeaway report={report} />,
          },
        ]
      : []),
    ...beforeAfterChapter(
      props.name,
      outline,
      photoById,
      photos,
      props.onOpenPhotos,
    ),
    ...(comparison
      ? [
          {
            id: "worth",
            title: "Cost of hiring it out",
            body: <HireOutCost report={report} comparison={comparison} />,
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
              <TimelineChapter
                report={report}
                buckets={buckets}
                rows={rows}
                showFootnote={!outline}
                footnote={props.timelineFootnote}
              />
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
            title: props.vendors ? "Vendors" : "Funding",
            body:
              props.vendors && props.funding ? (
                <div className="grid min-w-0 gap-8 @4xl:grid-cols-[3fr_2fr]">
                  <div className="min-w-0">{props.vendors}</div>
                  <div className="flex min-w-0 flex-col gap-3">
                    <h4 className="font-editorial text-xl font-medium">
                      Funding
                    </h4>
                    {props.funding}
                  </div>
                </div>
              ) : (
                props.vendors || props.funding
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
              <CostStatement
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
              pendingUndoKind={drafts.pendingUndoKind}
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
        <Alert variant="warning">
          <AlertDescription>
            A saved{" "}
            {report.unreadable
              .map(({ kind }) => (kind === "outline" ? "phase outline" : kind))
              .join(" and ")}{" "}
            no longer matches this version of Cubby. Copy the project for Claude
            and save it again.
          </AlertDescription>
        </Alert>
      ) : null}
      <div className="grid min-w-0 gap-x-10 @5xl:grid-cols-[10.5rem_minmax(0,1fr)]">
        <ReportContentsNav
          chapters={chapters}
          onSelect={(id) => reveal(`[data-report-section="${id}"]`)}
        />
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
    pendingUndoKind: revert.isPending ? (revert.variables?.kind ?? null) : null,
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
  const [copying, setCopying] = useState(false);
  const [copied, setCopied] = useState(false);
  const resetRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (resetRef.current) clearTimeout(resetRef.current);
    },
    [],
  );
  const packet = {
    ...project.projectReportPacket.queryOptions({ projectId }),
    staleTime: 60_000,
  };
  const warm = () => void queryClient.prefetchQuery(packet);
  const copyPacket = async () => {
    if (copying) return;
    setError(null);
    setCopying(true);
    try {
      const { markdown } = await queryClient.fetchQuery(packet);
      const ok = await copyTextWithToast(
        markdown,
        `Copied ${formatCount(Math.ceil(markdown.length / 1_000))}k characters for Claude`,
      );
      if (ok) {
        setCopied(true);
        if (resetRef.current) clearTimeout(resetRef.current);
        resetRef.current = setTimeout(() => setCopied(false), 2_000);
      }
    } catch (failure) {
      setError(failure);
    } finally {
      setCopying(false);
    }
  };
  return (
    <>
      <Button
        disabled={copying}
        onPointerEnter={warm}
        onFocus={warm}
        onClick={() => void copyPacket()}
      >
        {copying ? "Copying…" : copied ? "Copied" : "Copy for Claude"}
      </Button>
      {error ? (
        <InlineLoadFailure
          title="project report packet"
          error={error}
          isRetrying={copying}
          onRetry={() => void copyPacket()}
        />
      ) : null}
    </>
  );
}

function beforeAfterChapter(
  projectName: string,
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
  const moments = outline
    ? (["before", "during", "after"] as const).flatMap((moment) =>
        photosOf(photoById, [outline.photos[moment]]).map((photo) => ({
          photo,
          key: moment,
          caption: { before: "Before", during: "During", after: "After" }[
            moment
          ],
        })),
      )
    : [];
  const chosen = moments.length
    ? moments
    : photos
        .slice(0, 4)
        .map((photo) => ({ photo, key: photo.id, caption: "" }));
  if (chosen.length === 0) return [];
  return [
    {
      id: "photos",
      title: moments.length ? "Before and after" : "Photos",
      aside: more,
      body: (
        <div
          className="grid gap-1.5 @max-2xl:grid-cols-1!"
          style={{
            gridTemplateColumns: `repeat(${chosen.length}, minmax(0, 1fr))`,
          }}
        >
          {chosen.map(({ photo, caption, key }, index) => (
            <figure key={key} className="m-0 min-w-0">
              <Image
                src={publicImageUrl(photo)}
                alt={
                  caption
                    ? `${caption} photo of ${projectName}`
                    : `Photo ${index + 1} of ${projectName}`
                }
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
