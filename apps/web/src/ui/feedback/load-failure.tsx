import { ArrowClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowClockwise";
import { WarningIcon } from "@phosphor-icons/react/dist/csr/Warning";
import { WarningOctagonIcon } from "@phosphor-icons/react/dist/csr/WarningOctagon";
import { cn } from "cn";

import { getAppErrorDetails } from "~/lib/error-utils";
import { Button } from "~/ui/primitives/button";

import { ErrorDetails } from "./error-details";
import { ErrorDisplay } from "./error-display";

/**
 * The three failure tiers, matching the native apps:
 *
 * - `LoadFailureView`: a read failed and nothing else on the page or panel
 *   can show. It replaces the content: what failed, why, and Retry.
 * - `InlineLoadFailure`: a read failed inside one section or slot whose
 *   siblings stay visible. A polite status line with Retry below it.
 * - `ActionFailureNotice`: something the member did (a save, a sync, a
 *   dispatch) failed. An alert, since it answers their action, with Retry
 *   when repeating the action is safe.
 *
 * A failed read always offers Retry; raw destructive text never stands in
 * for one of these.
 */

type FailureProps = {
  error: unknown;
  className?: string;
};

/** A read failure that replaces a page or panel's whole content. */
export function LoadFailureView({
  title,
  error,
  onRetry,
  className,
}: FailureProps & {
  /** What failed to load: "Couldn't load <title>." */
  title: string;
  onRetry: () => void;
}) {
  const { message, code, reason } = getAppErrorDetails(error);
  const opId = reason || code;
  return (
    <output
      data-slot="load-failure"
      className={cn(
        "flex w-full min-w-0 flex-col items-center justify-center gap-1 px-4 py-6 text-center text-sm text-balance",
        className,
      )}
    >
      <WarningIcon aria-hidden className="mb-1 size-5 text-warning-ink" />
      <span className="block max-w-md font-medium text-foreground">
        Couldn't load {title}.
      </span>
      <span className="block max-w-md text-xs break-words text-muted-foreground">
        {message}
        {opId ? <span className="ml-1 font-mono">{opId}</span> : null}
      </span>
      <ErrorDetails error={error} />
      <Button
        variant="outline"
        size="sm"
        className="mt-2 max-md:min-h-11"
        onClick={onRetry}
      >
        <ArrowClockwiseIcon aria-hidden />
        Retry
      </Button>
    </output>
  );
}

/** A read failure inside one section; its siblings stay visible. */
export function InlineLoadFailure({
  title,
  error,
  onRetry,
  className,
}: FailureProps & {
  /** What failed to load, when the section heading does not already say. */
  title?: string;
  onRetry: () => void;
}) {
  return (
    <ErrorDisplay
      error={error}
      title={title}
      onRetry={onRetry}
      live="status"
      className={className}
    />
  );
}

/** A failed member action: an alert answering what they just did. */
export function ActionFailureNotice({
  title = "Couldn't save",
  error,
  onRetry,
  className,
}: FailureProps & {
  /** What the action was: "Couldn't sync", "Couldn't disconnect". */
  title?: string;
  /** Offered only when repeating the action is safe. */
  onRetry?: () => void;
}) {
  const { message } = getAppErrorDetails(error);
  return (
    <div
      role="alert"
      data-slot="action-failure"
      className={cn("flex min-w-0 items-start gap-2", className)}
    >
      <WarningOctagonIcon
        aria-hidden
        className="mt-0.5 size-3.5 shrink-0 text-destructive"
      />
      <div className="flex min-w-0 flex-col items-start gap-1">
        <span className="text-sm font-medium text-destructive">{title}</span>
        <span className="text-xs break-words text-muted-foreground select-text">
          {message}
        </span>
        <ErrorDetails error={error} />
        {onRetry ? (
          <Button
            variant="outline"
            size="sm"
            className="max-md:min-h-11"
            onClick={onRetry}
          >
            Retry
          </Button>
        ) : null}
      </div>
    </div>
  );
}
