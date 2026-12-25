import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { getAppErrorDetails } from "~/lib/error-utils";
import { ErrorIcon } from "~/ui/icons/error.gen";
import { RefreshIcon } from "~/ui/icons/refresh.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Button } from "~/ui/primitives/button";

import { ErrorDetails } from "./error-details";

interface ErrorDisplayProps {
  error: unknown;
  className?: string;
  /**
   * Names what failed to load: the headline reads "Couldn't load <title>."
   * and the raw error message becomes the secondary reason line. Omitted,
   * the raw message is the headline itself (a bare failed page/mutation,
   * where there is no narrower "this section" to name).
   */
  title?: string;
  /** Renders an outline `sm` Retry button wired to this handler. */
  onRetry?: () => void;
  /**
   * `alert` for a failure that follows a member action (a save, a run). A
   * read that fails on mount is a polite `status`, so a page whose sections
   * fail together does not interrupt with one alert per section.
   */
  live?: "status" | "alert";
}

/**
 * A destructive dot, a plain-language line, and the error's own code/reason
 * in mono — the ledger's quiet way of marking a failed read. Callers that
 * already render their own retry control alongside this (most of the app)
 * simply omit `onRetry`.
 */
export function ErrorDisplay({
  error,
  className,
  title,
  onRetry,
  live = "status",
}: ErrorDisplayProps) {
  const { code, reason, message } = getAppErrorDetails(error);

  const headline = title ? `Couldn't load ${title}.` : message;
  // Once `title` claims the headline, the raw message becomes the reason
  // line; without a title the message already is the headline, so only the
  // operation code/reason (if any) rides along.
  const reasonText = title ? message : undefined;
  const opId = reason || code;

  return (
    <div role={live} className={cn("flex items-start gap-2.5", className)}>
      <span
        aria-hidden
        className="mt-1.5 size-2 shrink-0 rounded-full bg-destructive"
      />
      <div className="flex min-w-0 flex-col items-start gap-1">
        <span className="text-sm text-foreground">{headline}</span>
        {reasonText || opId ? (
          <span className="text-xs text-muted-foreground">
            {reasonText}
            {reasonText && opId ? " " : null}
            {opId ? <span className="font-mono">{opId}</span> : null}
          </span>
        ) : null}
        <ErrorDetails error={error} />
        {code === "UNAUTHORIZED" || onRetry ? (
          <div className="flex items-center gap-2">
            {code === "UNAUTHORIZED" ? (
              <Button
                variant="link"
                size="sm"
                render={
                  <Link to="/auth/$authView" params={{ authView: "sign-in" }} />
                }
                nativeButton={false}
              >
                Sign in
              </Button>
            ) : null}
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
        ) : null}
      </div>
    </div>
  );
}

/** A failed read, with a Retry that refetches the same query. */
export function QueryError({
  query,
  ...props
}: Omit<ErrorDisplayProps, "error" | "onRetry"> & {
  query: { error?: unknown; refetch: () => unknown };
}) {
  return (
    <ErrorDisplay
      {...props}
      error={query.error}
      onRetry={() => void query.refetch()}
    />
  );
}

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
        <RefreshIcon aria-hidden />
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
      <ErrorIcon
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
