import type { Confidence } from "@cubby/schemas/ai";
import { type ReactNode, useCallback, useRef, useState } from "react";

import { CheckIcon } from "~/ui/icons/check.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { IridescentProposalFrame } from "~/ui/machinery/iridescent-proposal-frame";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { confidenceColor } from "./ai-proposal-card";

export interface AiProposalRow {
  id: string;
  /** The proposed thing, in one line. */
  title: ReactNode;
  /** Quantities, category, unit — the compact facts under the title. */
  meta?: ReactNode;
  /** Why the model proposed this. Always rendered; never a tooltip. */
  reasoning?: string;
  confidence?: Confidence;
}

/**
 * Many proposals at once: one row each, accept or reject per row, accept or
 * reject the lot.
 *
 * ## Optimistic removal
 *
 * A settled row leaves immediately and comes back if the write fails, because
 * the alternative — a row that sits there through a slow mutation — is what
 * makes someone tap Approve twice. The removed set is local, so the caller can
 * keep handing the same `rows` and drop them on success at its own pace; ids
 * that vanish from `rows` are pruned from it.
 *
 * Targets are 44px, 48px below `sm`: this is the one AI surface whose primary
 * device is a phone held in one hand.
 */
export function AiProposalList({
  heading,
  description,
  provenance,
  rows,
  onAccept,
  onReject,
  acceptLabel = "Accept",
  rejectLabel = "Reject",
  acceptAllLabel = "Accept all",
  rejectAllLabel = "Reject all",
  acceptAllDisabled,
  pending,
}: {
  heading: string;
  /** Reasoning that belongs to the run rather than to any one row. */
  description?: ReactNode;
  /** `model · relative time · cache status` for the run that produced these. */
  provenance?: ReactNode;
  rows: AiProposalRow[];
  onAccept: (id: string) => void | Promise<void>;
  onReject: (id: string) => void | Promise<void>;
  acceptLabel?: string;
  rejectLabel?: string;
  acceptAllLabel?: string;
  rejectAllLabel?: string;
  /** Bulk accept alone is unavailable — rejecting rows must stay possible. */
  acceptAllDisabled?: boolean;
  pending?: boolean;
}) {
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
  const settlingRef = useRef(new Set<string>());
  const rosterKey = rows.map((row) => row.id).join("\u0000");
  const [seenRoster, setSeenRoster] = useState(rosterKey);

  // Prune ids the caller has since dropped (the render-time state adjustment
  // React documents), so the local set cannot grow for the life of a session
  // and a fresh run starts clean instead of hiding a reused id.
  if (seenRoster !== rosterKey) {
    setSeenRoster(rosterKey);
    setRemoved((prev) => {
      const live = new Set(rows.map((row) => row.id));
      const next = new Set([...prev].filter((id) => live.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }

  const visible = rows.filter((row) => !removed.has(row.id));

  const settleIds = useCallback(
    async (
      rawIds: readonly string[],
      run: (id: string) => void | Promise<void>,
    ) => {
      const ids = rawIds.filter((id) => !settlingRef.current.has(id));
      if (ids.length === 0) return;
      for (const id of ids) settlingRef.current.add(id);
      setRemoved((prev) => {
        const next = new Set(prev);
        for (const id of ids) next.add(id);
        return next;
      });
      for (const id of ids) {
        try {
          await run(id);
        } catch {
          // SILENT: `run` (the caller's onAccept/onReject) is a mutation that
          // already surfaces its own failure (global MutationCache toast, or
          // the caller's own onError); this catch only puts the row back since
          // the write failed and the row is still real, rather than leaving
          // the person believing it was handled.
          setRemoved((prev) => {
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
        } finally {
          settlingRef.current.delete(id);
        }
      }
    },
    [],
  );

  const settle = useCallback(
    (id: string, run: (id: string) => void | Promise<void>) =>
      settleIds([id], run),
    [settleIds],
  );

  const settleMany = useCallback(
    (
      targets: readonly AiProposalRow[],
      run: (id: string) => void | Promise<void>,
    ) =>
      settleIds(
        targets.map((row) => row.id),
        run,
      ),
    [settleIds],
  );

  if (visible.length === 0) return null;

  const acceptAll = () => settleMany(visible, onAccept);

  const rejectAll = () => settleMany(visible, onReject);

  return (
    <IridescentProposalFrame showLabel innerClassName="p-2">
      <Stack gap="sm">
        <Row align="center" justify="between" gap="sm" wrap>
          <Stack gap="tight">
            <span className="text-sm font-medium tabular-nums">
              {heading} · {visible.length}
            </span>
            {description && <Description size="xs">{description}</Description>}
            {provenance}
          </Stack>
          <Row gap="sm" wrap>
            <Button
              type="button"
              size="sm"
              disabled={pending || acceptAllDisabled}
              onClick={() => void acceptAll()}
            >
              <CheckIcon aria-hidden="true" className="size-4" />
              {acceptAllLabel}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() => void rejectAll()}
            >
              <CloseIcon aria-hidden="true" className="size-4" />
              {rejectAllLabel}
            </Button>
          </Row>
        </Row>

        <div className="divide-y divide-border border-t border-border">
          {visible.map((row) => (
            <Row
              key={row.id}
              align="start"
              gap="sm"
              wrap
              className="py-2 first:pt-2 last:pb-0"
            >
              {/* `basis-full` below `sm`: with an aside beside it on a 390px
                  phone the text column collapsed to ~130px and truncated the
                  proposal's own name — the one thing the row exists to show. */}
              <Stack
                gap="tight"
                className="min-w-0 flex-1 basis-full sm:basis-0"
              >
                <span className="min-w-0 text-sm font-medium wrap-anywhere">
                  {row.title}
                </span>
                {(row.meta || row.confidence) && (
                  <Row align="center" gap="sm" wrap>
                    {row.meta && (
                      <Description size="xs">{row.meta}</Description>
                    )}
                    {row.confidence && (
                      <span className={`text-2xs ${confidenceColor}`}>
                        {row.confidence} confidence
                      </span>
                    )}
                  </Row>
                )}
                {row.reasoning && (
                  <Description size="xs">{row.reasoning}</Description>
                )}
              </Stack>
              <Row gap="sm" wrap className="shrink-0">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={pending}
                  onClick={() => void settle(row.id, onAccept)}
                >
                  <CheckIcon aria-hidden="true" className="size-4" />
                  {acceptLabel}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={pending}
                  onClick={() => void settle(row.id, onReject)}
                >
                  <CloseIcon aria-hidden="true" className="size-4" />
                  {rejectLabel}
                </Button>
              </Row>
            </Row>
          ))}
        </div>
      </Stack>
    </IridescentProposalFrame>
  );
}
