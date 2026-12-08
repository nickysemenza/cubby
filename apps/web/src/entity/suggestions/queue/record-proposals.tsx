import type { SuggestionListRow } from "@cubby/schemas/suggestion-list";
import { useQuery } from "@tanstack/react-query";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { entityDetailLink, isShortcodeRoutedEntity } from "~/entity/entities";
import { suggestions } from "~/integrations/tanstack-query/generated/domains/suggestions.gen";
import { useHydratedLoading } from "~/lib/hooks/use-hydrated";
import { useSectionEmpty } from "~/ui/data-ink/table/detail-section-state";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Stack } from "~/ui/surfaces/stack";

import {
  recordSuggestionPage,
  RECORD_SUGGESTION_PAGE_SIZE,
} from "./record-scope";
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
  const [offset, setOffset] = useState(0);
  const query = useQuery(
    suggestions.list.queryOptions(recordSuggestionPage(id, offset)),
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
          <ProposalRows
            data={query.data}
            pending={loading}
            failed={!!query.error}
          />
        </SuggestionReviewProvider>
        {query.data ? (
          <ScopedListPager
            offset={offset}
            itemCount={query.data.items.length}
            totalCount={query.data.meta.totalCount}
            nextOffset={
              query.data.next ? offset + RECORD_SUGGESTION_PAGE_SIZE : null
            }
            onOffsetChange={setOffset}
          />
        ) : null}
      </Stack>
    </section>
  );
}
export function ProposalRows({
  data,
  pending,
  failed,
}: {
  data: { items: readonly SuggestionListRow[] } | undefined;
  pending: boolean;
  failed: boolean;
}) {
  return (
    <RecordList
      aria-label="Pending suggestions"
      state={pending ? { status: "pending" } : { status: "success" }}
      empty={
        failed && !data
          ? "Pending suggestions are unavailable."
          : failed
            ? "No known pending suggestions."
            : "No pending suggestions."
      }
    >
      {data?.items.map((row) => (
        <ScopedProposal key={row.id} row={row} />
      ))}
    </RecordList>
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
