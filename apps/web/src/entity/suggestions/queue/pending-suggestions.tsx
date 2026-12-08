import { runShortcode } from "@cubby/schemas/identifiers";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { suggestions } from "~/integrations/tanstack-query/generated/domains/suggestions.gen";
import { ErrorDisplay } from "~/ui/primitives/error-display";

import { ProposalRows } from "./record-proposals";
import { ScopedListPager } from "./scoped-list-pager";
import { SuggestionReviewProvider } from "./suggestion-review-context";
import { parseRecordParam, type SuggestionsSearch } from "./suggestions-search";

/** Pending Suggestions within an explicit record, family, Run or Sweep scope. */
export function PendingSuggestions({ search }: { search: SuggestionsSearch }) {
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
        data={read.data}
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
