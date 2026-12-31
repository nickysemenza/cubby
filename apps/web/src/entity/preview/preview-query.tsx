import { type ReactNode, useEffect } from "react";

import { QueryRefreshStatus } from "~/ui/primitives/background-refresh-status";
import { QueryError } from "~/ui/primitives/error-display";

import { PreviewDeleted, PreviewLoading } from "./manifest-card";

export function PreviewQuery<T>({
  query,
  label,
  identity,
  children,
  onUnavailable,
}: {
  query: {
    data: T | undefined;
    isLoading: boolean;
    isError: boolean;
    isFetching?: boolean;
    error?: unknown;
    refetch: () => Promise<object>;
  };
  label: string;
  /** Known identity header preserved while loading or when a read fails/misses. */
  identity?: ReactNode;
  children: (data: NonNullable<T>) => ReactNode;
  /** Clear record-owned controls when a previously loaded preview disappears. */
  onUnavailable?: (record: undefined) => void;
}) {
  useEffect(() => {
    if (!query.data) onUnavailable?.(undefined);
  }, [onUnavailable, query.data]);

  const wrap = (body: ReactNode) =>
    identity ? (
      <div className="flex min-w-0 flex-col gap-2">
        {identity}
        {body}
      </div>
    ) : (
      body
    );

  if (query.isLoading) return wrap(<PreviewLoading />);
  if (query.isError && !query.data) {
    return wrap(<QueryError query={query} title={label} />);
  }
  if (!query.data) return wrap(<PreviewDeleted label={label} />);
  return (
    <>
      {children(query.data)}
      <QueryRefreshStatus
        retained="pane"
        error={query.isError ? query.error : undefined}
        onRetry={() => void query.refetch()}
      />
    </>
  );
}
