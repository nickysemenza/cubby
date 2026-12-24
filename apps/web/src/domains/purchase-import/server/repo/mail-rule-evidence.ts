import {
  emailStructuredSignals,
  type EmailOrderKeys,
  type EmailStructuredSignals,
  type EmailTrackingKeys,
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
import { and, asc, eq, gt, inArray, isNotNull, or, sql } from "drizzle-orm";
import { z } from "zod";

import {
  RETAINED_MAIL_PROVIDERS,
  readRetainedMail,
  retainedMailJoin,
  type RetainedMail,
} from "~/domains/mail/server/repo/retained-mail";
import { amazonAsin } from "~/domains/product/server/repo/amazon-asin";
import {
  externalIdKey,
  findProductsByExternalIds,
  type ProductHit,
} from "~/domains/product/server/repo/find-by-external-ids";
import { lookupProductIdentifierSources } from "~/domains/product/server/repo/product-identifier-source";
import { normalizeOrderKey } from "~/domains/purchase-money/server/repo/order-identity";
import { lineIdentifierRequests } from "~/domains/purchase-money/server/repo/writer-decisions";
import {
  carrierFromHost,
  carrierFromNumber,
  carrierFromNumberInContext,
  normalizeTrackingNumber,
  prefixedTrackingInText,
  TRACKING_TOKEN,
  TRACKING_PARAMS,
  trackingIdentityNumber,
  USPS_NUMBER,
} from "~/domains/shipment/server/repo/carrier-recognition";
import { TRACKING_LINK_LIFETIME_MS } from "~/domains/shipment/server/repo/tracking-portals";
import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { productBrandNameSql } from "~/server/db/computed/product-brand-sql";
import { getDb, withTransactionOn } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  email as emailTable,
  emailTrackingRef,
  expense,
  product,
  orderMail,
  orderMailAttachment,
  purchase,
  vendorAccount,
} from "~/server/db/schema";
import { htmlWasm } from "~/server/wasm-html";

import { isMailIdentifier } from "../policy/mail-order-proof";
import { mailReadContent } from "./gmail/read-content";
import {
  extractStructuredSignals,
  selectTrackingLinks,
} from "./gmail/structured-signals";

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
  const linkCarriers = links.flatMap((href) => carrierFromHost(href) ?? []);
  for (const { number, carrier } of prefixedTrackingInText(
    `${text}\n${linkCarriers.join(" ")}`,
  ))
    add(number, carrier);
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
    let url: URL;
    try {
      url = new URL(href);
    } catch {
      // SILENT: an unparseable link carries no tracking parameter.
      continue;
    }
    const host = carrierFromHost(href);
    for (const [name, value] of url.searchParams)
      if (TRACKING_PARAMS.has(name.toLowerCase()))
        for (const part of value.split(/[,\s]+/u)) {
          const number = normalizeTrackingNumber(part);
          if (TRACKING_TOKEN.test(number) && /\d/u.test(number))
            add(number, host ?? carrierFromNumber(number));
        }
    // A carrier's own tracker names its parcel in the path or an `id`-style
    // parameter; only a number that family's format proves counts.
    if (host)
      for (const part of [
        ...url.pathname.split("/"),
        ...url.searchParams.values(),
      ]) {
        let decoded = part;
        try {
          decoded = decodeURIComponent(part);
        } catch {
          // SILENT: a malformed escape is read as printed.
        }
        const number = normalizeTrackingNumber(decoded);
        if (
          TRACKING_TOKEN.test(number) &&
          /\d/u.test(number) &&
          carrierFromNumberInContext(number, host) === host
        )
          add(number, host);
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
  const { cues } = htmlWasm.purchase_cues(body);
  const orderKeys = [
    ...new Set(
      cues
        .filter((cue) => isMailIdentifier(cue.trim()))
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

type KeyedMail = Pick<
  RetainedMail,
  "id" | "subject" | "content" | "rawChecksum"
> &
  Partial<Pick<RetainedMail, "sender" | "receivedAt">>;

/**
 * The keys and structured signals of one retained original, from the compact
 * text its read shows. Structured markup is read from the full HTML, and
 * tracking links from every compacted link, not only the read's bounded page.
 */
export function retainedMailEvidence(
  mail: Omit<KeyedMail, "id" | "rawChecksum">,
): MailKeys & { structuredSignals: EmailStructuredSignals } {
  const content = mailReadContent(mail.content, {});
  const text = [content.preheader, content.bodyText].filter(Boolean).join("\n");
  const compact = mail.content.bodyHtml
    ? htmlWasm.compact_email_html(mail.content.bodyHtml)
    : null;
  const links = compact?.links ?? content.links;
  // The read page drops long links, images and trailing text for display.
  // Only accept Narvar's parcel image format, never fetch remote images.
  const keys = extractMailKeys({
    subject: mail.subject,
    text,
    links: links.map((link) => link.href),
  });
  const found = new Map(keys.trackingKeys.map((key) => [key.number, key]));
  for (const body of new Set([compact?.text, mail.content.bodyText])) {
    if (!body || body === content.bodyText) continue;
    for (const key of trackingKeys(body, [])) {
      if (!found.has(key.number)) found.set(key.number, key);
    }
  }
  const images: NonNullable<EmailStructuredSignals["resolvedTracking"]> = [];
  for (const { src } of compact?.images ?? []) {
    if (
      !/^https:\/\/prod\.narvar\.com\/[^/]+\/trackingimg\/[a-z0-9_-]+\?/iu.test(
        src,
      )
    )
      continue;
    const url = new URL(src);
    const order = url.searchParams.get("order_number");
    if (
      !order ||
      url.searchParams.getAll("order_number").length !== 1 ||
      !keys.orderKeys.includes(normalizeOrderKey(order))
    )
      continue;
    for (const raw of url.searchParams
      .getAll("tracking_numbers")
      .flatMap((value) => value.split(","))) {
      const number = trackingIdentityNumber(normalizeTrackingNumber(raw));
      const carrier = carrierFromNumberInContext(number, url.pathname);
      if (carrier && !found.has(number))
        images.push({ order: normalizeOrderKey(order), number, carrier });
    }
  }
  return {
    orderKeys: keys.orderKeys.filter(
      (key) => !found.has(normalizeTrackingNumber(key)),
    ),
    trackingKeys: [...found.values()],
    structuredSignals: {
      trackingIndexVersion: 2,
      ...(images.length && images.length <= 50
        ? { resolvedTracking: images }
        : {}),
      ...extractStructuredSignals({
        sender: mail.sender ?? mail.content.headers?.from ?? null,
        subject: mail.subject,
        html: mail.content.bodyHtml,
        text,
        links,
        receivedDay: mail.receivedAt
          ? householdLocalDate(mail.receivedAt)
          : null,
      }),
    },
  };
}

/** Every link of the original, not only its read's bounded page. */
export const retainedLinks = (mail: Pick<RetainedMail, "content">) =>
  mail.content.bodyHtml
    ? htmlWasm.compact_email_html(mail.content.bodyHtml).links
    : mailReadContent(mail.content, {}).links;

/**
 * The original's tracking links with their hrefs intact, for the resolver
 * alone: the Email itself retains only redacted candidates.
 */
export const retainedTrackingLinks = (
  mail: Pick<RetainedMail, "content">,
): { href: string; text: string; wrapped: boolean }[] =>
  selectTrackingLinks(retainedLinks(mail));

/**
 * The Email's keys and structured signals for this retained checksum. Missing or stale keys
 * (Emails retained before keys existed, or changed since) are computed and
 * stored here, so existing Emails backfill as they are claimed or rechecked.
 */
export async function readEmailMailKeys(
  db: Database,
  mail: KeyedMail,
  options?: { persist?: boolean },
) {
  const evidence = (await readMailEvidenceForMails(db, [mail], options)).get(
    mail.id,
  );
  if (!evidence) throw new Error("Mail evidence was not read");
  return evidence;
}

const MAIL_KEYS_REFRESH_PAGE = 50;

/**
 * Refresh stale originals and previously unindexed related mail. Revisit older
 * shipment notices once per tracking index revision, even at the same checksum.
 * Only related mail is eligible for external tracking link registration.
 */
export async function refreshStaleMailKeysPage(
  db: Database,
  afterId: string | null,
  register?: (
    db: Database,
    input: { ledgerPartyId: string; orderMailId: string },
  ) => Promise<void>,
): Promise<{ refreshed: number; nextAfterId: string | null }> {
  const rows = await getDb(db)
    .select({
      id: orderMail.id,
      ledgerPartyId: orderMail.ledgerPartyId,
      classification: emailTable.classification,
    })
    .from(emailTable)
    .innerJoin(orderMail, retainedMailJoin)
    .where(
      and(
        notDeleted(emailTable),
        inArray(emailTable.provider, [...RETAINED_MAIL_PROVIDERS]),
        or(
          isNotNull(emailTable.orderKeys),
          eq(emailTable.classification, "related"),
        ),
        or(
          sql`${emailTable.mailKeysChecksum} IS DISTINCT FROM ${emailTable.checksum}`,
          and(
            eq(emailTable.classification, "related"),
            or(
              sql`${emailTable.structuredSignals}->>'trackingIndexVersion' IS NULL`,
              and(
                gt(
                  emailTable.receivedAt,
                  new Date(Date.now() - TRACKING_LINK_LIFETIME_MS),
                ),
                sql`${emailTable.structuredSignals}->'trackingLinks'->0 IS NOT NULL`,
                sql`${emailTable.structuredSignals}->>'trackingLinksChecked' IS DISTINCT FROM 'true'`,
              ),
            ),
          ),
        ),
        isNotNull(orderMail.contentObjectKey),
        eq(orderMail.rawChecksum, emailTable.checksum),
        afterId ? gt(orderMail.id, afterId) : undefined,
      ),
    )
    .orderBy(asc(orderMail.id))
    .limit(MAIL_KEYS_REFRESH_PAGE);
  if (!rows.length) return { refreshed: 0, nextAfterId: null };
  const mails = await readRetainedMail(db, {
    ledgerPartyIds: [...new Set(rows.map((row) => row.ledgerPartyId))],
    orderMailIds: rows.map((row) => row.id),
  });
  const indexed = await readMailEvidenceForMails(db, mails);
  if (register)
    for (const mail of mails) {
      if (
        rows.some(
          (row) => row.id === mail.id && row.classification === "related",
        ) &&
        indexed.get(mail.id)?.structuredSignals.trackingLinks.length
      )
        await register(db, {
          ledgerPartyId: mail.ledgerPartyId,
          orderMailId: mail.id,
        });
    }
  return {
    refreshed: mails.length,
    nextAfterId:
      rows.length === MAIL_KEYS_REFRESH_PAGE ? rows.at(-1)!.id : null,
  };
}

/** Read just the order and tracking keys for a page of originals. */
export async function readEmailMailKeysForMails(
  db: Database,
  mails: readonly KeyedMail[],
): Promise<Map<string, MailKeys>> {
  return new Map(
    [...(await readMailEvidenceForMails(db, mails))].map(([id, evidence]) => [
      id,
      { orderKeys: evidence.orderKeys, trackingKeys: evidence.trackingKeys },
    ]),
  );
}

async function readMailEvidenceForMails(
  db: Database,
  mails: readonly KeyedMail[],
  options?: { persist?: boolean },
): Promise<
  Map<string, MailKeys & { structuredSignals: EmailStructuredSignals }>
> {
  const persist = options?.persist ?? true;
  const keys = new Map<
    string,
    MailKeys & { structuredSignals: EmailStructuredSignals }
  >();
  if (!mails.length) return keys;
  const stored = new Map(
    (
      await getDb(db)
        .select({
          orderMailId: emailTable.orderMailId,
          orderKeys: emailTable.orderKeys,
          trackingKeys: emailTable.trackingKeys,
          structuredSignals: emailTable.structuredSignals,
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
    const signals = emailStructuredSignals.safeParse(row?.structuredSignals);
    if (
      row?.orderKeys &&
      row.trackingKeys &&
      signals.success &&
      signals.data.trackingIndexVersion === 2 &&
      row.checksum === mail.rawChecksum
    ) {
      keys.set(mail.id, {
        orderKeys: row.orderKeys,
        trackingKeys: row.trackingKeys,
        structuredSignals: signals.data,
      });
      continue;
    }
    const computed = retainedMailEvidence(mail);
    if (
      row?.checksum === mail.rawChecksum &&
      signals.success &&
      signals.data.resolvedTracking?.length
    ) {
      const merged = [
        ...signals.data.resolvedTracking,
        ...(computed.structuredSignals.resolvedTracking ?? []),
      ];
      computed.structuredSignals.resolvedTracking = merged.slice(0, 50);
    }
    if (!persist) {
      keys.set(mail.id, computed);
      continue;
    }
    await withTransactionOn(db, async (tx) => {
      const updatedRows = await tx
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
        )
        .returning({ id: emailTable.id });
      if (updatedRows.length === 0) return;
      const updatedIds = updatedRows.map((row) => row.id);
      await tx
        .delete(emailTrackingRef)
        .where(inArray(emailTrackingRef.emailId, updatedIds));
      const refsByNumber = new Map<string, string | null>();
      for (const entry of computed.trackingKeys) {
        const normalizedNumber = entry.number
          .replace(/[^A-Za-z0-9]/g, "")
          .toUpperCase();
        if (normalizedNumber.length < 8) continue;
        const trimmedCarrier = entry.carrier?.trim() ?? "";
        const carrier = trimmedCarrier.length > 0 ? trimmedCarrier : null;
        const existing = refsByNumber.get(normalizedNumber);
        if (existing === undefined) {
          refsByNumber.set(normalizedNumber, carrier);
        } else if (
          carrier !== null &&
          (existing === null || carrier < existing)
        ) {
          refsByNumber.set(normalizedNumber, carrier);
        }
      }
      if (refsByNumber.size > 0) {
        await tx
          .insert(emailTrackingRef)
          .values(
            updatedIds.flatMap((emailId) =>
              [...refsByNumber.entries()].map(
                ([normalizedNumber, carrier]) => ({
                  emailId,
                  normalizedNumber,
                  carrier,
                }),
              ),
            ),
          )
          .onConflictDoNothing({
            target: [
              emailTrackingRef.emailId,
              emailTrackingRef.normalizedNumber,
            ],
          });
      }
    });
    keys.set(mail.id, computed);
  }
  return keys;
}

/** A live Purchase whose order id equals an identifier an Email prints. */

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
