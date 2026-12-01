import type {
  EmailOrderKeys,
  EmailTrackingKeys,
} from "@cubby/schemas/email-fields";
import {
  parseShortcodeFor,
  type LedgerPartyId,
  type ShortcodeFor,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  SHIPMENT_TRACKING_GRAMMAR,
  USPS_ROUTING_PREFIX_PATTERN,
} from "@cubby/schemas/shipment-fields";
import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { productBrandNameSql } from "~/server/db/computed/product-brand-sql";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  email as emailTable,
  expense,
  product,
  orderMailAttachment,
  purchase,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import type { RetainedMail } from "~/server/domains/mail/repo/retained-mail";
import { amazonAsin } from "~/server/domains/product/repo/amazon-asin";
import {
  externalIdKey,
  findProductsByExternalIds,
  type ProductHit,
} from "~/server/domains/product/repo/find-by-external-ids";
import { lookupProductIdentifierSources } from "~/server/domains/product/repo/product-identifier-source";
import { acceptedOrdersBoundTo } from "~/server/domains/purchase-import/repo/accepted-order-read";
import {
  carrierFromHost,
  carrierFromNumber,
  normalizeTrackingNumber,
  TRACKING_TOKEN,
  TRACKING_PARAMS,
  trackingIdentityNumber,
  USPS_NUMBER,
} from "~/server/domains/shipment/repo/carrier-recognition";
import { wasm } from "~/server/wasm";

import { mailReadContent } from "./gmail/read-content";
import { normalizeOrderKey, vendorOrderIdsSql } from "./order-identity";
import { lineIdentifierRequests } from "./writer-decisions";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_/-]{2,39}$/u;

/** An Email's exact-linking keys: order numbers and carrier tracking, kept apart. */
export type MailKeys = {
  orderKeys: EmailOrderKeys;
  trackingKeys: EmailTrackingKeys;
};
type Carrier = EmailTrackingKeys[number]["carrier"];

const ONTRAC_IN_TEXT = new RegExp(
  "\\b" + SHIPMENT_TRACKING_GRAMMAR.ontrac + "\\b",
  "gu",
);
const FEDEX_LENGTHS = new Set<number>(SHIPMENT_TRACKING_GRAMMAR.fedex.lengths);
const UPS_IN_TEXT = new RegExp(
  "\\b" + SHIPMENT_TRACKING_GRAMMAR.ups + "\\b",
  "giu",
);
const USPS_INTERNATIONAL_IN_TEXT = new RegExp(
  "\\b" + SHIPMENT_TRACKING_GRAMMAR.usps.international + "\\b",
  "gu",
);
// Contiguous digits, or the space-grouped form carriers print (9400 1000 ...).
const DIGITS_IN_TEXT =
  /(?<![\dA-Za-z])(?:\d{4}(?: \d{4}){2,8}(?: \d{1,4})?|\d{12,38})(?![\dA-Za-z])/gu;
const FEDEX_CONTEXT = /fedex|track|shipment|package/iu;
/** Carrier references found in message text and structured tracking links. */
function trackingKeys(text: string, links: readonly string[]) {
  const found = new Map<string, Carrier>();
  const add = (raw: string, carrier: Carrier) => {
    const number = trackingIdentityNumber(raw);
    if (!found.get(number)) found.set(number, carrier);
  };
  for (const match of text.matchAll(UPS_IN_TEXT)) add(match[0], "UPS");
  for (const match of text.matchAll(USPS_INTERNATIONAL_IN_TEXT))
    add(match[0], "USPS");
  for (const match of text.matchAll(ONTRAC_IN_TEXT)) add(match[0], "OnTrac");
  const fedexEmail =
    /fedex/iu.test(text) ||
    links.some((href) => carrierFromHost(href) === "FedEx");
  for (const match of text.matchAll(DIGITS_IN_TEXT)) {
    const number = normalizeTrackingNumber(match[0]);
    if (USPS_NUMBER.test(number)) add(number, "USPS");
    else if (
      fedexEmail &&
      FEDEX_LENGTHS.has(number.length) &&
      FEDEX_CONTEXT.test(text.slice(Math.max(0, match.index - 60), match.index))
    )
      add(number, "FedEx");
  }
  for (const href of links) {
    let params: URLSearchParams;
    try {
      params = new URL(href).searchParams;
    } catch {
      // SILENT: an unparseable link carries no tracking parameter.
      continue;
    }
    for (const [name, value] of params)
      if (TRACKING_PARAMS.has(name.toLowerCase()))
        for (const part of value.split(/[,\s]+/u)) {
          const number = normalizeTrackingNumber(part);
          if (TRACKING_TOKEN.test(number) && /\d/u.test(number))
            add(number, carrierFromHost(href) ?? carrierFromNumber(number));
        }
  }
  return [...found].map(([number, carrier]) => ({ carrier, number }));
}

const PACKAGE_LABEL = /\b(?:track(?:ing)?|package|parcel|shipment)s?\b/giu;
/** How far past a label (across line breaks) a reference may follow it. */
const PACKAGE_LABEL_WINDOW = 80;
const MIN_REFERENCE = 6;
/** The routing-prefix match from the shared carrier grammar. */
const USPS_ROUTING_PREFIX = USPS_ROUTING_PREFIX_PATTERN;

/** A run right after one of these words is an order reference, not a package. */
const ORDER_WORD = /^(?:order|invoice|receipt|confirmation)$/iu;

/**
 * The references following each package label, up to the next label or
 * `PACKAGE_LABEL_WINDOW` characters, across line breaks and never cutting a
 * token in half. A token is letters and digits with hyphens removed
 * (`AB-1234567` reads `AB1234567`); consecutive tokens holding a digit join
 * (`9400 1000 …`), and a run of 6 or more characters with a digit is a
 * reference. A word without a digit ends a run.
 */
function labelledReferences(text: string) {
  const labels = [...text.matchAll(PACKAGE_LABEL)];
  return labels.map((match, index) => {
    const start = match.index + match[0].length;
    let end = Math.min(
      labels[index + 1]?.index ?? text.length,
      start + PACKAGE_LABEL_WINDOW,
    );
    while (end < text.length && /[A-Za-z0-9-]/u.test(text[end]!)) end += 1;
    const references: string[] = [];
    let run: string[] = [];
    let runAfter = "";
    let previousWord = "";
    const flush = () => {
      // Only the first number after an order word is the order reference; a
      // package reference that follows it in the same run still counts.
      const tokens = ORDER_WORD.test(runAfter) ? run.slice(1) : run;
      const reference = tokens.join("").toUpperCase();
      if (reference.length >= MIN_REFERENCE && /\d/u.test(reference))
        references.push(reference);
      run = [];
    };
    // Digit-bearing tokens join across any separator, so fragmented references
    // (`9400 1000 …`, `AB\t1234\t5678`) still reach the minimum length.
    for (const raw of text.slice(start, end).split(/[^A-Za-z0-9-]+/u)) {
      const token = raw.replaceAll("-", "");
      if (!token) continue;
      if (/\d/u.test(token)) {
        if (!run.length) {
          runAfter = previousWord;
          previousWord = "";
        }
        run.push(token);
      } else {
        flush();
        previousWord = token;
      }
    }
    flush();
    return references;
  });
}

/** Tracking-shaped query values in tracking links, separators removed. */
function linkedReferences(links: readonly string[]) {
  const references: string[] = [];
  for (const href of links) {
    if (!/track/iu.test(href)) continue;
    let params: URLSearchParams;
    try {
      params = new URL(href).searchParams;
    } catch {
      // SILENT: an unparseable link carries no reference.
      continue;
    }
    for (const [, value] of params)
      for (const part of value.split(/[,\s]+/u)) {
        const reference = part.replaceAll("-", "").toUpperCase();
        if (TRACKING_TOKEN.test(reference) && /\d/u.test(reference))
          references.push(reference);
      }
  }
  return references;
}

/**
 * Whether the Email may name a package a rule cannot record, deliberately
 * erring toward the coordinator: more labels followed by a reference than
 * recognised tracking keys, or any labelled or linked reference that is not
 * covered by a recognised key (a remainder of 6 or more characters other than a
 * USPS routing prefix). Order keys are not subtracted: `purchase_cues` also
 * reads tracking-introduced identifiers as order keys.
 */
export function hasUnrecognisedTracking(input: {
  text: string;
  links: readonly string[];
  keys: EmailTrackingKeys;
}) {
  const labelled = labelledReferences(input.text);
  if (
    labelled.filter((references) => references.length).length >
    input.keys.length
  )
    return true;
  const known = input.keys
    .map((key) => key.number)
    .sort((a, b) => b.length - a.length);
  return [...labelled.flat(), ...linkedReferences(input.links)].some(
    (reference) => {
      let remainder = reference;
      for (const value of known) remainder = remainder.replaceAll(value, "");
      return (
        remainder.length >= MIN_REFERENCE &&
        !USPS_ROUTING_PREFIX.test(remainder)
      );
    },
  );
}

/**
 * The one extractor every caller shares. Order keys are the identifiers
 * `purchase_cues` reads (order, invoice, receipt, confirmation and similar
 * cues) minus anything recognised as carrier tracking.
 */
export function extractMailKeys(input: {
  subject: string | null;
  text: string;
  links: readonly string[];
}): MailKeys {
  const body = `${input.subject ?? ""}\n${input.text}`;
  const tracking = trackingKeys(body, input.links);
  const numbers = new Set(tracking.map((key) => key.number));
  const { cues } = wasm.purchase_cues(body);
  const orderKeys = [
    ...new Set(
      cues
        .filter((cue) => IDENTIFIER.test(cue.trim()) && /\d/u.test(cue))
        .map(normalizeOrderKey)
        .filter(
          (key) =>
            key.length > 0 &&
            !numbers.has(normalizeTrackingNumber(key)) &&
            carrierFromNumber(normalizeTrackingNumber(key)) === null,
        ),
    ),
  ];
  return { orderKeys, trackingKeys: tracking };
}

/** The keys of one retained original, from the compact text its read shows. */
function retainedMailKeys(
  mail: Pick<RetainedMail, "subject" | "content">,
): MailKeys {
  const content = mailReadContent(mail.content, {});
  return extractMailKeys({
    subject: mail.subject,
    text: [content.preheader, content.bodyText].filter(Boolean).join("\n"),
    links: content.links.map((link) => link.href),
  });
}

/**
 * The Email's stored keys for this retained checksum. Missing or stale keys
 * (Emails retained before keys existed, or changed since) are computed and
 * stored here, so existing Emails backfill as they are claimed or rechecked.
 */
export async function readEmailMailKeys(
  db: Database,
  mail: Pick<RetainedMail, "id" | "subject" | "content" | "rawChecksum">,
): Promise<MailKeys> {
  const keys = (await readEmailMailKeysForMails(db, [mail])).get(mail.id);
  if (!keys) throw new Error("Mail keys were not read");
  return keys;
}

/** `readEmailMailKeys` for a page of originals in one stored-key read. */
export async function readEmailMailKeysForMails(
  db: Database,
  mails: readonly Pick<
    RetainedMail,
    "id" | "subject" | "content" | "rawChecksum"
  >[],
): Promise<Map<string, MailKeys>> {
  const keys = new Map<string, MailKeys>();
  if (!mails.length) return keys;
  const stored = new Map(
    (
      await getDb(db)
        .select({
          orderMailId: emailTable.orderMailId,
          orderKeys: emailTable.orderKeys,
          trackingKeys: emailTable.trackingKeys,
          checksum: emailTable.mailKeysChecksum,
        })
        .from(emailTable)
        .where(
          inArray(
            emailTable.orderMailId,
            mails.map((mail) => mail.id),
          ),
        )
    ).map((row) => [row.orderMailId, row]),
  );
  for (const mail of mails) {
    const row = stored.get(mail.id);
    if (
      row?.orderKeys &&
      row.trackingKeys &&
      row.checksum === mail.rawChecksum
    ) {
      keys.set(mail.id, {
        orderKeys: row.orderKeys,
        trackingKeys: row.trackingKeys,
      });
      continue;
    }
    const computed = retainedMailKeys(mail);
    await getDb(db)
      .update(emailTable)
      .set({
        ...computed,
        mailKeysChecksum: mail.rawChecksum,
        // Derived keys are not an Email change: evidence recovery compares
        // `updatedAt` with the holder's unresolved outcome.
        updatedAt: sql`${emailTable.updatedAt}`,
      })
      .where(
        and(
          eq(emailTable.orderMailId, mail.id),
          eq(emailTable.checksum, mail.rawChecksum),
        ),
      );
    keys.set(mail.id, computed);
  }
  return keys;
}

/** A live Purchase whose order id equals an identifier an Email prints. */
export type MailRuleCandidate = {
  purchaseId: ShortcodeFor<"purchase">;
  vendorId: VendorId;
  /**
   * Its VendorAccount is the Email owner's at the same Vendor, so recipient
   * attribution cannot change what a link writes.
   */
  ownAccount: boolean;
  /** An import already accepted a source for it, so a confirmation adds no lines. */
  importedSource: boolean;
  acceptedSourceFingerprint?: string;
};

/** A candidate as the claim also shows it to the coordinator. */
type MailOrderPurchase = MailRuleCandidate & {
  vendorShortcode: ShortcodeFor<"vendor">;
  orderId: string;
  date: string | null;
};

/**
 * Every live Purchase at this Vendor whose normalized order id equals one of
 * the Email's normalized order keys. Another Vendor's equal number is never a
 * candidate.
 */
export async function readMailRuleCandidates(
  db: Database,
  input: {
    ledgerPartyId: LedgerPartyId;
    vendorId: VendorId;
    orderKeys: readonly string[];
  },
): Promise<MailOrderPurchase[]> {
  const orderKeys = [...new Set(input.orderKeys.map(normalizeOrderKey))];
  if (!orderKeys.length) return [];
  const rows = await getDb(db)
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      vendorId: purchase.vendorId,
      vendorShortcode: vendor.shortcode,
      orderId: purchase.orderId,
      date: purchase.date,
      accountPartyId: vendorAccount.ledgerPartyId,
      accountVendorId: vendorAccount.vendorId,
    })
    .from(purchase)
    .innerJoin(vendor, eq(vendor.id, purchase.vendorId))
    .leftJoin(
      vendorAccount,
      and(
        eq(vendorAccount.id, purchase.vendorAccountId),
        notDeleted(vendorAccount),
      ),
    )
    .where(
      and(
        eq(purchase.vendorId, input.vendorId),
        vendorOrderIdsSql(purchase.orderId, orderKeys),
        notDeleted(purchase),
      ),
    );
  const boundOrders = acceptedOrdersBoundTo((id) =>
    inArray(
      id,
      rows.map((row) => row.id),
    ),
  );
  const accepted = rows.length
    ? await getDb(db)
        .select({
          purchaseId: boundOrders.purchaseId,
          checksum: boundOrders.checksum,
          sourceClaimId: boundOrders.sourceClaimId,
          orderKey: boundOrders.orderKey,
        })
        .from(boundOrders)
    : [];
  const imported = new Set(accepted.map((row) => row.purchaseId));
  return rows.flatMap(
    ({ id, shortcode, vendorId, vendorShortcode, orderId, date, ...account }) =>
      vendorId && orderId
        ? [
            {
              purchaseId: parseShortcodeFor("purchase", shortcode),
              vendorId,
              vendorShortcode: parseShortcodeFor("vendor", vendorShortcode),
              orderId,
              date,
              ownAccount:
                account.accountPartyId === input.ledgerPartyId &&
                account.accountVendorId === vendorId,
              importedSource: imported.has(id),
              acceptedSourceFingerprint: JSON.stringify(
                accepted
                  .filter((row) => row.purchaseId === id)
                  .map((row) => [row.sourceClaimId, row.orderKey, row.checksum])
                  .sort((a, b) =>
                    JSON.stringify(a).localeCompare(JSON.stringify(b)),
                  ),
              ),
            },
          ]
        : [],
  );
}

/** Attachments whose retained bytes would need a purpose decision before a link. */
export async function countRetainedMailAttachments(
  db: Database,
  orderMailId: string,
) {
  const rows = await getDb(db)
    .select({ id: orderMailAttachment.id })
    .from(orderMailAttachment)
    .where(
      and(
        eq(orderMailAttachment.orderMailId, orderMailId),
        or(
          isNotNull(orderMailAttachment.imageId),
          isNotNull(orderMailAttachment.pendingObjectKey),
        ),
      ),
    );
  return rows.length;
}

export type MailProductEvidence = {
  candidates: Array<
    Pick<ProductHit, "name" | "brandName" | "model"> & {
      productId: ShortcodeFor<"product">;
      basis:
        | { kind: "recorded_order"; purchaseId: ShortcodeFor<"purchase"> }
        | { kind: "printed_identifier"; url: string };
    }
  >;
  omitted: boolean;
};

/** Bounded identity hints, never authority to reuse a Product or its variant. */
export async function readMailProductCandidates(
  db: Database,
  input: {
    ledgerPartyId: LedgerPartyId;
    vendorId: VendorId | null;
    purchaseIds: readonly ShortcodeFor<"purchase">[];
    links: readonly { href: string; text: string }[];
  },
): Promise<MailProductEvidence> {
  const candidates: MailProductEvidence["candidates"] = [];
  const recorded = input.purchaseIds.length
    ? await getDb(db)
        .selectDistinct({
          productId: product.shortcode,
          name: product.name,
          brandName: productBrandNameSql(product.brandId),
          model: product.model,
          purchaseId: purchase.shortcode,
        })
        .from(expense)
        .innerJoin(product, eq(product.id, expense.productId))
        .innerJoin(purchase, eq(purchase.id, expense.purchaseId))
        .innerJoin(
          vendorAccount,
          eq(vendorAccount.id, purchase.vendorAccountId),
        )
        .where(
          and(
            inArray(purchase.shortcode, input.purchaseIds.slice(0, 5)),
            eq(vendorAccount.ledgerPartyId, input.ledgerPartyId),
            eq(vendorAccount.vendorId, purchase.vendorId),
            notDeleted(expense),
            notDeleted(product),
            notDeleted(purchase),
            notDeleted(vendorAccount),
          ),
        )
        .orderBy(product.shortcode, purchase.shortcode)
        .limit(21)
    : [];
  for (const row of recorded)
    candidates.push({
      productId: parseShortcodeFor("product", row.productId),
      name: row.name,
      brandName: row.brandName,
      model: row.model,
      basis: {
        kind: "recorded_order",
        purchaseId: parseShortcodeFor("purchase", row.purchaseId),
      },
    });
  const links = input.links.filter(
    (link) =>
      z.url().safeParse(link.href).success && amazonAsin(link.href) !== null,
  );
  if (input.vendorId && links.length) {
    const [issuer] = await lookupProductIdentifierSources(db, [
      { vendorId: input.vendorId },
    ]);
    const identifierSource = issuer?.source;
    if (identifierSource) {
      const bounded = links.slice(0, 20);
      const requests = bounded.map((link) =>
        lineIdentifierRequests(identifierSource, {
          title: link.text,
          productUrl: link.href,
        }),
      );
      const hits = await findProductsByExternalIds(db, requests.flat());
      for (const [index, pairs] of requests.entries()) {
        const url = bounded[index]?.href;
        if (!url) continue;
        for (const pair of pairs)
          for (const hit of hits.get(externalIdKey(pair)) ?? [])
            candidates.push({
              productId: parseShortcodeFor("product", hit.shortcode),
              name: hit.name,
              brandName: hit.brandName,
              model: hit.model,
              basis: { kind: "printed_identifier", url },
            });
      }
    }
  }
  const unique = [
    ...new Map(
      candidates.map((candidate) => [candidate.productId, candidate]),
    ).values(),
  ];
  return {
    candidates: unique.slice(0, 20),
    omitted: recorded.length === 21 || links.length > 20 || unique.length > 20,
  };
}
