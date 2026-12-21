import type {
  ExpenseShortcode,
  SpendingCategoryShortcode,
  VendorShortcode,
} from "@cubby/schemas/identifiers";
import {
  SUGGESTED_REVIEW_LIMIT,
  UNCONFIRMED_PAGE_SIZE,
  type SpendingClassificationReviewApplyInput,
  type SpendingClassificationReviewInput,
  type SpendingClassificationReviewPreview,
  type UnconfirmedExpense,
  type UnconfirmedSeller,
} from "@cubby/schemas/spending-classification-review";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useInfiniteQuery, useMutation } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { cn } from "cn";
import { type ReactNode, type Ref, useRef, useState } from "react";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { Page } from "~/entity/page/page";
import { EntityReferencePicker } from "~/entity/picker/entity-reference-picker";
import { SpendingCategoryLabel } from "~/entity/presentation/spending-category-label";
import { spendingClassification } from "~/integrations/tanstack-query/generated/domains/spendingClassification.gen";
import { formatCurrency, formatPercent } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { Button, buttonVariants } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Overlay } from "~/ui/surfaces/overlay";
import { Stack } from "~/ui/surfaces/stack";

import { CategoryDeltas } from "./spending-classification-review";

const route = getRouteApi("/_authenticated/categories/suggested");

const offsetPages = {
  pageParamSchema: z.number().int().nonnegative(),
  initialPageParam: 0,
};
const nextOffset = (rows: number, total: number, offset: number) =>
  rows > 0 && offset + UNCONFIRMED_PAGE_SIZE < total
    ? offset + UNCONFIRMED_PAGE_SIZE
    : undefined;
const expenses = (count: number) =>
  countLabel(count, "expense", { formatted: true });
const cents = (dollars: number) =>
  formatCurrency(dollars, 2, { fixedCents: true });

type AssignmentRequest = Extract<
  SpendingClassificationReviewInput,
  { action: "expenseAssignments" }
>;
type CategoryItem = ComboboxItem<SpendingCategoryShortcode>;
/**
 * Kept in this page until reviewed, with the suggestion shown at the time, so
 * the server can refuse if that changed. A skipped expense is never sent.
 */
type Decision =
  | { kind: "accept"; shown: SpendingCategoryShortcode }
  | {
      kind: "choose";
      shown: SpendingCategoryShortcode | null;
      category: CategoryItem;
    }
  | { kind: "skip" };
type AcceptAll = NonNullable<UnconfirmedSeller["acceptAll"]>;
type AcceptedSellers = ReadonlyMap<VendorShortcode, AcceptAll>;
type Saved = {
  count: number;
  undo: SpendingClassificationReviewApplyInput | undefined;
};
type SavedNoticeRef = Ref<HTMLDivElement> & { current: HTMLDivElement | null };

const SOURCE_LABELS = { history: "Past orders", model: "AI" } as const;
const suggestedCount = (seller: UnconfirmedSeller) =>
  seller.expenseCount - seller.unsuggestedCount;

function LoadingRows() {
  return (
    <output aria-label="Loading suggested categories" className="block">
      {Array.from({ length: 6 }, (_, index) => (
        <Skeleton key={index} className="mb-2 h-14 w-full" />
      ))}
    </output>
  );
}

function ShowMore({
  query,
  children,
}: {
  query: {
    hasNextPage: boolean;
    isFetchingNextPage: boolean;
    fetchNextPage: () => unknown;
  };
  children: ReactNode;
}) {
  return query.hasNextPage ? (
    <Button
      variant="outline"
      className="self-center"
      disabled={query.isFetchingNextPage}
      onClick={() => void query.fetchNextPage()}
    >
      {query.isFetchingNextPage ? "Loading…" : children}
    </Button>
  ) : null;
}

function SellerName({ seller }: { seller: UnconfirmedSeller }) {
  return seller.vendor ? (
    <EntityRefLink
      entity="vendor"
      id={seller.vendor.id}
      name={seller.vendor.name}
    />
  ) : (
    <span>No seller</span>
  );
}

function SellerSuggestions({ seller }: { seller: UnconfirmedSeller }) {
  const shown = seller.suggestions.slice(0, 3);
  const hidden = seller.suggestions.length - shown.length;
  return (
    <ul
      aria-label="Suggested categories"
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground"
    >
      {shown.map((row) => (
        <li
          key={row.spendingCategoryId}
          className="flex max-w-full min-w-0 items-center gap-1"
        >
          <SpendingCategoryLabel id={row.spendingCategoryId} name={row.name} />
          <span className="tabular-nums">{row.expenseCount}</span>
        </li>
      ))}
      {hidden > 0 && <li>{hidden} more</li>}
      {seller.unsuggestedCount > 0 && (
        <li>{seller.unsuggestedCount} without a suggestion</li>
      )}
    </ul>
  );
}

/** What the seller's one suggested category rests on. */
function SuggestionBasis({ acceptAll }: { acceptAll: AcceptAll }) {
  const { sources, probability, onlyExpense } = acceptAll;
  return (
    <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <span className="tabular-nums">
        {sources.map((source) => SOURCE_LABELS[source]).join(" and ")}
        {probability !== null &&
          ` · ${onlyExpense ? "" : "lowest "}${formatPercent(probability, { maximumFractionDigits: 0 })}`}
      </span>
      {onlyExpense && (
        <>
          <EntityRefLink
            entity="expense"
            id={onlyExpense.id}
            name={onlyExpense.name}
          />
          {onlyExpense.date ? (
            <DateDisplay start={onlyExpense.date} stacked={false} />
          ) : (
            "No date"
          )}
        </>
      )}
    </div>
  );
}

function SellerRow({
  seller,
  accepted,
  disabled,
  onToggle,
}: {
  seller: UnconfirmedSeller;
  accepted: boolean;
  disabled: boolean;
  /** Absent when the seller must be opened to review it. */
  onToggle: (() => void) | undefined;
}) {
  const name = seller.vendor?.name ?? "expenses with no seller";
  const action = accepted ? "Accepted" : "Accept";
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 py-2.5 md:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_auto_10rem]">
      <div className="min-w-0 text-sm">
        <SellerName seller={seller} />
      </div>
      <div className="col-span-2 row-start-2 min-w-0 md:col-span-1 md:row-start-auto">
        <SellerSuggestions seller={seller} />
        {seller.acceptAll && <SuggestionBasis acceptAll={seller.acceptAll} />}
      </div>
      <div className="text-right text-sm tabular-nums">
        {cents(seller.amount)}
        <span className="block text-xs text-muted-foreground">
          {expenses(seller.expenseCount)}
        </span>
      </div>
      <div className="col-span-2 grid auto-cols-fr grid-flow-col gap-2 max-md:mt-1 md:col-span-1 md:flex md:justify-end">
        {onToggle && (
          <Button
            size="sm"
            className="min-w-20 max-md:h-11"
            variant={accepted ? "secondary" : "outline"}
            aria-pressed={accepted}
            aria-label={`${action} the suggested category for ${name}`}
            disabled={disabled}
            onClick={onToggle}
          >
            {action}
          </Button>
        )}
        <Link
          to="/categories/suggested"
          search={{ seller: seller.vendor?.id ?? "none" }}
          aria-label={`Review ${name}`}
          className={cn(
            buttonVariants({ variant: "outline", size: "sm" }),
            "max-md:h-11",
          )}
        >
          Review
        </Link>
      </div>
    </li>
  );
}

/** Sellers accepted here stay chosen while others are opened, until saved. */
export function SellerList({
  accepted,
  onAccept,
  onSaved,
  savedNotice,
}: {
  accepted: AcceptedSellers;
  onAccept: (accepted: AcceptedSellers) => void;
  onSaved: (saved: Saved) => void;
  savedNotice: SavedNoticeRef;
}) {
  const query = useInfiniteQuery(
    spendingClassification.unconfirmedSellers.infiniteQueryOptions(
      {},
      {
        ...offsetPages,
        page: (input, offset) => ({ ...input, offset }),
        getNextPageParam: (last, _pages, offset) =>
          nextOffset(last.sellers.length, last.sellerCount, offset),
      },
    ),
  );
  const [refused, setRefused] = useState<string | null>(null);
  const flow = useReviewFlow({
    refetch: query.refetch,
    savedNotice,
    onSaved: (result) => {
      onAccept(new Map());
      setRefused(null);
      onSaved(result);
    },
  });
  const [first] = query.data?.pages ?? [];
  if (!first)
    return query.isError ? (
      <ErrorDisplay
        error={query.error}
        title="suggested categories"
        onRetry={() => void query.refetch()}
      />
    ) : (
      <LoadingRows />
    );
  if (!first.sellerCount)
    return (
      <EmptyState size="page">
        Every expense has a confirmed category.
      </EmptyState>
    );

  const sellers = query.data?.pages.flatMap((page) => page.sellers) ?? [];
  // An accept lasts only while the seller still shows what was accepted.
  const chosen = sellers.flatMap(({ vendor, acceptAll }) =>
    vendor &&
    acceptAll &&
    JSON.stringify(accepted.get(vendor.id)) === JSON.stringify(acceptAll)
      ? [{ id: vendor.id, acceptAll }]
      : [],
  );
  const chosenIds = new Set(chosen.map(({ id }) => id));
  const chosenCount = chosen.reduce(
    (sum, { acceptAll }) => sum + acceptAll.expenseIds.length,
    0,
  );
  const toggle = (id: VendorShortcode, name: string, offer: AcceptAll) => {
    const next = new Map(accepted);
    if (chosenIds.has(id)) next.delete(id);
    else {
      const total = chosenCount + offer.expenseIds.length;
      if (total > SUGGESTED_REVIEW_LIMIT) {
        setRefused(
          `${name} was not added. It would make ${total} expenses, and one review takes ${SUGGESTED_REVIEW_LIMIT}. Review these first.`,
        );
        return;
      }
      next.set(id, offer);
    }
    setRefused(null);
    onAccept(next);
  };
  return (
    <Stack gap="md">
      <p className="text-sm text-muted-foreground">
        {expenses(first.expenseCount)} from{" "}
        {countLabel(first.sellerCount, "seller", { formatted: true })} have no
        confirmed category. Accept covers only a seller&apos;s suggested
        expenses. Categories you confirm guide later suggestions for the same
        seller. Refunds add to the amount shown.
      </p>
      {flow.error && <ErrorDisplay error={flow.error} live="alert" />}
      <ul
        aria-label="Sellers"
        className="divide-y divide-border border-y border-border [&_a]:scroll-mb-32 [&_button]:scroll-mb-32"
      >
        {sellers.map((seller) => {
          const { vendor, acceptAll } = seller;
          const fits = acceptAll?.expenseIds.length === suggestedCount(seller);
          return (
            <SellerRow
              key={vendor?.id ?? "none"}
              seller={seller}
              accepted={vendor !== null && chosenIds.has(vendor.id)}
              disabled={flow.busy}
              onToggle={
                vendor && acceptAll && fits
                  ? () => toggle(vendor.id, vendor.name, acceptAll)
                  : undefined
              }
            />
          );
        })}
      </ul>
      <ShowMore query={query}>Show more sellers</ShowMore>
      {chosenCount > 0 && (
        <ReviewBar
          flow={flow}
          count={chosenCount}
          note={refused}
          request={{
            action: "expenseAssignments",
            acceptAllFrom: chosen.map(({ id }) => id),
            assignments: chosen.flatMap(({ acceptAll }) =>
              acceptAll.expenseIds.map((expenseId) => ({
                expenseId,
                spendingCategoryId: acceptAll.spendingCategoryId,
              })),
            ),
          }}
        >
          {countLabel(chosen.length, "seller")}, {expenses(chosenCount)} ready
          to review
        </ReviewBar>
      )}
      {flow.dialog}
    </Stack>
  );
}

function ExpenseRow({
  expense,
  decision,
  disabled,
  onDecide,
}: {
  expense: UnconfirmedExpense;
  decision: Decision | undefined;
  disabled: boolean;
  onDecide: (decision: Decision | undefined) => void;
}) {
  const { suggestion } = expense;
  const shown = suggestion?.spendingCategoryId ?? null;
  const toggle = (next: Decision) =>
    onDecide(decision?.kind === next.kind ? undefined : next);
  return (
    <li
      className={cn(
        "grid gap-x-4 gap-y-2 py-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_23rem] md:items-center",
        decision?.kind === "skip" && "bg-well",
      )}
    >
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="min-w-0 text-sm">
          <EntityRefLink entity="expense" id={expense.id} name={expense.name} />
          <div className="mt-0.5 text-xs text-muted-foreground">
            {expense.date ? (
              <DateDisplay start={expense.date} stacked={false} />
            ) : (
              "No date"
            )}
          </div>
        </div>
        <span className="shrink-0 text-sm tabular-nums">
          {expense.amount === null ? "No amount" : cents(expense.amount)}
        </span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        {suggestion ? (
          <>
            <span>Suggested</span>
            <SpendingCategoryLabel
              id={suggestion.spendingCategoryId}
              name={suggestion.name}
            />
            <span className="tabular-nums">
              {SOURCE_LABELS[suggestion.source]}
              {suggestion.probability !== null &&
                ` · ${formatPercent(suggestion.probability, { maximumFractionDigits: 0 })}`}
            </span>
          </>
        ) : (
          "No suggestion"
        )}
      </div>
      <fieldset
        aria-label={`Category for ${expense.name}`}
        className="flex min-w-0 flex-wrap items-center gap-2 md:flex-nowrap md:justify-end"
      >
        {suggestion && (
          <Button
            size="sm"
            className="min-w-20"
            variant={decision?.kind === "accept" ? "secondary" : "outline"}
            aria-pressed={decision?.kind === "accept"}
            disabled={disabled}
            onClick={() =>
              toggle({ kind: "accept", shown: suggestion.spendingCategoryId })
            }
          >
            {decision?.kind === "accept" ? "Accepted" : "Accept"}
          </Button>
        )}
        <div className="min-w-0 grow basis-40 md:grow-0 md:basis-48">
          <EntityReferencePicker
            entity="spendingCategory"
            label={`Choose another category for ${expense.name}`}
            placeholder={suggestion ? "Choose another" : "Choose category"}
            value={decision?.kind === "choose" ? decision.category : null}
            disabled={disabled}
            clearable
            setValue={(category) =>
              onDecide(
                category ? { kind: "choose", shown, category } : undefined,
              )
            }
          />
        </div>
        <Button
          size="sm"
          className="min-w-18"
          variant={decision?.kind === "skip" ? "secondary" : "ghost"}
          aria-pressed={decision?.kind === "skip"}
          disabled={disabled}
          onClick={() => toggle({ kind: "skip" })}
        >
          {decision?.kind === "skip" ? "Skipped" : "Skip"}
        </Button>
      </fieldset>
    </li>
  );
}

type Assignment = AssignmentRequest["assignments"][number];

/** A choice lasts only while the suggestion it was made on does. */
const currentDecision = (
  expense: UnconfirmedExpense,
  decision: Decision | undefined,
) =>
  decision &&
  decision.kind !== "skip" &&
  decision.shown !== (expense.suggestion?.spendingCategoryId ?? null)
    ? undefined
    : decision;

function stagedAssignment(
  expense: UnconfirmedExpense,
  decision: Decision | undefined,
): Assignment[] {
  if (!decision || decision.kind === "skip") return [];
  return [
    {
      expenseId: expense.id,
      spendingCategoryId:
        decision.kind === "choose" ? decision.category.id : decision.shown,
      suggested: decision.shown,
    },
  ];
}

function sellerNote(seller: UnconfirmedSeller, leftOut: boolean) {
  if (!seller.suggestions.length)
    return "Nothing is suggested here. Choose a category for each expense, or skip it.";
  if (!seller.vendor)
    return "These expenses have no seller, so review them one at a time.";
  if (seller.suggestions.length > 1)
    return "This seller has more than one suggested category, so review its expenses one at a time.";
  return [
    seller.unsuggestedCount
      ? "Accept all covers only the suggested expenses. The rest stay as they are."
      : "Every expense here has the same suggested category.",
    suggestedCount(seller) > SUGGESTED_REVIEW_LIMIT &&
      `One review takes ${SUGGESTED_REVIEW_LIMIT} expenses, largest first.`,
    leftOut && "Expenses you decided on below are left out of Accept all.",
  ]
    .filter(Boolean)
    .join(" ");
}

/** The only way this page saves: preview, confirm, apply, then offer Undo. */
function useReviewFlow({
  refetch,
  savedNotice,
  onSaved,
}: {
  refetch: () => unknown;
  savedNotice: SavedNoticeRef;
  onSaved: (saved: Saved, expenseIds: readonly ExpenseShortcode[]) => void;
}) {
  const [review, setReview] =
    useState<SpendingClassificationReviewPreview | null>(null);
  const [open, setOpen] = useState(false);
  // A refusal means the page is out of date, so read it again.
  const onError = () => {
    setOpen(false);
    void refetch();
  };
  const preview = useMutation({
    mutationFn: (request: AssignmentRequest) =>
      spendingClassification.preview.call({ request }),
    onSuccess: (data) => {
      setReview(data);
      setOpen(true);
    },
    onError,
  });
  const apply = useMutation(spendingClassification.apply.mutationOptions());
  const save = (reviewed: SpendingClassificationReviewPreview) =>
    apply.mutate(
      { request: reviewed.request, fingerprint: reviewed.fingerprint },
      {
        onSuccess: ({ undo }) => {
          const ids = assignmentsOf(reviewed).map((row) => row.expenseId);
          onSaved({ count: ids.length, undo }, ids);
          setOpen(false);
        },
        onError,
      },
    );
  return {
    busy: preview.isPending || apply.isPending,
    checking: preview.isPending,
    error: apply.error ?? preview.error,
    check: (request: AssignmentRequest) => {
      apply.reset();
      preview.mutate(request);
    },
    dialog: review && (
      <ConfirmStep
        review={review}
        open={open}
        saving={apply.isPending}
        onOpenChange={setOpen}
        finalFocus={() => savedNotice.current ?? true}
        onSave={() => save(review)}
      />
    ),
  };
}

function ReviewBar({
  flow,
  count,
  request,
  note,
  children,
}: {
  flow: ReturnType<typeof useReviewFlow>;
  count: number;
  request: AssignmentRequest;
  note?: string | null;
  children: ReactNode;
}) {
  return (
    <div className="sticky bottom-(--app-chrome-bottom) z-10 flex flex-wrap items-center justify-between gap-2 rounded-sheet border border-border bg-sheet px-3 py-2.5">
      <output className="min-w-0 text-sm">
        {children}
        {note && <span className="block text-warning-ink">{note}</span>}
      </output>
      <Button disabled={flow.busy} onClick={() => flow.check(request)}>
        {flow.checking ? "Checking…" : `Review ${countLabel(count, "change")}`}
      </Button>
    </div>
  );
}

export function SellerReview({
  vendorId,
  onSaved,
  savedNotice,
}: {
  vendorId: VendorShortcode | null;
  onSaved: (saved: Saved) => void;
  savedNotice: SavedNoticeRef;
}) {
  const query = useInfiniteQuery(
    spendingClassification.unconfirmedExpenses.infiniteQueryOptions(
      { vendorId },
      {
        ...offsetPages,
        page: (input, offset) => ({ ...input, offset }),
        getNextPageParam: (last, _pages, offset) =>
          nextOffset(
            last.expenses.length,
            last.seller?.expenseCount ?? 0,
            offset,
          ),
      },
    ),
  );
  const [decisions, setDecisions] = useState<
    ReadonlyMap<ExpenseShortcode, Decision>
  >(new Map());
  const flow = useReviewFlow({
    refetch: query.refetch,
    savedNotice,
    onSaved: (result, ids) => {
      onSaved(result);
      setDecisions(
        (current) => new Map([...current].filter(([id]) => !ids.includes(id))),
      );
    },
  });

  const [first] = query.data?.pages ?? [];
  if (!first)
    return query.isError ? (
      <ErrorDisplay
        error={query.error}
        title="this seller's expenses"
        onRetry={() => void query.refetch()}
      />
    ) : (
      <LoadingRows />
    );
  const { seller } = first;
  if (!seller)
    return (
      <EmptyState size="page">
        Nothing is left to confirm for this seller.
      </EmptyState>
    );

  const rows = query.data?.pages.flatMap((page) => page.expenses) ?? [];
  const decisionOn = (row: UnconfirmedExpense) =>
    currentDecision(row, decisions.get(row.id));
  const staged = rows.flatMap((row) => stagedAssignment(row, decisionOn(row)));
  const batch = staged.slice(0, SUGGESTED_REVIEW_LIMIT);
  // Accept all never touches an expense someone decided on by itself.
  const decided = new Set(
    rows.flatMap((row) => (decisionOn(row) ? [row.id] : [])),
  );
  const { acceptAll } = seller;
  const undecided =
    acceptAll?.expenseIds.filter((id) => !decided.has(id)) ?? [];
  const suggested = suggestedCount(seller);
  return (
    <Stack gap="md">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">
            <SellerName seller={seller} />
          </h2>
          <p className="mt-0.5 text-sm text-muted-foreground tabular-nums">
            {expenses(seller.expenseCount)} · {cents(seller.amount)}
          </p>
        </div>
        {vendorId && acceptAll && undecided.length > 0 && (
          <Button
            variant={staged.length ? "outline" : "default"}
            disabled={flow.busy}
            onClick={() =>
              flow.check({
                action: "expenseAssignments",
                acceptAllFrom: [vendorId],
                assignments: undecided.map((expenseId) => ({
                  expenseId,
                  spendingCategoryId: acceptAll.spendingCategoryId,
                })),
              })
            }
          >
            {undecided.length < suggested
              ? `Accept ${undecided.length} of ${suggested} suggested`
              : `Accept all ${suggested} suggested`}
          </Button>
        )}
      </div>
      <SellerSuggestions seller={seller} />
      <p className="text-sm text-muted-foreground">
        {sellerNote(
          seller,
          rows.some((row) => row.suggestion && decided.has(row.id)),
        )}
      </p>
      {flow.error && <ErrorDisplay error={flow.error} live="alert" />}
      <ul
        aria-label="Expenses"
        className="divide-y divide-border border-y border-border [&_button]:scroll-mb-32 [&_input]:scroll-mb-32"
      >
        {rows.map((row) => (
          <ExpenseRow
            key={row.id}
            expense={row}
            decision={decisionOn(row)}
            disabled={flow.busy}
            onDecide={(decision) =>
              setDecisions((current) => {
                const next = new Map(current);
                if (decision) next.set(row.id, decision);
                else next.delete(row.id);
                return next;
              })
            }
          />
        ))}
      </ul>
      <ShowMore query={query}>Show more expenses</ShowMore>
      {staged.length > 0 && (
        <ReviewBar
          flow={flow}
          count={batch.length}
          request={{ action: "expenseAssignments", assignments: batch }}
        >
          {expenses(staged.length)} ready to review
        </ReviewBar>
      )}
      {flow.dialog}
    </Stack>
  );
}

const assignmentsOf = (review: SpendingClassificationReviewPreview) =>
  review.request.action === "expenseAssignments"
    ? review.request.assignments
    : [];

function ConfirmStep({
  review,
  open,
  saving,
  onOpenChange,
  finalFocus,
  onSave,
}: {
  review: SpendingClassificationReviewPreview;
  open: boolean;
  saving: boolean;
  onOpenChange: (open: boolean) => void;
  finalFocus: () => HTMLElement | true;
  onSave: () => void;
}) {
  const assignments = assignmentsOf(review);
  const categoryOf = new Map(
    assignments.map((row) => [row.expenseId, row.spendingCategoryId]),
  );
  const counts = new Map<SpendingCategoryShortcode, number>();
  for (const { spendingCategoryId: id } of assignments)
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  const records = (review.records ?? []).filter((row) =>
    categoryOf.has(row.expenseId),
  );
  const total = (side: "beforeCents" | "afterCents") =>
    cents(
      Number(
        review.categoryDeltas.reduce((sum, row) => sum + BigInt(row[side]), 0n),
      ) / 100,
    );
  const { request } = review;
  const sellerCount =
    (request.action === "expenseAssignments" &&
      request.acceptAllFrom?.length) ||
    1;
  const before = total("beforeCents");
  const after = total("afterCents");
  return (
    <Overlay
      open={open}
      onOpenChange={onOpenChange}
      finalFocus={finalFocus}
      size="lg"
      title={`Confirm ${expenses(assignments.length)}`}
      description={`${expenses(assignments.length)}${sellerCount > 1 ? ` from ${sellerCount} sellers` : ""} will have a confirmed category. Total spending, planned included, ${
        before === after
          ? `stays at ${before}.`
          : `would change from ${before} to ${after}.`
      }`}
      primary={{ label: "Save", pending: saving, onClick: onSave }}
    >
      {[...counts].map(([categoryId, count]) => {
        const named = records.filter(
          (row) => categoryOf.get(row.expenseId) === categoryId,
        );
        return (
          <section key={categoryId} className="min-w-0 space-y-1.5">
            <h3 className="flex min-w-0 items-center justify-between gap-3 text-sm">
              <SpendingCategoryLabel id={categoryId} />
              <span className="shrink-0 text-xs text-muted-foreground">
                {expenses(count)}
              </span>
            </h3>
            <ul className="max-h-48 min-w-0 space-y-1 overflow-y-auto border-l border-border pl-3 text-xs">
              {named.map((row) => (
                <li key={row.expenseId} className="min-w-0">
                  <EntityRefLink
                    entity="expense"
                    id={row.expenseId}
                    name={row.name}
                  />
                </li>
              ))}
              {named.length < count && (
                <li className="text-muted-foreground">
                  and {count - named.length} more
                </li>
              )}
            </ul>
          </section>
        );
      })}
      <CategoryDeltas review={review} />
    </Overlay>
  );
}

/** Lives above both views: saving can empty the seller it came from. */
function SavedNotice({
  saved,
  ref,
}: {
  saved: Saved;
  ref: Ref<HTMLDivElement>;
}) {
  const options = spendingClassification.apply.mutationOptions();
  const undo = useMutation({
    ...options,
    meta: { ...options.meta, classificationUndo: true },
  });
  const { undo: inverse } = saved;
  return (
    <div
      ref={ref}
      tabIndex={-1}
      className="flex flex-wrap items-center justify-between gap-2 rounded-sheet border border-border bg-sheet px-3 py-2 text-sm"
    >
      <output>
        {undo.isSuccess
          ? `Undone for ${expenses(saved.count)}.`
          : `Confirmed ${expenses(saved.count)}.`}
      </output>
      {inverse && !undo.isSuccess && (
        <Button
          variant="outline"
          size="sm"
          disabled={undo.isPending || undo.isError}
          onClick={() => undo.mutate(inverse)}
        >
          {undo.isPending ? "Undoing…" : "Undo"}
        </Button>
      )}
      {undo.error && (
        <ErrorDisplay error={undo.error} live="alert" className="w-full" />
      )}
    </div>
  );
}

export function SuggestedCategoriesPage() {
  const { seller } = route.useSearch();
  const [saved, setSaved] = useState<{ key: number; result: Saved } | null>(
    null,
  );
  const [accepted, setAccepted] = useState<AcceptedSellers>(new Map());
  const notice = useRef<HTMLDivElement>(null);
  const onSaved = (result: Saved) =>
    setSaved((last) => ({ key: (last?.key ?? 0) + 1, result }));
  return (
    <Page
      variant="list"
      deferredBody
      title="Suggested categories"
      layout="full"
    >
      <Stack gap="md" className="mx-auto w-full max-w-5xl px-4 py-4 md:px-6">
        {seller && (
          <Link
            to="/categories/suggested"
            className="self-start text-sm text-link underline-offset-4 hover:underline max-md:py-2"
          >
            All sellers
          </Link>
        )}
        {saved && (
          <SavedNotice key={saved.key} ref={notice} saved={saved.result} />
        )}
        {seller ? (
          <SellerReview
            key={seller}
            vendorId={seller === "none" ? null : seller}
            savedNotice={notice}
            onSaved={onSaved}
          />
        ) : (
          <SellerList
            accepted={accepted}
            onAccept={setAccepted}
            savedNotice={notice}
            onSaved={onSaved}
          />
        )}
      </Stack>
    </Page>
  );
}
