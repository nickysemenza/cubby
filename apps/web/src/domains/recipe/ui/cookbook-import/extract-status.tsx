import type { RunShortcode } from "@cubby/schemas/identifiers";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { cn } from "cn";
import type { ReactNode } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatMinutesSeconds } from "~/lib/format-duration";
import { formatSmallCurrency } from "~/lib/number-format";
import { BlockedIcon } from "~/ui/icons/blocked.gen";
import { CheckIcon } from "~/ui/icons/check.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { ErrorIcon } from "~/ui/icons/error.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Pill } from "~/ui/primitives/pill";
import {
  formatCountedProgressNote,
  type CountedProgressState,
} from "~/ui/primitives/progress-eta";
import { Spinner } from "~/ui/primitives/spinner";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { formatMinuteRange } from "./import-helpers";
import type { Book, ExtractLiveState, ExtractStageKey } from "./types";

type ProgressStepState = "pending" | "active" | "completed" | "error";

type ProgressStepItem = {
  readonly key: string;
  readonly label: string;
  readonly state: ProgressStepState;
  readonly detail?: string;
};

const STEP_PILL_CLASS: Record<ProgressStepState, string> = {
  pending: "border-border bg-muted/40 text-muted-foreground",
  active: "border-info/30 bg-info-surface text-info",
  completed: "border-positive/30 bg-positive-surface text-positive",
  error: "border-destructive/40 bg-destructive-surface text-destructive",
};

function ProgressStepStrip({
  steps,
  ariaLabel,
  trailing,
  testId,
}: {
  steps: readonly ProgressStepItem[];
  ariaLabel: string;
  trailing?: ReactNode;
  testId: string;
}) {
  return (
    <Row
      align="center"
      justify="between"
      gap="sm"
      wrap
      className="rounded-well border border-border bg-muted/20 px-2.5 py-1.5"
      data-testid={testId}
    >
      <ol
        aria-label={ariaLabel}
        className="flex min-w-0 flex-wrap items-center gap-1"
      >
        {steps.map((step, index) => (
          <li
            key={step.key}
            className="inline-flex items-center gap-1"
            data-stage={step.key}
            data-stage-state={step.state}
          >
            {index > 0 && (
              <ChevronRightIcon
                aria-hidden
                className="size-3 shrink-0 text-muted-foreground/50"
              />
            )}
            <Pill className={cn("shrink-0", STEP_PILL_CLASS[step.state])}>
              {step.state === "active" ? (
                <Spinner className="size-2.5 shrink-0" />
              ) : step.state === "completed" ? (
                <CheckIcon
                  weight="bold"
                  className="size-2.5 shrink-0"
                  aria-hidden
                />
              ) : step.state === "error" ? (
                <ErrorIcon
                  weight="bold"
                  className="size-2.5 shrink-0"
                  aria-hidden
                />
              ) : (
                <span
                  aria-hidden
                  className="size-1.5 shrink-0 rounded-full bg-muted-foreground/40"
                />
              )}
              <span>{step.label}</span>
              {step.detail ? (
                <span className="font-mono text-2xs tabular-nums opacity-85">
                  {step.detail}
                </span>
              ) : null}
            </Pill>
          </li>
        ))}
      </ol>
      {trailing ?? null}
    </Row>
  );
}

type ExtractStageView = ProgressStepItem & {
  key: ExtractStageKey;
};

const STAGE_ORDER: readonly ExtractStageKey[] = [
  "open",
  "triage",
  "extract",
  "images",
  "ready",
];

const STAGE_LABELS: Record<ExtractStageKey, string> = {
  open: "Open",
  triage: "Triage",
  extract: "Extract",
  images: "Images",
  ready: "Ready",
};

function formatCountRatio(done: number, total: number): string | undefined {
  if (total > 0) return `${done}/${total}`;
  if (done > 0) return `${done}`;
  return undefined;
}

function formatImageDetail(live: ExtractLiveState): string | undefined {
  const { done, total } = live.images;
  if (total > done && total > 0) return `${done}/${total}`;
  if (done > 0) return `${done}`;
  return undefined;
}

/** True for books going through (or finished with) the browser extraction pipeline. */
function shouldShowExtractStageStrip(book: Book): boolean {
  return (
    book.sourceKind !== undefined ||
    book.runId !== undefined ||
    book.extract.status !== "ready"
  );
}

/** Derive the 5-stage horizontal pipeline view from a book's current extraction state. */
export function deriveExtractStages(book: Book): ExtractStageView[] {
  const phase = book.extract;

  if (phase.status === "opening" || phase.status === "opened") {
    return STAGE_ORDER.map((key) => ({
      key,
      label: STAGE_LABELS[key],
      state:
        key !== "open"
          ? "pending"
          : phase.status === "opening"
            ? "active"
            : "completed",
    }));
  }

  if (phase.status === "extracting") {
    const { live } = phase;
    const extractProg = live.extractProgress;
    const estimateChunks = book.estimate?.chunks ?? 0;

    const triageDetail = live.startingRun
      ? "starting run"
      : formatCountRatio(live.triage.done, live.triage.total);
    const extractDetail =
      extractProg && extractProg.total > 0
        ? `${extractProg.done}/${extractProg.total}`
        : live.activeStage === "extract" && estimateChunks > 0
          ? `0/${estimateChunks}`
          : undefined;
    const imagesDetail = formatImageDetail(live);

    return [
      { key: "open", label: STAGE_LABELS.open, state: "completed" },
      {
        key: "triage",
        label: STAGE_LABELS.triage,
        state: live.activeStage === "triage" ? "active" : "completed",
        ...(triageDetail ? { detail: triageDetail } : {}),
      },
      {
        key: "extract",
        label: STAGE_LABELS.extract,
        state:
          live.activeStage === "triage"
            ? "pending"
            : live.activeStage === "extract"
              ? "active"
              : extractProg && extractProg.failed > 0
                ? "error"
                : "completed",
        ...(extractDetail ? { detail: extractDetail } : {}),
      },
      {
        key: "images",
        label: STAGE_LABELS.images,
        state: live.activeStage === "images" ? "active" : "pending",
        ...(imagesDetail ? { detail: imagesDetail } : {}),
      },
      { key: "ready", label: STAGE_LABELS.ready, state: "pending" },
    ];
  }

  if (phase.status === "error") {
    const failedStage = phase.failedStage ?? "extract";
    const failedIndex = STAGE_ORDER.indexOf(failedStage);
    const live = phase.live;
    const extractProg = live?.extractProgress;

    return STAGE_ORDER.map((key, index) => {
      const state: ProgressStepState =
        index < failedIndex
          ? "completed"
          : index === failedIndex || key === "ready"
            ? "error"
            : "pending";
      let detail: string | undefined;
      if (live) {
        if (key === "triage") {
          detail = formatCountRatio(live.triage.done, live.triage.total);
        } else if (key === "extract" && extractProg && extractProg.total > 0) {
          detail = `${extractProg.done}/${extractProg.total}`;
        } else if (key === "images") {
          detail = formatImageDetail(live);
        }
      }
      return {
        key,
        label: STAGE_LABELS[key],
        state,
        ...(detail ? { detail } : {}),
      };
    });
  }

  // `status === "ready"`
  const failedChunks = book.report
    ? book.report.chunks.filter((chunk) => chunk.status === "failed").length
    : 0;
  const hasFailedChunks = failedChunks > 0 || book.report?.incomplete === true;
  const totalChunks = book.report?.chunks.length ?? 0;
  const live = phase.live;
  const triageDetail = live
    ? formatCountRatio(live.triage.done, live.triage.total)
    : undefined;
  const extractDetail =
    failedChunks > 0
      ? `${failedChunks} failed`
      : totalChunks > 0
        ? `${totalChunks}/${totalChunks}`
        : undefined;
  const imagesDetail = live ? formatImageDetail(live) : undefined;
  const readyDetail = hasFailedChunks
    ? failedChunks > 0
      ? `${failedChunks} failed`
      : "incomplete"
    : undefined;

  return [
    { key: "open", label: STAGE_LABELS.open, state: "completed" },
    {
      key: "triage",
      label: STAGE_LABELS.triage,
      state: "completed",
      ...(triageDetail ? { detail: triageDetail } : {}),
    },
    {
      key: "extract",
      label: STAGE_LABELS.extract,
      state: hasFailedChunks ? "error" : "completed",
      ...(extractDetail ? { detail: extractDetail } : {}),
    },
    {
      key: "images",
      label: STAGE_LABELS.images,
      state: "completed",
      ...(imagesDetail ? { detail: imagesDetail } : {}),
    },
    {
      key: "ready",
      label: STAGE_LABELS.ready,
      state: hasFailedChunks ? "error" : "completed",
      ...(readyDetail ? { detail: readyDetail } : {}),
    },
  ];
}

/** Clickable Run shortcode pill linking directly to the Run detail page (`/runs/RUN-…`). */
export function CookbookRunPill({ runId }: { runId: RunShortcode }) {
  return (
    <EntityRefLink
      entity="run"
      id={runId}
      name="Extraction run"
      qualifier={runId}
      className="shrink-0"
    />
  );
}

/** Compact horizontal 5-stage progress strip paired with the clickable `RUN-…` pill. */
export function ExtractStageStrip({ book }: { book: Book }) {
  if (!shouldShowExtractStageStrip(book)) return null;
  const stages = deriveExtractStages(book);

  return (
    <ProgressStepStrip
      steps={stages}
      ariaLabel="Extraction stages"
      testId="cookbook-extract-stage-strip"
      trailing={book.runId ? <CookbookRunPill runId={book.runId} /> : undefined}
    />
  );
}

type ImportStageCounts = {
  importing: boolean;
  doneRecipes: number;
  failedRecipes: number;
  settledRecipes: number;
  attachedPhotos: number;
  failedPhotos: number;
};

function countImportStageProgress(book: Book): ImportStageCounts {
  const importing =
    book.importStage !== undefined ||
    book.importProgress !== undefined ||
    book.photoProgress !== undefined;
  const results = [...book.results.values()];
  const doneRecipes = results.filter((r) => r.status === "done").length;
  const failedRecipes = results.filter((r) => r.status === "error").length;
  const photos = [...book.photos.values()];
  const attachedPhotos = photos.filter(
    (p) =>
      p.status === "attached" ||
      p.status === "reused" ||
      p.status === "skipped-existing",
  ).length;
  const failedPhotos = photos.filter(
    (p) => p.status === "error" || p.status === "missing-bytes",
  ).length;
  return {
    importing,
    doneRecipes,
    failedRecipes,
    settledRecipes: doneRecipes + failedRecipes,
    attachedPhotos,
    failedPhotos,
  };
}

function deriveRecipeImportState(
  book: Book,
  counts: ImportStageCounts,
): ProgressStepState {
  if (book.importStage === "saving") return "pending";
  const progress = book.importProgress;
  if (progress && progress.done < progress.total) return "active";
  if (counts.failedRecipes > 0) return "error";
  if (counts.settledRecipes > 0 || progress) return "completed";
  return "pending";
}

function derivePhotoImportState(
  book: Book,
  counts: ImportStageCounts,
  importState: ProgressStepState,
  hasPhotoWork: boolean,
): ProgressStepState {
  const progress = book.photoProgress;
  const inProgress = progress !== undefined && progress.done < progress.total;
  const stageActive =
    book.importStage === "photos" &&
    (!progress || progress.done < progress.total);
  if (inProgress || stageActive) return "active";
  if (counts.failedPhotos > 0) return "error";
  if (hasPhotoWork) return "completed";
  if (book.importStage === "saving" || importState === "active") {
    return "pending";
  }
  return "completed";
}

function formatProgressRatio(
  progress: { done: number; total: number } | undefined,
  done: number,
  total: number,
): string | undefined {
  if (progress) return `${progress.done}/${progress.total}`;
  return total > 0 ? `${done}/${total}` : undefined;
}

/** Derive the import pipeline steps (`Save book -> Import recipes -> Add photos -> Done`). */
function deriveImportStages(book: Book): ProgressStepItem[] | null {
  const counts = countImportStageProgress(book);
  if (!counts.importing && counts.settledRecipes === 0) return null;

  const saveState: ProgressStepState =
    book.importStage === "saving" ? "active" : "completed";
  const importState = deriveRecipeImportState(book, counts);
  const importDetail = formatProgressRatio(
    book.importProgress,
    counts.doneRecipes,
    counts.settledRecipes,
  );

  const hasPhotoWork =
    book.photoProgress !== undefined ||
    counts.attachedPhotos > 0 ||
    counts.failedPhotos > 0;
  const photoState = derivePhotoImportState(
    book,
    counts,
    importState,
    hasPhotoWork,
  );
  const photoDetail = formatProgressRatio(
    book.photoProgress,
    counts.attachedPhotos,
    counts.attachedPhotos + counts.failedPhotos,
  );

  const doneState: ProgressStepState = counts.importing
    ? "pending"
    : counts.failedRecipes > 0 || counts.failedPhotos > 0
      ? "error"
      : "completed";

  const steps: ProgressStepItem[] = [
    { key: "save", label: "Save book", state: saveState },
    {
      key: "import",
      label: "Import recipes",
      state: importState,
      ...(importDetail ? { detail: importDetail } : {}),
    },
  ];
  if (hasPhotoWork || counts.importing) {
    steps.push({
      key: "photos",
      label: "Photos",
      state: photoState,
      ...(photoDetail ? { detail: photoDetail } : {}),
    });
  }
  steps.push({ key: "imported", label: "Done", state: doneState });
  return steps;
}

/** Compact horizontal step strip shown during and after recipe + photo import. */
export function ImportStageStrip({ book }: { book: Book }) {
  const steps = deriveImportStages(book);
  if (!steps) return null;
  return (
    <ProgressStepStrip
      steps={steps}
      ariaLabel="Import stages"
      testId="cookbook-import-stage-strip"
    />
  );
}

function liveStatusSummary(book: Book, live: ExtractLiveState): string {
  if (live.startingRun) return "Starting run…";
  if (live.activeStage === "triage") {
    const ratio = formatCountRatio(live.triage.done, live.triage.total);
    return ratio ? `Triage ${ratio}` : "Triaging sections…";
  }
  if (live.activeStage === "images") {
    const detail = formatImageDetail(live);
    return detail ? `Images ${detail}` : "Triaging images…";
  }
  const extractProg = live.extractProgress;
  if (extractProg && extractProg.total > 0) {
    return `${extractProg.phase} ${extractProg.done}/${extractProg.total}`;
  }
  const estimateChunks = book.estimate?.chunks ?? 0;
  return estimateChunks > 0 ? `Extract 0/${estimateChunks}` : "Extracting…";
}

/** The one-line status that sits in the book card's header. */
export function ExtractStatusLine({
  book,
  recipeCount,
  onRetry,
  onExpand,
}: {
  book: Book;
  recipeCount: number;
  onRetry?: () => void;
  onExpand?: () => void;
}) {
  const phase = book.extract;
  if (phase.status === "opening") {
    return (
      <Row
        as="span"
        align="center"
        gap="xs"
        className="text-xs text-muted-foreground"
      >
        <Spinner className="size-3" /> Opening…
      </Row>
    );
  }
  if (phase.status === "opened") {
    const outline = book.outline;
    return (
      <Description as="span" size="xs">
        {outline
          ? `${countLabel(outline.chapters, "chapter")} · ${countLabel(outline.navRecipeTitles, "recipe")} in contents`
          : "Ready to extract"}
      </Description>
    );
  }
  if (phase.status === "extracting") {
    return (
      <Row
        as="span"
        align="center"
        gap="xs"
        className="text-xs text-muted-foreground"
      >
        <Spinner className="size-3" />
        {liveStatusSummary(book, phase.live)}
      </Row>
    );
  }
  if (phase.status === "error") {
    return (
      <Row
        as="span"
        align="center"
        gap="xs"
        className="text-xs text-destructive"
      >
        <ErrorIcon className="size-3 shrink-0" aria-hidden />
        <span>{phase.message}</span>
        {onRetry ? (
          <Button
            type="button"
            variant="link"
            size="xs"
            className="h-auto px-0"
            onClick={onRetry}
          >
            Retry
          </Button>
        ) : onExpand ? (
          <Button
            type="button"
            variant="link"
            size="xs"
            className="h-auto px-0"
            onClick={onExpand}
          >
            Show details
          </Button>
        ) : null}
      </Row>
    );
  }
  return (
    <Description as="span" size="xs">
      {countLabel(recipeCount, "recipe")}
    </Description>
  );
}

/**
 * The live counters, shown while a run is in flight.
 *
 * Moves directly from Starting Run → Triage → Extract → Images without any
 * dead "Starting…" gap, surfacing both RPC-level triage counters and the
 * crate's per-chunk `Progress` telemetry (`failed`, `cached`, recipes, `$spent`).
 */
export function ExtractProgressPanel({
  live,
  estimateChunks,
  onCancel,
}: {
  live: ExtractLiveState;
  estimateChunks?: number;
  onCancel: () => void;
}) {
  const extractProg = live.extractProgress;
  const activeProg = extractProg ?? live.progress;

  let primaryCount: string;
  let phaseLabel: string | undefined;
  if (live.startingRun) {
    primaryCount = "Starting run…";
    phaseLabel = "opening extraction run";
  } else if (live.activeStage === "triage") {
    primaryCount =
      live.triage.total > 0
        ? `${live.triage.done} / ${live.triage.total}`
        : live.triage.done > 0
          ? `${live.triage.done}`
          : "0";
    phaseLabel =
      live.triage.inFlight > 0
        ? `triage · ${live.triage.inFlight} in flight`
        : "triage";
  } else if (live.activeStage === "images") {
    primaryCount =
      live.images.total > live.images.done && live.images.total > 0
        ? `${live.images.done} / ${live.images.total}`
        : live.images.done > 0
          ? `${live.images.done} triaged`
          : "Assembling…";
    phaseLabel =
      live.images.inFlight > 0
        ? `images · ${live.images.inFlight} in flight`
        : "images";
  } else if (extractProg && extractProg.total > 0) {
    primaryCount = `${extractProg.done} / ${extractProg.total}`;
    phaseLabel = extractProg.phase;
  } else if (estimateChunks && estimateChunks > 0) {
    primaryCount = `0 / ${estimateChunks}`;
    phaseLabel = "extract";
  } else {
    primaryCount = "Extracting chunks…";
    phaseLabel = "extract";
  }

  const counter =
    live.activeStage === "extract" ? null : live[live.activeStage];
  const stageProgressState: CountedProgressState | null = counter?.startedAtMs
    ? {
        done: counter.done,
        total: counter.total,
        active: counter.inFlight,
        startedAtMs: counter.startedAtMs,
        updatedAtMs: counter.updatedAtMs ?? counter.startedAtMs,
        intervals: [],
      }
    : null;
  const stageEtaNote = stageProgressState
    ? formatCountedProgressNote(stageProgressState)
    : undefined;

  return (
    <Stack gap="xs" className="border border-border bg-well/30 p-3">
      <Row align="center" justify="between" gap="sm" wrap>
        <Row as="span" align="center" gap="xs" className="text-sm">
          <Spinner className="size-3" />
          <span className="font-medium tabular-nums">{primaryCount}</span>
          {phaseLabel ? (
            <Description as="span" size="xs">
              {phaseLabel}
            </Description>
          ) : null}
        </Row>
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>
          <BlockedIcon className="mr-1 size-3" />
          Cancel
        </Button>
      </Row>
      {stageEtaNote && (
        <Description size="xs" className="tabular-nums">
          {stageEtaNote}
        </Description>
      )}
      {activeProg && live.activeStage !== "triage" && (
        <>
          <Description size="xs">
            {activeProg.in_flight} in flight · {activeProg.failed} failed ·{" "}
            {activeProg.cached} cached ·{" "}
            {countLabel(activeProg.recipes_so_far, "recipe")} ·{" "}
            {formatSmallCurrency(activeProg.cost_so_far_usd)} spent ·{" "}
            {formatMinutesSeconds(activeProg.elapsed_ms)} elapsed
          </Description>
          {live.activeStage === "extract" && (
            <Description size="xs">
              {formatMinuteRange(
                activeProg.eta.remaining_low_ms,
                activeProg.eta.remaining_high_ms,
              )}{" "}
              left · projected{" "}
              {formatSmallCurrency(activeProg.eta.projected_cost_usd)}
              {activeProg.active_models.length > 0 &&
                ` · ${activeProg.active_models.join(", ")}`}
            </Description>
          )}
        </>
      )}
    </Stack>
  );
}
