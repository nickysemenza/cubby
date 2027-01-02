import { useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { toast } from "sonner";

import { useBulkStream } from "~/entity/hooks/use-bulk-stream";
import {
  rippleWithProblems,
  type InvalidationTagSet,
} from "~/integrations/tanstack-query/cache-tags";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import type { BulkProgressEvent } from "~/lib/bulk-progress";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { ProgressMeter, countedProgress } from "~/ui/primitives/progress-meter";
import { Stack } from "~/ui/surfaces/stack";

import { PendingButton } from "./pending-button";

/** Result-driven toast: which sonner variant to fire and with what message. */
type BackfillToast = { tone: "success" | "info"; message: string };

export type BackfillButtonProps<TResult> = {
  disabled?: boolean;
  /** Opens the streaming workflow and forwards cancellation from the UI. */
  run: (
    signal: AbortSignal,
  ) => Promise<AsyncIterable<BulkProgressEvent<unknown, TResult>>>;
  /**
   * Cache tags to invalidate alongside the problems list. Spelled out here
   * rather than taken from the descriptor: these buttons drive a held-open
   * stream, so there is no `useMutation` for the root cache to read `meta` off.
   */
  invalidateTags: InvalidationTagSet;
  toastResult: (data: TResult) => BackfillToast;
  idleLabel: string;
  pendingLabel: string;
  /**
   * True for actions that do all their work inside this single held-open stream
   * (no durable queue) — so the fragility is visible: while running we render a
   * "keep this page open" note, because navigating away / backgrounding the PWA /
   * hitting the Worker CPU limit kills the op with no record. Durable actions
   * (they enqueue jobs onto the queue and return once accepted) leave this off.
   */
  foreground?: boolean;
};

/** Starts a backfill's stream, then toasts and invalidates when it ends. */
function useBackfill<TResult>({
  run,
  invalidateTags,
  toastResult,
}: Pick<
  BackfillButtonProps<TResult>,
  "run" | "invalidateTags" | "toastResult"
>) {
  const queryClient = useQueryClient();
  const { start, running, progress } = useBulkStream<unknown, TResult>();
  return {
    running,
    progress,
    start: () =>
      void start(run, {
        onDone: (data) => {
          const { tone, message } = toastResult(data);
          toast[tone](message);
          void invalidateOperationTags(
            queryClient,
            rippleWithProblems(invalidateTags),
          );
        },
      }),
  };
}

export function BackfillButton<TResult>(
  props: BackfillButtonProps<TResult>,
): ReactNode {
  const { start, running, progress } = useBackfill(props);
  return (
    <Stack gap="xs">
      <PendingButton
        onClick={start}
        disabled={props.disabled}
        isPending={running}
        idleLabel={props.idleLabel}
        pendingLabel={props.pendingLabel}
      />
      {running && (
        <ProgressMeter
          value={countedProgress({
            done: progress?.done ?? 0,
            total: progress?.total ?? null,
            unit: "records",
          })}
        />
      )}
      {running && props.foreground && (
        <output className="inline-flex items-center gap-1 text-2xs text-warning-ink">
          <WarningIcon aria-hidden className="size-3 shrink-0" />
          <span>
            Keep this page open — this runs here, not in the background.
          </span>
        </output>
      )}
    </Stack>
  );
}
