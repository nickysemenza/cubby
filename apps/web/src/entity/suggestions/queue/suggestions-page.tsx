import { runShortcode } from "@cubby/schemas/identifiers";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Page } from "~/entity/page/page";
import { FindSuggestionsDialog } from "~/entity/suggestions/find-suggestions-dialog";
import { suggestions } from "~/integrations/tanstack-query/generated/domains/suggestions.gen";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { Button } from "~/ui/primitives/button";

import { AutomaticChanges } from "./automatic-changes";
import { ProposalRows } from "./record-proposals";
import { ScopeChips } from "./scope-chips";
import { ScopedListPager } from "./scoped-list-pager";
import { SuggestionReviewProvider } from "./suggestion-review-context";
import { parseRecordParam, type SuggestionsSearch } from "./suggestions-search";
import { SweepStatusLine, useRunningSweep } from "./sweep-status";

/**
 * Automatic changes and explicitly scoped optional Suggestions.
 */
export function SuggestionsPage({
  search,
  onSearch,
}: {
  search: SuggestionsSearch;
  onSearch: (patch: Partial<SuggestionsSearch>, replace?: boolean) => void;
}) {
  const [finding, setFinding] = useState(false);
  const runningSweep = useRunningSweep(!search.sweep);
  const sweep = search.sweep ?? runningSweep;
  const scoped =
    search.status !== "automatic" &&
    !search.auditFamily &&
    Boolean(search.record || search.family || search.runId || search.sweep);
  return (
    <Page
      variant="list"
      listChrome="workbench"
      title={scoped ? "Pending suggestions" : "Changes by Cubby"}
      layout="full"
      bodyGutter="none"
      actions={
        <Button onClick={() => setFinding(true)}>Find suggestions…</Button>
      }
    >
      <FindSuggestionsDialog
        open={finding}
        onOpenChange={setFinding}
        onStarted={(runId) => onSearch({ sweep: runId, status: undefined })}
      />
      <div className="flex flex-col gap-2 px-2 py-2 md:px-4">
        {sweep ? <SweepStatusLine key={sweep} runId={sweep} /> : null}
        <ScopeChips
          record={search.record}
          onClear={() => onSearch({ record: undefined })}
        />
        {scoped ? (
          <PendingSuggestions key={JSON.stringify(search)} search={search} />
        ) : (
          <AutomaticChanges
            key={search.auditFamily ?? "all"}
            auditFamily={search.auditFamily}
            record={parseRecordParam(search.record)?.code}
          />
        )}
      </div>
    </Page>
  );
}

function PendingSuggestions({ search }: { search: SuggestionsSearch }) {
  const [offset, setOffset] = useState(0);
  const record = parseRecordParam(search.record);
  const runId = runShortcode.safeParse(search.runId ?? search.sweep).data;
  const read = useQuery(
    suggestions.list.queryOptions({
      family: search.family,
      recordEntity: record?.entity,
      recordIds: record ? [record.code] : undefined,
      runId,
      status: "pending",
      limit: 50,
      offset,
    }),
  );
  return (
    <SuggestionReviewProvider
      scope={search.record ?? runId ?? search.family ?? "pending"}
    >
      {read.error ? (
        <ErrorDisplay
          error={read.error}
          title="pending suggestions"
          onRetry={() => void read.refetch()}
        />
      ) : null}
      <ProposalRows
        data={
          read.data && {
            items: read.data.items.filter(
              (row) =>
                !search.candidate ||
                (row.family === "product_pair" &&
                  row.other?.id === search.candidate),
            ),
          }
        }
        pending={read.isPending}
        failed={read.isError}
      />
      {read.data ? (
        <ScopedListPager
          offset={offset}
          itemCount={read.data.items.length}
          totalCount={read.data.meta.totalCount}
          nextOffset={read.data.next ? offset + 50 : null}
          onOffsetChange={setOffset}
        />
      ) : null}
    </SuggestionReviewProvider>
  );
}
