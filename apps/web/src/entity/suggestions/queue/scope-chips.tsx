import type { ReactNode } from "react";

import { RemoveButton } from "~/ui/forms/remove-button";

import { RecordLink } from "./suggestion-values";
import { parseRecordParam } from "./suggestions-search";

/** A list's record and Run scopes as removable chips, named by their records. */
export function ScopeChips({
  record: recordParam,
  runId,
  onClear,
}: {
  /** `<entityKind>:<SHORTCODE>`. */
  record?: string;
  runId?: string;
  onClear: (scope: "record" | "run") => void;
}) {
  const record = parseRecordParam(recordParam);
  if (!record && !runId) return null;
  const chip = (label: string, link: ReactNode, clear: () => void) => (
    <span className="inline-flex items-center gap-1 rounded-md border bg-card px-1.5 py-0.5 text-xs">
      <span className="text-muted-foreground">{label}</span>
      {link}
      <RemoveButton
        type="button"
        aria-label={`Clear ${label.toLowerCase()} scope`}
        onClick={clear}
        className="rounded-sm text-muted-foreground"
      />
    </span>
  );
  return (
    <div className="flex flex-wrap gap-1.5">
      {record
        ? chip(
            "Record",
            <RecordLink record={{ entity: record.entity, id: record.code }} />,
            () => onClear("record"),
          )
        : null}
      {runId
        ? chip(
            "Run",
            <RecordLink record={{ entity: "run", id: runId }} />,
            () => onClear("run"),
          )
        : null}
    </div>
  );
}
