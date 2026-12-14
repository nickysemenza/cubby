import type { ReactNode } from "react";

import type { ParseDrift } from "~/lib/parse-drift";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { formatAmounts } from "~/ui/primitives/format-amount";

/** Show only changes. An empty suggestion removes a saved value. */
export function ParseSuggestion({
  drift,
  name,
  amount,
  modifier,
  children,
  editing = false,
}: {
  drift: ParseDrift;
  name: string;
  amount: string;
  modifier?: string | null;
  children?: ReactNode;
  editing?: boolean;
}) {
  const changes = [
    { label: "Ingredient", before: name, after: drift.name },
    {
      label: "Amount",
      before: amount,
      after: drift.amounts === null ? null : formatAmounts(drift.amounts),
    },
    { label: "Note", before: modifier, after: drift.modifier },
  ].filter((change) => change.after !== null);
  if (!changes.length) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-2 bg-muted/60 px-3 py-2 text-xs text-foreground">
      <div className="min-w-0 grow basis-72">
        <p className="font-medium">Cubby reads the original line differently</p>
        <StaticTable
          aria-label="Suggested recipe changes"
          rows={changes}
          rowKey={(change) => change.label}
          headClassName="px-1 whitespace-normal"
          cellClassName="px-1 align-top whitespace-normal [overflow-wrap:anywhere]"
          columns={[
            {
              id: "field",
              header: "Field",
              width: "28%",
              rowHeader: true,
              cell: (change) => change.label,
            },
            {
              id: "before",
              header: editing ? "In form" : "Saved",
              cell: (change) => change.before || "None",
            },
            {
              id: "after",
              header: "Suggested",
              cell: (change) =>
                change.after || `Remove ${change.label.toLowerCase()}`,
            },
          ]}
        />
      </div>
      {children}
    </div>
  );
}
