import {
  formatConfidence,
  type AiCacheStatus,
  type Confidence,
} from "@cubby/schemas/ai";
import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import { cn } from "cn";
import { type KeyboardEvent, type ReactNode, useEffect, useRef } from "react";

import { DateDisplay } from "~/ui/data-ink/date-display";
import { badgeToneTextClass, statusTone } from "~/ui/data-ink/status-tone";
import { AttributeIcon } from "~/ui/domain/attribute-icon";
import { IridescentProposalFrame } from "~/ui/machinery/iridescent-proposal-frame";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { KeyHint } from "~/ui/primitives/key-hint";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

/** Confidence → text color, from the shared status tone so every AI-suggestion
 * surface agrees. */
export const confidenceColor = {
  high: badgeToneTextClass[statusTone("confidence", "high")],
  medium: badgeToneTextClass[statusTone("confidence", "medium")],
  low: badgeToneTextClass[statusTone("confidence", "low")],
} satisfies Record<Confidence, string>;

/**
 * Where an AI answer came from, in the recipe flow footer's voice.
 *
 * Every AI surface states this, because the model behind a feature is now a
 * routing decision that can change under the user: the same button answers
 * from a different model after a tier reassignment, and without the line the
 * only way to notice is that the prose reads differently. `cacheStatus` is
 * part of it for the same reason — a cache hit is an answer to an older
 * question, not a fresh one.
 *
 * Each part is optional because not every read path carries it yet (see the
 * note on {@link AiProposalCard}'s `provenance`); the ones that are known are
 * rendered and the rest are left out rather than filled with a guess.
 */
export function AiProvenance({
  model,
  analyzedAt,
  cacheStatus,
  className,
}: {
  model?: string | null;
  /** When the answer was produced. Omit when the read path does not carry it. */
  analyzedAt?: Date | null;
  cacheStatus?: AiCacheStatus | null;
  className?: string;
}) {
  if (!model && !analyzedAt && !cacheStatus) return null;
  return (
    <Description size="xs" className={cn("text-muted-foreground", className)}>
      {model ? `Analyzed by ${model}` : null}
      {model && analyzedAt ? " · " : null}
      {analyzedAt ? <DateDisplay timestamp={analyzedAt} /> : null}
      {cacheStatus
        ? `${model || analyzedAt ? " · " : ""}cache ${cacheStatus}`
        : null}
    </Description>
  );
}

/**
 * Two labeled blocks for a proposal that replaces existing prose, so the
 * change is legible before it is accepted rather than after. Deliberately not
 * a word-level diff: these are model-rewritten paragraphs where nearly every
 * word differs, and an intra-word diff of two paragraphs reads as noise.
 */
export function AiTextDiff({
  current,
  proposed,
  labels = { current: "Current", proposed: current ? "Proposed" : "New" },
}: {
  current: string | null;
  proposed: string;
  /** An answer the server already wrote names its sides as saved history. */
  labels?: { current: string; proposed: string };
}) {
  return (
    <Stack gap="xs">
      {current && (
        <Stack gap="tight">
          <span className="eyebrow text-muted-foreground">
            {labels.current}
          </span>
          <p className="text-sm text-muted-foreground">{current}</p>
        </Stack>
      )}
      <Stack gap="tight">
        <span className="eyebrow">{labels.proposed}</span>
        <p className="text-sm">{proposed}</p>
      </Stack>
    </Stack>
  );
}

/**
 * One AI answer, presented as a proposal: what the model produced, how sure it
 * is, why, where it came from, and two ways out.
 *
 * Replaces `ConfidenceReasoningCard`, which showed confidence and reasoning and
 * nothing else — every surface then bolted its own Accept/Dismiss row, its own
 * "applied" toast and, in one case, hid the reasoning in a `title` tooltip that
 * a touch device can never open. The parts that were drifting are the ones this
 * owns now.
 *
 * - **Reasoning is always visible.** It is the only thing that makes a
 *   confidence label mean anything, and a tooltip is not a place to put it.
 * - **`provenance` is required, not optional.** A surface with nothing to say
 *   has to pass `<AiProvenance />` and discover it renders nothing — which is
 *   the point: the gap is in the read path, and the type makes it visible here
 *   rather than silently absent.
 * - **`↵` accepts and `Esc` dismisses**, matching the ingredient review
 *   queue's keys. Accept takes focus on mount, so `↵` is the browser's own
 *   button activation rather than a handler on a div nothing can focus.
 *
 * With neither `onAccept` nor `onDismiss` the card is pure evidence (the review
 * queue's USDA match, where the editor's own Apply is the acceptance).
 */
export function AiProposalCard({
  label = "Suggested",
  icon,
  confidence,
  reasoning,
  provenance,
  diff,
  children,
  onAccept,
  onDismiss,
  acceptLabel = "Accept",
  dismissLabel = "Reject",
  pending,
  probability = null,
}: {
  label?: string;
  /** The target field's muted attribute icon beside the label. */
  icon?: CrossPlatformIconName;
  confidence: Confidence;
  /** A calibrated decision probability, when the answer has one. */
  probability?: number | null;
  reasoning: string;
  /** `model · relative time · cache status`. Required — see the note above. */
  provenance: ReactNode;
  /** What changes if this is accepted, for a proposal that replaces a value. */
  diff?: ReactNode;
  /** The proposed value itself, when it is richer than the diff slot. */
  children?: ReactNode;
  onAccept?: () => void;
  onDismiss?: () => void;
  acceptLabel?: string;
  dismissLabel?: string;
  pending?: boolean;
}) {
  const acceptRef = useRef<HTMLButtonElement>(null);
  const dismissRef = useRef<HTMLButtonElement>(null);
  const interactive = onAccept != null || onDismiss != null;

  // Focus the primary action, not the card: a proposal appears in response to
  // a click whose button is disabled by the time it lands, so focus is left
  // nowhere useful. Landing on Accept is also what makes `↵` work natively —
  // an earlier version put a key handler on the card wrapper, which is an
  // affordance a keyboard user has no way to reach and a screen reader has no
  // way to name.
  useEffect(() => {
    (acceptRef.current ?? dismissRef.current)?.focus();
  }, []);

  // Escape lives on the buttons rather than the card for the same reason. A
  // picker or price input inside the proposal keeps its own Escape.
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "Escape" || !onDismiss) return;
    event.preventDefault();
    onDismiss();
  };

  return (
    // The quiet proposal frame marks an unconfirmed answer; the label says so
    // in words, so the frame never carries the meaning alone.
    <IridescentProposalFrame innerClassName="p-2 text-sm">
      <Stack gap="xs">
        <Row align="center" gap="sm" wrap>
          <span className="inline-flex items-center gap-1 font-medium">
            {icon ? <AttributeIcon name={icon} /> : null}
            {label}
          </span>
          <span className={cn("tabular-nums", confidenceColor[confidence])}>
            {formatConfidence(probability, confidence)}
          </span>
        </Row>

        {reasoning ? <Description>{reasoning}</Description> : null}

        {diff}
        {children}

        {provenance}

        {interactive && (
          <Row align="center" gap="sm" wrap>
            {onAccept && (
              <Button
                ref={acceptRef}
                type="button"
                size="sm"
                className="min-h-11 max-sm:min-h-12"
                disabled={pending}
                onClick={onAccept}
                onKeyDown={onKeyDown}
              >
                {acceptLabel}
              </Button>
            )}
            {onDismiss && (
              <Button
                ref={dismissRef}
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 max-sm:min-h-12"
                disabled={pending}
                onClick={onDismiss}
                onKeyDown={onKeyDown}
              >
                {dismissLabel}
              </Button>
            )}
            {/* Desktop only: the keys exist, but a phone has no way to press
                them and the legend would just be two dead glyphs. */}
            <Row
              align="center"
              gap="sm"
              className="ms-auto hidden text-2xs text-muted-foreground sm:flex"
            >
              {onAccept && <KeyHint keys={["↵"]}>{acceptLabel}</KeyHint>}
              {onDismiss && <KeyHint keys={["esc"]}>{dismissLabel}</KeyHint>}
            </Row>
          </Row>
        )}
      </Stack>
    </IridescentProposalFrame>
  );
}
