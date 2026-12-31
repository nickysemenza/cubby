import { SHARED_COPY } from "@cubby/schemas/values/shared-copy";
import { cn } from "cn";

import { Spinner } from "~/ui/primitives/spinner";

/**
 * The one inline loading line: a decorative spinner and a sentence naming
 * what loads, announced once as a polite status. Skeletons stand in for a
 * page or list; this is for a slot, a dialog body or a "Loading more…" row.
 */
export function LoadingLine({
  label = SHARED_COPY.loading.label,
  align = "start",
  className,
}: {
  /** What loads, as a sentence: "Loading labels…". */
  label?: string;
  /** `center` fills a panel or dialog body; `start` sits in a row. */
  align?: "start" | "center";
  className?: string;
}) {
  return (
    <output
      className={cn(
        "flex min-w-0 items-center gap-2 text-xs text-muted-foreground",
        align === "center" && "justify-center p-4",
        className,
      )}
    >
      <Spinner size="sm" />
      <span className="min-w-0 truncate">{label}</span>
    </output>
  );
}
