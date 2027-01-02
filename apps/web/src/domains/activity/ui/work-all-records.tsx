import {
  type DataCheck,
  dataCheckLabel,
  dataChecksByEntity,
  dataCheckWeight,
  type DataQuality,
} from "@cubby/schemas/data-quality";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { dataTypeLabel } from "@cubby/schemas/usda-food";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { type RefObject, useEffect, useRef, useState } from "react";

import type {
  WorkRecordBrowseItem,
  WorkRecordCountsOut,
} from "~/domains/work/work-records.contract";
import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { CheckOutcome } from "~/entity/display/check-outcome";
import {
  browserEntityDetailLink,
  EntityIcon,
  entityLabel,
  entityPluralLabel,
} from "~/entity/entity-identity";
import { entityListFor } from "~/entity/entity-list-query";
import { useEntityDisplayImage } from "~/entity/entity-media/entity-display-images";
import type { ListEntity } from "~/entity/model/list-contracts";
import { usdaFood } from "~/integrations/tanstack-query/generated/domains/usdaFood.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { workRecords } from "~/integrations/tanstack-query/generated/domains/workRecords.gen";
import { useScopedHotkeys } from "~/lib/hooks/use-scoped-hotkeys";
import { formatCount } from "~/lib/number-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { DomainDot } from "~/ui/domain/icon-tile";
import { Picker } from "~/ui/forms/picker";
import { SearchField } from "~/ui/forms/search-field";
import { BackIcon } from "~/ui/icons/back.gen";
import { CheckIcon } from "~/ui/icons/check.gen";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronLeftIcon } from "~/ui/icons/chevron-left.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { ErrorIcon } from "~/ui/icons/error.gen";
import { InfoIcon } from "~/ui/icons/info.gen";
import { OpenIcon } from "~/ui/icons/open.gen";
import { UsdaFoodIcon } from "~/ui/icons/usda-food.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Button } from "~/ui/primitives/button";
import { QueryError } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";

import {
  browseItemFromEntityRow,
  browseItemFromUsdaRow,
  directListSearchFilter,
  formatPeekRecord,
  isListEntity,
  isScoredEntity,
  keyFactDisplay,
  listProjectionFields,
  parsePeekRecord,
  recordChecksSummary,
  recordScoreSummary,
  recordWorkSummary,
  typeChecklistRows,
  WORK_ALL_RECORDS_PAGE_SIZE,
  WORK_RECORD_GROUPS,
  WORK_RECORD_ORDER,
  workRecordTypeLabel,
  type WorkAllRecordsEntity,
  type WorkAllRecordsSearch,
  type WorkAllRecordsSubView,
} from "./work-all-records-model";

export { WORK_RECORD_ORDER, type WorkAllRecordsSearch };

type WorkAllRecordsProps = {
  /** URL-backed search state owned by the `/work` route. */
  search: WorkAllRecordsSearch;
  /** Update URL search params (`replace` for keystrokes/paging). */
  onSearch: (patch: Partial<WorkAllRecordsSearch>, replace?: boolean) => void;
  /** Jump from a peeked record's open Work item into the Queue tab. */
  onOpenInQueue?: (target: {
    entity: ListEntity;
    id: string;
    item?: string;
  }) => void;
  /** Report the verified total record count (e.g. for the parent's tab badge). */
  onTotalCountChange?: (total: number | undefined) => void;
};

type SearchPatch = (
  patch: Partial<WorkAllRecordsSearch>,
  replace?: boolean,
) => void;

function ChecksBadge({ item }: { item: WorkRecordBrowseItem }) {
  const summary = recordChecksSummary(item);
  const Icon =
    summary.tone === "ok"
      ? CheckIcon
      : summary.tone === "bad"
        ? ErrorIcon
        : summary.tone === "wait"
          ? WarningIcon
          : InfoIcon;
  const toneClass =
    summary.tone === "ok"
      ? "text-positive"
      : summary.tone === "bad"
        ? "text-destructive"
        : summary.tone === "wait"
          ? "text-warning-ink"
          : "text-muted-foreground";
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 text-xs whitespace-nowrap",
        toneClass,
      )}
    >
      <Icon aria-hidden className="size-3.5 shrink-0" />
      <span>{summary.label}</span>
    </span>
  );
}

function ScoreCell({ item }: { item: WorkRecordBrowseItem }) {
  const { score } = recordScoreSummary(item);
  if (score == null) {
    return (
      <span className="font-mono text-xs text-muted-foreground tabular-nums">
        <span aria-hidden>—</span>
        <span className="sr-only">Blank</span>
      </span>
    );
  }
  const toneClass =
    item.dataQuality?.status === "defect"
      ? "text-destructive"
      : item.dataQuality?.halved || score < 60
        ? "text-urgency"
        : item.dataQuality?.status === "needs_data"
          ? "text-warning-ink"
          : item.dataQuality?.status === "complete"
            ? "text-positive"
            : "text-foreground-strong";
  return (
    <span
      className={cn("font-mono text-xs font-medium tabular-nums", toneClass)}
    >
      {score}
    </span>
  );
}

function TypeChecklistTable({ entity }: { entity: WorkAllRecordsEntity }) {
  const rows = typeChecklistRows(entity);
  if (rows.length === 0) {
    return (
      <p className="rounded-well border border-hairline-soft bg-well px-3 py-2 text-xs text-muted-foreground">
        No checklist rules are declared for {workRecordTypeLabel(entity)} yet.
      </p>
    );
  }
  const columns: StaticTableColumn<(typeof rows)[number]>[] = [
    {
      id: "check",
      header: "Check",
      cell: (row) => (
        <span className="font-medium text-foreground-strong">{row.label}</span>
      ),
    },
    {
      id: "weight",
      header: "Counts as",
      cellClassName: "whitespace-nowrap text-muted-foreground",
      cell: (row) => row.weightLabel,
    },
    {
      id: "failsWhen",
      header: "Fails when",
      cell: (row) => row.message,
    },
  ];
  return (
    <StaticTable
      rows={rows}
      columns={columns}
      rowKey={(row) => row.check}
      containerClassName="rounded-well border border-hairline-soft bg-sheet"
      className="text-xs"
    />
  );
}

function TypeSidebar({
  counts,
  countsLoading,
  selectedType,
  onSelectType,
}: {
  counts: WorkRecordCountsOut | undefined;
  countsLoading: boolean;
  selectedType: WorkAllRecordsEntity | undefined;
  onSelectType: (type: WorkAllRecordsEntity | undefined) => void;
}) {
  return (
    <nav
      aria-label="Record types"
      className="hidden border-r border-hairline-soft pr-3 lg:block"
    >
      <button
        type="button"
        aria-current={!selectedType ? "true" : undefined}
        onClick={() => onSelectType(undefined)}
        className={cn(
          "flex min-h-8 w-full items-center gap-2 rounded-control px-2 py-1 text-left text-sm transition-colors",
          !selectedType
            ? "bg-fill-2 font-semibold text-foreground-strong"
            : "text-foreground hover:bg-fill-1",
        )}
      >
        <span className="min-w-0 flex-1 truncate">All types</span>
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          {counts ? formatCount(counts.totalKnown) : countsLoading ? "…" : "—"}
        </span>
      </button>

      {WORK_RECORD_GROUPS.map((group) => (
        <div key={group.id} className="mt-3">
          <h3 className="flex items-center gap-1.5 px-2 py-1 text-xs font-medium text-muted-foreground">
            {group.domain ? (
              <DomainDot domain={group.domain} className="size-[6px]" />
            ) : null}
            <span>{group.label}</span>
          </h3>
          <ul>
            {group.entities.map((entity) => {
              const active = selectedType === entity;
              const usdaUnavailable =
                entity === "usda-food" &&
                counts !== undefined &&
                !counts.usdaLinked.available;
              const count =
                entity === "usda-food"
                  ? counts?.usdaLinked.available
                    ? counts.usdaLinked.count
                    : null
                  : counts?.counts[entity];
              return (
                <li key={entity}>
                  <button
                    type="button"
                    aria-current={active ? "true" : undefined}
                    onClick={() => onSelectType(entity)}
                    className={cn(
                      "flex min-h-7 w-full items-center gap-2 rounded-control px-2 py-1 text-left text-sm transition-colors",
                      active
                        ? "bg-fill-2 font-semibold text-foreground-strong"
                        : "text-foreground hover:bg-fill-1",
                    )}
                  >
                    <EntityIcon
                      entity={entity}
                      className="size-3.5 shrink-0"
                      aria-hidden
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {workRecordTypeLabel(entity)}
                    </span>
                    {usdaUnavailable ? (
                      <span
                        title={
                          counts.usdaLinked.error ??
                          "Linked USDA foods unavailable"
                        }
                        className="inline-flex items-center text-warning-ink"
                      >
                        <WarningIcon aria-hidden className="size-3.5" />
                        <span className="sr-only">Unavailable</span>
                      </span>
                    ) : (
                      <span className="font-mono text-xs text-muted-foreground tabular-nums">
                        {count !== undefined && count !== null
                          ? formatCount(count)
                          : countsLoading
                            ? "…"
                            : "—"}
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}

function PaginationBar({
  pageIndex,
  pageSize,
  totalCount,
  itemCount,
  hasNextPage,
  onPageChange,
}: {
  pageIndex: number;
  pageSize: number;
  totalCount: number;
  itemCount: number;
  hasNextPage: boolean;
  onPageChange: (nextPage: number) => void;
}) {
  const start = itemCount === 0 ? 0 : pageIndex * pageSize + 1;
  const end = pageIndex * pageSize + itemCount;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline-soft px-3 py-2 text-xs text-muted-foreground">
      <p className="tabular-nums">
        {itemCount === 0
          ? "0 records"
          : totalCount > itemCount
            ? `Showing ${formatCount(start)}–${formatCount(end)} of ${formatCount(totalCount)} records`
            : countLabel(totalCount, "record")}
        {" · "}
        A blank score means the result isn’t verified. Browsing never starts
        work.
      </p>
      {(pageIndex > 0 || hasNextPage) && (
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={pageIndex === 0}
            onClick={() => onPageChange(Math.max(0, pageIndex - 1))}
            className="max-sm:min-h-11"
          >
            <ChevronLeftIcon aria-hidden className="size-3.5" />
            Previous
          </Button>
          <span className="px-1 font-mono tabular-nums">
            {formatCount(pageIndex + 1)} / {formatCount(totalPages)}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!hasNextPage}
            onClick={() => onPageChange(pageIndex + 1)}
            className="max-sm:min-h-11"
          >
            Next
            <ChevronRightIcon aria-hidden className="size-3.5" />
          </Button>
        </div>
      )}
    </div>
  );
}

function PeekChecklist({
  entity,
  quality,
}: {
  entity: ListEntity;
  quality: DataQuality | null;
}) {
  if (!quality) {
    return (
      <p className="text-xs text-muted-foreground">
        Quality has not been assessed for this record yet.
      </p>
    );
  }
  const declaredChecks = isScoredEntity(entity)
    ? dataChecksByEntity[entity].options
    : [];
  const gapByCheck = new Map(quality.gaps.map((gap) => [gap.check, gap]));
  const exceptionByCheck = new Map(
    quality.exceptions
      .filter((item) => item.state === "active")
      .map((item) => [item.check, item]),
  );

  const orderedChecks = [...declaredChecks].sort((a, b) => {
    const rank = (check: DataCheck) => {
      const gap = gapByCheck.get(check);
      if (gap?.kind === "defect") return 0;
      if (gap) return 1;
      if (exceptionByCheck.has(check)) return 3;
      return 2;
    };
    return rank(a) - rank(b) || dataCheckWeight[b] - dataCheckWeight[a];
  });

  return (
    <div className="grid gap-2">
      <ul className="divide-y divide-hairline-soft">
        {orderedChecks.map((check) => {
          const gap = gapByCheck.get(check);
          const exception = exceptionByCheck.get(check);
          const weight = dataCheckWeight[check];
          const state = gap ? "gap" : exception ? "excepted" : "satisfied";
          const defect = gap?.kind === "defect";
          return (
            <li
              key={check}
              className="flex items-start justify-between gap-2 py-1.5 text-xs"
            >
              <div className="min-w-0">
                <CheckOutcome
                  state={state}
                  defect={defect}
                  label={dataCheckLabel[check]}
                />
                {gap ? (
                  <p className="mt-0.5 pl-5 text-muted-foreground">
                    {gap.message}
                  </p>
                ) : exception?.note ? (
                  <p className="mt-0.5 pl-5 text-muted-foreground">
                    Exempt · {exception.note}
                  </p>
                ) : null}
              </div>
              <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
                {weight === 0 ? "Problem" : `${weight} pt`}
              </span>
            </li>
          );
        })}
      </ul>
      <p className="text-xs text-muted-foreground tabular-nums">
        {(quality.totalWeight ?? 0) > 0
          ? `${quality.earnedWeight ?? 0} of ${quality.totalWeight} points${quality.halved ? ", halved while an essential check is open" : ""}${quality.exempt > 0 || quality.status === "defect" ? ". Capped at 99." : "."}`
          : quality.status === "defect"
            ? "Blank until open problems are resolved."
            : "No weighted checks apply to this record."}
      </p>
    </div>
  );
}

function RecordPeekPanel({
  entity,
  id,
  rowItem,
  onClose,
  onOpenInQueue,
}: {
  entity: WorkAllRecordsEntity;
  id: string;
  rowItem: WorkRecordBrowseItem | undefined;
  onClose: () => void;
  onOpenInQueue?: (target: {
    entity: ListEntity;
    id: string;
    item?: string;
  }) => void;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const isUsda = entity === "usda-food";
  const listEntity = isListEntity(entity) ? entity : undefined;

  // Single-record live Work lookup (only when peeking a shortcode entity).
  const recordWorkQuery = useQuery({
    ...workQueue.ledger.queryOptions(listEntity ? { id } : {}),
    enabled: Boolean(listEntity),
  });

  // Fallback narrow row hydration if user arrived via deep-link peekRecord
  // not present on the currently displayed page.
  const fallbackPlan = listEntity
    ? entityListFor(listEntity).selectedListQueryPlan({
        filters: { ids: [id] },
        fields: listProjectionFields(listEntity),
        pagination: { pageIndex: 0, pageSize: 1 },
        includeCount: false,
        includeTotals: false,
        includeSummaries: false,
        includeActions: false,
      })
    : null;
  const fallbackRowQuery = useQuery({
    queryKey: fallbackPlan?.queryKey ?? ["work-all-records", "peek-noop"],
    queryFn: ({ signal }) => fallbackPlan!.execute(signal),
    meta: fallbackPlan?.meta,
    enabled: Boolean(listEntity && !rowItem && fallbackPlan),
  });

  const parsedUsdaId = isUsda ? Number(id) : Number.NaN;
  const usdaFdcId =
    Number.isInteger(parsedUsdaId) && parsedUsdaId > 0 ? parsedUsdaId : null;
  const usdaDetailQuery = useQuery({
    ...usdaFood.detail.queryOptions({ id: usdaFdcId ?? 1 }),
    enabled: usdaFdcId !== null,
  });

  useEffect(() => {
    headingRef.current?.focus();
  }, [entity, id]);

  const resolvedItem: WorkRecordBrowseItem | undefined =
    rowItem ??
    (listEntity && fallbackRowQuery.data?.items[0]
      ? browseItemFromEntityRow(listEntity, fallbackRowQuery.data.items[0])
      : isUsda && usdaDetailQuery.data
        ? {
            entity: "usda-food",
            id: String(usdaDetailQuery.data.fdc_id),
            name: usdaDetailQuery.data.foodInfo.description,
            qualifier: dataTypeLabel(usdaDetailQuery.data.foodInfo.data_type),
            keyFact: [
              dataTypeLabel(usdaDetailQuery.data.foodInfo.data_type),
              `FDC ${usdaDetailQuery.data.fdc_id}`,
              usdaDetailQuery.data.linkedProducts.length > 0
                ? countLabel(
                    usdaDetailQuery.data.linkedProducts.length,
                    "linked product",
                  )
                : "Not linked",
            ].join(" · "),
            dataQuality: null,
            usdaMeta: {
              fdcId: usdaDetailQuery.data.fdc_id,
              dataType: usdaDetailQuery.data.foodInfo.data_type,
              linkedProductCount: usdaDetailQuery.data.linkedProducts.length,
              linkedProducts: usdaDetailQuery.data.linkedProducts.map(
                (product) => ({
                  id: product.id,
                  name: product.name,
                }),
              ),
            },
          }
        : undefined);

  const displayName =
    resolvedItem?.name ?? (isUsda ? `USDA food ${id}` : entityLabel(entity));
  const detailLink = browserEntityDetailLink(entity, id);
  const scoreSummary = resolvedItem
    ? recordScoreSummary(resolvedItem)
    : { score: null, words: "Loading…" };
  const keyFact = resolvedItem ? keyFactDisplay(resolvedItem) : null;
  const openTasks = recordWorkQuery.data?.items ?? [];

  return (
    <aside
      aria-label="Record details"
      className="grid content-start gap-4 rounded-well border border-hairline bg-sheet p-4 lg:sticky lg:top-2 lg:max-h-[calc(100dvh-var(--app-sidebar-header-height)-1rem)] lg:overflow-y-auto"
    >
      <header className="flex items-center gap-2 text-xs">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onClose}
          className="max-sm:min-h-11 sm:hidden"
        >
          <BackIcon aria-hidden className="size-3.5" />
          Back
        </Button>
        <span className="inline-flex items-center gap-1.5 text-muted-foreground">
          <EntityIcon entity={entity} className="size-3.5" aria-hidden />
          <span>{entityLabel(entity)}</span>
        </span>
        <span className="flex-1" />
        <Link
          to={detailLink.to}
          params={detailLink.params}
          className="inline-flex min-h-7 items-center gap-1 rounded-control border border-hairline px-2 py-1 text-xs font-medium text-foreground hover:bg-fill-1 max-sm:min-h-11"
        >
          <OpenIcon aria-hidden className="size-3.5" />
          Open
        </Link>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label="Close record details"
          onClick={onClose}
          className="hidden sm:inline-flex"
        >
          <CloseIcon aria-hidden className="size-4" />
        </Button>
      </header>

      <div className="grid gap-1.5">
        <h2
          ref={headingRef}
          tabIndex={-1}
          className="text-base font-semibold text-foreground-strong outline-none"
        >
          {displayName}
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          {listEntity ? (
            <EntityRefLink
              entity={listEntity}
              id={id}
              name={displayName}
              displayImage={resolvedItem?.displayImage}
              emoji={resolvedItem?.emoji}
            />
          ) : (
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              FDC {id}
            </span>
          )}
          {keyFact ? (
            <span
              className={cn(
                "text-xs text-muted-foreground tabular-nums",
                resolvedItem?.keyFactNegative && "text-positive",
              )}
            >
              {keyFact}
            </span>
          ) : null}
        </div>
      </div>

      {/* Work section */}
      <section className="grid gap-2 border-t border-hairline-soft pt-3">
        <h3 className="text-xs font-semibold text-foreground-strong">Work</h3>
        {listEntity ? (
          recordWorkQuery.isLoading ? (
            <Skeleton className="h-8 w-full" />
          ) : recordWorkQuery.isError ? (
            <QueryError query={recordWorkQuery} title="Record work" />
          ) : openTasks.length > 0 ? (
            <ul className="divide-y divide-hairline-soft">
              {openTasks.map((task) => (
                <li key={task.key} className="py-1.5">
                  {onOpenInQueue ? (
                    <button
                      type="button"
                      onClick={() =>
                        onOpenInQueue({
                          entity: listEntity,
                          id,
                          item: `record:${task.key}:${task.check}`,
                        })
                      }
                      className="flex w-full items-start justify-between gap-2 rounded-control px-1 py-1 text-left text-xs hover:bg-fill-1 max-sm:min-h-11"
                    >
                      <span className="min-w-0">
                        <span className="block font-medium text-foreground-strong">
                          {task.reason}
                        </span>
                        <span className="block text-muted-foreground">
                          {task.resource} · {task.rankReason}
                        </span>
                      </span>
                      <ChevronRightIcon
                        aria-hidden
                        className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                      />
                    </button>
                  ) : (
                    <Link
                      to="/work"
                      search={{
                        record: id,
                        item: `record:${task.key}:${task.check}`,
                      }}
                      className="flex w-full items-start justify-between gap-2 rounded-control px-1 py-1 text-xs hover:bg-fill-1 max-sm:min-h-11"
                    >
                      <span className="min-w-0">
                        <span className="block font-medium text-foreground-strong">
                          {task.reason}
                        </span>
                        <span className="block text-muted-foreground">
                          {task.resource} · {task.rankReason}
                        </span>
                      </span>
                      <ChevronRightIcon
                        aria-hidden
                        className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                      />
                    </Link>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-muted-foreground">
              Nothing planned. Opening this page doesn’t start anything.
            </p>
          )
        ) : (
          <p className="text-xs text-muted-foreground">
            Nothing planned. Opening this page doesn’t start anything.
          </p>
        )}
      </section>

      {/* Checklist / Linked products section */}
      <section className="grid gap-2 border-t border-hairline-soft pt-3">
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="text-xs font-semibold text-foreground-strong">
            {isUsda ? "Linked products" : "Checklist"}
          </h3>
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {scoreSummary.words}
          </span>
        </div>
        {isUsda ? (
          usdaDetailQuery.isLoading && !resolvedItem ? (
            <Skeleton className="h-12 w-full" />
          ) : resolvedItem?.usdaMeta?.linkedProducts.length ? (
            <ul className="flex flex-wrap gap-1.5">
              {resolvedItem.usdaMeta.linkedProducts.map((product) => (
                <li key={product.id}>
                  <EntityRefLink
                    entity="product"
                    id={product.id}
                    name={product.name}
                  />
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-muted-foreground">
              Not linked to a Cubby product yet. Link it from a Product page to
              include it in All records.
            </p>
          )
        ) : listEntity ? (
          fallbackRowQuery.isLoading && !resolvedItem ? (
            <Skeleton className="h-16 w-full" />
          ) : (
            <PeekChecklist
              entity={listEntity}
              quality={resolvedItem?.dataQuality ?? null}
            />
          )
        ) : null}
      </section>

      {listEntity && (
        <footer className="border-t border-hairline-soft pt-3">
          <Link
            to="/work/handled"
            search={{ record: `${listEntity}:${id}` }}
            className="text-xs font-medium text-link hover:underline"
          >
            Changes to this record
          </Link>
        </footer>
      )}
    </aside>
  );
}

function WorkRecordsSearchForm({
  ariaLabel,
  searchClassName,
  formClassName,
  fieldLabel,
  placeholder,
  value,
  onChange,
  onSearch,
}: {
  ariaLabel: string;
  searchClassName: string;
  formClassName: string;
  fieldLabel: string;
  placeholder: string;
  value: string;
  onChange: (next: string) => void;
  onSearch: SearchPatch;
}) {
  return (
    <search aria-label={ariaLabel} className={searchClassName}>
      <form
        className={formClassName}
        onSubmit={(event) => {
          event.preventDefault();
          onSearch(
            {
              recordQuery: value.trim().slice(0, 200) || undefined,
              recordPage: undefined,
              peekRecord: undefined,
            },
            true,
          );
        }}
      >
        <SearchField
          label={fieldLabel}
          placeholder={placeholder}
          value={value}
          onChange={onChange}
          onClear={() => {
            onChange("");
            onSearch(
              {
                recordQuery: undefined,
                recordPage: undefined,
                peekRecord: undefined,
              },
              true,
            );
          }}
          className="min-w-0 flex-1"
          hotkey
        />
        <Button
          type="submit"
          variant="outline"
          size="sm"
          className="max-sm:min-h-11"
        >
          Search
        </Button>
      </form>
    </search>
  );
}

function UsdaCatalogPanel({
  query,
  pageIndex,
  peek,
  onSearch,
}: {
  query: string | undefined;
  pageIndex: number;
  peek: { entity: WorkAllRecordsEntity; id: string } | null;
  onSearch: SearchPatch;
}) {
  const [draft, setDraft] = useState(query ?? "");
  useEffect(() => {
    setDraft(query ?? "");
  }, [query]);

  const catalogQuery = useQuery(
    usdaFood.list.queryOptions({
      filters: {
        nameFilter: query || undefined,
        foodsOnly: true,
        linkedProductsOnly: false,
      },
      sort: query
        ? [{ orderBy: "relevance", direction: "asc" }]
        : [{ orderBy: "fdc_id", direction: "asc" }],
      pagination: { pageIndex, pageSize: WORK_ALL_RECORDS_PAGE_SIZE },
    }),
  );

  const items = (catalogQuery.data?.items ?? []).map(browseItemFromUsdaRow);
  const totalCount = catalogQuery.data?.meta.totalCount ?? 0;
  const hasNextPage = catalogQuery.data?.meta.hasNextPage ?? false;
  const peekedItem =
    peek && peek.entity === "usda-food"
      ? items.find((item) => item.id === peek.id)
      : undefined;

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() =>
            onSearch({
              recordsView: undefined,
              recordQuery: undefined,
              recordPage: undefined,
              peekRecord: undefined,
            })
          }
          className="max-sm:min-h-11"
        >
          <BackIcon aria-hidden className="size-3.5" />
          Back to All records
        </Button>
        <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-foreground-strong">
          <UsdaFoodIcon aria-hidden className="size-4 text-domain-cook" />
          USDA catalog
        </span>
      </div>

      <p className="max-w-[72ch] text-xs text-muted-foreground">
        The full catalog is separate from your records. A food joins All records
        once a product or recipe uses it.
      </p>

      <WorkRecordsSearchForm
        ariaLabel="Search USDA catalog"
        searchClassName="flex flex-wrap gap-2"
        formClassName="flex min-w-0 flex-auto basis-60 items-center gap-2 sm:max-w-md"
        fieldLabel="Search USDA foods"
        placeholder="Search USDA foods"
        value={draft}
        onChange={setDraft}
        onSearch={onSearch}
      />

      {catalogQuery.isError ? (
        <QueryError query={catalogQuery} title="USDA catalog" />
      ) : (
        <div
          className={cn(
            "grid gap-4",
            peek ? "lg:grid-cols-[minmax(0,1fr)_23.5rem]" : "grid-cols-1",
          )}
        >
          <div
            className={cn(
              "overflow-hidden rounded-well border border-hairline-soft bg-sheet",
              peek && "max-sm:hidden",
            )}
          >
            {catalogQuery.isLoading ? (
              <div className="grid gap-2 p-3">
                <Skeleton className="h-9 w-full" />
                <Skeleton className="h-9 w-full" />
                <Skeleton className="h-9 w-full" />
              </div>
            ) : items.length === 0 ? (
              <div className="grid justify-items-start gap-2 p-6 text-sm">
                <p className="text-muted-foreground">
                  {query
                    ? `No USDA food matches “${query}”. Try a plainer name.`
                    : "The USDA catalog returned no foods."}
                </p>
                {query ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      onSearch({
                        recordQuery: undefined,
                        recordPage: undefined,
                      })
                    }
                  >
                    Clear search
                  </Button>
                ) : null}
              </div>
            ) : (
              <ul className="divide-y divide-hairline-soft">
                {items.map((item) => {
                  const selected =
                    peek?.entity === "usda-food" && peek.id === item.id;
                  const linked = (item.usdaMeta?.linkedProductCount ?? 0) > 0;
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        aria-pressed={selected}
                        onClick={() =>
                          onSearch({
                            peekRecord: selected
                              ? undefined
                              : formatPeekRecord("usda-food", item.id),
                          })
                        }
                        className={cn(
                          "flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm transition-colors max-sm:min-h-11",
                          selected ? "bg-fill-2" : "hover:bg-fill-1",
                        )}
                      >
                        <span className="min-w-0">
                          <span className="block truncate font-medium text-foreground-strong">
                            {item.name}
                          </span>
                          <span className="block truncate text-xs text-muted-foreground tabular-nums">
                            {item.keyFact}
                          </span>
                        </span>
                        <span
                          className={cn(
                            "shrink-0 text-xs font-medium",
                            linked ? "text-positive" : "text-muted-foreground",
                          )}
                        >
                          {linked ? "Linked" : "Not linked"}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            <PaginationBar
              pageIndex={pageIndex}
              pageSize={WORK_ALL_RECORDS_PAGE_SIZE}
              totalCount={totalCount}
              itemCount={items.length}
              hasNextPage={hasNextPage}
              onPageChange={(next) =>
                onSearch(
                  {
                    recordPage: next === 0 ? undefined : next,
                    peekRecord: undefined,
                  },
                  true,
                )
              }
            />
          </div>

          {peek && (
            <RecordPeekPanel
              entity={peek.entity}
              id={peek.id}
              rowItem={peekedItem}
              onClose={() => onSearch({ peekRecord: undefined })}
            />
          )}
        </div>
      )}
    </div>
  );
}

function collectAllRecordsWarnings(
  browseWarnings: readonly string[] | undefined,
  countsData: WorkRecordCountsOut | undefined,
  selectedType: WorkAllRecordsEntity | undefined,
): string[] {
  if (browseWarnings?.length) return [...browseWarnings];
  if (
    countsData &&
    !countsData.usdaLinked.available &&
    (!selectedType || selectedType === "usda-food")
  ) {
    return [
      countsData.usdaLinked.error ??
        "Linked USDA foods are unavailable right now.",
    ];
  }
  return [];
}

function useWorkAllRecordsData({
  selectedType,
  query,
  pageIndex,
  subView,
  countsData,
}: {
  selectedType: WorkAllRecordsEntity | undefined;
  query: string | undefined;
  pageIndex: number;
  subView: WorkAllRecordsSubView;
  countsData: WorkRecordCountsOut | undefined;
}) {
  const directListEntity =
    subView === "records" && selectedType && isListEntity(selectedType)
      ? selectedType
      : undefined;
  const directFilters = directListEntity
    ? directListSearchFilter(directListEntity, query)
    : null;
  const mode: "direct-entity" | "direct-usda" | "browse" | "none" =
    subView !== "records"
      ? "none"
      : directListEntity && directFilters !== null
        ? "direct-entity"
        : selectedType === "usda-food"
          ? "direct-usda"
          : "browse";

  const directListPlan =
    mode === "direct-entity" && directListEntity && directFilters !== null
      ? entityListFor(directListEntity).selectedListQueryPlan({
          filters: directFilters,
          fields: listProjectionFields(directListEntity),
          pagination: { pageIndex, pageSize: WORK_ALL_RECORDS_PAGE_SIZE },
          includeCount: true,
          includeTotals: false,
          includeSummaries: false,
          includeActions: false,
        })
      : null;

  const directEntityQuery = useQuery({
    queryKey: directListPlan?.queryKey ?? ["work-all-records", "entity-noop"],
    queryFn: ({ signal }) => directListPlan!.execute(signal),
    meta: directListPlan?.meta,
    enabled: Boolean(directListPlan),
  });

  const directUsdaQuery = useQuery({
    ...usdaFood.list.queryOptions({
      filters: {
        nameFilter: query,
        foodsOnly: true,
        linkedProductsOnly: true,
      },
      sort: query
        ? [{ orderBy: "relevance", direction: "asc" }]
        : [{ orderBy: "fdc_id", direction: "asc" }],
      pagination: { pageIndex, pageSize: WORK_ALL_RECORDS_PAGE_SIZE },
    }),
    enabled: mode === "direct-usda",
  });

  const browseQuery = useQuery({
    ...workRecords.browse.queryOptions({
      type: selectedType,
      query,
      pageIndex,
      pageSize: WORK_ALL_RECORDS_PAGE_SIZE,
    }),
    enabled: mode === "browse",
  });

  const partialWarnings = collectAllRecordsWarnings(
    browseQuery.data?.partialWarnings,
    countsData,
    selectedType,
  );

  if (mode === "direct-entity" && directListEntity) {
    return {
      activeQuery: directEntityQuery,
      items: (directEntityQuery.data?.items ?? []).map((row) =>
        browseItemFromEntityRow(
          directListEntity,
          row as Record<string, unknown>,
        ),
      ),
      totalCount: directEntityQuery.data?.meta.totalCount ?? 0,
      hasNextPage: directEntityQuery.data?.meta.hasNextPage ?? false,
      partialWarnings,
    };
  }
  if (mode === "direct-usda") {
    return {
      activeQuery: directUsdaQuery,
      items: (directUsdaQuery.data?.items ?? []).map(browseItemFromUsdaRow),
      totalCount: directUsdaQuery.data?.meta.totalCount ?? 0,
      hasNextPage: directUsdaQuery.data?.meta.hasNextPage ?? false,
      partialWarnings,
    };
  }
  return {
    activeQuery: browseQuery,
    items: browseQuery.data?.items ?? [],
    totalCount: browseQuery.data?.totalCount ?? 0,
    hasNextPage: browseQuery.data?.hasNextPage ?? false,
    partialWarnings,
  };
}

function buildRecordTypeOptions(countsData: WorkRecordCountsOut | undefined) {
  return [
    {
      value: "all",
      label: countsData
        ? `All types (${formatCount(countsData.totalKnown)})`
        : "All types",
    },
    ...WORK_RECORD_ORDER.map((entity) => {
      const count =
        entity === "usda-food"
          ? countsData?.usdaLinked.available
            ? countsData.usdaLinked.count
            : null
          : countsData?.counts[entity];
      const suffix =
        entity === "usda-food" && countsData && !countsData.usdaLinked.available
          ? " (unavailable)"
          : count !== undefined && count !== null
            ? ` (${formatCount(count)})`
            : "";
      return {
        value: entity,
        label: `${workRecordTypeLabel(entity)}${suffix}`,
      };
    }),
  ];
}

function WorkAllRecordsToolbar({
  selectedType,
  query,
  draftQuery,
  setDraftQuery,
  checklistCount,
  checklistOpen,
  setChecklistOpen,
  countsData,
  selectType,
  onSearch,
}: {
  selectedType: WorkAllRecordsEntity | undefined;
  query: string | undefined;
  draftQuery: string;
  setDraftQuery: (next: string) => void;
  checklistCount: number;
  checklistOpen: boolean;
  setChecklistOpen: (next: (open: boolean) => boolean) => void;
  countsData: WorkRecordCountsOut | undefined;
  selectType: (nextType: WorkAllRecordsEntity | undefined) => void;
  onSearch: SearchPatch;
}) {
  const pickerOptions = buildRecordTypeOptions(countsData);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <WorkRecordsSearchForm
        ariaLabel="Search All records"
        searchClassName="min-w-0 flex-auto basis-56 sm:max-w-xs"
        formClassName="flex min-w-0 items-center gap-2"
        fieldLabel="Find a record"
        placeholder={
          selectedType
            ? `Find ${workRecordTypeLabel(selectedType).toLowerCase()}`
            : "Find a record"
        }
        value={draftQuery}
        onChange={setDraftQuery}
        onSearch={onSearch}
      />

      <div className="w-full sm:w-52 lg:hidden">
        <Picker
          mode="choose"
          label="Record type"
          options={pickerOptions}
          value={selectedType ?? "all"}
          onValueChange={(value) => {
            if (!value || value === "all") {
              selectType(undefined);
              return;
            }
            const next = WORK_RECORD_ORDER.find(
              (candidate) => candidate === value,
            );
            if (next) selectType(next);
          }}
        />
      </div>

      {selectedType && checklistCount > 0 && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-expanded={checklistOpen}
          onClick={() => setChecklistOpen((open) => !open)}
          className="max-sm:min-h-11"
        >
          {checklistOpen ? (
            <ChevronDownIcon aria-hidden className="size-3.5" />
          ) : (
            <ChevronRightIcon aria-hidden className="size-3.5" />
          )}
          {entityPluralLabel(selectedType)} checklist,{" "}
          {countLabel(checklistCount, "check")}
        </Button>
      )}

      {(selectedType || query) && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            setDraftQuery("");
            onSearch({
              recordType: undefined,
              recordQuery: undefined,
              recordPage: undefined,
              peekRecord: undefined,
            });
          }}
          className="text-link max-sm:min-h-11"
        >
          Clear
        </Button>
      )}

      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() =>
          onSearch({
            recordsView: "usda",
            recordQuery: undefined,
            recordPage: undefined,
            peekRecord: undefined,
          })
        }
        className="max-sm:min-h-11 sm:ml-auto"
      >
        <UsdaFoodIcon aria-hidden className="size-3.5 text-domain-cook" />
        USDA catalog
      </Button>
    </div>
  );
}

function WorkRecordMark({ item }: { item: WorkRecordBrowseItem }) {
  const roster = entityRoster[item.entity];
  const resolvedImage = useEntityDisplayImage(
    { entityKind: item.entity, entityId: item.id },
    item.emoji ? null : item.displayImage,
  );
  const record =
    (item.iconEntity && roster.recordIconEntityField) ||
    (item.glyphValue && roster.recordGlyph?.field)
      ? {
          ...(item.iconEntity && roster.recordIconEntityField
            ? { [roster.recordIconEntityField]: item.iconEntity }
            : {}),
          ...(item.glyphValue && roster.recordGlyph?.field
            ? { [roster.recordGlyph.field]: item.glyphValue }
            : {}),
        }
      : undefined;
  return (
    <EntityIdentityMark
      entity={item.entity}
      id={item.id}
      name={item.name}
      displayImage={item.displayImage ?? resolvedImage}
      emoji={item.emoji}
      record={record}
      pixels={28}
      entityBadge
      preview={false}
    />
  );
}

function WorkAllRecordsTable({
  items,
  isLoading,
  query,
  selectedType,
  peek,
  pageIndex,
  totalCount,
  hasNextPage,
  rowRefs,
  setActiveIndex,
  setDraftQuery,
  onSearch,
}: {
  items: readonly WorkRecordBrowseItem[];
  isLoading: boolean;
  query: string | undefined;
  selectedType: WorkAllRecordsEntity | undefined;
  peek: ReturnType<typeof parsePeekRecord>;
  pageIndex: number;
  totalCount: number;
  hasNextPage: boolean;
  rowRefs: RefObject<Array<HTMLButtonElement | null>>;
  setActiveIndex: (index: number) => void;
  setDraftQuery: (next: string) => void;
  onSearch: SearchPatch;
}) {
  if (isLoading) {
    return (
      <div className="grid gap-2 p-3">
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-9 w-full" />
      </div>
    );
  }
  if (items.length === 0) {
    return (
      <div className="grid justify-items-start gap-2 p-6 text-sm">
        <p className="text-muted-foreground">
          {query
            ? `No record matches “${query}”.`
            : selectedType === "usda-food"
              ? "No USDA foods are linked to a product yet. Search the USDA catalog to browse all foods."
              : selectedType
                ? `No ${workRecordTypeLabel(selectedType).toLowerCase()} yet.`
                : "No records yet."}
        </p>
        <div className="flex flex-wrap gap-2">
          {query && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setDraftQuery("");
                onSearch({
                  recordQuery: undefined,
                  recordPage: undefined,
                });
              }}
            >
              Clear search
            </Button>
          )}
          {selectedType === "usda-food" && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() =>
                onSearch({
                  recordsView: "usda",
                  recordQuery: undefined,
                  recordPage: undefined,
                })
              }
            >
              <UsdaFoodIcon aria-hidden className="size-3.5" />
              Open USDA catalog
            </Button>
          )}
        </div>
      </div>
    );
  }
  return (
    <>
      <StaticTable
        rows={items}
        layout="fixed"
        className="min-w-lg"
        rowKey={(item) => `${item.entity}:${item.id}`}
        rowClassName={(item) =>
          peek?.entity === item.entity && peek.id === item.id
            ? "bg-fill-2"
            : "hover:bg-fill-1"
        }
        columns={[
          {
            id: "record",
            header: "Record",
            cellClassName: "min-w-0",
            cell: (item, index) => {
              const selected =
                peek?.entity === item.entity && peek.id === item.id;
              return (
                <button
                  ref={(element) => {
                    rowRefs.current[index] = element;
                  }}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => {
                    setActiveIndex(index);
                    onSearch({
                      peekRecord: selected
                        ? undefined
                        : formatPeekRecord(item.entity, item.id),
                    });
                  }}
                  className="flex w-full min-w-0 items-center gap-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11"
                >
                  <WorkRecordMark item={item} />
                  <span className="min-w-0 flex-1">
                    <span
                      className="block truncate font-medium text-foreground-strong"
                      title={item.name}
                    >
                      {item.name}
                    </span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {entityRoster[item.entity].singular}
                    </span>
                  </span>
                </button>
              );
            },
          },
          {
            id: "score",
            header: "Score",
            width: "4rem",
            align: "right",
            numeric: true,
            cell: (item) => <ScoreCell item={item} />,
          },
          {
            id: "checks",
            header: "Checks",
            width: "7.5rem",
            cell: (item) => <ChecksBadge item={item} />,
          },
          {
            id: "work",
            header: "Work",
            width: "7.5rem",
            headClassName: "pr-3",
            cellClassName: "pr-3 text-xs whitespace-nowrap",
            cell: (item) => {
              const work = recordWorkSummary(item);
              return (
                <span
                  className={
                    work.active
                      ? "font-medium text-foreground"
                      : "text-muted-foreground"
                  }
                >
                  {work.label}
                </span>
              );
            },
          },
        ]}
      />
      <PaginationBar
        pageIndex={pageIndex}
        pageSize={WORK_ALL_RECORDS_PAGE_SIZE}
        totalCount={totalCount}
        itemCount={items.length}
        hasNextPage={hasNextPage}
        onPageChange={(next) =>
          onSearch(
            {
              recordPage: next === 0 ? undefined : next,
              peekRecord: undefined,
            },
            true,
          )
        }
      />
    </>
  );
}

/**
 * Work → All records view.
 *
 * Browses and searches all 39 visible record types (including healthy records
 * and linked USDA foods) with per-type counts verified against each owning
 * generic list, paginated reads with no whole-household eager hydration, the
 * same permitted score shown on lists and record pages, a side Record Peek
 * inspector, and a separate full USDA catalog view.
 */
export function WorkAllRecords({
  search,
  onSearch,
  onOpenInQueue,
  onTotalCountChange,
}: WorkAllRecordsProps) {
  const selectedType = search.recordType;
  const query = search.recordQuery?.trim() || undefined;
  const pageIndex = Math.max(0, search.recordPage ?? 0);
  const subView: WorkAllRecordsSubView =
    search.recordsView === "usda" ? "usda" : "records";
  const peek = parsePeekRecord(search.peekRecord);

  const [draftQuery, setDraftQuery] = useState(query ?? "");
  const [checklistOpen, setChecklistOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const rowRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    setDraftQuery(query ?? "");
  }, [query]);

  useEffect(() => {
    setChecklistOpen(false);
    setActiveIndex(-1);
  }, [selectedType, subView]);

  const countsQuery = useQuery(workRecords.counts.queryOptions({}));
  const totalKnown = countsQuery.data?.totalKnown;
  useEffect(() => {
    onTotalCountChange?.(totalKnown);
  }, [onTotalCountChange, totalKnown]);

  const { activeQuery, items, totalCount, hasNextPage, partialWarnings } =
    useWorkAllRecordsData({
      selectedType,
      query,
      pageIndex,
      subView,
      countsData: countsQuery.data,
    });

  const peekedItem = peek
    ? items.find((item) => item.entity === peek.entity && item.id === peek.id)
    : undefined;

  useScopedHotkeys(
    (event) => {
      if (event.key === "j" || event.key === "J") {
        if (items.length === 0) return;
        const next = Math.min(items.length - 1, activeIndex + 1);
        setActiveIndex(next);
        rowRefs.current[next]?.focus();
        return true;
      }
      if (event.key === "k" || event.key === "K") {
        if (items.length === 0) return;
        const next = Math.max(0, activeIndex <= 0 ? 0 : activeIndex - 1);
        setActiveIndex(next);
        rowRefs.current[next]?.focus();
        return true;
      }
      if (event.key === "Escape") {
        if (peek) {
          const idx = items.findIndex(
            (item) => item.entity === peek.entity && item.id === peek.id,
          );
          onSearch({ peekRecord: undefined });
          if (idx >= 0) {
            requestAnimationFrame(() => rowRefs.current[idx]?.focus());
          }
          return true;
        }
        if (query) {
          setDraftQuery("");
          onSearch({ recordQuery: undefined, recordPage: undefined }, true);
          return true;
        }
      }
      return false;
    },
    { enabled: subView === "records" },
  );

  if (subView === "usda") {
    return (
      <UsdaCatalogPanel
        query={query}
        pageIndex={pageIndex}
        peek={peek}
        onSearch={onSearch}
      />
    );
  }

  const checklistCount =
    selectedType && isScoredEntity(selectedType)
      ? dataChecksByEntity[selectedType].options.length
      : 0;

  const selectType = (nextType: WorkAllRecordsEntity | undefined) => {
    onSearch({
      recordType: nextType,
      recordPage: undefined,
      peekRecord: undefined,
    });
  };

  return (
    <div className="grid gap-4 lg:grid-cols-[13.5rem_minmax(0,1fr)]">
      <TypeSidebar
        counts={countsQuery.data}
        countsLoading={countsQuery.isLoading}
        selectedType={selectedType}
        onSelectType={selectType}
      />

      <div className="grid min-w-0 content-start gap-3">
        <WorkAllRecordsToolbar
          selectedType={selectedType}
          query={query}
          draftQuery={draftQuery}
          setDraftQuery={setDraftQuery}
          checklistCount={checklistCount}
          checklistOpen={checklistOpen}
          setChecklistOpen={setChecklistOpen}
          countsData={countsQuery.data}
          selectType={selectType}
          onSearch={onSearch}
        />

        {countsQuery.isError && (
          <QueryError query={countsQuery} title="Record counts" />
        )}

        {partialWarnings.length > 0 && (
          <output className="border-warning-border flex items-start gap-2 rounded-well border bg-warning-surface px-3 py-2 text-xs text-warning-ink">
            <WarningIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <div className="grid gap-0.5">
              {partialWarnings.map((warning) => (
                <p key={warning}>{warning}</p>
              ))}
            </div>
          </output>
        )}

        {selectedType && checklistOpen && (
          <TypeChecklistTable entity={selectedType} />
        )}

        {activeQuery.isError ? (
          <QueryError
            query={activeQuery}
            title={
              selectedType ? workRecordTypeLabel(selectedType) : "All records"
            }
          />
        ) : (
          <div
            className={cn(
              "grid items-start gap-4",
              peek ? "lg:grid-cols-[minmax(0,1fr)_23.5rem]" : "grid-cols-1",
            )}
          >
            <div
              className={cn(
                "min-w-0 overflow-hidden rounded-well border border-hairline-soft bg-sheet",
                peek && "max-sm:hidden",
              )}
            >
              <WorkAllRecordsTable
                items={items}
                isLoading={activeQuery.isLoading}
                query={query}
                selectedType={selectedType}
                peek={peek}
                pageIndex={pageIndex}
                totalCount={totalCount}
                hasNextPage={hasNextPage}
                rowRefs={rowRefs}
                setActiveIndex={setActiveIndex}
                setDraftQuery={setDraftQuery}
                onSearch={onSearch}
              />
            </div>

            {peek && (
              <RecordPeekPanel
                entity={peek.entity}
                id={peek.id}
                rowItem={peekedItem}
                onClose={() => onSearch({ peekRecord: undefined })}
                onOpenInQueue={onOpenInQueue}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}
