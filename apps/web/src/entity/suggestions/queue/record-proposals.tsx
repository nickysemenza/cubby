import type { SuggestionListRow } from "@cubby/schemas/suggestion-list";
import { useQuery } from "@tanstack/react-query";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { entityDetailLink, isShortcodeRoutedEntity } from "~/entity/entities";
import { suggestions } from "~/integrations/tanstack-query/generated/domains/suggestions.gen";
import { useSectionEmpty } from "~/ui/data-table/detail-section-state";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { useHydratedLoading } from "~/ui/hooks/use-hydrated";
import { Stack } from "~/ui/layout/stack";
import { RecordList, RecordRow } from "~/ui/records/record-list";

import { recordSuggestionScope } from "./record-scope";
import { ScopedListPager } from "./scoped-list-pager";
import {
  MobileEvidenceDisclosure,
  SuggestionActions,
} from "./suggestion-actions";
import { SuggestionEvidence } from "./suggestion-evidence";
import { SuggestionReviewProvider } from "./suggestion-review-context";
import { FAMILY_LABEL, RecordLink, WhatChanges } from "./suggestion-values";

/** Record surfaces are scopes of the queue, with the same review actions. */
export function RecordProposals({ id }: { id: string }) {
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const [positions, setPositions] = useState<
    { cursor: string; offset: number }[]
  >([]);
  const position = positions.at(-1);
  const offset = position?.offset ?? 0;
  const scope = recordSuggestionScope(id);
  const query = useQuery(
    suggestions.list.queryOptions({
      ...scope,
      cursor: position?.cursor,
      limit: 50,
    }),
  );
  const loading = useHydratedLoading(query.isLoading);
  useSectionEmpty(query.isSuccess && query.data.items.length === 0);
  return (
    <section aria-label="Pending suggestions">
      <Stack gap="sm">
        {query.error ? (
          <ErrorDisplay
            error={query.error}
            title="pending suggestions"
            onRetry={() => void query.refetch()}
          />
        ) : null}
        <SuggestionReviewProvider
          scope={id}
          onApplied={async ({ source, destination }) => {
            if (
              source.entityId === id &&
              destination.entityId !== id &&
              pathname.endsWith(`/${id}`) &&
              isShortcodeRoutedEntity(destination.entityKind)
            )
              await navigate({
                ...entityDetailLink(
                  destination.entityKind,
                  destination.entityId,
                ),
                replace: true,
              });
          }}
        >
          <RecordList
            aria-label="Record suggestions"
            state={loading ? { status: "pending" } : { status: "success" }}
            empty={
              query.error && !query.data
                ? "Pending suggestions are unavailable."
                : query.error
                  ? "No known pending suggestions."
                  : "No pending suggestions."
            }
          >
            {query.data?.items.map((row) => (
              <ScopedProposal key={row.id} row={row} />
            ))}
          </RecordList>
        </SuggestionReviewProvider>
        {query.data ? (
          <ScopedListPager
            offset={offset}
            itemCount={query.data.items.length}
            totalCount={query.data.meta.totalCount}
            nextOffset={
              query.data.next ? offset + query.data.items.length : null
            }
            onOffsetChange={(nextOffset) => {
              if (nextOffset < offset) setPositions(positions.slice(0, -1));
              else if (query.data?.next)
                setPositions([
                  ...positions,
                  { cursor: query.data.next, offset: nextOffset },
                ]);
            }}
          />
        ) : null}
      </Stack>
    </section>
  );
}
function ScopedProposal({ row }: { row: SuggestionListRow }) {
  return (
    <RecordRow
      primary={<RecordLink record={row.record} />}
      secondary={<WhatChanges row={row} />}
      trailing={FAMILY_LABEL[row.family]}
      actions={<SuggestionActions suggestion={row} />}
      detail={
        <MobileEvidenceDisclosure row={row}>
          <SuggestionEvidence row={row} />
        </MobileEvidenceDisclosure>
      }
    />
  );
}
