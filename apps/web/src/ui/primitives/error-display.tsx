import { fillCopy, SHARED_COPY } from "@cubby/schemas/values/shared-copy";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { getAppErrorDetails } from "~/lib/error-utils";
import { ErrorIcon } from "~/ui/icons/error.gen";
import { RefreshIcon } from "~/ui/icons/refresh.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Button } from "~/ui/primitives/button";
import { LoadingLine } from "~/ui/primitives/loading-line";

import { ErrorDetails } from "./error-details";

interface InlineLoadFailureProps {
  error: unknown;
  className?: string;
  /**
   * Names what failed to load: the headline reads "Couldn't load <title>."
   * and the raw error message becomes the secondary reason line. Omitted,
   * the raw message is the headline itself.
   */
  title?: string;
  /** Renders a plain green Retry button with a refresh icon. */
  onRetry?: () => void;
  /** Keeps the failure visible while a retry runs. */
  isRetrying?: boolean;
  /**
   * `status` by default so sections failing on mount do not interrupt with
   * one alert each; pass `alert` when a user-triggered read fails.
   */
  live?: "status" | "alert";
}

function SignInRecoveryLink() {
  return (
    <Button
      variant="link"
      size="sm"
      className="px-0"
      render={<Link to="/auth/$authView" params={{ authView: "sign-in" }} />}
      nativeButton={false}
    >
      Sign in
    </Button>
  );
}

/**
 * A read failure inside one section or slot whose siblings stay visible.
 * Matches Apple's `InlineLoadFailure`: amber warning triangle, amber message,
 * small mono technical IDs with Details / Copy / Sentry actions, then a plain
 * green Retry with a refresh icon and a Retrying state. No box.
 */
export function InlineLoadFailure({
  error,
  className,
  title,
  onRetry,
  isRetrying = false,
  live = "status",
}: InlineLoadFailureProps) {
  const { code, message } = getAppErrorDetails(error);
  const headline = title
    ? fillCopy(SHARED_COPY.failure.couldNotLoad, { title })
    : message;
  const reasonText = title ? message : undefined;

  return (
    <div
      role={live}
      data-slot="inline-load-failure"
      className={cn("flex min-w-0 items-start gap-2", className)}
    >
      <WarningIcon
        aria-hidden
        className="mt-1 size-4 shrink-0 text-warning-ink"
      />
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
        <span
          className={cn(
            "text-sm break-words text-warning-ink select-text",
            title && "font-medium",
          )}
        >
          {headline}
        </span>
        {reasonText ? (
          <span className="text-xs break-words text-warning-ink select-text">
            {reasonText}
          </span>
        ) : null}
        <ErrorDetails error={error} />
        {code === "UNAUTHORIZED" || onRetry ? (
          <div className="flex flex-wrap items-center gap-2">
            {code === "UNAUTHORIZED" ? <SignInRecoveryLink /> : null}
            {onRetry ? (
              <Button
                type="button"
                variant="link"
                size="sm"
                className="px-0"
                disabled={isRetrying}
                onClick={onRetry}
              >
                <RefreshIcon aria-hidden className="size-3" />
                {SHARED_COPY.failure.retry}
              </Button>
            ) : null}
            {isRetrying ? (
              <LoadingLine label={SHARED_COPY.loading.retrying} />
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
}: Omit<InlineLoadFailureProps, "error" | "onRetry" | "isRetrying"> & {
  query: { error?: unknown; refetch: () => unknown; isFetching?: boolean };
}) {
  return (
    <InlineLoadFailure
      {...props}
      error={query.error}
      isRetrying={Boolean(query.isFetching)}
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
  isRetrying = false,
  className,
}: FailureProps & {
  /** What failed to load: "Couldn't load <title>." */
  title: string;
  onRetry: () => void;
  isRetrying?: boolean;
}) {
  const { message, code } = getAppErrorDetails(error);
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
        {fillCopy(SHARED_COPY.failure.couldNotLoad, { title })}
      </span>
      <span className="block max-w-md text-xs break-words text-muted-foreground select-text">
        {message}
      </span>
      <ErrorDetails error={error} align="center" />
      <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
        {code === "UNAUTHORIZED" ? <SignInRecoveryLink /> : null}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={isRetrying}
          onClick={onRetry}
        >
          <RefreshIcon aria-hidden />
          {SHARED_COPY.failure.retry}
        </Button>
        {isRetrying ? (
          <LoadingLine label={SHARED_COPY.loading.retrying} />
        ) : null}
      </div>
    </output>
  );
}

/** A failed member action: an alert answering what they just did. */
export function ActionFailureNotice({
  title = SHARED_COPY.failure.couldNotSave,
  error,
  messages,
  onRetry,
  className,
}: {
  /** What the action was: "Couldn't sync", "Couldn't disconnect". */
  title?: string;
  /** Structured failure (carries message and optional technical diagnostics). */
  error?: unknown;
  /**
   * Explicit refusal reasons (e.g. a form's lifecycle blockers) shown in full
   * rather than reduced to one message line.
   */
  messages?: readonly string[];
  /** Offered only when repeating the action is safe. */
  onRetry?: () => void;
  className?: string;
}) {
  const detail = error != null ? getAppErrorDetails(error) : null;
  const explicitLines = messages
    ? Array.from(new Set(messages.filter(Boolean)))
    : [];
  const lines =
    explicitLines.length > 0 ? explicitLines : detail ? [detail.message] : [];

  if (lines.length === 0 && error == null) return null;

  return (
    <div
      role="alert"
      data-slot="action-failure"
      className={cn("flex min-w-0 items-start gap-2", className)}
    >
      <ErrorIcon aria-hidden className="mt-1 size-4 shrink-0 text-destructive" />
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
        <span className="text-sm font-medium text-destructive">{title}</span>
        {lines.length === 1 ? (
          <span className="text-xs break-words text-foreground select-text">
            {lines[0]}
          </span>
        ) : lines.length > 1 ? (
          <ul className="list-disc space-y-1 pl-4 text-xs break-words text-foreground select-text">
            {lines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : null}
        {error != null ? <ErrorDetails error={error} /> : null}
        {detail?.code === "UNAUTHORIZED" || onRetry ? (
          <div className="flex flex-wrap items-center gap-2">
            {detail?.code === "UNAUTHORIZED" ? <SignInRecoveryLink /> : null}
            {onRetry ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onRetry}
              >
                <RefreshIcon aria-hidden />
                {SHARED_COPY.failure.retry}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
