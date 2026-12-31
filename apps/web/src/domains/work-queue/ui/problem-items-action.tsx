import type { ProblemItem, ProblemKey } from "@cubby/schemas/problems";
import { useInfiniteQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { z } from "zod";

import {
  WorkActionDialogTrigger,
  type WorkActionProps,
} from "~/entity/work-queue/work-actions";
import { problems } from "~/integrations/tanstack-query/generated/domains/problems.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { Overlay } from "~/ui/surfaces/overlay";
import { Stack } from "~/ui/surfaces/stack";

/**
 * A Problem's guided flow over its detector items. A diagnostic's queue row
 * counts items it does not carry (a duplicate pair, a claim's claimants), so
 * the flow reads the detector's current items and renders each with its
 * domain's fix; `matches` narrows them to the row's own record.
 */
export function ProblemItemsAction<K extends ProblemKey>({
  action,
  target,
  problemKey,
  matches,
  children,
}: WorkActionProps<"item"> & {
  problemKey: K;
  matches?: (item: ProblemItem<K>, recordId: string) => boolean;
  children: (item: ProblemItem<K>, close: () => void) => ReactNode;
}) {
  return (
    <WorkActionDialogTrigger action={action}>
      {(close) => (
        <Overlay
          open
          onOpenChange={(open) => !open && close()}
          title={action.label}
          size="lg"
          cancelLabel="Done"
        >
          <ProblemItems
            problemKey={problemKey}
            recordId={target.row.id}
            matches={matches}
            close={close}
          >
            {children}
          </ProblemItems>
        </Overlay>
      )}
    </WorkActionDialogTrigger>
  );
}

/** One detector's current items, each rendered with its domain's fix. */
function ProblemItems<K extends ProblemKey>({
  problemKey,
  recordId,
  matches,
  close,
  children,
}: {
  problemKey: K;
  recordId: string | null;
  matches?: (item: ProblemItem<K>, recordId: string) => boolean;
  close: () => void;
  children: (item: ProblemItem<K>, close: () => void) => ReactNode;
}) {
  const report = useInfiniteQuery(
    problems.report.infiniteQueryOptions(
      { type: problemKey, countsOnly: false, pageSize: 100 },
      {
        pageParamSchema: z.number().int().nonnegative(),
        initialPageParam: 0,
        page: (input, pageIndex) => ({ ...input, pageIndex }),
        getNextPageParam: (last) =>
          "meta" in last && last.meta?.hasNextPage
            ? last.meta.pageIndex + 1
            : undefined,
      },
    ),
  );
  if (report.isError && !report.data)
    return (
      <InlineLoadFailure
        error={report.error}
        title={problemKey}
        onRetry={() => void report.refetch()}
      />
    );
  if (!report.data) return <p className="text-sm">Loading…</p>;
  // SAFETY: a typed report returns that detector's public items.
  const items = report.data.pages.flatMap((page) =>
    "items" in page ? page.items : [],
  ) as ProblemItem<K>[];
  const shown =
    recordId && matches
      ? items.filter((item) => matches(item, recordId))
      : items;
  if (shown.length === 0 && !report.hasNextPage && !report.isError)
    return <Description>Nothing left to fix.</Description>;
  return (
    <Stack gap="lg">
      {shown.map((item) => (
        // Detector items share no id field; their content identifies them.
        <div key={JSON.stringify(item)}>{children(item, close)}</div>
      ))}
      {report.isError && (
        <InlineLoadFailure error={report.error} title={problemKey} />
      )}
      {report.hasNextPage && (
        <Button
          type="button"
          variant="outline"
          disabled={report.isFetching}
          onClick={() => void report.fetchNextPage()}
        >
          {report.isFetchingNextPage ? "Loading…" : "Load more checks"}
        </Button>
      )}
    </Stack>
  );
}
