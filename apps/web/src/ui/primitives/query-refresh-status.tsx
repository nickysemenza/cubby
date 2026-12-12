import { useHydrated } from "~/lib/hooks/use-hydrated";
import { Description } from "~/ui/primitives/description";

import { ErrorDisplay } from "./error-display";

/** The shell announces progress. Only a failure needs space above retained data. */
export function QueryRefreshStatus({
  error,
  onRetry,
}: {
  error?: unknown;
  onRetry?: () => void;
}) {
  const hydrated = useHydrated();
  if (!hydrated || !error) return null;
  return (
    <div className="py-2">
      <Description size="xs">
        This view may be out of date. Saved changes are retained.
      </Description>
      <ErrorDisplay error={error} title="updated data" onRetry={onRetry} />
    </div>
  );
}
