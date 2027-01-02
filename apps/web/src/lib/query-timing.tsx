import { cn } from "cn";
import type { FC } from "react";

import { formatCount } from "~/lib/number-format";
import { TimeIcon } from "~/ui/icons/time.gen";

export interface QueryTiming {
  durationMs: number | null;
  isFresh: boolean;
}

interface QueryTimingIndicatorProps {
  timing: QueryTiming;
  className?: string;
}

export const QueryTimingIndicator: FC<QueryTimingIndicatorProps> = ({
  timing,
  className,
}) => {
  if (timing.durationMs === null) {
    return null;
  }

  const displayText = timing.isFresh
    ? `Loaded in ${formatCount(timing.durationMs)}ms`
    : "From cache";

  return (
    <span
      className={cn(
        "flex items-center gap-1 text-xs text-muted-foreground tabular-nums",
        className,
      )}
    >
      <TimeIcon className="size-3" aria-hidden="true" />
      {displayText}
    </span>
  );
};
