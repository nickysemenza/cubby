/**
 * Purchaser identity for an automatic Vendor Account binding: evidence that
 * one household member bought from this seller. Mailbox custody, Run
 * ownership, Delivered-To, Cc/Bcc copies, forwards, household senders, a
 * member's own selection, a model `recipient` label and a matching card
 * holder never prove it on their own. Card holders decide funding
 * (settlement), never the Vendor relationship.
 */
import type {
  LedgerPartyId,
  VendorAccountId,
} from "@cubby/schemas/identifiers";

import type { mailAttributionChoices } from "~/server/ai/policy/prompts/mail";
import type { RetainedMail } from "~/server/domains/mail/repo/retained-mail";
import {
  addressSet,
  headerAddresses,
  isOwnMail,
} from "~/server/domains/purchase-import/policy/mail-owner";
import type {
  HouseholdMailMember,
  MailOwnerContext,
} from "~/server/domains/purchase-import/repo/mail-owner-types";

type PurchaserBasis = "decision" | "authenticated_account" | "direct_mail";

/**
 * `household_forward`: the other member sent or forwarded it and their own
 * mailbox runs Mail import, so their original can supply the proof (an
 * Evidence wait). `ambiguous`: nothing will (a Member hold).
 */
type PurchaserAbsence = "household_forward" | "ambiguous";

export type PurchaserProof =
  | { partyId: LedgerPartyId; basis: PurchaserBasis }
  | {
      partyId: LedgerPartyId;
      basis: "standing_vendor_account";
      accountId: VendorAccountId;
    }
  | { absent: PurchaserAbsence };

export type PurchaserEvidenceInput = {
  /** The member whose mailbox or Run holds the source. */
  sourcePartyId: LedgerPartyId;
  mail: Pick<RetainedMail, "sender" | "subject" | "content"> | null;
  /** Compact text of the HTML body, so HTML-only forwards are seen. */
  htmlText: string | null;
  owner: MailOwnerContext | null;
  /** The checksum-bound attribution label, when one was judged. */
  judgment?: (typeof mailAttributionChoices)[number] | null;
  /** P1: a member's current purchaser assignment for this Email and checksum. */
  decision?: { partyId: LedgerPartyId } | null;
  /**
   * P2: the calling member's own signed-in order page; never Pi's.
   * `sellerSite`: the page is on the order Vendor's own website.
   */
  session?: {
    partyId: LedgerPartyId;
    quote: string;
    sellerSite: boolean;
  } | null;
  /** The sender proves the order's Vendor (terminology "Sender proof"). */
  sellerSender: boolean;
  orderId: string | null;
};

const compact = (value: string) =>
  value.toLowerCase().replace(/[^a-z0-9]/gu, "");

/** P3 fails when another household member is addressed too. */
function addressesOtherMember(
  mail: NonNullable<PurchaserEvidenceInput["mail"]>,
  members: readonly HouseholdMailMember[],
) {
  const headers = mail.content.headers ?? {};
  const recipients = new Set([
    ...headerAddresses(headers.to),
    ...headerAddresses(headers.cc),
    ...headerAddresses(headers.bcc),
  ]);
  const others = addressSet(members);
  return [...recipients].some((address) => others.has(address));
}

/** The household member, other than the owner, who sent this copy. */
function householdSender(
  mail: NonNullable<PurchaserEvidenceInput["mail"]>,
  members: readonly HouseholdMailMember[],
) {
  const headers = mail.content.headers ?? {};
  const senders = new Set([
    ...headerAddresses(headers.from),
    ...headerAddresses(headers.sender),
    ...headerAddresses(mail.sender ?? undefined),
  ]);
  return members.find((member) =>
    [...addressSet([member])].some((address) => senders.has(address)),
  );
}

/** Whether `text` names the order id; an id-less order is never named. */
const namesOrder = (orderId: string | null, text: string) => {
  const id = orderId ? compact(orderId) : "";
  return id.length > 0 && compact(text).includes(id);
};

/**
 * The first proof present decides: P1 a member decision; P2 the calling
 * member's authenticated account on the Vendor's own site, quoting the order
 * id; P3 the seller's own mail (its sender proves the Vendor), addressed
 * directly to the mailbox owner and to no other member, not confidently a
 * third party's. Only the seller's own evidence names the purchaser: a
 * third party's resend, or a signed-in page naming no order, proves nobody.
 */
export function purchaserProof(input: PurchaserEvidenceInput): PurchaserProof {
  if (input.decision)
    return { partyId: input.decision.partyId, basis: "decision" };
  if (
    input.session?.sellerSite &&
    namesOrder(input.orderId, input.session.quote)
  )
    return { partyId: input.session.partyId, basis: "authenticated_account" };
  const { mail } = input;
  if (!mail) return { absent: "ambiguous" };
  const members = input.owner?.members ?? [];
  if (
    input.sellerSender &&
    isOwnMail(mail, input.owner?.evidence ?? null, input.htmlText) &&
    !addressesOtherMember(mail, members) &&
    input.judgment !== "third_party"
  )
    return { partyId: input.sourcePartyId, basis: "direct_mail" };
  return householdSender(mail, members)?.mailImport
    ? { absent: "household_forward" }
    : { absent: "ambiguous" };
}
