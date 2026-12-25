/**
 * Pi's next admitted Email (`claim_next_import_work`), with its compact read.
 * Each Email stays the current item until `purchase_import.mail_resolve` or a mail-sourced
 * commit settles its target. Leading Emails a Mail import rule decides,
 * including exact carrier notices whose package it records first,
 * (`service/mail-import-rule.ts`) are settled first, through `purchase_import.mail_resolve`'s
 * own writer, so the coordinator never spends a turn on them.
 *
 * Rules run inside the claim, not at admission or in the coordinator: the
 * claim is a leased Run operation whose replay returns its recorded result,
 * and each rule outcome is its own `purchase_import.mail_resolve` transaction, idempotent by
 * Email and outcome, so an interrupted claim leaves only settled Emails
 * settled and the next claim continues from the roster.
 */
import { buildActorContext, type ActorContext } from "@cubby/schemas/context";
import {
  emailStructuredSignals,
  type EmailStructuredSignals,
  type mailImportWaitingOnOut,
} from "@cubby/schemas/email-fields";
import {
  parseEntityId,
  parseShortcodeFor,
  runEntityId,
  type ShortcodeFor,
  type EmailId,
  type LedgerPartyId,
  type RunId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  mailboxClassification,
  mailboxClassificationStage,
  mailboxDiscoveryInput,
  completeMailClaim,
  mailReadAgentText,
  mailReadOut,
} from "@cubby/schemas/mailbox-research";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { z } from "zod";

import { readEmailPurchaseAssociations } from "~/domains/email/server/repo/email-purchase-associations";
import {
  answeredPurchaseLink,
  pendingPurchaseLinkQuestion,
} from "~/domains/email/server/repo/email-purchase-decision";
import { readEmailPurchaseEvidence } from "~/domains/email/server/repo/email-purchase-links";
import {
  readRetainedMail,
  type RetainedMail,
} from "~/domains/mail/server/repo/retained-mail";
import {
  isOtherOrder,
  linksNameAnotherOrder,
  mailLinkTargets,
  printedNumbers,
  soleLinkedOrder,
} from "~/domains/purchase-import/server/policy/mail-order-proof";
import { readMailAttemptRecovery } from "~/domains/purchase-import/server/repo/mail-attempts";
import {
  readMailClaimContext,
  type MailClaimContext,
} from "~/domains/purchase-import/server/repo/mail-claim-context";
import {
  readMailRunSources,
  researchingMailSource,
} from "~/domains/purchase-import/server/repo/mail-run-membership";
import { otherMemberPurchaseSql } from "~/domains/purchase-money/server/repo/fulfillment-owner-sql";
import { normalizeOrderKey } from "~/domains/purchase-money/server/repo/order-identity";
import {
  readKeyedOrderTargets,
  readSoleOwnOrder,
  ORDER_REVIEW_CANDIDATES_MAX,
  readOrderReviewCandidates,
  type OrderReviewCandidate,
} from "~/domains/purchase-money/server/repo/order-purchase-review";
import { type MailRuleCandidate } from "~/domains/purchase-money/server/repo/order-purchase-review";
import {
  mailProofVendor,
  senderProofVendor,
  senderWebsiteVendors,
} from "~/domains/purchase-money/server/repo/sender-vendors";
import { senderDoubt } from "~/domains/retailer-capture/server/policy/mail-authentication";
import { trackingIdentityNumber } from "~/domains/shipment/server/repo/carrier-recognition";
import { datedDeliveryEstimate } from "~/domains/shipment/server/repo/estimate";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { shipmentIdentityCandidatesSql } from "~/domains/shipment/server/repo/shipment-identity-sql";
import { householdLocalDate } from "~/lib/household-date";
import { senderAddress, senderDomain } from "~/lib/vendor/domains";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  email as emailTable,
  purchase as purchaseTable,
  run as runTable,
  shipment as shipmentTable,
  shipmentObservation,
  shipmentSourceCapture,
  vendorAccount,
} from "~/server/db/schema";
import { AppError } from "~/server/errors/app-error";

import { mailReadContent } from "../repo/gmail/read-content";
import {
  countRetainedMailAttachments,
  hasUnrecognisedTracking,
  readEmailMailKeys,
  readMailProductCandidates,
  retainedLinks,
  type MailKeys,
  type MailProductEvidence,
} from "../repo/mail-rule-evidence";
import {
  carrierNoticePacket,
  carrierNotices,
  decideMailByRule,
  mailHasReversal,
  mailLifecycleEvent,
  MAIL_IMPORT_RULE_REVISION,
  type CarrierNotice,
} from "../service/mail-import-rule";
let mailToolPromise: Promise<typeof import("./mail-tool")> | undefined;
const loadMailTool = () => {
  mailToolPromise ??=
    // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- keep mail-tool.ts out of the cold DO isolate until a mail claim needs it.
    import("./mail-tool").catch((error: unknown) => {
      mailToolPromise = undefined;
      throw error;
    });
  return mailToolPromise;
};

type MailRunSource = Awaited<ReturnType<typeof readMailRunSources>>[number];

/** Most order-id Purchases a claim lists; more means the id is not specific. */
const KNOWN_PURCHASES_MAX = 5;

/**
 * What Cubby already established for the claimed Email, so the coordinator
 * does not spend model calls on the Vendor and Purchase lookups most Emails
 * otherwise start with: the Vendor its sender proves, the order identifiers
 * it prints, and the order phase's keyed targets and advisory matches.
 * A readmitted wait that names a Purchase keeps that Purchase in view.
 */
type KnownForEmail = {
  linkablePurchaseIds: string[];
  products: MailProductEvidence;
  /** `ownSite`: its orders stay with it whichever shop the Email prints. */
  senderVendor: { id: string; name: string; ownSite?: true } | null;
  orderIds: string[];
  /** Outside `orderIds`: it proves a link to its Purchase and no import. */
  printedOrderId?: string;
  /** An offer to Pi, never proof: the order that only the Email's links name. */
  linkedOrder?: { purchaseId: string; note: string };
  purchases: Array<
    | {
        basis: "order_id";
        id: string;
        orderId: string;
        vendorId: string;
        date: string | null;
        imported: boolean;
        ownAccount: boolean;
      }
    | OrderReviewCandidate
  >;
  pendingQuestion?: "purchase_link";
  waitingOn: z.infer<typeof mailImportWaitingOnOut> | null;
} & Partial<MailClaimContext>;

/** Read stored mail keys from an already-selected Email row when current. */
function cachedEmailMailKeys(
  email: Pick<
    typeof emailTable.$inferSelect,
    "orderKeys" | "trackingKeys" | "structuredSignals" | "mailKeysChecksum"
  >,
  rawChecksum: string,
): (MailKeys & { structuredSignals: EmailStructuredSignals }) | null {
  if (
    !email.orderKeys ||
    !email.trackingKeys ||
    email.mailKeysChecksum !== rawChecksum
  )
    return null;
  const signals = emailStructuredSignals.safeParse(email.structuredSignals);
  if (!signals.success || signals.data.trackingIndexVersion !== 2) return null;
  return {
    orderKeys: email.orderKeys,
    trackingKeys: email.trackingKeys,
    structuredSignals: signals.data,
  };
}

/**
 * Records every package a carrier notice states in one evidence write and
 * settles the Email: linked to the Purchases those exact Shipments already
 * hold when all are owner-compatible, otherwise completed on a Shipment
 * it captured (each parcel's capture still names this Email). False hands it
 * to the coordinator when the writer holds a package back.
 */
async function settleCarrierNotices(
  db: Database,
  source: Pick<MailRunSource, "email">,
  ref: { mailboxId: string; messageId: string; checksum: string },
  notices: readonly CarrierNotice[],
  actor: ActorContext,
  discovery?: true,
  mail?: RetainedMail,
) {
  if (!notices.length) return false;
  const recorded = await recordShipmentEvidence(
    db,
    {
      source: {
        kind: "email",
        emailId: parseShortcodeFor("email", source.email.shortcode),
        checksum: ref.checksum,
      },
      purchaseId: null,
      shipments: notices.map(carrierNoticePacket),
    },
    actor,
    discovery ? "discovery" : undefined,
  );
  const shipmentCodes = [...new Set(recorded.shipmentIds)];
  if (
    recorded.unresolvedPackages?.length ||
    !shipmentCodes.length ||
    shipmentCodes.length > notices.length
  )
    return false;
  const held = await getDb(db)
    .select({
      shipmentCode: shipmentTable.shortcode,
      purchaseCode: purchaseTable.shortcode,
      anotherBuyer: otherMemberPurchaseSql(
        shipmentTable.purchaseId,
        source.email.ledgerPartyId,
      ),
    })
    .from(shipmentTable)
    .leftJoin(purchaseTable, eq(purchaseTable.id, shipmentTable.purchaseId))
    .where(inArray(shipmentTable.shortcode, shipmentCodes));
  const purchaseCodes = [
    ...new Set(
      held.flatMap((row) => (row.purchaseCode ? [row.purchaseCode] : [])),
    ),
  ];
  const parcelOnly = held.find(
    (row) => !row.purchaseCode || row.anotherBuyer,
  )?.shipmentCode;
  const delivered = notices.every(
    (notice) => notice.kind === "delivered" && notice.timeBasis !== "estimate",
  );
  const { resolveMail } = await loadMailTool();
  await resolveMail(
    db,
    {
      ...ref,
      disposition:
        !parcelOnly && purchaseCodes.length
          ? {
              kind: "linked",
              purchaseIds: purchaseCodes.map((code) =>
                parseShortcodeFor("purchase", code),
              ),
              event: delivered ? "delivered" : "shipped",
            }
          : {
              kind: "shipment",
              shipmentId: parseShortcodeFor(
                "shipment",
                parcelOnly ?? shipmentCodes[0]!,
              ),
            },
    },
    actor,
    undefined,
    undefined,
    { revision: MAIL_IMPORT_RULE_REVISION, discovery, mail },
  );
  return true;
}

const OBSERVED_KIND = {
  confirmation: "unknown",
  shipped: "vendor_shipped",
  delivered: "delivered",
} as const;

/**
 * Model-free exact linking of a lifecycle notice to the one Purchase its
 * evidence names: (a) a Shipment this Email already sourced, (b) a tracking
 * key equal to exactly one Shipment, (c) the sender-proven Vendor's order key
 * equal to exactly one live Purchase. Every rule that applies must name the
 * same Purchase, on the Email owner's own account; anything else is the
 * coordinator's, including any candidate on another account. Association
 * alone cannot establish that package evidence was extracted (#3013), so
 * (b)/(c) record the Email's one recognised package through the linked
 * disposition's shipment evidence; a shipping or delivery notice without
 * recognised tracking, with several packages or with any unrecognised
 * tracking reference goes to the coordinator. A confirmation links only to a
 * Purchase an import already sourced, so no lines are lost. A shipping or
 * delivery notice whose sender-proven Vendor prints one order number that no
 * live Purchase holds creates that order's empty Purchase and links to it in
 * one transaction (`bookUnconfirmedOrder`); the confirmation later itemizes it.
 */
/**
 * A lifecycle notice already linked by review to exactly one live Purchase
 * settles as that link without a coordinator, which would only repeat it.
 * Accepted import sources are excluded: their accepted bytes may differ from
 * the current evidence, which needs extraction and reconciliation. Package
 * references still need the coordinator's extraction.
 */
async function settleExistingLink(
  db: Database,
  input: {
    source: MailRunSource;
    ref: { mailboxId: string; messageId: string; checksum: string };
    subject: string | null;
    text: string;
    tracked: boolean;
    actor: ActorContext;
    mail?: RetainedMail;
  },
): Promise<{
  settled: boolean;
  associations?: Awaited<ReturnType<typeof readEmailPurchaseAssociations>>;
}> {
  if (input.tracked) return { settled: false };
  const event = mailLifecycleEvent(input.subject, input.text);
  if (!event) return { settled: false };
  const associations = await readEmailPurchaseAssociations(
    db,
    parseEntityId("email", input.source.email.id),
  );
  const live = associations.filter(
    (association) => !association.purchaseDeleted,
  );
  const [only] = live;
  if (!only || live.length > 1 || only.kind !== "linked")
    return { settled: false, associations };
  try {
    const { resolveMail } = await loadMailTool();
    await resolveMail(
      db,
      {
        ...input.ref,
        disposition: {
          kind: "linked",
          purchaseIds: [parseShortcodeFor("purchase", only.shortcode)],
          event,
        },
      },
      input.actor,
      undefined,
      undefined,
      { revision: MAIL_IMPORT_RULE_REVISION, mail: input.mail },
    );
  } catch (error) {
    // SILENT: a refusal the coordinator would also get hands it the Email instead.
    if (error instanceof AppError) return { settled: false, associations };
    throw error;
  }
  return { settled: true, associations };
}

function resolveExactLinkEvent(input: {
  subject: string | null;
  text: string;
  signals?: EmailStructuredSignals;
  memberSelected?: boolean;
}) {
  if (input.memberSelected) return null;
  const event =
    mailLifecycleEvent(input.subject, input.text) ??
    structuredLifecycleEvent(input);
  return event ?? null;
}

async function linkByExactEvidence(
  db: Database,
  input: {
    source: Pick<MailRunSource, "email" | "orderMailId" | "checksum">;
    ref: { mailboxId: string; messageId: string; checksum: string };
    subject: string | null;
    text: string;
    receivedAt: Date | null;
    links: readonly string[];
    keys: MailKeys;
    signals?: EmailStructuredSignals;
    senderVendorId: VendorId | null;
    candidates: readonly MailRuleCandidate[];
    actor: ActorContext;
    discovery?: true;
    memberSelected?: boolean;
    mail?: RetainedMail;
  },
) {
  const event = resolveExactLinkEvent(input);
  if (!event) return false;
  // The link records package evidence only for references Cubby recognised.
  // An unknown carrier or an unrecognised tracking reference needs the
  // coordinator's extraction.
  const tracking = input.keys.trackingKeys;
  if (
    tracking.length > 50 ||
    tracking.some((key) => key.carrier === null) ||
    hasUnrecognisedTracking({
      text: `${input.subject ?? ""}\n${input.text}`,
      links: input.links,
      keys: tracking,
    })
  )
    return false;
  const { email } = input.source;
  const ownPurchase = and(
    notDeleted(purchaseTable),
    eq(vendorAccount.vendorId, purchaseTable.vendorId),
    sql`(${purchaseTable.purchaserOverrideId} IS NULL OR ${purchaseTable.purchaserOverrideId} = ${email.ledgerPartyId})`,
    eq(vendorAccount.ledgerPartyId, email.ledgerPartyId),
    notDeleted(vendorAccount),
  );
  const shipmentPurchase = {
    shipmentId: shipmentTable.id,
    purchaseId: purchaseTable.shortcode,
    vendorId: purchaseTable.vendorId,
    own: sql<boolean>`${vendorAccount.id} IS NOT NULL`,
  };
  const numbers = input.keys.trackingKeys.map((key) => key.number);
  const day = input.receivedAt ? householdLocalDate(input.receivedAt) : null;
  const [sourced, tracked] = await Promise.all([
    getDb(db)
      .selectDistinct(shipmentPurchase)
      .from(shipmentObservation)
      .innerJoin(
        shipmentSourceCapture,
        eq(shipmentSourceCapture.id, shipmentObservation.sourceCaptureId),
      )
      .innerJoin(
        shipmentTable,
        eq(shipmentTable.id, shipmentObservation.shipmentId),
      )
      .leftJoin(purchaseTable, eq(purchaseTable.id, shipmentTable.purchaseId))
      .leftJoin(
        vendorAccount,
        and(eq(vendorAccount.id, purchaseTable.vendorAccountId), ownPurchase),
      )
      .where(
        and(
          eq(shipmentSourceCapture.emailId, email.id),
          eq(shipmentSourceCapture.checksum, input.ref.checksum),
          isNull(shipmentObservation.supersededById),
          notDeleted(shipmentTable),
        ),
      ),
    numbers.length
      ? getDb(db)
          .selectDistinct({
            ...shipmentPurchase,
            reference: sql<string>`ref.number`,
          })
          .from(
            sql`jsonb_array_elements_text(${JSON.stringify(numbers)}::jsonb) AS ref(number)`,
          )
          .innerJoin(
            sql`LATERAL ${shipmentIdentityCandidatesSql(
              sql`jsonb_build_array(jsonb_build_object('trackingNumber', ref.number))`,
              sql`${day}::date`,
              sql`${day}::date`,
            )} candidate`,
            sql`true`,
          )
          .innerJoin(shipmentTable, sql`${shipmentTable.id} = candidate.id`)
          .leftJoin(
            purchaseTable,
            eq(purchaseTable.id, shipmentTable.purchaseId),
          )
          .leftJoin(
            vendorAccount,
            and(
              eq(vendorAccount.id, purchaseTable.vendorAccountId),
              ownPurchase,
            ),
          )
      : Promise.resolve([]),
  ]);
  const proposals: {
    purchaseId: string | null;
    vendorId: VendorId | null;
    rule: "sourced" | "tracked" | "ordered";
  }[] = [];
  // A Shipment held by another member's or a deleted Purchase contradicts any
  // link; a Shipment no Purchase holds yet names nothing.
  if (
    [...sourced, ...tracked].some((row) => row.purchaseId !== null && !row.own)
  )
    return false;
  // (a) names one Purchase; (b) names one Shipment.
  const sourcedPurchases = [
    ...new Map(
      sourced.flatMap((row) =>
        row.purchaseId ? [[row.purchaseId, row] as const] : [],
      ),
    ).values(),
  ];
  if (sourcedPurchases.length > 1) return false;
  if (sourcedPurchases[0])
    proposals.push({ ...sourcedPurchases[0], rule: "sourced" });
  const trackedHeld = tracked.filter((row) => row.purchaseId !== null);
  // Count owners per printed reference; two boxes are not competing identities.
  if (new Set(tracked.map((row) => row.reference)).size !== tracked.length)
    return false;
  // Several packages are safe only if the seller's order identifies the
  // Purchase and each number already names a different unheld Shipment.
  if (
    numbers.length > 1 &&
    (trackedHeld.length ||
      tracked.length !== numbers.length ||
      new Set(tracked.map((row) => row.shipmentId)).size !== tracked.length ||
      input.candidates.length !== 1)
  )
    return false;
  if (trackedHeld[0]) proposals.push({ ...trackedHeld[0], rule: "tracked" });
  // (c) Every Purchase the order key names counts, on any account: another
  // member's equal order is a contradiction, never a filtered-out candidate.
  if (input.candidates.length) {
    const [only, ...others] = input.candidates;
    if (
      !only ||
      others.length ||
      !only.ownAccount ||
      only.vendorId !== input.senderVendorId ||
      (event === "confirmation" && !only.importedSource)
    )
      return false;
    proposals.push({
      purchaseId: only.purchaseId,
      vendorId: only.vendorId,
      rule: "ordered",
    });
  }
  const [orderKey] = input.keys.orderKeys;
  if (
    !input.discovery &&
    !proposals.length &&
    !input.candidates.length &&
    event !== "confirmation" &&
    input.senderVendorId &&
    orderKey &&
    numbers.length === 1 &&
    day
  )
    return linkNoticePurchase(db, {
      ...input,
      event,
      senderVendorId: input.senderVendorId,
      orderKey,
      day,
    });
  const purchaseIds = new Set(proposals.map((item) => item.purchaseId));
  const [purchaseCode] = purchaseIds;
  if (purchaseIds.size !== 1 || !purchaseCode) return false;
  // A sender proven to be another Vendor contradicts the Shipment's Purchase.
  if (
    input.senderVendorId &&
    proposals.some((item) => item.vendorId !== input.senderVendorId)
  )
    return false;
  const sourcedOnly = proposals.every((item) => item.rule === "sourced");
  if (!sourcedOnly && event !== "confirmation" && !numbers.length) return false;
  if (!sourcedOnly && numbers.length && !day) return false;
  const purchaseId = parseShortcodeFor("purchase", purchaseCode);
  const shipments =
    !sourcedOnly && numbers.length && day
      ? noticeShipments({ ...input, event, purchaseId, day })
      : undefined;
  try {
    const { resolveMail } = await loadMailTool();
    await resolveMail(
      db,
      {
        ...input.ref,
        disposition: {
          kind: "linked",
          purchaseIds: [purchaseId],
          event,
          ...(shipments ? { shipments } : {}),
        },
      },
      input.actor,
      undefined,
      undefined,
      {
        revision: MAIL_IMPORT_RULE_REVISION,
        discovery: input.discovery,
        mail: input.mail,
      },
    );
  } catch (error) {
    // SILENT: a refusal (a member's dismissal, a controlled Vendor, changed evidence) leaves the Email to the coordinator.
    if (error instanceof AppError) return false;
    throw error;
  }
  return true;
}

/**
 * The lifecycle event a notice's schema.org markup states when its subject
 * names none: every marked-up parcel delivered, or every one moving. A
 * reversal anywhere, or an Order carrying line items, states none.
 */
function structuredLifecycleEvent(input: {
  subject: string | null;
  text: string;
  signals?: EmailStructuredSignals;
}): "shipped" | "delivered" | null {
  const parcels =
    input.signals?.parcels.filter(
      (parcel) => parcel.source !== "carrier_email",
    ) ?? [];
  if (
    !parcels.length ||
    mailHasReversal(input.subject, input.text) ||
    input.signals?.orders.some(
      (order) => order.kind === "invoice" || (order.lineItemCount ?? 0) > 0,
    )
  )
    return null;
  if (parcels.every((parcel) => parcel.status === "delivered"))
    return "delivered";
  return parcels.every(
    (parcel) =>
      parcel.status &&
      [
        "label_created",
        "carrier_possession",
        "in_transit",
        "out_for_delivery",
      ].includes(parcel.status),
  )
    ? "shipped"
    : null;
}

/** The notice's recognised packages, recorded through its linked disposition. */
function noticeShipments(input: {
  purchaseId: ShortcodeFor<"purchase">;
  keys: MailKeys;
  signals?: EmailStructuredSignals;
  event: keyof typeof OBSERVED_KIND;
  subject: string | null;
  day: string;
}) {
  const single = input.keys.trackingKeys.length === 1;
  return [
    {
      purchaseId: input.purchaseId,
      shipments: input.keys.trackingKeys.map((key) => {
        // Markup for this exact number states its own status, day and ETA.
        const parcel = input.signals?.parcels.find(
          (candidate) =>
            candidate.trackingNumber &&
            trackingIdentityNumber(candidate.trackingNumber) ===
              trackingIdentityNumber(key.number),
        );
        const stated =
          parcel?.status &&
          parcel.status !== "unknown" &&
          parcel.eventDay &&
          parcel.eventDay <= input.day
            ? { kind: parcel.status, day: parcel.eventDay }
            : null;
        const expected =
          parcel?.status !== "delivered"
            ? datedDeliveryEstimate(
                parcel?.expectedArrivalFrom ?? null,
                parcel?.expectedArrivalUntil ?? null,
              )
            : null;
        const common = {
          location: null,
          carrierId: null,
          carrierName: key.carrier,
          trackingNumber: key.number,
        };
        return {
          shipmentId: null,
          sourceShipmentKey: null,
          distinctPackageEvidence: null,
          carrierId: null,
          carrierName: key.carrier,
          trackingNumber: key.number,
          extraTrackingNumbers: [],
          purpose: "unknown" as const,
          observations: [
            stated
              ? {
                  ...common,
                  sourceEventKey: null,
                  kind: stated.kind,
                  time: { kind: "date" as const, value: stated.day },
                  timeBasis: "stated_event" as const,
                  rawStatus: parcel?.rawStatus ?? input.subject ?? input.event,
                }
              : {
                  ...common,
                  sourceEventKey: null,
                  kind: single
                    ? OBSERVED_KIND[input.event]
                    : ("unknown" as const),
                  time: { kind: "date" as const, value: input.day },
                  timeBasis: "notification_received" as const,
                  rawStatus: input.subject ?? input.event,
                },
            ...(expected && expected.time.value >= input.day
              ? [
                  {
                    ...common,
                    ...expected,
                    rawStatus:
                      parcel?.rawStatus ?? input.subject ?? input.event,
                  },
                ]
              : []),
          ],
        };
      }),
    },
  ];
}

/**
 * A shipping or delivery notice that arrives before its order: create the
 * empty Purchase its order number names and link the notice and its package
 * to it in one transaction, so a refused link leaves no Purchase behind.
 */
async function linkNoticePurchase(
  db: Database,
  input: {
    source: Pick<MailRunSource, "email" | "orderMailId" | "checksum">;
    ref: { mailboxId: string; messageId: string; checksum: string };
    subject: string | null;
    keys: MailKeys;
    senderVendorId: VendorId;
    orderKey: string;
    day: string;
    event: Exclude<keyof typeof OBSERVED_KIND, "confirmation">;
    actor: ActorContext;
    mail?: RetainedMail;
  },
) {
  const { prepareMailLink, startNoticeOrder } = await loadMailTool();
  try {
    return Boolean(
      await startNoticeOrder(db, {
        ...input,
        ledgerPartyId: input.source.email.ledgerPartyId,
        vendorId: input.senderVendorId,
        link: await prepareMailLink(db, input.ref, input.actor, {
          rule: true,
          preloadedMail: input.mail,
        }),
        shipments: (purchaseId) => noticeShipments({ ...input, purchaseId }),
      }),
    );
  } catch (error) {
    // SILENT: a refused preparation leaves the Email to the coordinator.
    if (error instanceof AppError) return false;
    throw error;
  }
}

type DiscoveryMailInput = {
  runId: RunId;
  ledgerPartyId: LedgerPartyId;
  orderMailId: string;
  checksum: string;
};

/**
 * A fresh, related, unclaimed discovery Email of a running import-policy
 * mail_discovery Run, read whole with no attachment, and the Run's actor;
 * null for anything a discovery-time rule must leave to the coordinator.
 */
async function discoveryMail(db: Database, input: DiscoveryMailInput) {
  const [owner] = await getDb(db)
    .select({ actorUserId: runTable.actorUserId, input: runTable.input })
    .from(runTable)
    .where(
      and(
        eq(runTable.id, input.runId),
        eq(runTable.purpose, "mail_discovery"),
        eq(runTable.status, "running"),
        eq(runTable.ledgerPartyId, input.ledgerPartyId),
        isNull(runTable.retiredAt),
        notDeleted(runTable),
      ),
    )
    .limit(1);
  if (!owner?.actorUserId) return null;
  const mailbox = mailboxDiscoveryInput.parse(owner.input);
  if (mailbox.executionPolicy !== "import") return null;
  const [email] = await getDb(db)
    .select()
    .from(emailTable)
    .where(
      and(
        eq(emailTable.orderMailId, input.orderMailId),
        eq(emailTable.ledgerPartyId, input.ledgerPartyId),
        eq(emailTable.mailboxId, mailbox.mailboxId),
        eq(emailTable.checksum, input.checksum),
        eq(emailTable.status, "pending"),
        eq(emailTable.classification, "related"),
        isNull(emailTable.runId),
        notDeleted(emailTable),
      ),
    )
    .limit(1);
  if (!email) return null;
  const [mail] = await readRetainedMail(db, {
    ledgerPartyIds: [input.ledgerPartyId],
    orderMailIds: [input.orderMailId],
  });
  if (!mail || mail.rawChecksum !== input.checksum) return null;
  const content = mailReadContent(mail.content, {});
  if (
    content.truncated ||
    content.nextByteOffset !== null ||
    (await countRetainedMailAttachments(db, mail.id)) > 0
  )
    return null;
  return {
    email,
    mail,
    content,
    text: [content.preheader, content.bodyText].filter(Boolean).join("\n"),
    ref: {
      mailboxId: mail.mailboxId,
      messageId: mail.messageId,
      checksum: input.checksum,
    },
    actor: buildActorContext(owner.actorUserId, "system", {
      runId: input.runId,
    }),
  };
}

/** Settle a fresh discovery notice only through the existing exact link proof. */
export async function settleClassifiedMailLink(
  db: Database,
  input: DiscoveryMailInput & { literalOrderIds: readonly string[] },
): Promise<boolean> {
  const requested = [...new Set(input.literalOrderIds.map(normalizeOrderKey))];
  const [orderKey] = requested;
  if (!orderKey || requested.length !== 1) return false;
  const found = await discoveryMail(db, input);
  if (!found) return false;
  const { email, mail, content } = found;
  const cachedKeys = cachedEmailMailKeys(email, mail.rawChecksum);
  const [keys, proof] = await Promise.all([
    cachedKeys ? Promise.resolve(cachedKeys) : readEmailMailKeys(db, mail),
    senderProofVendor(db, mail.sender),
  ]);
  if (keys.orderKeys.length !== 1 || keys.orderKeys[0] !== orderKey)
    return false;
  if (!proof) return false;
  const candidates = await readKeyedOrderTargets(db, {
    ledgerPartyId: input.ledgerPartyId,
    vendorId: proof.vendor.id,
    orderKeys: keys.orderKeys,
  });
  if (candidates.length !== 1 || !candidates[0]?.importedSource) return false;
  return linkByExactEvidence(db, {
    source: { email, orderMailId: input.orderMailId, checksum: input.checksum },
    ref: found.ref,
    subject: mail.subject,
    text: found.text,
    receivedAt: mail.receivedAt,
    links: content.links.map((link) => link.href),
    keys,
    signals: keys.structuredSignals,
    senderVendorId: proof.vendor.id,
    candidates,
    actor: found.actor,
    discovery: true,
    mail,
  });
}

/**
 * The deterministic fast path for a fresh discovery Email no order id
 * settles: a carrier-direct notice of its packages, or a notice whose
 * tracking (printed or in its ParcelDelivery markup) names a Shipment an own
 * Purchase already holds. Either records the observation through evidence
 * intake and completes the Email without a Mail import Run. False leaves it
 * to the coordinator.
 */
export async function settleDiscoveredMailFastPath(
  db: Database,
  input: DiscoveryMailInput,
): Promise<boolean> {
  const found = await discoveryMail(db, input);
  if (!found) return false;
  const { email, mail, content, text, ref, actor } = found;
  const keys =
    cachedEmailMailKeys(email, mail.rawChecksum) ??
    (await readEmailMailKeys(db, mail));
  if (new Set(keys.orderKeys).size > 1) return false;
  const signals = keys.structuredSignals;
  // New line items belong to an import, never to a rule.
  if (
    signals.orders.some(
      (order) => order.kind === "invoice" || (order.lineItemCount ?? 0) > 0,
    )
  )
    return false;
  const links = content.links.map((link) => link.href);
  const notificationDay = mail.receivedAt
    ? householdLocalDate(mail.receivedAt)
    : null;
  const decision = decideMailByRule({
    subject: mail.subject,
    text,
    classification: "related",
    classificationStage:
      mailboxClassificationStage.safeParse(email.classificationStage).data ??
      null,
    memberSelected: false,
    senderVendorId: null,
    retainedAttachments: 0,
    candidates: [],
    orderKeys: keys.orderKeys,
    carrierNotices: carrierNotices({
      sender: mail.sender,
      subject: mail.subject,
      text,
      links,
      notificationDay,
    }),
  });
  try {
    if (decision.kind === "package_notice")
      return await settleCarrierNotices(
        db,
        { email },
        ref,
        decision.notices,
        actor,
        true,
        mail,
      );
    if (decision.kind !== "coordinator" || !signals.parcels.length)
      return false;
    const proof = await senderProofVendor(db, mail.sender);
    const candidates =
      proof && keys.orderKeys.length
        ? await readKeyedOrderTargets(db, {
            ledgerPartyId: input.ledgerPartyId,
            vendorId: proof.vendor.id,
            orderKeys: keys.orderKeys,
          })
        : [];
    return await linkByExactEvidence(db, {
      source: {
        email,
        orderMailId: input.orderMailId,
        checksum: input.checksum,
      },
      ref,
      subject: mail.subject,
      text,
      receivedAt: mail.receivedAt,
      links,
      keys,
      signals,
      senderVendorId: proof?.vendor.id ?? null,
      candidates,
      actor,
      discovery: true,
      mail,
    });
  } catch (error) {
    // SILENT: a refused rule write leaves the Email to the coordinator.
    if (error instanceof AppError) return false;
    throw error;
  }
}

type UnsettledRuleResult =
  | { known: null; attemptContext?: undefined; loadKnown?: undefined }
  | {
      knownBase: Omit<KnownForEmail, "products" | "linkablePurchaseIds">;
      attemptContext: string;
      loadKnown: () => Promise<KnownForEmail>;
      /** Its order number proves only a link to the Purchase that has it. */
      linkOnly: boolean;
      mail: RetainedMail;
      content: ReturnType<typeof mailReadContent>;
    };

/**
 * The Vendor of an Email from a website domain that several Vendors share: the
 * one whose order it prints, when the member's mail provider proved the sender.
 * The address may write for stores elsewhere too, so no other Purchase of any
 * Vendor may have that number. A delivery can cover two orders and print one,
 * so no link may name another. A subdomain can relay other people's mail, so
 * only the domain itself counts.
 */
async function orderSenderProof(
  db: Database,
  mail: RetainedMail,
  text: string,
  orderKeys: readonly string[],
) {
  const address = senderAddress(mail.sender);
  if (
    !address ||
    address.split("@")[1] !== senderDomain(address) ||
    senderDoubt(mail, text) ||
    linksNameAnotherOrder(retainedLinks(mail), orderKeys[0] ?? "")
  )
    return null;
  const [vendors, order] = await Promise.all([
    senderWebsiteVendors(db, address, { shared: true }),
    readSoleOwnOrder(db, { mail, orderKeys }),
  ]);
  const vendor = vendors.find(({ id }) => id === order?.vendorId);
  return vendor
    ? { vendor: { ...vendor, ownSite: false }, address, linkOnly: true }
    : null;
}

/**
 * The member's own order whose number an Email prints where the index reads
 * none. The provider must have proved the sender, the Email may name no other
 * order, and no other Purchase of any store or member may have the number.
 */
async function unindexedOrder(db: Database, mail: RetainedMail, text: string) {
  if (senderDoubt(mail, text)) return null;
  const numbers = printedNumbers(`${mail.subject ?? ""}\n${text}`);
  const [found, ...others] = await readKeyedOrderTargets(db, {
    ledgerPartyId: mail.ledgerPartyId,
    orderKeys: numbers,
  });
  if (!found || others.length) return null;
  const orderKey = normalizeOrderKey(found.orderId);
  return !linksNameAnotherOrder(retainedLinks(mail), orderKey) &&
    !numbers.some((number) => isOtherOrder(number, orderKey))
    ? await readSoleOwnOrder(db, { mail, orderKeys: [orderKey] })
    : null;
}

/**
 * The order that only the Email's links name. The link that Pi made to it keeps
 * this limit (`held`) when the number later fits another order. A link that a
 * member or an import made has none, and neither has a printed number's order.
 */
async function linkOnlyOrder(
  db: Database,
  mail: RetainedMail,
  text: string,
  emailId: EmailId,
  known: { vendorId: VendorId | undefined; printed: string[] },
) {
  const number = soleLinkedOrder(
    [
      ...retainedLinks(mail).map(({ href }) => href),
      ...(text.match(/https?:\/\/[^\s<>"()]+/giu) ?? []),
    ],
    senderDomain(senderAddress(mail.sender) ?? "") ?? "",
  );
  if (!number) return null;
  const links = (await readEmailPurchaseEvidence(db, [emailId], null)).filter(
    ({ kind, eventId }) =>
      kind === "accepted" || (kind === "linked" && eventId),
  );
  const proven = new Set<string>(known.printed);
  for (const link of links)
    if (link.proposedBy !== "agent") proven.add(link.purchaseShortcode);
  const held = links.find((link) => !proven.has(link.purchaseShortcode));
  if (held) return { purchaseId: held.purchaseShortcode, held };
  const offer = await unindexedOrder(db, mail, `${text}\n${number}`);
  return offer &&
    offer.vendorId === known.vendorId &&
    !proven.has(offer.purchaseId)
    ? { purchaseId: offer.purchaseId, held }
    : null;
}

/**
 * `settled` when a rule settled the Email; otherwise it goes to the
 * coordinator with what the rule's evidence established (null when the
 * retained copy is gone or changed).
 */
async function settleByRule(
  db: Database,
  source: MailRunSource,
  actor: ActorContext,
  memberSelected: boolean,
): Promise<"settled" | UnsettledRuleResult> {
  const [mail] = await readRetainedMail(db, {
    ledgerPartyIds: [source.email.ledgerPartyId],
    orderMailIds: [source.orderMailId],
  });
  if (!mail || mail.rawChecksum !== source.checksum) return { known: null };
  const content = mailReadContent(mail.content, {});
  const text = [content.preheader, content.bodyText].filter(Boolean).join("\n");
  const emailEntityId = parseEntityId("email", source.email.id);
  const cachedKeys = cachedEmailMailKeys(source.email, mail.rawChecksum);
  const keysPromise = cachedKeys
    ? Promise.resolve(cachedKeys)
    : readEmailMailKeys(db, mail);
  const printedPromise = keysPromise
    .then(({ orderKeys }) =>
      orderKeys.length || content.truncated
        ? null
        : unindexedOrder(db, mail, text),
    )
    .then((order) => order && normalizeOrderKey(order.orderId));
  const orderKeysPromise = Promise.all([keysPromise, printedPromise]).then(
    ([{ orderKeys }, printed]) => (printed ? [printed] : orderKeys),
  );
  const proofPromise = mailProofVendor(db, mail).then(
    async (proof) =>
      proof ?? orderSenderProof(db, mail, text, await orderKeysPromise),
  );
  // Order numbers repeat across Vendors; only the sender-proven Vendor's count.
  const candidatesPromise = Promise.all([proofPromise, orderKeysPromise]).then(
    ([proof, orderKeys]) =>
      proof && orderKeys.length
        ? readKeyedOrderTargets(db, {
            ledgerPartyId: mail.ledgerPartyId,
            vendorId: proof.vendor.id,
            orderKeys,
          })
        : [],
  );
  const existingOrdersPromise = proofPromise.then((proof) =>
    proof
      ? readOrderReviewCandidates(
          db,
          {
            ledgerPartyId: mail.ledgerPartyId,
            vendorId: proof.vendor.id,
            mailboxId: mail.mailboxId,
            messageId: mail.messageId,
            threadId: mail.threadId,
            receivedAt: mail.receivedAt,
          },
          { limit: ORDER_REVIEW_CANDIDATES_MAX },
        )
      : [],
  );
  const newestPromise = loadMailTool()
    .then(({ readEmailImportOutcomesPage }) =>
      readEmailImportOutcomesPage(db, emailEntityId, {
        limit: 1,
        offset: 0,
      }),
    )
    .then((page) => page.items[0]);
  const questionPromise = Promise.all([
    newestPromise,
    proofPromise,
    keysPromise,
  ]).then(async ([newest, proof, keys]) => {
    if (
      newest?.checksum !== mail.rawChecksum ||
      newest.judgment.kind !== "unresolved" ||
      newest.judgment.question !== "purchase_link" ||
      !(await pendingPurchaseLinkQuestion(db, emailEntityId, mail.rawChecksum))
    )
      return null;
    return proof &&
      (await answeredPurchaseLink(db, mail, proof.vendor.id, keys.orderKeys))
      ? "answered"
      : "pending";
  });
  const attachmentsPromise =
    content.truncated || content.nextByteOffset !== null
      ? Promise.resolve(0)
      : countRetainedMailAttachments(db, mail.id);
  const [
    proof,
    keys,
    printedOrderId,
    candidates,
    existingOrders,
    newest,
    question,
    retainedAttachments,
  ] = await Promise.all([
    proofPromise,
    keysPromise,
    printedPromise,
    candidatesPromise,
    existingOrdersPromise,
    newestPromise,
    questionPromise,
    attachmentsPromise,
  ]);
  const linkOnly =
    keys.orderKeys.length || content.truncated
      ? null
      : await linkOnlyOrder(db, mail, text, emailEntityId, {
          vendorId: proof?.vendor.id,
          printed: candidates.map((candidate) => candidate.purchaseId),
        });
  // Keep shared order references visible. Only expand the Email owner's
  // own targets into downstream product and shipment evidence.
  const ownTargets = candidates
    .filter(
      (candidate) =>
        candidate.ownAccount && candidate.vendorId === proof?.vendor.id,
    )
    .slice(0, KNOWN_PURCHASES_MAX);
  const purchaseIds = ownTargets.map((candidate) => candidate.purchaseId);
  const known: Omit<KnownForEmail, "products" | "linkablePurchaseIds"> = {
    senderVendor: proof
      ? {
          id: proof.vendor.shortcode,
          name: proof.vendor.name,
          ...(proof.vendor.ownSite && { ownSite: true as const }),
        }
      : null,
    orderIds: keys.orderKeys,
    ...(printedOrderId && { printedOrderId }),
    purchases: [
      ...candidates.slice(0, KNOWN_PURCHASES_MAX).map((candidate) => ({
        basis: "order_id" as const,
        id: candidate.purchaseId,
        orderId: candidate.orderId,
        vendorId: candidate.vendorShortcode,
        date: candidate.date,
        imported: candidate.importedSource,
        ownAccount: candidate.ownAccount,
      })),
      ...existingOrders.filter(
        (candidate) =>
          !candidates.some((keyed) => keyed.purchaseId === candidate.id),
      ),
    ],
    ...(question === "pending"
      ? { pendingQuestion: "purchase_link" as const }
      : {}),
    waitingOn:
      newest?.checksum === mail.rawChecksum &&
      newest.judgment.kind === "unresolved"
        ? newest.judgment.waitingOn
        : null,
  };
  const attemptContext = JSON.stringify([
    ...candidates
      .map(
        (candidate) =>
          [candidate.purchaseId, candidate.acceptedSourceFingerprint] as const,
      )
      .sort(
        (a, b) =>
          String(a[0]).localeCompare(String(b[0])) ||
          String(a[1]).localeCompare(String(b[1])),
      ),
    ...existingOrders.map((candidate) => [candidate.basis, candidate.id]),
  ]);
  let cachedAssociations:
    | Awaited<ReturnType<typeof readEmailPurchaseAssociations>>
    | undefined;
  const knownForCoordinator = async (): Promise<KnownForEmail> => {
    const [context, products, associations] = await Promise.all([
      // Sibling notices, ShopOrders and Shipments a lifecycle link starts from.
      readMailClaimContext(db, {
        mailboxId: mail.mailboxId,
        emailId: source.email.id,
        ledgerPartyId: mail.ledgerPartyId,
        threadId: mail.threadId,
        sender: mail.sender,
        receivedAt: mail.receivedAt,
        orderKeys: keys.orderKeys,
        trackingNumbers: keys.trackingKeys.map((key) => key.number),
        vendorId: proof?.vendor.id ?? null,
        purchaseIds,
      }),
      readMailProductCandidates(db, {
        ledgerPartyId: mail.ledgerPartyId,
        vendorId: proof?.vendor.id ?? null,
        purchaseIds,
        links: content.links,
      }),
      cachedAssociations !== undefined
        ? Promise.resolve(cachedAssociations)
        : readEmailPurchaseAssociations(db, emailEntityId),
    ]);
    const evidence = { ...known, ...context, products };
    // A Shipment proves an offer, but may be here only by the link Pi made.
    const { held, purchaseId } = linkOnly ?? { purchaseId: "" };
    if (held || (purchaseId && !mailLinkTargets([], evidence).has(purchaseId)))
      evidence.linkedOrder = {
        purchaseId,
        note: "Only a link's address has this order's number. Link the Email to it only if the Email itself is about this order, such as its return or refund, and not for a buy again or suggestion link. Use event refunded or other and no shipments.",
      };
    const linkable = associations
      .filter((row) => !row.purchaseDeleted)
      .map((row): string => row.shortcode)
      .concat(purchaseId || []);
    return {
      ...evidence,
      linkablePurchaseIds: [...mailLinkTargets(linkable, evidence)].sort(),
    };
  };
  const deferToCoordinator = (): UnsettledRuleResult => ({
    knownBase: known,
    attemptContext,
    loadKnown: knownForCoordinator,
    linkOnly: question === "answered" || Boolean(proof && "linkOnly" in proof),
    mail,
    content,
  });
  // A later page or omitted evidence may reverse an apparent lifecycle notice.
  // The coordinator can page the read; a deterministic link cannot assume it.
  // An Email printing more than one recognised order is the coordinator's
  // too: a rule settling the one order Cubby holds would complete the Email
  // and drop the others.
  if (
    content.truncated ||
    content.nextByteOffset !== null ||
    new Set(keys.orderKeys).size > 1
  )
    return deferToCoordinator();
  const ref = {
    mailboxId: mail.mailboxId,
    messageId: mail.messageId,
    checksum: mail.rawChecksum,
  };
  const decision = decideMailByRule({
    subject: mail.subject,
    text,
    classification:
      mailboxClassification.safeParse(source.email.classification).data ?? null,
    classificationStage:
      mailboxClassificationStage.safeParse(source.email.classificationStage)
        .data ?? null,
    memberSelected,
    senderVendorId: proof?.vendor.id ?? null,
    retainedAttachments,
    candidates,
    orderKeys: keys.orderKeys,
    carrierNotices: carrierNotices({
      sender: mail.sender,
      subject: mail.subject,
      text,
      links: content.links.map((link) => link.href),
      notificationDay: mail.receivedAt
        ? householdLocalDate(mail.receivedAt)
        : null,
    }),
  });
  if (decision.kind === "coordinator") {
    if (!memberSelected && retainedAttachments === 0 && !linkOnly) {
      const existing = await settleExistingLink(db, {
        source,
        ref,
        subject: mail.subject,
        text,
        tracked: keys.trackingKeys.length > 0,
        actor,
        mail,
      });
      if (existing.associations !== undefined)
        cachedAssociations = existing.associations;
      if (existing.settled) return "settled";
    }
    // Before spending a coordinator, an exact and unambiguous link settles a
    // lifecycle notice of a Purchase Cubby already holds. What an Email's own
    // text proves is for the coordinator alone.
    const exact = proof && !("byText" in proof) ? proof : null;
    if (
      !memberSelected &&
      retainedAttachments === 0 &&
      source.email.classification === "related" &&
      (await linkByExactEvidence(db, {
        source,
        ref,
        subject: mail.subject,
        text,
        receivedAt: mail.receivedAt,
        links: content.links.map((link) => link.href),
        keys,
        signals: keys.structuredSignals,
        senderVendorId: exact?.vendor.id ?? null,
        candidates: exact ? candidates : [],
        actor,
        memberSelected,
        mail,
      }))
    )
      return "settled";
    return deferToCoordinator();
  }
  try {
    if (decision.kind === "package_notice")
      return (await settleCarrierNotices(
        db,
        source,
        ref,
        decision.notices,
        actor,
        undefined,
        mail,
      ))
        ? "settled"
        : deferToCoordinator();
    const { resolveMail } = await loadMailTool();
    await resolveMail(
      db,
      {
        ...ref,
        disposition: { kind: "unrelated", reason: decision.reason },
      },
      actor,
      undefined,
      undefined,
      { revision: MAIL_IMPORT_RULE_REVISION, mail },
    );
  } catch (error) {
    // SILENT: a refusal `purchase_import.mail_resolve` would give the coordinator (a member's dismissal, another Purchase's link, changed evidence) hands it the Email instead.
    if (error instanceof AppError) return deferToCoordinator();
    throw error;
  }
  return "settled";
}

/** The claimed Email's read, or the refusal the coordinator would get reading it. */
async function claimedRead(
  db: Database,
  ref: { mailboxId: string; messageId: string },
  actor: ActorContext,
  preloaded?: {
    mail: RetainedMail;
    content?: ReturnType<typeof mailReadContent>;
  },
) {
  try {
    const { readMail } = await loadMailTool();
    // As `imports_read` serializes it: tool results are JSON, and a read's
    // unset optional fields are absent rather than `undefined`.
    const read = mailReadOut.parse(
      JSON.parse(mailReadAgentText(await readMail(db, ref, actor, preloaded))),
    );
    return { read, readError: null };
  } catch (error) {
    // SILENT: the claim still names the Email; the coordinator resolves it from the read's refusal.
    if (error instanceof AppError)
      return { read: null, readError: error.message };
    throw error;
  }
}

// Pi resets its context at each Email handoff. Carry only complete small
// reads from the same frozen roster. A lead stays a lead, never a claim.
async function withSiblingEvidence(
  db: Database,
  actor: ActorContext,
  known: KnownForEmail | null,
  roster: readonly MailRunSource[],
) {
  // An indexed order already gives Pi a direct lookup. Avoid prefetching
  // other notices on that path.
  if (!known?.siblings?.length || known.orderIds.length || roster.length < 2)
    return known;
  let remaining = 2;
  const targets = known.siblings.map((lead) => {
    const ref = lead.mailRead;
    const source =
      ref && remaining
        ? roster.find(
            ({ email, owned, unchanged }) =>
              owned &&
              unchanged &&
              email.mailboxId === ref.mailboxId &&
              email.messageId === ref.messageId &&
              email.shortcode === lead.id,
          )
        : undefined;
    if (source && ref) {
      remaining--;
      return { lead, source, ref };
    }
    return { lead, source: undefined, ref: undefined };
  });
  const reads = await Promise.all(
    targets.map(({ source, ref }) =>
      source && ref ? claimedRead(db, ref, actor) : Promise.resolve(null),
    ),
  );
  const siblings = targets.map(({ lead, source }, index) => {
    const read = reads[index]?.read;
    if (
      source &&
      read?.checksum === source.checksum &&
      read.id === lead.id &&
      completeMailClaim.safeParse({ read }).success
    ) {
      const evidence = {
        sender: read.sender,
        checksum: read.checksum,
        content: read.content,
      };
      if (new TextEncoder().encode(JSON.stringify(evidence)).length <= 4096) {
        return { ...lead, evidence };
      }
    }
    return lead;
  });
  return { ...known, siblings };
}

export async function claimMailImportWork(db: Database, runId: string) {
  const id = runEntityId.parse(runId);
  const [[current], roster] = await Promise.all([
    getDb(db)
      .select({
        shortcode: runTable.shortcode,
        status: runTable.status,
        trigger: runTable.trigger,
        vendorId: runTable.vendorId,
        actorUserId: runTable.actorUserId,
      })
      .from(runTable)
      .where(eq(runTable.id, id))
      .limit(1),
    readMailRunSources(getDb(db), id),
  ]);
  if (!current) throw new Error("Mail import Run was not found");
  if (current.status !== "running") return { kind: "none" as const };
  const actor = buildActorContext(current.actorUserId, "system", {
    runId: id,
  });
  const pending = roster.filter(researchingMailSource);
  for (const [index, source] of pending.entries()) {
    const ruled = await settleByRule(
      db,
      source,
      actor,
      current.trigger === "foreground",
    );
    if (ruled === "settled") continue;
    const { email } = source;
    const ref = { mailboxId: email.mailboxId, messageId: email.messageId };
    const knownBase = "knownBase" in ruled ? ruled.knownBase : null;
    const evidenceVersion = await sha256Hex(
      JSON.stringify({
        checksum: email.checksum,
        senderVendorId: knownBase?.senderVendor?.id ?? null,
        orderIds: knownBase?.orderIds ?? [],
        acceptedSources: ruled.attemptContext,
      }),
    );
    const [known, recovery, original] = await Promise.all([
      ruled.loadKnown ? ruled.loadKnown() : Promise.resolve(null),
      readMailAttemptRecovery(db, {
        ledgerPartyId: email.ledgerPartyId,
        orderMailId: source.orderMailId,
        runId: id,
        source: { ...ref, checksum: email.checksum, evidenceVersion },
      }),
      claimedRead(
        db,
        ref,
        actor,
        "mail" in ruled
          ? { mail: ruled.mail, content: ruled.content }
          : undefined,
      ),
    ]);
    return {
      kind: "email" as const,
      evidenceVersion,
      ...("linkOnly" in ruled &&
        ruled.linkOnly && {
          orderImportHold:
            "This Email's order number identifies one existing Purchase, which allows a link and no import. Use purchase_import.mail_resolve to link it to the Purchase in known.linkablePurchaseIds.",
        }),
      // Delegated preparation cannot provide a seller other than the
      // proven sender. Without a Run default there is no legal fallback.
      ...(known?.senderVendor === null &&
        !current.vendorId &&
        !known.pendingQuestion && {
          orderImportHold:
            "No Vendor is authorized for order import from this Email. A printed seller or public research cannot prove a sender relationship. Use purchase_import.mail_resolve for supported links or other dispositions. For an unlinked itemized order, use unresolved with identity_ambiguity and name the missing Vendor proof. For a merchant payment receipt without order details or a reviewed posting, use unresolved with missing_evidence and a payment wait when the charge amount, currency and date are known.",
        }),
      ...(recovery ? { recovery } : {}),
      runId: current.shortcode,
      remaining: pending.length - index,
      email: {
        ...ref,
        provider: email.provider,
        checksum: email.checksum,
        sender: email.sender,
        subject: email.subject,
        receivedAt: email.receivedAt?.toISOString() ?? null,
      },
      ...original,
      known: original.read
        ? await withSiblingEvidence(db, actor, known, roster)
        : known,
    };
  }
  return { kind: "none" as const };
}
