import { BASELINE_GUESS_PROBABILITY } from "@cubby/schemas/ai-evaluation";
import type {
  ExpenseShortcode,
  SpendingCategoryShortcode,
  VendorShortcode,
} from "@cubby/schemas/identifiers";
import {
  SUGGESTED_REVIEW_LIMIT,
  SURE_SUGGESTION_PROBABILITY,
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
import {
  createContext,
  useCallback,
  type ReactNode,
  type Ref,
  useContext,
  useMemo,
  useRef,
  useState,
} from "react";
import { z } from "zod";

import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { RecordEmoji } from "~/entity/components/record-emoji";
import { useEntityDisplayImage } from "~/entity/entity-media/entity-display-images";
import { Page } from "~/entity/page/page";
import { EntityReferencePicker } from "~/entity/picker/entity-reference-picker";
import { SpendingCategoryLabel } from "~/entity/presentation/spending-category-label";
import {
  createCurrencyColumn,
  createImageColumn,
  createNameColumn,
} from "~/entity/table/column-helpers";
import { ListWorkbench } from "~/entity/table/list-workbench";
import { useTableState } from "~/entity/table/use-table-state";
import { spendingClassification } from "~/integrations/tanstack-query/generated/domains/spendingClassification.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { useMediaQuery } from "~/lib/hooks/use-media-query";
import { formatCurrency, formatPercent } from "~/lib/number-format";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { DateDisplay } from "~/ui/data-ink/date-display";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { useTableConfig } from "~/ui/data-ink/table/use-table-config";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { Picker } from "~/ui/forms/picker";
import { ChevronLeftIcon } from "~/ui/icons/chevron-left.gen";
import { Button, buttonVariants } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { NoneValue } from "~/ui/primitives/none-value";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Overlay } from "~/ui/surfaces/overlay";
import { PageHeader } from "~/ui/surfaces/page-header";
import { Section } from "~/ui/surfaces/section";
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
 * the server can refuse if that changed. An expense without one is never sent.
 */
type Decision =
  | { kind: "accept"; shown: SpendingCategoryShortcode }
  | {
      kind: "choose";
      shown: SpendingCategoryShortcode | null;
      category: CategoryItem;
    };
type AcceptAll = NonNullable<UnconfirmedSeller["acceptAll"]>;
type AcceptedSellers = ReadonlyMap<VendorShortcode, AcceptAll>;
type Saved = {
  count: number;
  undo: SpendingClassificationReviewApplyInput | undefined;
};
type SavedNoticeRef = Ref<HTMLDivElement> & { current: HTMLDivElement | null };

const SOURCE_LABELS = { history: "Past orders", model: "AI" } as const;
/** Why leaving a guess alone is safe. */
const SKIPPABLE = `Guesses of ${formatPercent(BASELINE_GUESS_PROBABILITY)} or more already count in your spending, so you can skip any you don't know.`;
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

/** A category's emoji and name, for buttons that name one. The read carries each emoji: looking it up would arrive late, and shift the
 * rows under a click. */
function CategoryName({ name, emoji }: { name: string; emoji: string | null }) {
  return (
    <>
      <RecordEmoji
        entity="spendingCategory"
        emoji={emoji}
        size={12}
        className="me-0.5"
      />
      <span className="truncate">{name}</span>
    </>
  );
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
          <EntityRefLink
            entity="spendingCategory"
            id={row.spendingCategoryId}
            name={row.name}
            emoji={row.emoji}
          />
          <span className="tabular-nums">{row.expenseCount}</span>
        </li>
      ))}
      {hidden > 0 && <li>{hidden} more</li>}
      {!seller.acceptAll && seller.sureCount > 0 && (
        <li>{seller.sureCount} probably right</li>
      )}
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
        {cents(seller.spent)}
        {seller.back > 0 && (
          <span className="block text-xs text-positive">
            {cents(seller.back)} back
          </span>
        )}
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
        Cubby guessed categories for {expenses(first.expenseCount)} from{" "}
        {countLabel(first.sellerCount, "seller", { formatted: true })}. Accept a
        seller whose guess is right, or review its expenses one by one.{" "}
        {SKIPPABLE}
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

/** Too narrow, or touched rather than clicked: choices move under the row. */
const COMPACT = "(width < 72rem), (pointer: coarse)";

const fold = (text: string | null | undefined) =>
  (text ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** Whether `text` says more than the values already on screen. */
function addsTo(known: readonly (string | null | undefined)[], text: string) {
  let left = fold(text);
  for (const value of known.map(fold)) {
    if (value.includes(left)) return false;
    left = left.replace(value, "");
  }
  return !/^(?:from|to|paidyou)*$/u.test(left);
}

/** Names a row by what it was for, rather than repeating the seller. */
function reviewRow(
  expense: UnconfirmedExpense,
  seller: string | undefined,
): UnconfirmedExpense {
  const { paymentApp, transaction, notes, possibleOrigin } = expense;
  const repeatsSeller = (name: string) =>
    seller !== undefined && fold(name) === fold(seller);
  const { person, memo } = paymentApp ?? { person: null, memo: null };
  const name = memo
    ? addsTo([memo, person, seller], expense.name)
      ? `${memo} · ${expense.name}`
      : memo
    : repeatsSeller(expense.name)
      ? (expense.amount ?? 0) < 0
        ? "Refund"
        : "Purchase"
      : expense.name;
  const noted = [notes, transaction?.notes].filter(
    (text) => text != null && addsTo([name, person], text),
  );
  return {
    ...expense,
    name,
    notes: [...new Set(noted)].join(" · ") || null,
    possibleOrigin: possibleOrigin && {
      ...possibleOrigin,
      name: repeatsSeller(possibleOrigin.name)
        ? "Purchase"
        : possibleOrigin.name,
    },
  };
}

type Fact = {
  id: string;
  /** Heads the column, and labels the value outside one. */
  label: string;
  /** What two rows must share to say the same thing; null says nothing. */
  key: (row: UnconfirmedExpense) => string | null | undefined;
  value: (row: UnconfirmedExpense) => ReactNode;
  minSize?: number;
  maxSize: number;
};

/** One line in a column; a narrow row has no hover to read the rest by. */
function FactText({ text }: { text: string }) {
  const { compact } = useReview();
  return (
    <span
      className={cn(
        "min-w-0 text-foreground",
        compact ? "wrap-anywhere" : "truncate",
      )}
      title={text}
    >
      {text}
    </span>
  );
}

const textFact = (
  id: string,
  label: string,
  key: Fact["key"],
  maxSize = 240,
): Fact => ({
  id,
  label,
  key,
  value: (row) => <FactText text={key(row) ?? ""} />,
  maxSize,
});
const refFact = (
  id: "project" | "outing" | "ledgerParty" | "financialAccount",
  label: string,
  ref: (
    row: UnconfirmedExpense,
  ) => { id: string; name: string } | null | undefined,
): Fact => ({
  id,
  label,
  key: (row) => ref(row)?.id,
  value: (row) => {
    const record = ref(row);
    return record && <EntityRefLink entity={id} {...record} />;
  },
  maxSize: 260,
});

const isForBuyer = ({ purchaser, beneficiaries }: UnconfirmedExpense) =>
  purchaser !== null &&
  beneficiaries.length === 1 &&
  beneficiaries[0]?.party?.id === purchaser.id;

const forWhom: Fact = {
  id: "for",
  label: "For",
  key: (row) =>
    isForBuyer(row)
      ? "buyer"
      : row.beneficiaries.some(({ party }) => party)
        ? JSON.stringify(row.beneficiaries)
        : null,
  value: (row) =>
    isForBuyer(row) ? (
      <span className="text-muted-foreground">The buyer</span>
    ) : (
      <span className="flex min-w-0 items-center gap-1">
        {row.beneficiaries.map(({ party, basis }) =>
          party && basis !== "assumed_household" ? (
            <EntityRefLink key={party.id} entity="ledgerParty" {...party} />
          ) : (
            <span
              key={basis}
              className="truncate text-muted-foreground"
              title={party ? "Assumed. Nobody is recorded." : undefined}
            >
              {party ? "Household" : "Not recorded"}
            </span>
          ),
        )}
      </span>
    ),
  maxSize: 260,
};

const refundOf: Fact = {
  id: "refundOf",
  // Nothing links the two, so the label must not claim it.
  label: "Possible refund of",
  key: (row) => row.possibleOrigin?.id,
  value: ({ possibleOrigin: origin }) =>
    origin && (
      <span className="flex min-w-0 items-center gap-1.5 max-md:flex-wrap">
        <EntityRefLink entity="expense" id={origin.id} name={origin.name} />
        <CurrencyValue value={origin.amount} interactive={false} />
        <span className="shrink-0 text-muted-foreground">
          {formatCalendarDay(origin.date, "dateShort")}
        </span>
      </span>
    ),
  // Rare, so the rows the table measures may not hold one.
  minSize: 290,
  maxSize: 320,
};

/** In the order the columns stand, and give way where width is short. */
const FACTS: readonly Fact[] = [
  textFact("with", "With", (row) => row.paymentApp?.person),
  refFact("project", "Project", (row) => row.project),
  refFact("ledgerParty", "Bought by", (row) => row.purchaser),
  refundOf,
  forWhom,
  textFact("bank", "Bank says", (row) => row.transaction?.category),
  textFact("notes", "Notes", (row) => row.notes, 320),
  refFact("financialAccount", "Paid with", (row) => row.transaction?.account),
  textFact("record", "Bank record", (row) => row.transaction?.description, 360),
  refFact("outing", "Outing", (row) => row.outing),
  textFact("order", "Order", (row) => row.orderId),
];

/** Facts worth a column, and those every row shares, which are said once. */
function factsOf(rows: readonly UnconfirmedExpense[]) {
  const varying: Fact[] = [];
  const shared: Fact[] = [];
  for (const fact of FACTS) {
    const keys = new Set(rows.map((row) => fact.key(row) || null));
    if (keys.size > 1 || (rows.length === 1 && !keys.has(null)))
      varying.push(fact);
    else if (!keys.has(null)) shared.push(fact);
  }
  return { varying, shared };
}

function LabelledFact({ fact, row }: { fact: Fact; row: UnconfirmedExpense }) {
  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
      <span className="shrink-0">{fact.label}</span>
      {fact.value(row)}
    </span>
  );
}

/** `confirm` asks whether one guess is right; `pick` offers the likely ones. */
type Ask = "confirm" | "pick";

/** Read through context, so a decision never remounts the cell it is made in. */
const ReviewContext = createContext<{
  decisionOn: (row: UnconfirmedExpense) => Decision | undefined;
  decide: (row: UnconfirmedExpense, decision: Decision | undefined) => void;
  disabled: boolean;
  compact: boolean;
  ask: Ask;
} | null>(null);

function useReview() {
  const review = useContext(ReviewContext);
  if (!review) throw new Error("A review row needs its ReviewContext.");
  return review;
}

const percentOf = (probability: number | null) =>
  probability === null
    ? null
    : formatPercent(probability, { maximumFractionDigits: 0 });

function GuessButton({
  name,
  emoji,
  source,
  probability,
  pressed,
  onClick,
}: {
  name: string;
  emoji: string | null;
  /** Where the guess came from: beside it, or on hover where width is short. */
  source?: string;
  probability: number | null;
  pressed: boolean;
  onClick: () => void;
}) {
  const { compact, disabled } = useReview();
  const percent = percentOf(probability);
  return (
    <Button
      size={compact ? "sm" : "xs"}
      className={cn("max-w-full min-w-0 shrink text-xs", compact && "h-11")}
      variant={pressed ? "default" : "outline"}
      title={source ? `${name}, from ${source}` : name}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
    >
      <CategoryName name={name} emoji={emoji} />
      <span className={cn("tabular-nums", !pressed && "text-muted-foreground")}>
        {[compact ? source : null, percent].filter(Boolean).join(" ")}
      </span>
    </Button>
  );
}

const isSure = ({ suggestion }: UnconfirmedExpense) =>
  (suggestion?.probability ?? 0) >= SURE_SUGGESTION_PROBABILITY;

/** A second choice worth offering: not one Cubby all but rules out. */
const runnerUpOf = ({ suggestion }: UnconfirmedExpense) =>
  (suggestion?.runnerUp?.probability ?? 0) >= BASELINE_GUESS_PROBABILITY
    ? (suggestion?.runnerUp ?? null)
    : null;

/** The width one row's choices need. The table cannot measure a live picker. */
const choiceWidth = (row: UnconfirmedExpense, ask: Ask) =>
  [row.suggestion, ask === "pick" ? runnerUpOf(row) : null].reduce(
    (width, guess) =>
      guess ? width + 72 + Math.min(guess.name.length, 24) * 6.5 : width,
    ask === "confirm" ? 180 : 128,
  );

function CategoryChoice({ row }: { row: UnconfirmedExpense }) {
  const { decisionOn, decide, disabled, compact, ask } = useReview();
  const { suggestion } = row;
  const decision = decisionOn(row);
  const shown = suggestion?.spendingCategoryId ?? null;
  const chosen = decision?.kind === "choose" ? decision.category : null;
  const second = ask === "pick" ? runnerUpOf(row) : null;
  const accepted = decision?.kind === "accept";
  const toggleAccept = () =>
    suggestion &&
    decide(
      row,
      accepted
        ? undefined
        : { kind: "accept", shown: suggestion.spendingCategoryId },
    );
  const secondChosen =
    second !== null && chosen?.id === second?.spendingCategoryId;
  return (
    <fieldset
      aria-label={`Category for ${row.name}`}
      className={cn(
        "flex min-w-0 items-center gap-1.5",
        compact && "flex-wrap",
      )}
    >
      {suggestion && ask === "confirm" && (
        <>
          <span
            className="flex min-w-0 items-center gap-1 text-xs text-foreground"
            title={`${suggestion.name}, from ${SOURCE_LABELS[suggestion.source]}`}
          >
            <CategoryName name={suggestion.name} emoji={suggestion.emoji} />
            <span className="text-muted-foreground tabular-nums">
              {percentOf(suggestion.probability)}
            </span>
          </span>
          <Button
            size={compact ? "sm" : "xs"}
            className={cn("shrink-0 text-xs", compact && "h-11 min-w-16")}
            variant={accepted ? "default" : "outline"}
            aria-label={`Yes, ${row.name} is ${suggestion.name}`}
            aria-pressed={accepted}
            disabled={disabled}
            onClick={toggleAccept}
          >
            Yes
          </Button>
        </>
      )}
      {suggestion && ask === "pick" && (
        <GuessButton
          name={suggestion.name}
          emoji={suggestion.emoji}
          source={SOURCE_LABELS[suggestion.source]}
          probability={suggestion.probability}
          pressed={accepted}
          onClick={toggleAccept}
        />
      )}
      {second && (
        <GuessButton
          name={second.name}
          emoji={second.emoji}
          probability={second.probability}
          pressed={secondChosen}
          onClick={() =>
            decide(
              row,
              secondChosen
                ? undefined
                : {
                    kind: "choose",
                    shown,
                    category: {
                      id: second.spendingCategoryId,
                      name: second.name,
                    },
                  },
            )
          }
        />
      )}
      <div className={compact ? "min-w-0 grow basis-40" : "w-28 shrink-0"}>
        <EntityReferencePicker
          entity="spendingCategory"
          label={`Choose another category for ${row.name}`}
          placeholder={
            !suggestion ? "Choose" : ask === "confirm" ? "Change" : "Other"
          }
          value={secondChosen ? null : chosen}
          disabled={disabled}
          compact={!compact}
          clearable
          setValue={(category) =>
            decide(
              row,
              category ? { kind: "choose", shown, category } : undefined,
            )
          }
        />
      </div>
    </fieldset>
  );
}

/** A narrow row's facts and choices, under its name and amount. */
function CompactRow({
  row,
  facts,
}: {
  row: UnconfirmedExpense;
  facts: readonly Fact[];
}) {
  const { decisionOn } = useReview();
  return (
    <div
      className={cn(
        "space-y-2 border-b border-hairline-soft px-2 pb-3 text-xs whitespace-normal text-muted-foreground",
        decisionOn(row) && "bg-(--row-selected)",
      )}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span>
          {row.date ? formatCalendarDay(row.date, "dateShort") : "No date"}
        </span>
        {facts.map((fact) =>
          fact.key(row) ? (
            <LabelledFact key={fact.id} fact={fact} row={row} />
          ) : null,
        )}
      </div>
      <CategoryChoice row={row} />
    </div>
  );
}

const helper = createCubbyColumnHelper<UnconfirmedExpense>();

const reviewColumns = (categoryWidth: number) =>
  createCubbyColumnCollection<UnconfirmedExpense>((add) => {
    add(
      createImageColumn(helper, {
        imageRef: (row) => ({ entityKind: "expense", entityId: row.id }),
      }),
    );
    add(
      createNameColumn(helper, "expense", "name", {
        header: "What",
        enableSorting: false,
      }),
    );
    add(
      helper.accessor((row) => row.date ?? undefined, {
        id: "date",
        header: "Date",
        sortUndefined: "last",
        sortDescFirst: true,
        meta: { className: "w-28", valueKind: "date" },
        cell: ({ row: { original } }) =>
          original.date ? (
            formatCalendarDay(original.date, "dateShort")
          ) : (
            <NoneValue />
          ),
      }),
    );
    add({
      ...createCurrencyColumn(helper, "amount", { header: "Amount" }),
      // By size, as the server orders them: a large refund matters as much.
      sortFn: (a, b) =>
        Math.abs(a.original.amount ?? 0) - Math.abs(b.original.amount ?? 0),
    });
    add(
      helper.accessor((row) => row.suggestion?.name, {
        id: "category",
        header: "Cubby's guess",
        sortUndefined: "last",
        size: categoryWidth,
        minSize: categoryWidth,
        enableHiding: false,
        cell: ({ row }) => <CategoryChoice row={row.original} />,
      }),
    );
    for (const { id, label, key, value, minSize, maxSize } of FACTS)
      add(
        helper.accessor((row) => key(row) || undefined, {
          id,
          header: label,
          enableSorting: false,
          minSize,
          maxSize,
          meta: { prose: true },
          cell: ({ row: { original } }) =>
            key(original) ? value(original) : <NoneValue />,
        }),
      );
  });

const TABLE_STATE = {
  initialSort: "amount",
  initialSortDesc: true,
  initialPagination: { pageIndex: 0, pageSize: Number.MAX_SAFE_INTEGER },
  readUrlState: false,
};
const PRIORITY = ["date", "amount", "category", ...FACTS.map(({ id }) => id)];
const WIDE_COLUMNS = {
  priority: PRIORITY,
  forceVisible: ["date", "amount", "category"],
};
const COMPACT_COLUMNS = { priority: PRIORITY, forceVisible: ["amount"] };
const SORTS = [
  { value: "amount", label: "Largest first" },
  { value: "date", label: "Newest first" },
  { value: "category", label: "Category A to Z" },
];

function ExpenseTable({
  rows,
  ask,
  label,
  total,
  disabled,
  decisionOn,
  onDecide,
}: {
  rows: readonly UnconfirmedExpense[];
  ask: Ask;
  label: string;
  /** How many of these there are, loaded or not. */
  total: number;
  disabled: boolean;
  decisionOn: (row: UnconfirmedExpense) => Decision | undefined;
  onDecide: (row: UnconfirmedExpense, decision: Decision | undefined) => void;
}) {
  const compact = useMediaQuery(COMPACT);
  const tableState = useTableState(TABLE_STATE);
  const { sorting, setSorting } = tableState;
  const categoryWidth = Math.max(...rows.map((row) => choiceWidth(row, ask)));
  const columns = useMemo(() => reviewColumns(categoryWidth), [categoryWidth]);
  const { varying, shared } = useMemo(() => factsOf(rows), [rows]);
  const columnVisibility = useMemo(
    () => ({
      date: !compact,
      category: !compact,
      ...Object.fromEntries(
        FACTS.map((fact) => [fact.id, !compact && varying.includes(fact)]),
      ),
    }),
    [compact, varying],
  );
  const review = useMemo(
    () => ({
      decisionOn,
      decide: onDecide,
      disabled,
      compact,
      ask,
    }),
    [decisionOn, onDecide, disabled, compact, ask],
  );
  const data = useMemo(() => [...rows], [rows]);
  const table = useTableConfig({
    data,
    columns,
    tableState,
    manualSorting: false,
    manualFiltering: false,
    completeLocalData: rows.length === total,
    initialColumnVisibility: columnVisibility,
    columnVisibility,
    adaptiveColumns: compact ? COMPACT_COLUMNS : WIDE_COLUMNS,
    getRowId: (row) => row.id,
  });
  const openIds = new Set<string>(compact ? rows.map((row) => row.id) : []);
  const [sort] = sorting;
  const partial =
    rows.length < total && sort && !(sort.id === "amount" && sort.desc);
  return (
    <ReviewContext value={review}>
      {(compact || partial) && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
          {compact && (
            <Picker
              mode="choose"
              label="Sort expenses"
              className="w-44"
              options={SORTS}
              value={sort?.id ?? null}
              onValueChange={(id) =>
                setSorting(id ? [{ id, desc: id !== "category" }] : [])
              }
            />
          )}
          {partial && (
            <output>
              Showing {rows.length} of {total}. Sorting covers only these.
            </output>
          )}
        </div>
      )}
      <div className="border-y border-border [&_button]:scroll-mb-32 [&_input]:scroll-mb-32">
        <ListWorkbench
          model={{ subjectEntity: "expense", table }}
          mode="embedded"
          ariaLabel={label}
          showColumnMenu={!compact}
          contextualStatus={
            shared.length > 0 && (
              <p className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
                <span>
                  All {rows.length}
                  {rows.length < total && " loaded"}:
                </span>
                {shared.map((fact) => (
                  <LabelledFact key={fact.id} fact={fact} row={rows[0]!} />
                ))}
              </p>
            )
          }
          rowDetail={{
            openIds,
            render: (row) => <CompactRow row={row.original} facts={varying} />,
          }}
          getRowClassName={(row) =>
            cn(
              openIds.has(row.id) && "[&>td]:bg-none!",
              decisionOn(row.original) &&
                "[--table-row-surface:var(--row-selected)]",
            )
          }
        />
      </div>
    </ReviewContext>
  );
}

type Assignment = AssignmentRequest["assignments"][number];

/** A choice lasts only while the suggestion it was made on does. */
const currentDecision = (
  expense: UnconfirmedExpense,
  decision: Decision | undefined,
) =>
  decision?.shown === (expense.suggestion?.spendingCategoryId ?? null)
    ? decision
    : undefined;

function stagedAssignment(
  expense: UnconfirmedExpense,
  decision: Decision | undefined,
): Assignment[] {
  if (!decision) return [];
  return [
    {
      expenseId: expense.id,
      spendingCategoryId:
        decision.kind === "choose" ? decision.category.id : decision.shown,
      suggested: decision.shown,
    },
  ];
}

/** Said only where Accept all would cover less than it seems to. */
function acceptNote(seller: UnconfirmedSeller, leftOut: boolean) {
  if (!seller.acceptAll) return null;
  if (leftOut) return "Accept leaves out the expenses you decided on below.";
  return suggestedCount(seller) > SUGGESTED_REVIEW_LIMIT
    ? `One review takes ${SUGGESTED_REVIEW_LIMIT} expenses, largest first.`
    : null;
}

function SellerMark({ id, name }: { id: VendorShortcode; name: string }) {
  const displayImage = useEntityDisplayImage({
    entityKind: "vendor",
    entityId: id,
  });
  return (
    <EntityIdentityMark
      entity="vendor"
      id={id}
      name={name}
      displayImage={displayImage}
      size="row"
    />
  );
}

function SellerHeader({
  seller,
  action,
  note,
}: {
  seller?: UnconfirmedSeller;
  action?: ReactNode;
  note?: string | null;
}) {
  return (
    <PageHeader
      layout="inline"
      headingAs="h2"
      lead={
        <Link
          to="/categories/suggested"
          className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:basis-full"
        >
          <ChevronLeftIcon aria-hidden className="size-3.5" />
          All sellers
        </Link>
      }
      title={
        seller &&
        (seller.vendor ? (
          <span className="flex min-w-0 items-center gap-2">
            <SellerMark {...seller.vendor} />
            <EntityRefLink entity="vendor" {...seller.vendor} bare />
          </span>
        ) : (
          "No seller"
        ))
      }
      facts={
        seller && [
          expenses(seller.expenseCount),
          `${cents(seller.spent)} spent`,
          ...(seller.back > 0
            ? [
                <span key="back" className="text-positive">
                  {cents(seller.back)} back
                </span>,
              ]
            : []),
          ...(seller.unsuggestedCount > 0
            ? [`${seller.unsuggestedCount} without a suggestion`]
            : []),
        ]
      }
      actions={action}
      below={
        note && <p className="mt-2 text-xs text-muted-foreground">{note}</p>
      }
    />
  );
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
  const pages = query.data?.pages;
  const rows = useMemo(
    () =>
      pages?.flatMap((page) =>
        page.expenses.map((row) => reviewRow(row, page.seller?.vendor?.name)),
      ) ?? [],
    [pages],
  );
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
  const decisionOn = useCallback(
    (row: UnconfirmedExpense) => currentDecision(row, decisions.get(row.id)),
    [decisions],
  );
  const decide = useCallback(
    ({ id }: UnconfirmedExpense, decision: Decision | undefined) =>
      setDecisions((current) => {
        const next = new Map(current);
        if (decision) next.set(id, decision);
        else next.delete(id);
        return next;
      }),
    [],
  );

  const [first] = pages ?? [];
  if (!first)
    return (
      <Stack gap="md">
        <SellerHeader />
        {query.isError ? (
          <ErrorDisplay
            error={query.error}
            title="this seller's expenses"
            onRetry={() => void query.refetch()}
          />
        ) : (
          <LoadingRows />
        )}
      </Stack>
    );
  const { seller } = first;
  if (!seller)
    return (
      <Stack gap="md">
        <SellerHeader />
        <EmptyState size="page">
          Nothing is left to confirm for this seller.
        </EmptyState>
      </Stack>
    );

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
  const [guess] = seller.suggestions;
  // One category for all is one question. Otherwise the guesses worth a glance
  // are asked about first, and the weak ones wait until someone wants them.
  const sure = acceptAll ? [] : rows.filter(isSure);
  const unsure = acceptAll ? [] : rows.filter((row) => !isSure(row));
  const unsureCount = seller.expenseCount - seller.sureCount;
  const sureLeft = sure.filter((row) => !decided.has(row.id));
  const sureBatch = sureLeft.slice(0, SUGGESTED_REVIEW_LIMIT);
  const table = { disabled: flow.busy, decisionOn, onDecide: decide };
  const showMore = <ShowMore query={query}>Show more expenses</ShowMore>;
  return (
    <Stack gap="md">
      <SellerHeader
        seller={seller}
        note={acceptNote(
          seller,
          rows.some((row) => row.suggestion && decided.has(row.id)),
        )}
        action={
          vendorId &&
          acceptAll &&
          undecided.length > 0 && (
            <Button
              className="max-w-full max-md:h-11"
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
                ? `Accept ${undecided.length} of ${suggested} as`
                : `Accept all ${suggested} as`}{" "}
              <CategoryName
                name={seller.suggestions[0]?.name ?? ""}
                emoji={seller.suggestions[0]?.emoji ?? null}
              />
            </Button>
          )
        }
      />
      {flow.error && <ErrorDisplay error={flow.error} live="alert" />}
      <p className="max-w-4xl text-sm text-muted-foreground">
        {acceptAll && guess
          ? `Cubby's best guess is ${guess.name} for ${suggested === 1 ? "this expense" : `${suggested === seller.expenseCount ? "all " : ""}${suggested} of these`}. Accept if that's right, or change any that aren't.`
          : "Cubby guessed categories for these expenses. Accept the ones that are right and change the ones that aren't."}{" "}
        {SKIPPABLE}
      </p>
      {acceptAll ? (
        <>
          <ExpenseTable
            {...table}
            rows={rows}
            ask="confirm"
            label="Expenses"
            total={seller.expenseCount}
          />
          {showMore}
        </>
      ) : (
        <>
          {sure.length > 0 && (
            <Section
              title="Probably right"
              headingAs="h3"
              count={seller.sureCount}
              actions={
                sureBatch.length > 0 && (
                  <Button
                    size="sm"
                    className="max-md:h-11"
                    variant={staged.length ? "outline" : "default"}
                    disabled={flow.busy}
                    onClick={() =>
                      flow.check({
                        action: "expenseAssignments",
                        assignments: sureBatch.flatMap((row) =>
                          row.suggestion
                            ? stagedAssignment(row, {
                                kind: "accept",
                                shown: row.suggestion.spendingCategoryId,
                              })
                            : [],
                        ),
                      })
                    }
                  >
                    {sureBatch.length < seller.sureCount
                      ? `Accept ${sureBatch.length} of ${seller.sureCount}`
                      : `Accept all ${seller.sureCount}`}
                  </Button>
                )
              }
            >
              <ExpenseTable
                {...table}
                rows={sure}
                ask="confirm"
                label="Probably right"
                total={seller.sureCount}
              />
              {sure.length < seller.sureCount && showMore}
            </Section>
          )}
          {unsureCount > 0 && (
            <Section
              title="Not sure"
              headingAs="h3"
              count={unsureCount}
              caption="There wasn't enough to go on. Pick a category for any you remember, and leave the rest."
              disclosure={{ defaultOpen: seller.sureCount === 0 }}
            >
              {unsure.length > 0 && (
                <ExpenseTable
                  {...table}
                  rows={unsure}
                  ask="pick"
                  label="Not sure"
                  total={unsureCount}
                />
              )}
              {showMore}
            </Section>
          )}
        </>
      )}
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
      <Stack
        gap="md"
        className={cn(
          "mx-auto w-full px-4 py-4 md:px-6",
          !seller && "max-w-5xl",
        )}
      >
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
