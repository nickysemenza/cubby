import type {
  PhotoGroupApprovalResult,
  PhotoGroupProposal,
} from "@cubby/schemas/photo-import-run";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { cn } from "cn";
import { useId, type ReactNode } from "react";

import { ShelfGrid } from "~/entity/table/shelf";
import { Image } from "~/ui/domain/image";
import { TileOverlay } from "~/ui/domain/tile-overlay";
import { BackIcon } from "~/ui/icons/back.gen";
import { CheckIcon } from "~/ui/icons/check.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { StatusText } from "~/ui/primitives/status-text";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";

import {
  classifyProposalAttention,
  proposalDisplayName,
  type ImagesById,
} from "./photo-review-model";
import { PhotoThumb } from "./photo-run-photos";

export function representativePhoto(
  proposal: PhotoGroupProposal,
  imagesById: ImagesById,
) {
  return imagesById.get(
    proposal.images.find((image) => image.purpose === "item")?.id ??
      proposal.images.find((image) => image.purpose === "packaging")?.id ??
      proposal.images[0]?.id ??
      "",
  );
}

function cardSubtitle(proposal: PhotoGroupProposal): string {
  const fields =
    proposal.product.kind === "create"
      ? proposal.product.create
      : {
          ...proposal.review?.observedIdentity,
          ...proposal.review?.productChanges,
        };
  const color = fields.color?.trim() || null;
  const size = fields.size?.trim() || null;
  const sizeSystem = fields.sizeSystem?.trim() || null;
  const formattedSize =
    size && sizeSystem && !size.toLowerCase().includes(sizeSystem.toLowerCase())
      ? `${sizeSystem} ${size}`
      : size;
  const apparelSummary = [color, formattedSize].filter(Boolean).join(" · ");
  if (apparelSummary) return apparelSummary;

  if (proposal.state !== "proposed") {
    return proposal.state === "committed" ? "Applied" : "Discarded";
  }
  const model = fields.model?.trim();
  if (model) return model;
  const inventory = proposal.inventory;
  if (inventory?.locationName) {
    return `${inventory.quantity} · ${inventory.locationName}`;
  }
  return proposal.product.kind === "create"
    ? "New Product"
    : "Existing Product";
}

function cardStockLine(proposal: PhotoGroupProposal): string | null {
  const inventory = proposal.inventory;
  if (!inventory) return null;
  const place = inventory.locationName ?? "Choose location";
  if (inventory.mode === "move") return `Move ${inventory.quantity} → ${place}`;
  if (inventory.anotherCopy) return `+${inventory.quantity} copy · ${place}`;
  return `${inventory.quantity} · ${place}`;
}

function PhotoReviewShelfCard({
  proposal,
  imagesById,
  runStatus,
  checked,
  active,
  busy,
  onOpen,
  onToggleSelect,
}: {
  proposal: PhotoGroupProposal;
  imagesById: ImagesById;
  runStatus: string;
  checked: boolean;
  active: boolean;
  busy: boolean;
  onOpen: (groupKey: string) => void;
  onToggleSelect: (groupKey: string, checked: boolean) => void;
}) {
  const issueId = useId();
  const title = proposalDisplayName(proposal);
  const cover = representativePhoto(proposal, imagesById);
  const extraCount = Math.max(
    0,
    proposal.images.length + proposal.skip.length - 1,
  );
  const classification = classifyProposalAttention(
    proposal,
    imagesById,
    runStatus,
  );
  const subtitle = cardSubtitle(proposal);
  const stockLine = cardStockLine(proposal);
  const showStockLine =
    stockLine !== null &&
    stockLine !== subtitle &&
    proposal.state === "proposed";
  const hasTopBadge = Boolean(classification.badge);

  return (
    <Panel
      tone="default"
      flush
      data-entity-card
      data-photo-card={proposal.groupKey}
      className={cn(
        "group/shelf-card relative flex min-w-0 flex-col overflow-hidden rounded-sheet border border-border transition-[border-color,box-shadow] duration-150 hover:border-hairline-strong hover:shadow-sheet",
        (checked || active) && "border-primary ring-1 ring-primary",
      )}
    >
      <div
        className={cn(
          "relative aspect-square w-full shrink-0 overflow-hidden border-b border-border/70",
          cover?.originalUrl ? "bg-[var(--orchard-image-well)]" : "bg-well",
        )}
      >
        <div
          className={cn("relative h-full w-full p-1.5", hasTopBadge && "pt-6")}
        >
          <Image
            src={cover?.originalUrl ?? ""}
            alt={title}
            preview={false}
            displayWidth={180}
            className="h-full w-full rounded-[4px] object-contain"
            fallback={
              <div
                className="flex h-full w-full items-center justify-center bg-well text-2xs font-medium text-muted-foreground"
                aria-hidden
              >
                No photo
              </div>
            }
          />
        </div>
        {classification.badge ? (
          <Badge
            variant={
              classification.kind === "blocked"
                ? "warning"
                : classification.kind === "failed"
                  ? "destructive"
                  : proposal.state === "committed"
                    ? "positive"
                    : "secondary"
            }
            size="sm"
            title={classification.issue ?? undefined}
            className={cn(
              "absolute top-1.5 left-1.5 z-10 max-w-[calc(100%-0.75rem)]",
              (classification.selectable || checked) &&
                "max-w-[calc(100%-2.75rem)]",
            )}
          >
            <span className="min-w-0 truncate">{classification.badge}</span>
          </Badge>
        ) : null}
        {classification.selectable || checked ? (
          <label
            htmlFor={`photo-select-${proposal.groupKey}`}
            className="absolute top-1 right-1 z-20 flex size-8 cursor-pointer items-center justify-center rounded-md bg-card/90 backdrop-blur-[2px]"
          >
            <Checkbox
              id={`photo-select-${proposal.groupKey}`}
              aria-label={`Select ${title} for batch approval`}
              checked={checked}
              disabled={busy}
              onCheckedChange={(next) =>
                onToggleSelect(proposal.groupKey, Boolean(next))
              }
            />
          </label>
        ) : null}
        <TileOverlay count={extraCount} />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 px-2.5 py-2">
        <button
          type="button"
          id={`photo-item-${proposal.groupKey}`}
          aria-current={active ? "true" : undefined}
          aria-describedby={classification.issue ? issueId : undefined}
          onClick={() => onOpen(proposal.groupKey)}
          title={title}
          className="line-clamp-2 min-w-0 text-left text-xs leading-[1.3] font-semibold text-foreground-strong after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:rounded-sheet focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ring"
        >
          {title}
        </button>
        {classification.issue ? (
          <span id={issueId} hidden>
            {classification.issue}
          </span>
        ) : null}
        <span className="min-w-0 truncate text-xs leading-tight text-muted-foreground">
          {subtitle}
        </span>
        {showStockLine ? (
          <span className="min-w-0 truncate text-2xs leading-tight text-muted-foreground">
            {stockLine}
          </span>
        ) : null}
      </div>
    </Panel>
  );
}

export function PhotoReviewShelf({
  exceptions,
  ready,
  settled,
  imagesById,
  runStatus,
  selected,
  activeGroupKey,
  busy,
  onOpen,
  onToggleSelect,
}: {
  exceptions: readonly PhotoGroupProposal[];
  ready: readonly PhotoGroupProposal[];
  settled: readonly PhotoGroupProposal[];
  imagesById: ImagesById;
  runStatus: string;
  selected: ReadonlySet<string>;
  activeGroupKey: string | null;
  busy: boolean;
  onOpen: (groupKey: string) => void;
  onToggleSelect: (groupKey: string, checked: boolean) => void;
}) {
  const renderProposalCard = (proposal: PhotoGroupProposal) => (
    <PhotoReviewShelfCard
      key={proposal.groupKey}
      proposal={proposal}
      imagesById={imagesById}
      runStatus={runStatus}
      checked={selected.has(proposal.groupKey)}
      active={activeGroupKey === proposal.groupKey}
      busy={busy}
      onOpen={onOpen}
      onToggleSelect={onToggleSelect}
    />
  );

  return (
    <div className="space-y-6" data-photo-shelf>
      {exceptions.length > 0 ? (
        <Section
          headingAs="h3"
          title="Needs attention"
          count={exceptions.length}
          aria-label="Needs attention"
        >
          <ShelfGrid
            compact
            items={[...exceptions]}
            renderCard={renderProposalCard}
          />
        </Section>
      ) : null}
      {ready.length > 0 ? (
        <Section
          headingAs="h3"
          title="Ready to approve"
          count={ready.length}
          aria-label="Ready to approve"
        >
          <ShelfGrid
            compact
            items={[...ready]}
            renderCard={renderProposalCard}
          />
        </Section>
      ) : null}
      {settled.length > 0 ? (
        <Section
          headingAs="h3"
          title="Settled"
          count={settled.length}
          aria-label="Settled"
        >
          <ShelfGrid
            compact
            items={[...settled]}
            renderCard={renderProposalCard}
          />
        </Section>
      ) : null}
    </div>
  );
}

export function PhotoReviewDetailNav({
  items,
  activeGroupKey,
  imagesById,
  runStatus,
  onBack,
  onSelect,
}: {
  items: readonly PhotoGroupProposal[];
  activeGroupKey: string;
  imagesById: ImagesById;
  runStatus: string;
  onBack: () => void;
  onSelect: (groupKey: string) => void;
}) {
  const currentIndex = Math.max(
    0,
    items.findIndex((item) => item.groupKey === activeGroupKey),
  );
  const previous = currentIndex > 0 ? items[currentIndex - 1] : null;
  const next = currentIndex < items.length - 1 ? items[currentIndex + 1] : null;
  const needsAttention = (item: PhotoGroupProposal) => {
    const state = classifyProposalAttention(item, imagesById, runStatus).kind;
    return state === "blocked" || state === "failed";
  };
  const nextException =
    items.find((item, index) => index > currentIndex && needsAttention(item)) ??
    items.find((item, index) => index < currentIndex && needsAttention(item));
  // Keep the current photo in view without mounting the entire batch.
  const start = Math.max(0, Math.min(currentIndex - 2, items.length - 5));

  return (
    <Row justify="between" align="center" gap="sm" wrap>
      <Row align="center" gap="sm" wrap>
        <Button variant="outline" size="sm" onClick={onBack}>
          <BackIcon />
          All items
        </Button>
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          Item {currentIndex + 1} of {items.length}
        </span>
      </Row>
      {items.length > 1 ? (
        <nav
          aria-label="Items to review"
          className="flex max-w-full min-w-0 items-center gap-1 overflow-x-auto p-0.5"
        >
          {items.slice(start, start + 5).map((item) => {
            const classification = classifyProposalAttention(
              item,
              imagesById,
              runStatus,
            );
            const isCurrent = item.groupKey === activeGroupKey;
            const title = proposalDisplayName(item);
            return (
              <button
                key={item.groupKey}
                type="button"
                aria-current={isCurrent ? "true" : undefined}
                title={title}
                onClick={() => onSelect(item.groupKey)}
                className={cn(
                  "relative grid size-11 shrink-0 place-items-center rounded-md border border-border bg-card p-1 transition-colors hover:border-hairline-strong focus-visible:outline-2 focus-visible:outline-ring",
                  isCurrent && "border-primary ring-1 ring-primary",
                )}
              >
                <PhotoThumb
                  image={representativePhoto(item, imagesById)}
                  size={34}
                  dimmed={item.state !== "proposed"}
                />
                {classification.kind === "blocked" ||
                classification.kind === "failed" ? (
                  <span
                    aria-hidden
                    className={cn(
                      "absolute top-0.5 right-0.5 size-2.5 rounded-full border border-card",
                      classification.kind === "failed"
                        ? "bg-destructive"
                        : "bg-warning",
                    )}
                  />
                ) : null}
                <span className="sr-only">
                  {title}
                  {classification.badge ? ` · ${classification.badge}` : ""}
                </span>
              </button>
            );
          })}
        </nav>
      ) : null}
      <Row align="center" gap="xs" wrap>
        {nextException ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onSelect(nextException.groupKey)}
          >
            Next issue
          </Button>
        ) : null}
        {previous ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onSelect(previous.groupKey)}
          >
            Previous
          </Button>
        ) : null}
        {next ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onSelect(next.groupKey)}
          >
            Next
          </Button>
        ) : null}
      </Row>
    </Row>
  );
}

export function PhotoApprovalStatus({
  remaining,
  results,
  names,
  paused,
  pauseReason,
  stopped,
  onResume,
  onStop,
}: {
  remaining: number;
  results: readonly PhotoGroupApprovalResult[];
  names: ReadonlyMap<string, string>;
  paused: boolean;
  pauseReason: string | null;
  stopped: boolean;
  onResume: () => void;
  onStop: () => void;
}) {
  const problems = results.filter(
    ({ outcome }) => outcome !== "committed" && outcome !== "replayed",
  );
  const total = results.length + remaining;
  const approved = results.length - problems.length;
  return (
    <div className="min-w-0 space-y-1 text-xs">
      <output className="block font-medium text-foreground tabular-nums">
        {approved} of {total} approved
        {problems.length > 0
          ? ` · ${problems.length} ${problems.length === 1 ? "needs" : "need"} review`
          : null}
        {remaining > 0
          ? ` · ${remaining} ${stopped ? "left unapproved" : "remaining"}`
          : null}
      </output>
      {problems.length > 0 ? (
        <Disclosure
          keepFolded
          summary="See items that need review"
          className="min-w-0 text-muted-foreground"
        >
          <ul className="max-h-36 list-disc space-y-1 overflow-auto ps-4 [overflow-wrap:anywhere]">
            {problems.map(({ groupKey, outcome, error }) => (
              <li key={groupKey}>
                <span className="font-medium text-foreground">
                  {names.get(groupKey) ?? groupKey}
                </span>
                {" · "}
                {outcome === "conflict"
                  ? "Review the matching Product."
                  : (error ?? "Open the group to review the approval error.")}
              </li>
            ))}
          </ul>
        </Disclosure>
      ) : null}
      {paused ? (
        <div className="space-y-1">
          <output className="block [overflow-wrap:anywhere] text-warning-ink">
            Approval paused. {pauseReason}
          </output>
          <Row gap="xs" wrap>
            <Button
              size="sm"
              className="min-h-11 sm:min-h-0"
              onClick={onResume}
            >
              Resume approval
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="min-h-11 sm:min-h-0"
              onClick={onStop}
            >
              Stop this batch
            </Button>
          </Row>
        </div>
      ) : null}
    </div>
  );
}

export function PhotoReviewActionBar({
  readyCount,
  heldCount,
  selectedCount,
  table = false,
  selecting,
  applyingBatch,
  selectableReadyCount,
  approvingCount,
  approvalStatus,
  approvalPaused,
  busy,
  defaultsPending,
  actionPendingNonSave,
  bulkNotice,
  onSelectAllReady,
  onClearSelection,
  onApproveBatch,
}: {
  readyCount: number;
  heldCount: number;
  selectedCount: number;
  table?: boolean;
  /** A selection is in force, even when none of it can be approved any more. */
  selecting: boolean;
  applyingBatch: readonly PhotoGroupProposal[];
  selectableReadyCount: number;
  approvingCount: number | null;
  approvalStatus: ReactNode;
  approvalPaused: boolean;
  busy: boolean;
  defaultsPending: boolean;
  actionPendingNonSave: boolean;
  bulkNotice: { blocked: boolean; message: string } | null;
  onSelectAllReady: () => void;
  onClearSelection: () => void;
  onApproveBatch: () => void;
}) {
  const approving = approvingCount !== null;
  const failedSelectedCount = applyingBatch.filter((group) =>
    Boolean(group.lastError),
  ).length;
  const summaryCounts = selecting
    ? `${selectedCount} selected · ${applyingBatch.length} eligible to approve`
    : `${readyCount} ready · ${heldCount} held`;

  return (
    <div
      data-photo-action-bar
      className={cn(
        "px-3 py-2.5",
        table
          ? "shrink-0 border-t border-border bg-card"
          : "z-20 rounded-sheet border border-border bg-card/95 shadow-sheet backdrop-blur-[4px] md:sticky md:bottom-2",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 space-y-0.5 text-xs">
          <p className="font-medium text-foreground">
            {summaryCounts}
            {failedSelectedCount > 0
              ? ` · ${countLabel(failedSelectedCount, "failed item")} ready to retry`
              : null}
          </p>
          {bulkNotice ? (
            <StatusText as="p" tone="warning" className="text-xs">
              {bulkNotice.message}
            </StatusText>
          ) : null}
          {bulkNotice?.blocked ? null : applyingBatch.length > 0 ? (
            <p className="text-muted-foreground">
              {selecting ? "Selected items" : "Ready items"} — On apply:{" "}
              {countLabel(
                applyingBatch.filter((group) => group.product.kind === "create")
                  .length,
                "new Product",
              )}{" "}
              ·{" "}
              {countLabel(
                applyingBatch.filter(
                  (group) => group.product.kind === "existing",
                ).length,
                "existing Product",
              )}{" "}
              matched ·{" "}
              {countLabel(
                applyingBatch.reduce(
                  (sum, group) =>
                    sum +
                    (group.inventory?.mode === "move"
                      ? 0
                      : (group.inventory?.quantity ?? 0)),
                  0,
                ),
                "stock unit",
              )}{" "}
              to add
              {applyingBatch.some((group) => group.inventory?.mode === "move")
                ? ` · ${countLabel(
                    applyingBatch.filter(
                      (group) => group.inventory?.mode === "move",
                    ).length,
                    "staged move",
                  )}`
                : ""}
              .
            </p>
          ) : (
            <p className="text-muted-foreground">
              {selecting
                ? "The items you selected can no longer be approved. Clear the selection to approve other ready items."
                : "No ready items in this scope. Unresolved items stay in review."}
            </p>
          )}
        </div>
        <Row gap="xs" wrap>
          {!table ? (
            <Button
              variant="outline"
              size="sm"
              disabled={busy || selectableReadyCount === 0}
              onClick={onSelectAllReady}
            >
              Select all ready items
            </Button>
          ) : null}
          {selecting && (!table || selectedCount === 0) ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={onClearSelection}
            >
              Clear selection
            </Button>
          ) : null}
          {!approvalPaused ? (
            <Button
              size="sm"
              onMouseDown={(event) => event.preventDefault()}
              disabled={
                applyingBatch.length === 0 ||
                Boolean(bulkNotice?.blocked) ||
                defaultsPending ||
                actionPendingNonSave ||
                approving
              }
              onClick={onApproveBatch}
            >
              <CheckIcon />
              {approving
                ? `Approving ${countLabel(approvingCount, "item")}…`
                : `Approve ${countLabel(applyingBatch.length, selecting ? "selected item" : "ready item")}`}
            </Button>
          ) : null}
        </Row>
      </div>
      {approvalStatus ? <div className="mt-2">{approvalStatus}</div> : null}
    </div>
  );
}
