import { ArrowCounterClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowCounterClockwise";
import { cn } from "cn";
import type { ReactNode } from "react";

import { ProgressMeter, countedProgress } from "~/ui/feedback/progress-meter";
import { Panel } from "~/ui/layout/panel";
import { Row } from "~/ui/layout/row";
import { Stack } from "~/ui/layout/stack";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/text/description";
import { DateDisplay } from "~/ui/values/date-display";

import type { PassCounts } from "./queue-pass";
import type { QueuePassResumeCandidate } from "./use-queue-pass";

/**
 * The pass header: how far through the queue you are, plus a bar.
 *
 * Three flows had grown three unrelated versions of this line, each phrasing
 * and counting it differently. `counts` comes from `passCounts`, which measures
 * against the frozen queue rather than the progress sets, so the numbers cannot
 * exceed the total.
 */
export function QueuePassProgress({
  counts,
  noun = "done",
  trailing,
}: {
  counts: PassCounts;
  /** Past-tense label for the completed tally, e.g. "photographed". */
  noun?: string;
  /** Optional right-aligned affordance, e.g. a "Change scope" link. */
  trailing?: ReactNode;
}) {
  return (
    <Panel tone="default">
      <Stack gap="xs">
        <Row align="center" justify="between" gap="sm">
          <Description>
            {counts.completed} {noun}
            {counts.skipped > 0 && `, ${counts.skipped} skipped`} of{" "}
            {counts.total}
          </Description>
          {trailing}
        </Row>
        <ProgressMeter
          value={countedProgress({
            done: counts.settled,
            total: counts.total,
            unit: "stops",
          })}
          label={null}
        />
      </Stack>
    </Panel>
  );
}

/**
 * The inline "3 of 12" a card shows in its own corner, for flows that render
 * one stop at a time without a bar.
 */
export function QueuePassPosition({
  index,
  total,
  className,
}: {
  /** Zero-based cursor; displayed one-based. */
  index: number;
  total: number;
  className?: string;
}) {
  return (
    <div className={cn("text-right text-xs text-muted-foreground", className)}>
      {index + 1} of {total}
    </div>
  );
}

/**
 * Resume-or-restart choice for a scope that already has stored progress.
 *
 * Shown instead of the working screen, never alongside it: the hook suppresses
 * its own persistence while this is pending, so offering the choice cannot
 * overwrite the blob being offered.
 */
export function QueuePassResumePrompt<TExtra>({
  candidate,
  title,
  itemNoun,
  detail,
  resumeLabel = "Resume",
  startOverLabel = "Start over",
  onResume,
  onStartNew,
}: {
  candidate: QueuePassResumeCandidate<TExtra>;
  title: string;
  /** Plural noun for the tally, e.g. "locations". */
  itemNoun: string;
  /** Extra sentence about what else is staged, if the flow stages anything. */
  detail?: ReactNode;
  resumeLabel?: string;
  startOverLabel?: string;
  onResume: () => void;
  onStartNew: () => void;
}) {
  return (
    <Panel tone="default" className="mx-auto w-full max-w-xl">
      <Stack gap="md">
        <div className="text-base font-medium">{title}</div>
        <Description>
          Started <DateDisplay timestamp={candidate.startedAt} />. You finished{" "}
          {candidate.completedCount} of {candidate.totalCount} {itemNoun}
          {candidate.skippedCount > 0
            ? ` (${candidate.skippedCount} skipped)`
            : ""}
          . {detail}
        </Description>
        <Row gap="sm" wrap>
          <Button type="button" className="min-h-12" onClick={onResume}>
            {resumeLabel}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-12"
            onClick={onStartNew}
          >
            <ArrowCounterClockwiseIcon />
            {startOverLabel}
          </Button>
        </Row>
      </Stack>
    </Panel>
  );
}
