import type {
  NeedsYouDomain,
  NeedsYouQuestionWire,
} from "@cubby/schemas/needs-you";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { cn } from "cn";
import {
  Fragment,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";

import { entityLabel } from "~/entity/entity-identity";
import { isLikelyDuplicatesCluster } from "~/entity/machinery/likely-duplicates-model";
import {
  isNeedsYouAlert,
  type NeedsYouBand,
} from "~/entity/machinery/needs-you-parts";
import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Overlay } from "~/ui/surfaces/overlay";

import { RecentShipmentChecks } from "./work-checks";

/** The question's queue row when one is on the page, else its heading. */
function focusQuestion(
  inbox: HTMLElement | null,
  heading: HTMLElement | null,
  index: number,
) {
  const row = inbox?.querySelector<HTMLElement>(
    `[data-queue-index="${index}"]`,
  );
  (row ?? heading)?.focus({ preventScroll: false });
}

/**
 * One row per open group and the member's place in it. Answered groups leave,
 * skipped ones stay out for this session, and either hands its place to the
 * next. When the focused control leaves with its question, focus moves to the
 * next question instead of dropping to the page.
 */
export function useNeedsYouQueue({
  items,
  answered,
  inboxRef,
  headingRef,
}: {
  items: readonly NeedsYouQuestionWire[];
  answered: ReadonlySet<string>;
  inboxRef: RefObject<HTMLElement | null>;
  headingRef: RefObject<HTMLElement | null>;
}) {
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(new Set());
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [lastIndex, setLastIndex] = useState(0);
  const previousIdRef = useRef<string | null>(null);

  const groups = new Map<string, NeedsYouQuestionWire>();
  /** Skipped groups the current filter would otherwise show. */
  const skippedHere = new Set<string>();
  for (const item of items) {
    if (answered.has(item.id)) continue;
    if (skipped.has(item.clusterKey)) skippedHere.add(item.clusterKey);
    else groups.set(item.clusterKey, item);
  }
  const queue = Array.from(groups.values());
  const found = queue.findIndex((item) => item.clusterKey === selectedKey);
  const index = found === -1 ? Math.min(lastIndex, queue.length - 1) : found;
  const current = index >= 0 ? queue[index] : undefined;
  const currentId = current?.id ?? null;

  useEffect(() => {
    const previous = previousIdRef.current;
    previousIdRef.current = currentId;
    if (!previous || previous === currentId) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    if (currentId) focusQuestion(inboxRef.current, headingRef.current, index);
    else
      inboxRef.current
        ?.querySelector<HTMLElement>("button")
        ?.focus({ preventScroll: false });
  }, [currentId, headingRef, inboxRef, index]);

  const select = (next: NeedsYouQuestionWire) => {
    setSelectedKey(next.clusterKey);
    setLastIndex(queue.indexOf(next));
  };
  return {
    queue,
    index,
    current,
    skippedCount: skippedHere.size,
    select,
    /** Steps through the queue and takes focus along. */
    move: (step: number) => {
      const nextIndex = Math.min(queue.length - 1, Math.max(0, index + step));
      const next = queue[nextIndex];
      if (!next) return;
      select(next);
      focusQuestion(inboxRef.current, headingRef.current, nextIndex);
    },
    skip: () => {
      if (!current) return;
      setSkipped((previous) => new Set(previous).add(current.clusterKey));
      setLastIndex(index);
      setSelectedKey(null);
    },
    /** Brings back the skipped groups `skippedCount` counts, and no others. */
    showSkipped: () =>
      setSkipped(
        (previous) =>
          new Set([...previous].filter((key) => !skippedHere.has(key))),
      ),
    /** Back to the first question, for a changed filter. */
    restart: () => {
      setSelectedKey(null);
      setLastIndex(0);
    },
  };
}

/** Shipment checks belong to the whole inbox, never a filtered one. */
export const showsShipmentChecks = (
  band: NeedsYouBand,
  domain: NeedsYouDomain | undefined,
) => !domain && band === "all";

/** The queue under its band headings, with shipment checks after Priority. */
export function QueueList({
  queue,
  activeIndex,
  now,
  shipmentChecks,
  className,
  onPick,
}: {
  queue: readonly NeedsYouQuestionWire[];
  activeIndex: number;
  now: number | undefined;
  shipmentChecks: boolean;
  className?: string;
  onPick: (item: NeedsYouQuestionWire) => void;
}) {
  const lastPriority = queue.findLastIndex(isNeedsYouAlert);
  return (
    <ul aria-label="Needs you queue" className={className}>
      {queue.map((item, row) => (
        <Fragment key={item.clusterKey}>
          {(!row || queue[row - 1]?.urgency !== item.urgency) && (
            <li className="sticky top-0 z-10 border-b border-hairline-soft bg-sheet px-3 py-2 text-xs font-semibold text-muted-foreground">
              {isNeedsYouAlert(item) ? "Priority" : "Optional questions"}
            </li>
          )}
          <QueueRow
            item={item}
            index={row}
            active={row === activeIndex}
            now={now}
            onSelect={() => onPick(item)}
          />
          {shipmentChecks && row === lastPriority && (
            <li className="px-3">
              <RecentShipmentChecks />
            </li>
          )}
        </Fragment>
      ))}
    </ul>
  );
}

function QueueRow({
  item,
  index,
  active,
  now,
  onSelect,
}: {
  item: NeedsYouQuestionWire;
  index: number;
  active: boolean;
  now: number | undefined;
  onSelect: () => void;
}) {
  const isDuplicates = isLikelyDuplicatesCluster(item.clusterKey);
  return (
    <li className="border-b border-hairline-soft last:border-b-0">
      <button
        type="button"
        data-queue-index={index}
        aria-current={active ? "true" : undefined}
        onClick={onSelect}
        className={cn(
          "grid w-full min-w-0 scroll-mt-10 grid-cols-1 gap-1 px-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          active ? "bg-row-current" : "hover:bg-row-hover",
        )}
      >
        <span
          className={cn(
            "line-clamp-2 w-full min-w-0 overflow-hidden text-sm leading-5 break-words text-foreground",
            active && "font-medium text-foreground-strong",
          )}
        >
          {isDuplicates ? "Likely duplicates" : item.prompt}
        </span>
        <span className="flex w-full min-w-0 items-center gap-1.5 text-xs leading-4 text-muted-foreground">
          {!isDuplicates && isNeedsYouAlert(item) ? (
            <Badge variant="destructive" size="xs" radius="full">
              Alert
            </Badge>
          ) : null}
          {isDuplicates ? (
            <span className="min-w-0 truncate tabular-nums">
              {countLabel(item.clusterCount, "match", { formatted: true })}
            </span>
          ) : (
            <>
              <span className="min-w-0 truncate">
                {entityLabel(item.primaryRef.entity)}
              </span>
              {item.clusterCount > 1 ? (
                <span className="shrink-0 font-mono tabular-nums">
                  ×{formatCount(item.clusterCount)}
                </span>
              ) : null}
            </>
          )}
          <time
            dateTime={item.createdAt}
            title={formatInstant(item.createdAt, "timestampExact")}
            className="ml-auto shrink-0 font-mono tabular-nums"
          >
            {now === undefined
              ? formatInstant(item.createdAt, "monthDay")
              : formatCompactRelative(item.createdAt, now)}
          </time>
        </span>
      </button>
    </li>
  );
}

/**
 * The stacked inbox's queue: step one question at a time, or open the whole
 * list on demand. Picking a question focuses its heading; dismissing the list
 * returns focus to its button.
 */
export function QueueStepper({
  queue,
  index,
  now,
  shipmentChecks,
  countSummary,
  pageStatus,
  headingRef,
  onMove,
  onPick,
}: {
  queue: readonly NeedsYouQuestionWire[];
  index: number;
  now: number | undefined;
  shipmentChecks: boolean;
  countSummary: string | undefined;
  pageStatus: ReactNode;
  headingRef: RefObject<HTMLElement | null>;
  onMove: (step: number) => void;
  onPick: (item: NeedsYouQuestionWire) => void;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const pickedRef = useRef(false);
  return (
    <div
      data-testid="needs-you-phone-nav"
      className="flex min-w-0 flex-wrap items-center gap-2 rounded-sheet border border-border bg-sheet px-3 py-2"
    >
      <span className="text-xs text-muted-foreground tabular-nums">
        {formatCount(index + 1)} of {formatCount(queue.length)}
      </span>
      <div className="ml-auto flex items-center gap-1.5 pointer-coarse:gap-3">
        <Button
          size="xs"
          variant="outline"
          disabled={index <= 0}
          onClick={() => onMove(-1)}
        >
          Previous
        </Button>
        <Button
          size="xs"
          variant="outline"
          disabled={index >= queue.length - 1}
          onClick={() => onMove(1)}
        >
          Next
        </Button>
        <Button
          ref={triggerRef}
          size="xs"
          variant="outline"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen(true)}
        >
          Jump list ({formatCount(queue.length)})
        </Button>
      </div>
      <Overlay
        open={open}
        onOpenChange={setOpen}
        title="Jump to question"
        description={countSummary}
        placement="panel"
        // The list scrolls itself, unpadded, so its band headings can stick.
        bodyMode="form"
        className="data-[side=bottom]:max-h-[80dvh]"
        finalFocus={() => {
          const picked = pickedRef.current;
          pickedRef.current = false;
          return picked
            ? (headingRef.current ?? triggerRef.current)
            : triggerRef.current;
        }}
      >
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-[env(safe-area-inset-bottom)]">
          <QueueList
            queue={queue}
            activeIndex={index}
            now={now}
            shipmentChecks={shipmentChecks}
            onPick={(item) => {
              pickedRef.current = true;
              onPick(item);
              setOpen(false);
            }}
          />
          {pageStatus ? <div className="p-3">{pageStatus}</div> : null}
        </div>
      </Overlay>
    </div>
  );
}
