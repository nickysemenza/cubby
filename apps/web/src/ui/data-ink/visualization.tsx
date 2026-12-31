import { Suspense, type ReactNode } from "react";

import type { Icon } from "~/ui/icon";
import { EmptyState } from "~/ui/primitives/empty-state";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { Section } from "~/ui/surfaces/section";

import { ChartSkeleton } from "./chart-skeleton";

type RefreshState =
  | { refreshError?: never; onRetry?: never }
  | { refreshError: unknown; onRetry: () => void };

export type VisualizationState =
  | { status: "loading" }
  | ({ status: "empty" } & RefreshState)
  | { status: "error"; error: unknown; onRetry: () => void }
  | ({ status: "ready" } & RefreshState);

/** Current query-key data only. Never retain data from a previous record/filter. */
export function visualizationState({
  data,
  isLoading,
  error,
  empty,
  onRetry,
}: {
  data: unknown;
  isLoading: boolean;
  error: unknown;
  empty: boolean;
  onRetry: () => void;
}): VisualizationState {
  if (data !== undefined && error)
    return { status: empty ? "empty" : "ready", refreshError: error, onRetry };
  if (error) return { status: "error", error, onRetry };
  if (isLoading || data === undefined) return { status: "loading" };
  return empty ? { status: "empty" } : { status: "ready" };
}

/** Presentation only; query owners supply current-scope state and retry. */
export function Visualization({
  state,
  title,
  description,
  message,
  subMessage,
  height,
  icon: Icon,
  children,
}: {
  state: VisualizationState;
  title?: string;
  description?: string;
  message?: string;
  subMessage?: string;
  height?: number;
  icon?: Icon;
  children?: ReactNode;
}) {
  const loading = (
    <output className="block" style={{ minHeight: height }}>
      <ChartSkeleton height={height ?? 160} />
      <span className="sr-only">Loading visualization…</span>
    </output>
  );
  const body = (
    <>
      {(state.status === "ready" || state.status === "empty") &&
      state.refreshError != null ? (
        <InlineLoadFailure
          title="the latest visualization"
          error={state.refreshError}
          onRetry={state.onRetry}
        />
      ) : null}
      <div className="min-w-0">
        {state.status === "ready" ? (
          <Suspense fallback={loading}>{children}</Suspense>
        ) : state.status === "loading" ? (
          loading
        ) : state.status === "error" ? (
          <InlineLoadFailure
            error={state.error}
            title={title ?? "this visualization"}
            onRetry={state.onRetry}
          />
        ) : (
          <EmptyState
            size="page"
            icon={Icon}
            description={subMessage}
            className="justify-center"
            style={{ minHeight: height }}
          >
            {message ?? "No data to display."}
          </EmptyState>
        )}
      </div>
    </>
  );
  return title ? (
    <Section title={title} headingAs="h3" compact caption={description}>
      {body}
    </Section>
  ) : (
    <div className="min-w-0 space-y-2">{body}</div>
  );
}
