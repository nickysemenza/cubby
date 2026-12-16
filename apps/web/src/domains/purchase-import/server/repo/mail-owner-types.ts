import type { LedgerPartyId } from "@cubby/schemas/identifiers";

export type MailParty = { name: string; addresses: readonly string[] };

/** The Email's owner LedgerParty and the household's other live members. */
export type MailOwnerEvidence = {
  owner: MailParty;
  householdMembers: readonly MailParty[];
};

/**
 * A household member other than the owner, for purchaser identity: their
 * party, sign-in address, and whether a mailbox of theirs runs Mail import.
 * Kept out of `MailOwnerEvidence`, which the attribution prompt serializes.
 */
export type HouseholdMailMember = MailParty & {
  partyId: LedgerPartyId;
  mailImport: boolean;
};

/** Owner evidence and the gaps in it, e.g. an unreadable Gmail profile. */
export type MailOwnerContext = {
  evidence: MailOwnerEvidence | null;
  warnings: readonly string[];
  members?: readonly HouseholdMailMember[];
};
