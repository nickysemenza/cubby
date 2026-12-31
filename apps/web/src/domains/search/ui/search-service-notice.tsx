import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";

import { SEARCH_DEADLINE_LABEL, SearchDeadlineError } from "./search-deadline";

export function SearchServiceNotice({
  visible,
  title,
  error,
  status,
  reason,
  detail,
  onRetry,
}: {
  visible: boolean;
  title: string;
  error: unknown;
  status?: "ready" | "unavailable";
  reason?: string;
  detail?: string;
  onRetry: () => void;
}) {
  if (!visible) return null;
  if (error instanceof SearchDeadlineError) {
    return (
      <output className="flex items-center justify-between gap-2 rounded-sm border border-border/80 px-3 py-2 text-xs">
        <span>
          {title} did not finish within {SEARCH_DEADLINE_LABEL}. Results are
          incomplete.
        </span>
        <button
          type="button"
          onClick={onRetry}
          className="shrink-0 font-medium text-primary hover:underline"
        >
          Retry
        </button>
      </output>
    );
  }
  if (error) {
    return <InlineLoadFailure error={error} title={title} onRetry={onRetry} />;
  }
  if (status === "unavailable") {
    return (
      <div className="rounded-sm border border-border/80 bg-muted/20 px-3 py-2">
        <Row align="center" justify="between" gap="sm">
          <Description size="xs">
            {title} is temporarily unavailable
            {reason ? ` (${reason})` : ""}.
          </Description>
          <button
            type="button"
            onClick={onRetry}
            className="shrink-0 text-xs font-medium text-primary hover:underline"
          >
            Retry
          </button>
        </Row>
        {detail ? (
          <Disclosure
            trace
            summary="Technical details"
            className="text-xs text-muted-foreground"
          >
            <pre className="break-words whitespace-pre-wrap">{detail}</pre>
          </Disclosure>
        ) : null}
      </div>
    );
  }
  return null;
}
