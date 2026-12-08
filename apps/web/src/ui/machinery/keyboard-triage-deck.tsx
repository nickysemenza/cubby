import { cn } from "cn";
import { type ReactNode, useRef, useState } from "react";

import { useScopedHotkeys } from "~/lib/hooks/use-scoped-hotkeys";
import { formatCount } from "~/lib/number-format";
import { IridescentProposalFrame } from "~/ui/machinery/iridescent-proposal-frame";
import { Button } from "~/ui/primitives/button";
import { Kbd } from "~/ui/primitives/kbd";

export type TriageDeckItem = {
  key: string;
  /** The question, as a sentence. */
  title: ReactNode;
  /** The record pill and its context line. */
  subject: ReactNode;
  meta?: ReactNode;
  /** An unconfirmed machinery proposal gets the iridescent frame. */
  proposal: boolean;
  /** The `A` action's label; absent when the row can't be answered inline. */
  approveLabel?: string;
  /** Why `A` is unavailable, and where the full review lives. */
  review: ReactNode;
};

/**
 * The J/K/A/S triage deck: `J` next, `K` previous, `A` answers the current
 * card through the feature's real mutation, `S` skips it for this session
 * only. Nothing applies on a timer — every answer is a member's keypress or
 * click, and server-side auto-apply stays where it is. Keys are instant and
 * ignored while typing in a field, with a modifier held or under a dialog.
 * J/K work from anywhere on the page and bring focus to the card; `A` and
 * `S` change the queue, so they fire only while focus is in the deck.
 */
export function KeyboardTriageDeck({
  items,
  pendingKey,
  onApprove,
  hotkeyScope = "page",
}: {
  items: readonly TriageDeckItem[];
  pendingKey: string | null;
  onApprove: (key: string) => void;
  /** `"deck"` restricts J/K to when focus is inside the deck (for embedded previews). */
  hotkeyScope?: "page" | "deck";
}) {
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(new Set());
  const [currentKey, setCurrentKey] = useState<string | null>(null);
  const queue = items.filter((item) => !skipped.has(item.key));
  const foundIndex = queue.findIndex((item) => item.key === currentKey);
  const index = foundIndex === -1 ? 0 : foundIndex;
  const current = queue[index];

  const move = (step: number) => {
    const next = queue[Math.min(queue.length - 1, Math.max(0, index + step))];
    if (next) setCurrentKey(next.key);
  };
  const skip = () => {
    if (!current) return;
    const next = queue[index + 1] ?? queue[index - 1];
    setSkipped((previous) => new Set(previous).add(current.key));
    setCurrentKey(next?.key ?? null);
  };
  const approve = () => {
    if (!current?.approveLabel || pendingKey) return;
    onApprove(current.key);
  };

  const deckRef = useRef<HTMLElement>(null);
  useScopedHotkeys(
    (event) => {
      const key = event.key.toLowerCase();
      if (key !== "j" && key !== "k") return false;
      move(key === "j" ? 1 : -1);
      // Bring the deck into reach so A and S answer the card in view.
      const deck = deckRef.current;
      if (deck && !deck.contains(document.activeElement))
        deck
          .querySelector<HTMLElement>("[data-triage-card]")
          ?.focus({ preventScroll: true });
      return true;
    },
    hotkeyScope === "deck" ? { scopeRef: deckRef } : { ownerRef: deckRef },
  );
  useScopedHotkeys(
    (event) => {
      const key = event.key.toLowerCase();
      if (key === "s") skip();
      else if (key === "a") approve();
      else return false;
      return true;
    },
    { scopeRef: deckRef },
  );

  return (
    <section
      ref={deckRef}
      aria-label="Triage deck"
      aria-keyshortcuts="J K A S"
      className="flex min-w-0 flex-col gap-2.5"
    >
      <p className="text-xs text-muted-foreground" aria-live="polite">
        {queue.length === 0
          ? skipped.size > 0
            ? `All caught up · ${formatCount(skipped.size)} skipped this session`
            : "All caught up"
          : `${formatCount(index + 1)} of ${formatCount(queue.length)}${
              skipped.size > 0
                ? ` · ${formatCount(skipped.size)} skipped this session`
                : ""
            }`}
      </p>
      {current ? (
        <IridescentProposalFrame
          data-triage-card=""
          tabIndex={-1}
          active={current.proposal}
          showLabel
          className="focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          innerClassName="flex min-w-0 flex-col gap-2 p-3.5"
          aria-label="Current card"
        >
          <h4 className="text-[0.9375rem] leading-snug font-semibold tracking-[-0.01em] text-foreground-strong">
            {current.title}
          </h4>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            {current.subject}
          </div>
          {current.meta ? (
            <div className="text-xs text-muted-foreground">{current.meta}</div>
          ) : null}
          <div className="flex min-w-0 flex-wrap items-center gap-2 border-t border-hairline-soft pt-2 text-xs text-muted-foreground">
            {current.approveLabel ? null : current.review}
            {current.approveLabel ? (
              <span className="min-w-0">
                <Kbd>A</Kbd> {current.approveLabel}
              </span>
            ) : null}
            {current.approveLabel ? (
              <span className="ms-auto">{current.review}</span>
            ) : null}
          </div>
        </IridescentProposalFrame>
      ) : (
        <div className="sunroom-well px-3.5 py-6 text-center text-sm text-muted-foreground">
          Nothing left to triage.
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        <DeckKey
          shortcut="K"
          label="Prev"
          onClick={() => move(-1)}
          disabled={index === 0 || !current}
        />
        <DeckKey
          shortcut="J"
          label="Next"
          onClick={() => move(1)}
          disabled={!current || index >= queue.length - 1}
        />
        <DeckKey shortcut="S" label="Skip" onClick={skip} disabled={!current} />
        <DeckKey
          shortcut="A"
          label={pendingKey ? "Applying…" : "Approve"}
          onClick={approve}
          primary
          disabled={!current?.approveLabel || pendingKey !== null}
        />
      </div>
    </section>
  );
}

function DeckKey({
  shortcut,
  label,
  onClick,
  disabled,
  primary = false,
}: {
  shortcut: string;
  label: string;
  onClick: () => void;
  disabled: boolean;
  primary?: boolean;
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant={primary ? "default" : "outline"}
      onClick={onClick}
      disabled={disabled}
      aria-keyshortcuts={shortcut}
      className={cn(
        "min-w-fit flex-1 justify-center gap-1.5 px-2.5",
        primary && "flex-[1.3] font-semibold",
      )}
    >
      <Kbd
        className={cn(
          primary && "bg-primary-foreground/20 text-primary-foreground",
        )}
      >
        {shortcut}
      </Kbd>
      {label}
    </Button>
  );
}
