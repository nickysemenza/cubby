import type { DerivedStoredInput } from "./definition/primitives";

type PathStep = NonNullable<DerivedStoredInput["path"]>[number];

const EMAIL_VIA_PURCHASE = {
  table: "EmailPurchaseLink",
  from: "purchaseId",
  to: "emailId",
} as const;

// Canonical families are a root and direct aliases; seeds keep root-owned orders.
export const SOURCE_CLAIM_PURCHASE_PATH: PathStep[] = [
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
];

const sourceClaimEmails: PathStep[] = [
  ...SOURCE_CLAIM_PURCHASE_PATH,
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
    table: "Decision",
    match: { value: "orderMailId" },
    json: { key: "originalId" },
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
    path: sourceClaimEmails,
    columns: ["canonicalClaimId", "ledgerPartyId", "kind", "externalKey"],
  },
  {
    table: "ImportSourceClaim",
    match: { canonicalClaimId: "id" },
    targetWhere: { deletedAt: null },
    path: sourceClaimEmails,
    columns: ["canonicalClaimId", "ledgerPartyId", "kind", "externalKey"],
  },
];

export const REIMPORT = {
  channel: "assignment",
  field: "reimport-purchase",
  kind: "set",
};

// Evidence keeps naming an absorbed Purchase, so reach every Purchase that
// shares the written one's survivor. Entity itself is not captured: a merge or
// its undo also writes the absorbed Purchase's deletedAt.
export const MERGED_PURCHASES: PathStep[] = [
  {
    table: "Entity",
    from: "id",
    to: "mergedIntoId",
    recursive: { maxDepth: 1 },
  },
  {
    table: "Entity",
    from: "mergedIntoId",
    to: "id",
    recursive: { maxDepth: 1 },
  },
];

/** Every way a Purchase supplies an Email's accepted order or mail link. */
const EMAILS_LINKED_TO_PURCHASE: PathStep[][] = [
  [
    ...MERGED_PURCHASES,
    { table: "SourceOrderObservation", from: "purchaseId", to: "emailId" },
  ],
  [
    ...MERGED_PURCHASES,
    {
      table: "Decision",
      from: "value",
      fromJsonKey: "purchaseId",
      to: "value",
      jsonKey: "observationId",
      where: REIMPORT,
    },
    { table: "SourceOrderObservation", from: "id", to: "emailId" },
  ],
  [
    ...MERGED_PURCHASES,
    {
      table: "Decision",
      from: "value",
      fromJsonKey: "purchaseId",
      to: "value",
      jsonKey: "originalId",
      where: { channel: "assignment" },
      prefix: { field: "link:" },
    },
    { table: "Email", from: "orderMailId", to: "id" },
  ],
];

/**
 * What `emailLinkedSql` reads beyond the Email. Reach only the Emails whose
 * evidence names the Purchase: a path through the household member reaches the
 * whole mailbox and turns one Purchase edit into a sweep.
 */
export const EMAIL_LINKED_QUALITY_INPUTS: DerivedStoredInput[] = [
  {
    table: "SourceOrderObservation",
    match: { emailId: "id" },
    columns: ["emailId", "purchaseId", "ledgerPartyId"],
  },
  {
    table: "Purchase",
    match: { id: "id" },
    columns: ["purchaserOverrideId", "vendorAccountId", "deletedAt"],
    paths: EMAILS_LINKED_TO_PURCHASE,
  },
  {
    table: "VendorAccount",
    match: { id: "id" },
    columns: ["ledgerPartyId", "deletedAt"],
    paths: EMAILS_LINKED_TO_PURCHASE.map((path) => [
      { table: "Purchase", from: "vendorAccountId", to: "id" },
      ...path,
    ]),
  },
  {
    table: "Decision",
    match: { id: "id" },
    path: [
      {
        table: "Decision",
        from: "id",
        to: "value",
        jsonKey: "observationId",
        where: REIMPORT,
      },
      { table: "SourceOrderObservation", from: "id", to: "emailId" },
    ],
  },
  // A link binds through its original; a member's link can outlive its event,
  // and appending a replacement row in the same slot can move its originalId
  // from one Email to another.
  {
    table: "Decision",
    match: { value: "orderMailId" },
    json: { key: "originalId" },
    where: { channel: "assignment" },
  },
  {
    table: "Decision",
    match: { value: "orderMailId" },
    json: { key: "eventId" },
    where: { channel: "assignment" },
    path: [
      {
        table: "Decision",
        from: "value",
        fromJsonKey: "eventId",
        to: "value",
        jsonKey: "originalId",
        where: { channel: "assignment" },
        prefix: { field: "link:" },
      },
    ],
  },
];

// Shipment notices can settle without an imported order. Follow both the
// original capture and subsequent captures of the same observation.
const emailViaCapture = {
  table: "ShipmentSourceCapture",
  from: "id",
  to: "emailId",
} as const;
export const EMAIL_SHIPMENT_QUALITY_INPUTS: DerivedStoredInput[] = [
  { table: "EmailPurchaseLink", match: { emailId: "id" } },
  {
    table: "Purchase",
    match: { id: "id" },
    columns: ["purchaserOverrideId", "vendorAccountId", "deletedAt"],
    path: [EMAIL_VIA_PURCHASE],
  },
  {
    table: "VendorAccount",
    match: { id: "id" },
    columns: ["ledgerPartyId", "deletedAt"],
    path: [
      { table: "Purchase", from: "vendorAccountId", to: "id" },
      EMAIL_VIA_PURCHASE,
    ],
  },
  {
    table: "Shipment",
    match: { purchaseId: "id" },
    columns: ["purchaseId", "deletedAt"],
    path: [EMAIL_VIA_PURCHASE],
  },
  {
    table: "ShipmentSourceCapture",
    match: { emailId: "id" },
    columns: ["emailId", "checksum"],
  },
  {
    table: "ShipmentObservation",
    match: { sourceCaptureId: "id" },
    columns: ["sourceCaptureId", "shipmentId", "supersededById"],
    path: [emailViaCapture],
  },
  {
    table: "ShipmentObservation",
    match: { id: "id" },
    columns: ["shipmentId", "supersededById"],
    path: [
      {
        table: "ShipmentObservationCapture",
        from: "observationId",
        to: "captureId",
      },
      emailViaCapture,
    ],
  },
  {
    table: "ShipmentObservationCapture",
    match: { captureId: "id" },
    columns: ["observationId", "captureId"],
    path: [emailViaCapture],
  },
];
