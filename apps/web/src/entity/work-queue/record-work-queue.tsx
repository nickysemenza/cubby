import {
  workQueueRecordInput,
  workExecutorOptions,
  type WorkQueueRow,
} from "@cubby/schemas/work-queue";
import {
  useMutation,
  useInfiniteQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { z } from "zod";

import { MemberSessionAction } from "~/entity/machinery/member-session-action";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { useHydrated } from "~/ui/hooks/use-hydrated";
import { Button } from "~/ui/primitives/button";

import { WorkActions } from "./work-actions";
import { GapChip, OwnerPill } from "./work-queue-display";

const EMPTY_ROWS: WorkQueueRow[] = [];

function MemberDecisionActions({ row }: { row: WorkQueueRow }) {
  const basis = row.memberDecision;
  const queryClient = useQueryClient();
  const decision = useMutation(machinery.decide.mutationOptions());
  if (!basis || row.entity !== "email" || !row.id) return null;
  const id = row.id;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1">
      {basis.actions.map((action) => (
        <Button
          key={`${action.channel}:${action.kind}:${action.label}`}
          type="button"
          size="xs"
          variant="outline"
          disabled={decision.isPending || decision.isSuccess}
          onClick={() =>
            decision.mutate(
              {
                entity: "email",
                id,
                decisions: [
                  {
                    channel: action.channel,
                    kind: action.kind,
                    subject: action.subject,
                    field: action.field,
                    ...(action.value === undefined
                      ? {}
                      : { value: action.value }),
                  },
                ],
                basis,
              },
              {
                onError: () =>
                  void invalidateOperationTags(queryClient, ripple.runOnly),
              },
            )
          }
        >
          {action.label}
        </Button>
      ))}
      {decision.isSuccess ? (
        <output className="text-xs text-muted-foreground">Answered</output>
      ) : null}
      {decision.error ? (
        <ErrorDisplay
          error={decision.error}
          title="this Purchase-link choice"
          live="alert"
          onRetry={() => {
            decision.reset();
            void invalidateOperationTags(queryClient, ripple.runOnly);
          }}
        />
      ) : null}
    </span>
  );
}

/** The record's own Work queue rows; empty until hydrated and while loading. */
export function useRecordWorkQueue(id: string, enabled = true) {
  const hydrated = useHydrated();
  const input = workQueueRecordInput.safeParse({ id });
  const result = useInfiniteQuery({
    ...workQueue.forRecord.infiniteQueryOptions(input.data ?? { id }, {
      initialPageParam: null,
      pageParamSchema: z.string().nullable(),
      page: (request, cursor) => (cursor ? { ...request, cursor } : request),
      getNextPageParam: (page) => page.meta.nextCursor ?? undefined,
    }),
    enabled: enabled && hydrated && input.success,
  });
  return {
    rows: result.data
      ? [
          ...new Map(
            result.data.pages
              .flatMap((page) => page.items)
              .map((row) => [row.key, row]),
          ).values(),
        ]
      : EMPTY_ROWS,
    hasNextPage: result.hasNextPage,
    loadMore: result.fetchNextPage,
    loading: result.isFetchingNextPage,
    error: result.isError ? result.error : null,
  };
}

/**
 * One Work queue row's failed checks (or reason), actions and owner; `inline`
 * keeps them on one line for a chip.
 */
export function RecordWorkQueueRow({
  row,
  inline = false,
}: {
  row: WorkQueueRow;
  inline?: boolean;
}) {
  return (
    <div
      className={
        inline
          ? "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"
          : "grid min-w-0 gap-1"
      }
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        {row.gaps.length > 0
          ? row.gaps.map((gap) => <GapChip key={gap.check} gap={gap} />)
          : row.reason}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <MemberDecisionActions row={row} />
        <WorkActions actions={row.actions} target={{ scope: "item", row }} />
        <span className="text-xs text-muted-foreground">
          {
            workExecutorOptions.find((option) => option.value === row.executor)
              ?.label
          }
        </span>
        <OwnerPill owners={row.owners} shared={row.shared} />
        {row.executor === "agent" && row.id ? (
          <MemberSessionAction record={row.id} />
        ) : null}
      </div>
    </div>
  );
}
