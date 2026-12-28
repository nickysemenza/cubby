/**
 * Pi's next admitted Email (`claim_next_import_work`), with its compact read.
 * Each Email stays the current item until `purchase_import.mail_resolve` or a mail-sourced
 * commit settles its target. Leading Emails a Mail import rule decides
 * (`service/mail-import-rule.ts`: confident unrelated Emails, and exact carrier
 * notices whose package it records first) are settled first, through
 * `purchase_import.mail_resolve`'s own writer, so the coordinator never spends a
 * turn on them. Every merchant Email reaches the coordinator with what `known`
 * established; no rule here reads its lifecycle or links it.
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
  type LedgerPartyId,
  type RunId,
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
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { z } from "zod";

import { readEmailPurchaseAssociations } from "~/domains/email/server/repo/email-purchase-associations";
import {
  answeredPurchaseLink,
  pendingPurchaseLinkQuestion,
} from "~/domains/email/server/repo/email-purchase-decision";
import {
  readRetainedMail,
  type RetainedMail,
} from "~/domains/mail/server/repo/retained-mail";
import {
  isOtherOrder,
  linksNameAnotherOrder,
  mailLinkTargets,
  printedNumbers,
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
import {
  loadReceiptRepairHandoff,
  type ReceiptRepairHandoff,
} from "~/domains/purchase-import/server/repo/receipt-repair-handoff";
import {
  householdShopRepair,
  householdShopVendorProof,
  readNewReceiptSeller,
} from "~/domains/purchase-import/server/repo/receipt-repair-seller";
import { otherMemberPurchaseSql } from "~/domains/purchase-money/server/repo/fulfillment-owner-sql";
import {
  heldOrderKeys,
  normalizeOrderKey,
} from "~/domains/purchase-money/server/repo/order-identity";
import {
  readKeyedOrderTargets,
  readSoleOwnOrder,
  ORDER_REVIEW_CANDIDATES_MAX,
  readOrderReviewCandidates,
  type OrderReviewCandidate,
} from "~/domains/purchase-money/server/repo/order-purchase-review";
import {
  mailProofVendor,
  senderWebsiteVendors,
} from "~/domains/purchase-money/server/repo/sender-vendors";
import { senderDoubt } from "~/domains/retailer-capture/server/policy/mail-authentication";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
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
} from "~/server/db/schema";
import { AppError } from "~/server/errors/app-error";

import { mailReadContent } from "../repo/gmail/read-content";
import { redactShopifyOrderLinks } from "../repo/gmail/shopify-order-links";
import {
  countRetainedMailAttachments,
  needsAmazonOrderKeyRefresh,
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
    | "sender"
    | "subject"
    | "orderKeys"
    | "trackingKeys"
    | "structuredSignals"
    | "mailKeysChecksum"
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
  if (
    needsAmazonOrderKeyRefresh({
      sender: email.sender,
      subject: email.subject,
      orderKeys: email.orderKeys,
      structuredSignals: signals.data,
    })
  )
    return null;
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

/**
 * The deterministic path for a fresh discovery Email from a carrier's own feed:
 * records its packages through evidence intake and completes the Email without
 * a Mail import Run. False leaves it, and every merchant Email, to the
 * coordinator.
 */
export async function settleDiscoveredCarrierNotice(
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
  // New line items belong to an import, never to a rule.
  if (
    keys.structuredSignals.orders.some(
      (order) => order.kind === "invoice" || (order.lineItemCount ?? 0) > 0,
    )
  )
    return false;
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
      links: content.links.map((link) => link.href),
      notificationDay: mail.receivedAt
        ? householdLocalDate(mail.receivedAt)
        : null,
    }),
  });
  if (decision.kind !== "package_notice") return false;
  try {
    return await settleCarrierNotices(
      db,
      { email },
      ref,
      decision.notices,
      actor,
      true,
      mail,
    );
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
 * The number of the member's own order that an Email prints where the index
 * reads none. The provider must have proved the sender, the Email may name no
 * other order, and no other Purchase of any store or member may have the number.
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
    !numbers.some((number) => isOtherOrder(number, orderKey)) &&
    (await readSoleOwnOrder(db, { mail, orderKeys: [orderKey] }))
    ? orderKey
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
  repair: ReceiptRepairHandoff | null,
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
  const printedKeysPromise = cachedKeys
    ? Promise.resolve(cachedKeys)
    : readEmailMailKeys(db, mail);
  // A repair concerns only the order its investigation proved.
  const keysPromise = repair
    ? printedKeysPromise.then((keys) => ({
        ...keys,
        orderKeys: repair.orderKey ? [repair.orderKey] : keys.orderKeys,
      }))
    : printedKeysPromise;
  const printedPromise = keysPromise.then(({ orderKeys }) =>
    orderKeys.length || content.truncated
      ? null
      : unindexedOrder(db, mail, text),
  );
  const orderKeysPromise = Promise.all([keysPromise, printedPromise]).then(
    ([{ orderKeys }, printed]) => (printed ? [printed] : orderKeys),
  );
  const proofPromise = (
    repair && householdShopRepair(repair)
      ? householdShopVendorProof(db, repair, mail)
      : mailProofVendor(db, mail)
  ).then(
    async (proof) =>
      proof ??
      (repair
        ? null
        : orderSenderProof(db, mail, text, await orderKeysPromise)),
  );
  const heldKeysPromise = Promise.all([proofPromise, orderKeysPromise]).then(
    ([proof, orderKeys]) =>
      proof ? heldOrderKeys(db, proof.vendor.id, orderKeys) : orderKeys,
  );
  // Order numbers repeat across Vendors; only the sender-proven Vendor's (and
  // its known sibling's exact printed order id for the same member) count.
  const candidatesPromise = Promise.all([proofPromise, heldKeysPromise]).then(
    ([proof, orderKeys]) =>
      proof && orderKeys.length
        ? readKeyedOrderTargets(db, {
            ledgerPartyId: repair?.purchaserPartyId ?? mail.ledgerPartyId,
            vendorId: proof.vendor.id,
            orderKeys,
            includeSiblings: true,
            receivedAt: mail.receivedAt,
          })
        : [],
  );
  const existingOrdersPromise = proofPromise.then((proof) =>
    proof && !repair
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
    printedKeysPromise,
  ]).then(async ([newest, proof, printed]) => {
    if (
      newest?.checksum !== mail.rawChecksum ||
      newest.judgment.kind !== "unresolved" ||
      newest.judgment.question !== "purchase_link" ||
      !(await pendingPurchaseLinkQuestion(db, emailEntityId, mail.rawChecksum))
    )
      return null;
    return proof &&
      (await answeredPurchaseLink(db, mail, proof.vendor.id, printed.orderKeys))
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
    heldKeys,
    printedOrderId,
    candidates,
    existingOrders,
    newest,
    question,
    retainedAttachments,
  ] = await Promise.all([
    proofPromise,
    keysPromise,
    heldKeysPromise,
    printedPromise,
    candidatesPromise,
    existingOrdersPromise,
    newestPromise,
    questionPromise,
    attachmentsPromise,
  ]);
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
    orderIds: printedOrderId ? [] : heldKeys,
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
  const knownForCoordinator = async (): Promise<KnownForEmail> => {
    const [context, products, associations] = await Promise.all([
      // Sibling notices, ShopOrders and Shipments a lifecycle link starts from.
      repair
        ? Promise.resolve(null)
        : readMailClaimContext(db, {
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
        ledgerPartyId: repair?.purchaserPartyId ?? mail.ledgerPartyId,
        vendorId: proof?.vendor.id ?? null,
        purchaseIds,
        links: content.links,
      }),
      readEmailPurchaseAssociations(db, emailEntityId),
    ]);
    const evidence = { ...known, ...context, products };
    const linked = associations
      .filter((row) => !row.purchaseDeleted)
      .map((row) => row.shortcode);
    return {
      ...evidence,
      linkablePurchaseIds: [...mailLinkTargets(linked, evidence)].sort(),
    };
  };
  const deferToCoordinator = (): UnsettledRuleResult => ({
    knownBase: known,
    attemptContext,
    loadKnown: knownForCoordinator,
    linkOnly: question === "answered" || Boolean(proof && "linkOnly" in proof),
    mail,
    content: repair
      ? {
          ...content,
          snippet: redactShopifyOrderLinks(content.snippet),
          preheader: redactShopifyOrderLinks(content.preheader),
          bodyText: redactShopifyOrderLinks(content.bodyText),
          structuredData: content.structuredData.map(
            (data) => redactShopifyOrderLinks(data) ?? data,
          ),
          links: content.links.map(({ href, text }) => ({
            href: redactShopifyOrderLinks(href) ?? href,
            text: redactShopifyOrderLinks(text) ?? text,
          })),
        }
      : content,
  });
  if (repair) return deferToCoordinator();
  // A later page or omitted evidence may change what a notice says. The
  // coordinator can page the read; a rule cannot assume it.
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
  if (decision.kind === "coordinator") return deferToCoordinator();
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
  const [current] = await getDb(db)
    .select({
      shortcode: runTable.shortcode,
      status: runTable.status,
      trigger: runTable.trigger,
      vendorId: runTable.vendorId,
      actorUserId: runTable.actorUserId,
    })
    .from(runTable)
    .where(eq(runTable.id, id))
    .limit(1);
  if (!current) throw new Error("Mail import Run was not found");
  if (current.status !== "running") return { kind: "none" as const };
  const actor = buildActorContext(current.actorUserId, "system", {
    runId: id,
  });
  const repair = await loadReceiptRepairHandoff(db, id, false);
  const roster = await readMailRunSources(getDb(db), id);
  const pending = roster.filter(researchingMailSource);
  for (const [index, source] of pending.entries()) {
    const ruled = await settleByRule(
      db,
      source,
      actor,
      current.trigger === "foreground",
      repair,
    );
    if (ruled === "settled") continue;
    const { email } = source;
    const ref = { mailboxId: email.mailboxId, messageId: email.messageId };
    const knownBase = "knownBase" in ruled ? ruled.knownBase : null;
    const receiptSeller =
      repair && !knownBase?.senderVendor && !current.vendorId && "mail" in ruled
        ? await readNewReceiptSeller(db, repair, ruled.mail)
        : null;
    const evidenceVersion = await sha256Hex(
      JSON.stringify({
        checksum: email.checksum,
        senderVendorId: knownBase?.senderVendor?.id ?? null,
        orderIds: knownBase?.orderIds ?? [],
        acceptedSources: ruled.attemptContext,
        ...(receiptSeller && { receiptSeller }),
      }),
    );
    const [known, recovery, original] = await Promise.all([
      ruled.loadKnown ? ruled.loadKnown() : Promise.resolve(null),
      readMailAttemptRecovery(db, {
        ledgerPartyId: email.ledgerPartyId,
        runId: id,
        receiptRepair: Boolean(repair),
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
      ...(repair && {
        receiptRepair: [
          "Prepare and commit one complete priced order. Use null for an order number the original does not print. Omit shipments and new Products. Report the specific gap in the investigation if the original is incomplete or the writer refuses.",
          receiptSeller
            ? `Shop and this receipt verify ${receiptSeller.name}. Omit vendor, vendorId, SKU and productUrl. Cubby will create the Vendor during booking.`
            : "Use the sender-proven vendorId and omit vendor.",
        ].join(" "),
      }),
      evidenceVersion,
      ...("linkOnly" in ruled &&
        ruled.linkOnly && {
          orderImportHold:
            "This Email's order number identifies one existing Purchase, which allows a link and no import. Use purchase_import.mail_resolve to link it to the Purchase in known.linkablePurchaseIds.",
        }),
      // Delegated preparation cannot provide a seller other than the
      // proven sender. Without a Run default there is no legal fallback.
      ...(known?.senderVendor === null &&
        !receiptSeller &&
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
