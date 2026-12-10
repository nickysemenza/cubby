import type { VendorId } from "@cubby/schemas/identifiers";
/** Confident unrelated outcomes and exact carrier notices bypass the coordinator.
 * Other related originals need package extraction even when their order
 * already exists; the claim's exact linker (`mail-import-claim.ts`) records
 * that package evidence itself before linking.
 */
import type {
  MailboxClassification,
  MailboxClassificationStage,
  MailEvent,
} from "@cubby/schemas/mailbox-research";

import { parseCarrierEmail } from "~/server/domains/purchase-import/repo/gmail/carrier-email-parsers";
import type { MailRuleCandidate } from "~/server/domains/purchase-money/repo/order-purchase-review";

export const MAIL_IMPORT_RULE_REVISION = "mail-import-rule-2026-12-09.1";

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

const normalized = (value: string) =>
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
  const line = normalized(subject);
  if (EXCLUDED_SUBJECT.test(line) || BODY_REVERSAL.test(normalized(text)))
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
    EXCLUDED_SUBJECT.test(normalized(subject ?? "")) ||
    BODY_REVERSAL.test(normalized(text))
  );
}

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

function statedDay(month: string, day: string, year: string) {
  const index = MONTHS.indexOf(month.toLowerCase());
  if (index < 0) return null;
  const value = `${year}-${String(index + 1).padStart(2, "0")}-${day.padStart(2, "0")}`;
  const parsed = new Date(`${value}T00:00:00Z`);
  return parsed.getUTCMonth() === index && parsed.getUTCDate() === Number(day)
    ? value
    : null;
}

type CarrierNoticeRule = {
  carrierName: "USPS" | "FedEx";
  sender: RegExp;
  subject: RegExp;
  kind: "in_transit" | "unknown";
  timeBasis: "notification_received" | "estimate";
  dateBasis: "notification_received" | "subject_estimate";
  identityGuard: "exclude_rivals" | "none";
};

/** Ordered carrier mail rules. The classifier interprets these fields once. */
const CARRIER_NOTICE_RULES: readonly CarrierNoticeRule[] = [
  {
    carrierName: "USPS",
    sender: /@(?:[a-z0-9-]+\.)*usps\.(?:com|gov)>?$/iu,
    subject:
      /^USPS® Expected Delivery (?:on|by) [A-Za-z]+, (?<month>[A-Za-z]+) (?<day>\d{1,2}), (?<year>\d{4}) (?:arriving by \d{1,2}:\d{2}[ap]m|Between \d{1,2}:\d{2}[ap]m and \d{1,2}:\d{2}[ap]m) (?<trackingNumber>\d{20,38})$/u,
    kind: "unknown",
    timeBasis: "estimate",
    dateBasis: "subject_estimate",
    identityGuard: "exclude_rivals",
  },
  {
    carrierName: "FedEx",
    sender: /@(?:[a-z0-9-]+\.)*fedex\.com>?$/iu,
    subject: /^Your shipment is on the way (?<trackingNumber>\d{12,15})$/u,
    kind: "in_transit",
    timeBasis: "notification_received",
    dateBasis: "notification_received",
    identityGuard: "none",
  },
  {
    carrierName: "FedEx",
    sender: /@(?:[a-z0-9-]+\.)*fedex\.com>?$/iu,
    subject:
      /^Your shipment is scheduled for delivery tomorrow (?<trackingNumber>\d{12,15})$/u,
    kind: "unknown",
    timeBasis: "notification_received",
    dateBasis: "notification_received",
    identityGuard: "none",
  },
];

export type CarrierNotice = {
  carrierName: "USPS" | "UPS" | "FedEx" | "DHL";
  trackingNumber: string;
  rawStatus: string;
  kind:
    | "in_transit"
    | "label_created"
    | "out_for_delivery"
    | "delayed"
    | "delivered"
    | "unknown";
  day: string;
  timeBasis: "notification_received" | "stated_event" | "estimate";
  /** A revised or forecast delivery day the notice prints beside its event. */
  expectedDay?: string | null;
  identityGuard: "exclude_rivals" | "none";
};

/** Feed statuses a rule records; attempts and exceptions need a decision. */
const FEED_KINDS: readonly CarrierNotice["kind"][] = [
  "in_transit",
  "label_created",
  "out_for_delivery",
  "delayed",
  "delivered",
];

/** One feed package as a notice, when its status or forecast is unambiguous. */
function feedPackageNotice(
  feed: NonNullable<ReturnType<typeof parseCarrierEmail>>,
  parcel: NonNullable<ReturnType<typeof parseCarrierEmail>>["packages"][number],
  evidence: { subject: string; notificationDay: string },
): CarrierNotice | null {
  const base = {
    carrierName: feed.carrierName,
    trackingNumber: parcel.trackingNumber,
    rawStatus: parcel.rawStatus || evidence.subject,
    identityGuard:
      feed.carrierName === "USPS"
        ? ("exclude_rivals" as const)
        : ("none" as const),
  };
  const expectedDay =
    parcel.expectedDay && parcel.expectedDay >= evidence.notificationDay
      ? parcel.expectedDay
      : null;
  const status = FEED_KINDS.find((kind) => kind === parcel.status) ?? null;
  if (status) {
    const stated =
      status === "delivered" &&
      parcel.eventDay &&
      parcel.eventDay <= evidence.notificationDay
        ? parcel.eventDay
        : null;
    return {
      ...base,
      kind: status,
      day: stated ?? evidence.notificationDay,
      timeBasis: stated ? "stated_event" : "notification_received",
      expectedDay: status === "delivered" ? null : expectedDay,
    };
  }
  if ((!parcel.status || parcel.status === "unknown") && expectedDay)
    return {
      ...base,
      kind: "delivered",
      day: expectedDay,
      timeBasis: "estimate",
      expectedDay: null,
    };
  return null;
}

/**
 * Every package a carrier-direct feed (Informed Delivery, UPS My Choice,
 * FedEx Delivery Manager, DHL On Demand) states, when the body prints each
 * number and each status or forecast is unambiguous. One unreadable package
 * leaves the whole notice to the coordinator.
 */
function carrierFeedNotices(evidence: {
  sender: string;
  subject: string;
  text: string;
  links: readonly string[];
  notificationDay: string;
}): CarrierNotice[] {
  const feed = parseCarrierEmail({
    sender: evidence.sender,
    subject: evidence.subject,
    text: evidence.text,
    links: evidence.links,
    receivedDay: evidence.notificationDay,
  });
  if (!feed?.packages.length) return [];
  const printed = evidence.text.replaceAll(/\s/gu, "");
  const notices: CarrierNotice[] = [];
  for (const parcel of feed.packages) {
    const notice = printed.includes(parcel.trackingNumber)
      ? feedPackageNotice(feed, parcel, evidence)
      : null;
    if (!notice) return [];
    notices.push(notice);
  }
  return notices;
}

/**
 * The packages a carrier's own notice states: one exact known subject
 * wording whose number the body repeats, else every package of a
 * carrier-direct feed. Anything else is empty and goes to the coordinator;
 * a forecast never asserts delivery.
 */
export function carrierNotices(evidence: {
  sender: string | null;
  subject: string | null;
  text: string;
  links?: readonly string[];
  notificationDay: string | null;
}): CarrierNotice[] {
  const { sender, notificationDay } = evidence;
  const subject = evidence.subject?.trim();
  if (!sender || !subject || !notificationDay) return [];
  const senderValue = sender.trim();
  const rule = CARRIER_NOTICE_RULES.find(
    (candidate) =>
      candidate.sender.test(senderValue) && candidate.subject.test(subject),
  );
  const match = rule?.subject.exec(subject);
  const trackingNumber = match?.groups?.trackingNumber;
  if (!rule || !match || !trackingNumber)
    return carrierFeedNotices({
      sender: senderValue,
      subject,
      text: evidence.text,
      links: evidence.links ?? [],
      notificationDay,
    });
  if (!evidence.text.replaceAll(/\s/gu, "").includes(trackingNumber)) return [];
  const day =
    rule.dateBasis === "subject_estimate"
      ? statedDay(
          match.groups?.month ?? "",
          match.groups?.day ?? "",
          match.groups?.year ?? "",
        )
      : notificationDay;
  if (!day) return [];
  return [
    {
      carrierName: rule.carrierName,
      trackingNumber,
      rawStatus: subject,
      kind: rule.kind,
      day,
      timeBasis: rule.timeBasis,
      identityGuard: rule.identityGuard,
    },
  ];
}

/** One carrier notice as its Shipment evidence packet. */
export function carrierNoticePacket(notice: CarrierNotice) {
  return {
    shipmentId: null,
    sourceShipmentKey: null,
    distinctPackageEvidence: null,
    carrierId: null,
    carrierName: notice.carrierName,
    trackingNumber: notice.trackingNumber,
    extraTrackingNumbers: [],
    purpose: "unknown" as const,
    observations: [
      {
        sourceEventKey: null,
        kind: notice.kind,
        time: { kind: "date" as const, value: notice.day },
        timeBasis: notice.timeBasis,
        rawStatus: notice.rawStatus,
        location: null,
        carrierId: null,
        carrierName: notice.carrierName,
        trackingNumber: notice.trackingNumber,
      },
      // A delay or transit notice's printed (revised) delivery day.
      ...(notice.expectedDay
        ? [
            {
              sourceEventKey: `estimate:${notice.expectedDay}`,
              kind: "delivered" as const,
              time: { kind: "date" as const, value: notice.expectedDay },
              timeBasis: "estimate" as const,
              rawStatus: notice.rawStatus,
              location: null,
              carrierId: null,
              carrierName: notice.carrierName,
              trackingNumber: notice.trackingNumber,
            },
          ]
        : []),
    ],
  };
}

export type MailRuleEvidence = {
  subject: string | null;
  /** The compact body the coordinator would read first. */
  text: string;
  classification: MailboxClassification | null;
  classificationStage: MailboxClassificationStage | null;
  /** The member selected this Run's Emails themselves. */
  memberSelected: boolean;
  /** The Vendor the sender proves (terminology "Sender proof"). */
  senderVendorId: VendorId | null;
  /** Attachments with retained bytes, whose purpose only a model decides. */
  retainedAttachments: number;
  /** The sender-proven Vendor's live Purchases holding a printed order key. */
  candidates: readonly MailRuleCandidate[];
  /** Normalized order keys the Email prints, whichever Vendor holds them. */
  orderKeys?: readonly string[];
  /** Every package a carrier's own notice states; empty when none is exact. */
  carrierNotices?: readonly CarrierNotice[];
};

type MailRuleDecision =
  | { kind: "unrelated"; reason: string }
  | { kind: "package_notice"; notices: readonly CarrierNotice[] }
  | { kind: "coordinator"; reason: string };

// The classifier answers `unrelated` only when confident; abstention is `uncertain`.
const CLASSIFIER_STAGES: ReadonlySet<MailboxClassificationStage> = new Set([
  "rule",
  "decision",
  "model",
]);

export function decideMailByRule(evidence: MailRuleEvidence): MailRuleDecision {
  if (evidence.retainedAttachments > 0)
    return {
      kind: "coordinator",
      reason: "Attachment purposes need a decision.",
    };
  // A carrier's own delay notice is the delay: its subject says so.
  const notices = evidence.carrierNotices ?? [];
  const delay = notices.some((notice) => notice.kind === "delayed");
  const subject = normalized(evidence.subject ?? "").replace(
    delay ? /\bdelay\w*\b/gu : /$^/u,
    "",
  );
  if (
    EXCLUDED_SUBJECT.test(subject) ||
    BODY_REVERSAL.test(normalized(evidence.text))
  )
    return {
      kind: "coordinator",
      reason: "A reversal or lifecycle exception needs a decision.",
    };
  const event = mailLifecycleEvent(evidence.subject, evidence.text);
  if (
    evidence.classification === "unrelated" &&
    evidence.classificationStage &&
    CLASSIFIER_STAGES.has(evidence.classificationStage)
  ) {
    if (evidence.memberSelected)
      return {
        kind: "coordinator",
        reason: "The member selected this Email despite its classification.",
      };
    // Candidates are scoped to a proven sender's Vendor; an unproven sender's
    // printed order number may still be another Vendor's recorded order.
    if (event || evidence.candidates.length || evidence.orderKeys?.length)
      return {
        kind: "coordinator",
        reason: "An unrelated classification names a recorded order.",
      };
    // A known order sender's receipt can be image-only or oddly formatted,
    // which the classifier may misread; only the coordinator closes it.
    if (evidence.senderVendorId)
      return {
        kind: "coordinator",
        reason: "An unrelated classification of a known Vendor's Email.",
      };
    return {
      kind: "unrelated",
      reason: `The ${evidence.classificationStage} classifier confidently classified this Email unrelated.`,
    };
  }
  if (notices.length && evidence.classification === "related")
    return { kind: "package_notice", notices };
  // Association alone cannot establish that package evidence was extracted.
  return {
    kind: "coordinator",
    reason: "Related Email needs source and package extraction.",
  };
}
