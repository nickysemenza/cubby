import type { ServerTreeChildStatus } from "~/entity/hooks/use-server-tree-children";
import { getAppErrorDetails } from "~/lib/error-utils";
import { Button } from "~/ui/primitives/button";
import { openErrorDetailsDialog } from "~/ui/primitives/error-details-store";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Spinner } from "~/ui/primitives/spinner";

/**
 * An expanded parent's children read, drawn after its loaded children: the
 * first page loading, a failed read (or failed deferred group) with Retry, or
 * Load more while the server reports more matching children. One line, so it
 * fits the desktop table's fixed row height.
 */
export function TreeStatusRow({ status }: { status: ServerTreeChildStatus }) {
  if (status.kind === "loading")
    return <LoadingLine label="Loading nested rows…" className="min-h-7" />;
  if (status.kind === "error") {
    const { message, diagnostics, requestId } = getAppErrorDetails(
      status.error,
    );
    return (
      <span role="alert" className="flex min-h-7 min-w-0 items-center gap-2">
        <span
          aria-hidden
          className="size-2 shrink-0 rounded-full bg-destructive"
        />
        <span className="min-w-0 truncate text-sm">
          Couldn't load nested rows.{" "}
          <span className="text-muted-foreground">{message}</span>
        </span>
        {diagnostics || requestId ? (
          <Button
            variant="ghost"
            size="xs"
            mobileSize="compact"
            onClick={(event) => {
              event.stopPropagation();
              openErrorDetailsDialog(status.error);
            }}
          >
            Technical details
          </Button>
        ) : null}
        <Button
          variant="outline"
          size="xs"
          mobileSize="compact"
          onClick={(event) => {
            event.stopPropagation();
            status.retry();
          }}
        >
          Retry
        </Button>
      </span>
    );
  }
  return (
    <span className="flex min-h-7 items-center gap-2">
      <Button
        variant="ghost"
        size="xs"
        mobileSize="compact"
        disabled={status.loading}
        onClick={(event) => {
          event.stopPropagation();
          status.loadMore();
        }}
      >
        {status.loading ? <Spinner size="sm" aria-hidden="true" /> : null}
        Load more
      </Button>
      {status.remaining !== undefined && (
        <span className="text-xs text-muted-foreground">
          {status.remaining} more
        </span>
      )}
    </span>
  );
}
