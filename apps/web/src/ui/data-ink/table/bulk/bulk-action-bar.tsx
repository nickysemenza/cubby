import type { RowData } from "@tanstack/react-table";

import { formatCount } from "~/lib/number-format";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { Button } from "~/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";
import { Spinner } from "~/ui/primitives/spinner";
import { Row as LayoutRow } from "~/ui/surfaces/row";

import {
  type BulkAction,
  resolveBulkActionAvailability,
} from "../bulk-actions.types";
import type { CubbyRow as Row } from "../table-features";
import type { tableMoneyTotals } from "./table-money";

export interface BulkActionBarProps<TData extends RowData> {
  selectedCount: number;
  moneyTotals?: ReturnType<typeof tableMoneyTotals>;
  selectedRows: Row<TData>[];
  actions: BulkAction<TData>[];
  onExecute: (action: BulkAction<TData>, rows: Row<TData>[]) => Promise<void>;
  onClearSelection: () => void;
  isExecuting: boolean;
  currentAction: BulkAction<TData> | null;
  /**
   * "Select all N matching" affordance. Shown when every loaded row is
   * selected but the filtered set has more on the server. Present only in
   * infinite mode where more pages can be pulled in.
   */
  selectAllMatching?: {
    /** Total rows matching the current filters (server count). */
    totalCount: number | undefined;
    hasNextPage?: boolean;
    /** Rows currently in memory (all selected when this shows). */
    loadedCount: number;
    /** Load every remaining page, then select all. */
    onSelectAll: () => Promise<void>;
    isSelectingAll: boolean;
  };
  /** Stale placeholder rows are visible but must not be acted on. */
  disabled?: boolean;
  /** Eligibility is checked against resolved records before any action runs. */
  selectionIncomplete?: boolean;
  /** Unselected matching records inside collapsed folded Product groups. */
  closedGroupUnselectedCount?: number;
}

/** Ghost-on-ink chips: the bar's verbs sit on the inverted Sunroom pill. */
const INK_BUTTON =
  "h-7 rounded-full border-background/20 bg-background/10 px-3 text-xs font-medium text-background hover:bg-background/20 hover:text-background";

/** The most verbs the bar shows; the rest, and always Delete, sit under More. */
const PRIMARY_ACTIONS = 3;

/**
 * The Sunroom floating bulk action bar: an inverted ink pill that rises from
 * the bottom edge while rows are selected. Shows the mono selection count
 * (and money totals), its first verbs, More, and Clear. On a desktop it is
 * one pill; on a phone it spans the gutters and wraps onto a second line, so
 * Delete under More stays reachable at every width.
 */
export function BulkActionBar<TData extends RowData>({
  selectedCount,
  selectedRows,
  moneyTotals,
  actions,
  onExecute,
  onClearSelection,
  isExecuting,
  currentAction,
  selectAllMatching,
  disabled = false,
  selectionIncomplete = false,
  closedGroupUnselectedCount = 0,
}: BulkActionBarProps<TData>) {
  if (selectedCount === 0) return null;

  // Offer "select all N" only once every loaded row is selected and the
  // server has more matching rows than are in memory.
  const eligibleSelection =
    selectAllMatching != null &&
    selectedCount >= selectAllMatching.loadedCount &&
    (selectAllMatching.totalCount === undefined
      ? selectAllMatching.hasNextPage === true
      : selectAllMatching.loadedCount < selectAllMatching.totalCount)
      ? selectAllMatching
      : undefined;

  const handleActionClick = (action: BulkAction<TData>) => {
    if (
      disabled ||
      (!selectionIncomplete &&
        resolveBulkActionAvailability(action, selectedRows).status !==
          "available")
    ) {
      return;
    }
    void onExecute(action, selectedRows);
  };
  const orderedActions = actions
    .map((action) => ({
      action,
      availability: selectionIncomplete
        ? { status: "available" as const }
        : resolveBulkActionAvailability(action, selectedRows),
    }))
    .filter(({ availability }) => availability.status !== "hidden")
    .sort(
      (a, b) =>
        Number(a.action.tone === "destructive") -
        Number(b.action.tone === "destructive"),
    );
  const primary = orderedActions
    .filter(({ action }) => action.tone !== "destructive")
    .slice(0, PRIMARY_ACTIONS);
  const overflow = orderedActions.filter((entry) => !primary.includes(entry));

  return (
    <LayoutRow
      as="section"
      data-bulk-action-bar
      align="center"
      gap="md"
      wrap
      aria-label="Selected rows"
      aria-description={
        selectionIncomplete
          ? "Actions load complete records and check the whole selection before running."
          : undefined
      }
      className="fixed bottom-[calc(var(--app-chrome-bottom,0px)+1.25rem)] left-1/2 z-50 max-w-[calc(100%-2rem)] -translate-x-1/2 flex-nowrap rounded-full bg-foreground py-1.5 pr-1.5 pl-4 whitespace-nowrap text-background shadow-overlay transition-[opacity,translate] duration-(--brand-motion-standard) ease-cozy max-sm:right-4 max-sm:left-4 max-sm:max-w-none max-sm:translate-x-0 max-sm:flex-wrap max-sm:gap-y-1.5 max-sm:rounded-sheet max-sm:py-2 max-sm:pl-3 starting:translate-y-4 starting:opacity-0"
    >
      <span className="min-w-0 shrink font-mono text-xs font-normal tabular-nums max-sm:whitespace-normal">
        {formatCount(selectedCount)} selected
        {closedGroupUnselectedCount > 0 ? (
          <span className="text-background/75">
            {" "}
            · {formatCount(closedGroupUnselectedCount)} in closed groups not
            selected
          </span>
        ) : null}
        {moneyTotals?.map((total) => (
          <span key={total.columnId}>
            {" "}
            · {moneyTotals.length > 1 ? `${total.label} ` : ""}
            <CurrencyValue
              value={total.value}
              interactive={false}
              tone={false}
            />
          </span>
        ))}
      </span>

      {eligibleSelection && (
        <Button
          variant="ghost"
          size="sm"
          className={INK_BUTTON}
          onClick={() => void eligibleSelection.onSelectAll()}
          disabled={disabled || isExecuting || eligibleSelection.isSelectingAll}
        >
          {eligibleSelection.isSelectingAll && (
            <Spinner className="mr-1 size-3" aria-hidden="true" />
          )}
          Select all{" "}
          {eligibleSelection.totalCount == null
            ? "matching"
            : formatCount(eligibleSelection.totalCount)}
        </Button>
      )}

      <LayoutRow
        align="center"
        gap="sm"
        className="min-w-0 flex-nowrap max-sm:order-last max-sm:w-full max-sm:overflow-x-auto"
      >
        {primary.map(({ action, availability }) => {
          const disabledReason =
            availability.status === "disabled"
              ? availability.reason
              : undefined;
          return (
            <Button
              key={action.id}
              variant="outline"
              className={INK_BUTTON}
              size="sm"
              onClick={() => handleActionClick(action)}
              disabled={disabled || isExecuting || disabledReason != null}
              title={disabledReason}
              aria-label={
                disabledReason
                  ? `${action.label}, ${disabledReason}`
                  : undefined
              }
            >
              {isExecuting && currentAction?.id === action.id ? (
                <Spinner className="mr-1 size-3" aria-hidden="true" />
              ) : action.icon ? (
                <span className="mr-1">{action.icon}</span>
              ) : null}
              {action.label}
            </Button>
          );
        })}
        {overflow.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="outline"
                  size="sm"
                  disabled={disabled || isExecuting}
                  className={INK_BUTTON}
                />
              }
            >
              {isExecuting &&
                currentAction &&
                !primary.some(
                  (entry) => entry.action.id === currentAction.id,
                ) && <Spinner className="mr-1 size-3" aria-hidden="true" />}
              More
              <ChevronDownIcon />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              side="top"
              align="end"
              className="w-auto min-w-44"
            >
              {overflow.map(({ action, availability }) => {
                const disabledReason =
                  availability.status === "disabled"
                    ? availability.reason
                    : undefined;
                return (
                  <DropdownMenuItem
                    key={action.id}
                    variant={
                      action.tone === "destructive" ? "destructive" : undefined
                    }
                    disabled={disabledReason != null}
                    onClick={() => handleActionClick(action)}
                  >
                    {action.icon}
                    <span className="min-w-0">
                      {action.label}
                      {disabledReason && (
                        <span className="block text-xs text-muted-foreground">
                          {disabledReason}
                        </span>
                      )}
                    </span>
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </LayoutRow>

      <Button
        variant="ghost"
        size="sm"
        onClick={onClearSelection}
        disabled={disabled || isExecuting}
        className="ml-auto size-7 shrink-0 rounded-full bg-foreground p-0 text-background hover:bg-background/20 hover:text-background"
      >
        <CloseIcon className="size-3" />
        <span className="sr-only">Clear selection</span>
      </Button>
    </LayoutRow>
  );
}
