import type { MailEvent } from "@cubby/schemas/mailbox-research";

type RuleLifecycleEvent = Extract<
  MailEvent,
  "confirmation" | "shipped" | "delivered"
>;

// The subject names the lifecycle state; any reversal, failure or exception
// word leaves the notice to the coordinator.
const EXCLUDED_SUBJECT =
  /\b(?:refund\w*|return\w*|cancel\w*|exchange\w*|replacement|reversal|chargeback|dispute\w*|undeliver\w*|delay\w*|attempt\w*|exception|problem|issue|fail\w*|unable|missed|lost|damaged|stopped)\b/u;
// Past-tense reversals in the body; footer policy text ("Returns are free",
// "non-refundable") names no event and does not count.
const BODY_REVERSAL =
  /\b(?:refunded|cancell?ed)\b|\brefund (?:has|have|was|were) (?:been )?(?:issued|processed|initiated|sent|credited)\b|\bissued (?:a|your) refund\b|\b(?:been|was|were|is) returned\b|\border cancell?ation\b|\b(?:return|returns) (?:has been |was )?(?:received|processed)\b|\breceived your return\b/u;
const DELIVERED =
  /\bdelivered\b|\bdelivery (?:complete|completed|confirmed|confirmation)\b/u;
const NOT_YET_DELIVERED =
  /\b(?:will be|to be|be|being|expected|estimated|scheduled|arriving|arrives|out for)\b/u;
const SHIPPED =
  /\b(?:shipped|shipping confirmation|shipment (?:confirmation|notification)|on (?:its|their|the) way|out for delivery|in transit|arriving|will be delivered)\b/u;
const CONFIRMATION =
  /\border (?:confirmation|confirmed|received|placed)\b|\bthanks?(?: you)? for (?:your )?(?:order|purchase)\b|\bwe(?:'ve| have)? received your order\b|\byour order (?:is|has been) (?:confirmed|placed|received)\b|\breceipt for your (?:order|purchase)\b/u;

export const normalizeMailLifecycleText = (value: string) =>
  value.toLowerCase().replaceAll("’", "'").replace(/\s+/gu, " ");

/**
 * The one lifecycle event a notice's subject names, or null when it names
 * none, several, or any reversal; a body that reports a reversal is null too.
 */
export function mailLifecycleEvent(
  subject: string | null,
  text: string,
): RuleLifecycleEvent | null {
  if (!subject) return null;
  const line = normalizeMailLifecycleText(subject);
  if (
    EXCLUDED_SUBJECT.test(line) ||
    BODY_REVERSAL.test(normalizeMailLifecycleText(text))
  )
    return null;
  const events: RuleLifecycleEvent[] = [];
  if (DELIVERED.test(line) && !NOT_YET_DELIVERED.test(line))
    events.push("delivered");
  if (SHIPPED.test(line)) events.push("shipped");
  if (CONFIRMATION.test(line)) events.push("confirmation");
  return events.length === 1 ? events[0]! : null;
}

/** Whether the subject or body reports a reversal, failure or exception. */
export function mailHasReversal(subject: string | null, text: string) {
  return (
    EXCLUDED_SUBJECT.test(normalizeMailLifecycleText(subject ?? "")) ||
    BODY_REVERSAL.test(normalizeMailLifecycleText(text))
  );
}

/** A financial reversal can contradict confirmation even across messages. */
export function mailHasFinancialReversal(subject: string | null, text: string) {
  return (
    BODY_REVERSAL.test(normalizeMailLifecycleText([subject, text].join(" "))) ||
    /\b(?:refund(?: confirmation| issued)|reversal|chargeback|cancel(?:lation|led|ed))\b/u.test(
      normalizeMailLifecycleText(subject ?? ""),
    )
  );
}
