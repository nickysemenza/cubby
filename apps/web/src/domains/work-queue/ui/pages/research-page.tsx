import { entityRoster } from "@cubby/schemas/entity-roster";
import type { WorkResearchRow } from "@cubby/schemas/work-queue";
import { useMutation, useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { useState } from "react";

import {
  handoffGroup,
  type ResearchActionRequest,
  type ResearchActionState,
  ResearchTable,
} from "~/domains/work-queue/ui/research-table";
import { Page } from "~/entity/page/page";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatCount } from "~/lib/number-format";
import { SearchField } from "~/ui/forms/search-field";
import { Button, buttonVariants } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QueryError } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { PrevNextButtons } from "~/ui/surfaces/prev-next-buttons";

const researchRoute = getRouteApi("/_authenticated/work/research");
const tabs = [
  { id: "open", label: "Open" },
  { id: "history", label: "History" },
] as const;
const pageSize = 25;

function ResearchSearch({
  query,
  onSearch,
}: {
  query: string;
  onSearch: (query: string | undefined) => void;
}) {
  const [draft, setDraft] = useState(query);
  return (
    <search className="min-w-0">
      <form
        className="flex min-w-0 items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          onSearch(draft.trim().slice(0, 200) || undefined);
        }}
      >
        <SearchField
          className="w-56 min-w-0 flex-1"
          label="Find a record"
          value={draft}
          onChange={setDraft}
          onClear={() => {
            setDraft("");
            onSearch(undefined);
          }}
        />
        <Button variant="outline" type="submit">
          Search
        </Button>
      </form>
    </search>
  );
}

export function ResearchPage() {
  const search = researchRoute.useSearch();
  const navigate = researchRoute.useNavigate();
  const view = search.view ?? "open";
  const pageIndex = search.pageIndex ?? 0;
  const { entity, query } = search;
  const hydrated = useHydrated();
  // Keep the pageable quality read out of the route's SSR response stream.
  const records = useQuery({
    ...workQueue.research.queryOptions(search),
    enabled: hydrated,
    retry: false,
  });
  const researchAction = useMutation(
    workQueue.researchAction.mutationOptions(),
  );
  const [settlement, setSettlement] = useState<ResearchActionState | null>(
    null,
  );

  function changePage(index: number) {
    void navigate({ search: { ...search, pageIndex: index || undefined } });
  }

  function setQuery(next: string | undefined) {
    void navigate({ search: { ...search, query: next, pageIndex: undefined } });
  }

  async function requestAction(
    row: WorkResearchRow,
    request: ResearchActionRequest,
  ) {
    if (researchAction.isPending) return;
    const context = { rowId: row.id, group: handoffGroup(row) };
    setSettlement({ ...context, status: "pending", action: request.action });
    try {
      const result = await researchAction.mutateAsync(request);
      if (!result.accepted) {
        setSettlement({
          ...context,
          status: "error",
          error: new Error(
            "This action is no longer available. Check the current next step.",
          ),
        });
      } else {
        setSettlement({
          ...context,
          status: "accepted",
          action: request.action,
        });
      }
    } catch (error) {
      setSettlement({ ...context, status: "error", error });
    }
  }

  const total = records.data?.totalCount ?? 0;
  return (
    <Page variant="list" title="Research" layout="full" bodyGutter="standard">
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <nav aria-label="Research views" className="flex items-center gap-1">
            {tabs.map((tab) => (
              <Link
                key={tab.id}
                to="/work/research"
                activeOptions={{ exact: true }}
                search={{
                  entity,
                  query,
                  view: tab.id === "open" ? undefined : tab.id,
                }}
                className={buttonVariants({
                  variant: view === tab.id ? "secondary" : "ghost",
                })}
                aria-current={view === tab.id ? "page" : undefined}
              >
                {tab.label}
              </Link>
            ))}
          </nav>
          <ResearchSearch
            key={query ?? ""}
            query={query ?? ""}
            onSearch={setQuery}
          />
        </div>
        {entity && (
          <div className="flex flex-wrap items-center gap-x-2">
            <span className="text-sm font-medium">
              {entityRoster[entity].plural}
            </span>
            <Link
              to="/work/research"
              search={{ view: search.view, query }}
              className={buttonVariants({ variant: "ghost", size: "sm" })}
            >
              Show all record types
            </Link>
          </div>
        )}
        {records.isError && (
          <QueryError title="Couldn’t load research" query={records} />
        )}
        {!hydrated || records.isPending ? (
          <div className="space-y-2">
            <output className="sr-only">Loading research</output>
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </div>
        ) : (
          records.data && (
            <>
              {records.data.items.length > 0 ? (
                <ResearchTable
                  key={JSON.stringify([view, entity, query, pageIndex])}
                  rows={records.data.items}
                  actionState={settlement}
                  onAction={(row, request) => void requestAction(row, request)}
                />
              ) : (
                <EmptyState size="page">
                  {query || entity
                    ? "No matching research records."
                    : view === "history"
                      ? "No resolved research yet."
                      : "No open research."}
                </EmptyState>
              )}
              {(pageIndex > 0 || total > pageSize) && (
                <nav
                  aria-label="Research pages"
                  className="flex items-center justify-end gap-2"
                >
                  <PrevNextButtons
                    previous={{
                      label: "Previous page",
                      disabled: pageIndex === 0,
                      onClick: () => changePage(pageIndex - 1),
                    }}
                    next={{
                      label: "Next page",
                      disabled: (pageIndex + 1) * pageSize >= total,
                      onClick: () => changePage(pageIndex + 1),
                    }}
                  >
                    <span
                      className="text-xs text-muted-foreground"
                      aria-live="polite"
                    >
                      {records.data.items.length > 0 && (
                        <>
                          {formatCount(pageIndex * pageSize + 1)}–
                          {formatCount(
                            pageIndex * pageSize + records.data.items.length,
                          )}{" "}
                          of{" "}
                        </>
                      )}
                      {formatCount(total)} records
                    </span>
                  </PrevNextButtons>
                </nav>
              )}
            </>
          )
        )}
      </div>
    </Page>
  );
}
