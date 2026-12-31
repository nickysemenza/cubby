import type { MailCoverageRow } from "@cubby/schemas/mail-coverage";
import { mailCoverageLabel } from "@cubby/schemas/mail-coverage";
import { countLabel } from "@cubby/schemas/values/pluralize";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCount } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { Badge } from "~/ui/primitives/badge";
import { StatusText } from "~/ui/primitives/status-text";

type Search = Omit<MailCoverageRow["searches"][number], "queuePosition"> & {
  queuePosition?: number | null;
  /** Emails the search kept, where the read knows it. */
  emailCount?: number | null;
};

/** One Vendor's searches in one mailbox: each query, its status and finish time. */
export function SearchList({
  row,
}: {
  row: Pick<MailCoverageRow, "searchesCompleted" | "searchesTotal"> & {
    searches: readonly Search[];
  };
}) {
  return (
    <>
      <h3 className="text-sm font-semibold">
        Searches{" "}
        <span className="font-mono text-muted-foreground tabular-nums">
          {formatCount(row.searchesCompleted)}/{formatCount(row.searchesTotal)}
        </span>
      </h3>
      {row.searches.length ? (
        <ul className="space-y-2 text-xs">
          {row.searches.map((search) => (
            <li
              key={search.query}
              className="flex flex-wrap items-center gap-2"
            >
              <code className="break-all">{search.query}</code>
              <Badge
                variant={
                  search.state === "complete"
                    ? "positive"
                    : search.state === "in_progress"
                      ? "warning"
                      : "secondary"
                }
              >
                {mailCoverageLabel(search.state)}
              </Badge>
              {search.queuePosition != null ? (
                <span>Queue #{formatCount(search.queuePosition)}</span>
              ) : null}
              {search.completedAt ? (
                <DateDisplay timestamp={search.completedAt} />
              ) : null}
              {search.emailCount != null ? (
                <span className="tabular-nums">
                  {countLabel(search.emailCount, "email", { formatted: true })}
                </span>
              ) : null}
              {search.runId ? (
                <EntityRefLink entity="run" id={search.runId} />
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <StatusText>
          No search until the Vendor has its own website or order sender.
        </StatusText>
      )}
    </>
  );
}
