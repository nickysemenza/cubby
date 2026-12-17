import type { DerivedStoredInput } from "./definition/primitives";

const EMAIL_VIA_PURCHASE = {
  table: "EmailPurchaseLink",
  from: "purchaseId",
  to: "emailId",
} as const;

// Canonical families are a root and direct aliases; seeds keep root-owned orders.
const sourceClaimPurchases = [
  {
    table: "ImportSourceClaim",
    from: "id",
    to: "canonicalClaimId",
    recursive: { maxDepth: 1 },
  },
  {
    table: "ImportSourceClaim",
    from: "canonicalClaimId",
    to: "id",
    recursive: { maxDepth: 1 },
  },
  { table: "ImportSourceOrder", from: "sourceClaimId", to: "purchaseId" },
  EMAIL_VIA_PURCHASE,
];

/** Inputs of canonical email-purchase projection, funnel flags, and review precedence. */
export const EMAIL_RELATIONSHIP_INPUTS: DerivedStoredInput[] = [
  {
    table: "Email",
    match: { id: "id" },
    columns: [
      "orderMailId",
      "ledgerPartyId",
      "provider",
      "mailboxId",
      "messageId",
      "receivedAt",
      "checksum",
      "deletedAt",
    ],
  },
  {
    table: "OrderMail",
    match: { id: "orderMailId" },
    columns: ["ledgerPartyId", "vendorId", "rawChecksum"],
  },
  {
    table: "OrderMailEvent",
    match: { orderMailId: "orderMailId" },
    columns: ["orderMailId", "orderId", "amount", "supersededAt"],
  },
  {
    table: "OrderMailAttachment",
    match: { orderMailId: "orderMailId" },
    columns: ["orderMailId", "providerAttachmentId", "checksum"],
  },
  {
    table: "EmailCandidateObservation",
    match: { emailId: "id" },
    columns: ["preview"],
  },
  {
    table: "Decision",
    match: { value: "id" },
    json: { key: "emailId" },
    where: { channel: "assignment" },
  },
  {
    table: "SourceOrderObservation",
    match: { emailId: "id" },
    columns: ["emailId", "purchaseId", "ledgerPartyId", "vendorId"],
  },
  {
    table: "SourceOrderObservation",
    match: { purchaseId: "id" },
    path: [EMAIL_VIA_PURCHASE],
    columns: ["emailId", "purchaseId", "ledgerPartyId", "vendorId"],
  },
  {
    table: "Purchase",
    match: { id: "id" },
    targetWhere: { deletedAt: null },
    path: [EMAIL_VIA_PURCHASE],
    columns: [
      "orderId",
      "vendorId",
      "vendorAccountId",
      "purchaserOverrideId",
      "statedTotalMinor",
      "date",
      "deletedAt",
    ],
  },
  {
    table: "VendorAccount",
    match: { id: "id" },
    targetWhere: { deletedAt: null },
    path: [
      { table: "Purchase", from: "vendorAccountId", to: "id" },
      EMAIL_VIA_PURCHASE,
    ],
    columns: ["ledgerPartyId", "deletedAt"],
  },
  {
    table: "ImportSourceOrder",
    match: { purchaseId: "id" },
    targetWhere: { deletedAt: null },
    path: [EMAIL_VIA_PURCHASE],
    columns: ["sourceClaimId", "purchaseId", "checksum"],
  },
  {
    table: "ImportSourceClaim",
    match: { id: "id" },
    targetWhere: { deletedAt: null },
    path: sourceClaimPurchases,
    columns: ["canonicalClaimId", "ledgerPartyId", "kind", "externalKey"],
  },
  {
    table: "ImportSourceClaim",
    match: { canonicalClaimId: "id" },
    targetWhere: { deletedAt: null },
    path: sourceClaimPurchases,
    columns: ["canonicalClaimId", "ledgerPartyId", "kind", "externalKey"],
  },
];
