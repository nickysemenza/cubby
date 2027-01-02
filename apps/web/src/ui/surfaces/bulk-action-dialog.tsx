import { cn } from "cn";
import { uniq } from "es-toolkit";
import pluralize from "pluralize";
import { useState, type ReactNode } from "react";

import { Alert } from "~/ui/primitives/alert";
import {
  ActionChip,
  ActionGlyph,
  type ActionOutcome,
} from "~/ui/primitives/badge";
import { Overlay } from "~/ui/surfaces/overlay";

function defaultPendingLabel(action: string): string {
  const base = action.trim();
  const gerund =
    /[^aeiou]e$/i.test(base) && !/ee$/i.test(base)
      ? `${base.slice(0, -1)}ing`
      : `${base}ing`;
  return `${gerund}…`;
}

/**
 * What the pending write would do to one row, as opposed to which row it is.
 *
 * A list of names answers "what did I pick"; it never answers "what is about to
 * happen" — so a bulk field set would happily report five rows without
 * mentioning that three already carry the value being written.
 */
interface BulkActionEffect {
  /** The value the row carries now. Omit where there is nothing to replace. */
  from?: ReactNode;
  /** The value it would carry afterwards. */
  to: ReactNode;
  /** Already in the target state, so the write is a no-op for this row. */
  unchanged?: boolean;
  /**
   * Why this row cannot proceed at all. Any blocked row disables confirmation:
   * this is the "positively identified blocker" case — the mutation would be
   * refused anyway, so the explanation belongs up front rather than in an error
   * toast afterwards. NOT for "unchanged", which is a legal no-op.
   */
  blocked?: string;
}

interface BulkActionDialogProps<T extends { id: string }> {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: T[];
  action: string;
  /** What confirming does to each row; marks the rows in the action colour. */
  outcome: ActionOutcome;
  actionLabel?: string;
  pendingLabel?: string;
  description: string;
  /** Noun for the title count, e.g. "Product" → "Delete 3 Products?". Defaults to "Item". */
  itemNoun?: string;
  renderItem: (item: T) => ReactNode;
  /**
   * Per-row projection of the pending write, rendered as `current → next` beside
   * the row's name. Return `undefined` for a row with nothing to project yet —
   * typically before the dialog's own picker holds a value.
   */
  effect?: (item: T) => BulkActionEffect | undefined;
  /** Tail of the footer's "2 of 5 …" no-op count. */
  unchangedLabel?: string;
  onSubmit: () => Promise<void>;
  isPending: boolean;
  /** Caller-owned submission gate for incomplete but otherwise valid forms. */
  submissionDisabled?: boolean;
  variant?: "default" | "destructive";
  children?: ReactNode;
  /**
   * Why the last attempt was refused. Rendered above the footer and left to the
   * caller to clear, so a server refusal keeps the dialog open with its reasons
   * on screen instead of closing over an error the user never saw.
   */
  error?: ReactNode;
}

export function BulkActionDialog<T extends { id: string }>({
  open,
  onOpenChange,
  items,
  action,
  outcome,
  actionLabel,
  pendingLabel,
  description,
  itemNoun = "Item",
  renderItem,
  effect,
  unchangedLabel = "already set",
  onSubmit,
  isPending,
  submissionDisabled = false,
  variant = "default",
  children,
  error,
}: BulkActionDialogProps<T>) {
  const count = items.length;
  const itemWord = pluralize(itemNoun, count);

  const rows = items.map((item) => ({
    item,
    rendered: renderItem(item),
    effect: effect?.(item),
  }));
  const [showUnchanged, setShowUnchanged] = useState(false);
  const blocked = rows.filter((row) => row.effect?.blocked);
  const unchanged = rows.filter(
    (row) => row.effect?.unchanged && !row.effect.blocked,
  );
  const unchangedCount = unchanged.length;
  const visibleRows =
    unchangedCount > 0
      ? [
          ...blocked,
          ...rows.filter(
            (row) => !row.effect?.blocked && !row.effect?.unchanged,
          ),
          ...(showUnchanged ? unchanged : []),
        ]
      : rows;
  const blockedReasons = uniq(
    blocked.flatMap((row) => (row.effect?.blocked ? [row.effect.blocked] : [])),
  );
  const blockedCount = blocked.length;
  const footerNote =
    unchangedCount > 0
      ? `${unchangedCount} of ${count} ${unchangedLabel}`
      : null;

  return (
    <Overlay
      open={open}
      onOpenChange={onOpenChange}
      size={effect ? "md" : "sm"}
      title={`${action} ${count} ${itemWord}?`}
      description={description}
      summary={footerNote}
      error={error}
      primary={{
        label: actionLabel ?? action,
        pendingLabel: pendingLabel ?? defaultPendingLabel(action),
        pending: isPending,
        disabled: submissionDisabled || blockedCount > 0,
        variant,
        onClick: onSubmit,
      }}
    >
      {/* Long identities must not force the projection past the viewport. */}
      <div className="min-w-0 space-y-2">
        <ul
          className={cn(
            "min-w-0 space-y-1 overflow-y-auto text-sm text-muted-foreground",
            effect ? "max-h-48" : "max-h-32",
          )}
        >
          {visibleRows.map(({ item, rendered, effect: itemEffect }) => (
            <li
              key={item.id}
              className={cn("min-w-0", itemEffect?.unchanged && "opacity-60")}
            >
              {itemEffect ? (
                <div className="flex min-w-0 flex-col gap-x-3 sm:flex-row sm:items-baseline sm:justify-between">
                  <span className="min-w-0 flex-1 wrap-anywhere">
                    {rendered}
                  </span>
                  {itemEffect.blocked ? (
                    <span
                      className="min-w-0 wrap-anywhere text-destructive sm:max-w-[55%]"
                      title={itemEffect.blocked}
                    >
                      {itemEffect.blocked}
                    </span>
                  ) : (
                    <span className="flex min-w-0 items-baseline gap-1 sm:max-w-[55%]">
                      {itemEffect.from !== undefined && (
                        <>
                          <span className="min-w-0 wrap-anywhere">
                            {itemEffect.from}
                          </span>
                          <span aria-hidden="true" className="shrink-0">
                            →
                          </span>
                          <span className="sr-only">changes to</span>
                        </>
                      )}
                      {itemEffect.unchanged ? (
                        <span className="min-w-0 wrap-anywhere">
                          {itemEffect.to}
                        </span>
                      ) : (
                        <ActionChip outcome={outcome}>
                          {itemEffect.to}
                        </ActionChip>
                      )}
                    </span>
                  )}
                </div>
              ) : effect ? (
                // A projection with nothing to show yet marks no outcome.
                rendered
              ) : (
                <span className="flex min-w-0 items-center gap-1">
                  <ActionGlyph outcome={outcome} />
                  <span className="min-w-0 flex-1 break-words">{rendered}</span>
                </span>
              )}
            </li>
          ))}
        </ul>
        {unchangedCount > 0 && (
          <button
            type="button"
            className="rounded-chip text-xs text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
            aria-expanded={showUnchanged}
            onClick={() => setShowUnchanged((value) => !value)}
          >
            {showUnchanged ? "Hide" : "Show"} unchanged ({unchangedCount})
          </button>
        )}
      </div>

      {children}

      {blockedReasons.length > 0 ? (
        <Alert variant="destructive">
          {blockedCount} of {count}{" "}
          {pluralize(itemNoun.toLowerCase(), blockedCount)} cannot proceed:{" "}
          {blockedReasons.join("; ")}
        </Alert>
      ) : null}
    </Overlay>
  );
}
