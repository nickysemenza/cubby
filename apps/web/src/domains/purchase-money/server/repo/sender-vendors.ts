import { emailLinkEvidenceKind } from "@cubby/schemas/email-fields";
import type {
  EntityId,
  LedgerPartyId,
  PurchaseId,
  VendorId,
} from "@cubby/schemas/identifiers";
import type { SenderAttribution } from "@cubby/schemas/mail-coverage";
import { and, eq, or, sql } from "drizzle-orm";

import {
  readRetainedMail,
  type RetainedMail,
} from "~/domains/mail/server/repo/retained-mail";
import { readCompleteMail } from "~/domains/purchase-import/server/repo/gmail/read-content";
import {
  normalizeOrderKey,
  ORDER_ID_REUSE_DAYS,
} from "~/domains/purchase-money/server/policy/order-identity";
import {
  areSiblingRetailerVendors,
  hasExplicitAmazonMailEvidence,
  hasFreshMailSellerEvidence,
  isLessSpecificSiblingVendor,
  isMoreSpecificSiblingVendor,
  siblingDomainFromMailEvidence,
} from "~/domains/purchase-money/server/policy/sibling-retailers";
import {
  acceptedSenderEvidence,
  readSenderAttributionContext,
  readSenderAttributions,
  type SenderAttributionDetails,
} from "~/domains/purchase-money/server/repo/sender-attribution-read";
import { resolveMoreSpecificSiblingVendor } from "~/domains/purchase-money/server/repo/sibling-vendors";
import { senderDoubt } from "~/domains/retailer-capture/server/policy/mail-authentication";
import { householdLocalDate, plainDateDaysBetween } from "~/lib/household-date";
import {
  distinctSenderDomain,
  senderAddress,
  vendorWebsiteDomain,
  wholeSiteDomain,
} from "~/lib/vendor/domains";
import type { Database, DrizzleTransaction } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  email,
  emailPurchaseLink,
  sourceOrderObservation,
  vendor,
} from "~/server/db/schema";
import { htmlWasm } from "~/server/wasm-html";

/**
 * Sender proof (terminology "Sender proof"): which Vendor an Email sender
 * address proves, after shared, disputed and excluded sender policies. Order
 * intake and payment notices share these reads.
 */
type Db = Database | DrizzleTransaction;

const senderVendorColumns = {
  id: vendor.id,
  shortcode: vendor.shortcode,
  name: vendor.name,
  aliases: vendor.aliases,
};

/**
 * Narrows to the Vendors whose website could be on one of `domains`; the
 * registrable-domain match stays in `vendorWebsiteDomain`, which SQL cannot
 * reproduce. URL parsing rewrites a website with other than plain characters,
 * so those are always read, and an internationalized domain reads them all. No
 * domain's answer may depend on which others were asked beside it.
 */
const websiteCouldBeOn = (domains: readonly string[]) =>
  domains.some(
    (domain) => !/^[a-z0-9.-]+$/u.test(domain) || domain.includes("xn--"),
  )
    ? sql`true`
    : domains.length
      ? sql`(${vendor.website} ILIKE ANY(${textArrayParam(domains.map((domain) => `%${domain}%`))}) OR ${vendor.website} ~ '[^!-$&-~]')`
      : sql`false`;

/**
 * Every Vendor whose website is on the sender's domain, unless policy rules the
 * sender out. An address that writes for several stores counts only for a
 * caller that lets the order, not the sender, name the store.
 */
export async function senderWebsiteVendors(
  db: Db,
  sender: string | null,
  { shared = false } = {},
) {
  const address = senderAddress(sender);
  const domain = address && distinctSenderDomain(address);
  if (!domain) return [];
  const [attribution] = await readSenderAttributions(db, [address]);
  const refused = ["disputed", "excluded", ...(shared ? [] : ["shared"])];
  if (attribution && refused.includes(attribution.state)) return [];
  return (
    await unwrapDb(db)
      .select({ ...senderVendorColumns, website: vendor.website })
      .from(vendor)
      .where(and(notDeleted(vendor), websiteCouldBeOn([domain])))
  ).filter((row) => vendorWebsiteDomain(row.website) === domain);
}

export type SenderProofVendor = {
  id: VendorId;
  shortcode: string;
  name: string;
  aliases: string[];
  /** The address is on the Vendor's own site, not a relay or storefront. */
  ownSite: boolean;
};

/**
 * Pass-scoped cache for read-only `senderProofVendors` loops, keyed by
 * normalized sender address (`null` remembers an address with no proven
 * Vendor). Never share across requests or transactional write decisions.
 */
export type SenderProofCache = Map<string, SenderProofVendor | null>;

/** Create a pass-scoped cache for read-only `senderProofVendors` loops. */
export const createSenderProofCache = (): SenderProofCache => new Map();

export type PreloadedSenderProofVendorRow = {
  id: VendorId;
  shortcode: string;
  name: string;
  aliases: string[];
  website: string | null;
  browserDomains: string[];
};

/** Exact sender attribution, otherwise the one Vendor whose website matches. */
export async function senderProofVendors(
  db: Db,
  senders: readonly (string | null)[],
  known?: SenderAttribution[],
  cache?: SenderProofCache,
  options?: {
    preloadedVendors?: readonly PreloadedSenderProofVendorRow[];
  },
) {
  const addresses = [
    ...new Set(
      senders.flatMap((sender) => {
        const address = senderAddress(sender);
        return address ? [address] : [];
      }),
    ),
  ];
  const result = new Map<string, SenderProofVendor>();
  if (!addresses.length) return result;

  // `known` overrides attribution reads (including `[]` for website-only
  // fallback), so never mix it with a shared cache.
  const proofs: SenderProofCache = (known === undefined && cache) || new Map();
  const unseen = addresses.filter((address) => !proofs.has(address));
  if (unseen.length) {
    const attributions = known ?? (await readSenderAttributions(db, unseen));
    const byAddress = new Map(attributions.map((row) => [row.sender, row]));
    const eligible = new Set(
      unseen.filter((address) => {
        const state = byAddress.get(address)?.state;
        return (
          state !== "shared" && state !== "disputed" && state !== "excluded"
        );
      }),
    );
    const codes = [...eligible].flatMap(
      (address) => byAddress.get(address)?.vendorId ?? [],
    );
    const domains = [...eligible].flatMap(
      (address) => distinctSenderDomain(address) ?? [],
    );
    const vendors =
      codes.length || domains.length
        ? (options?.preloadedVendors ??
          (await unwrapDb(db)
            .select({
              ...senderVendorColumns,
              website: vendor.website,
              browserDomains: vendor.browserDomains,
            })
            .from(vendor)
            .where(
              and(
                notDeleted(vendor),
                or(
                  sql`${vendor.shortcode} = ANY(${textArrayParam(codes)})`,
                  websiteCouldBeOn(domains),
                ),
              ),
            )))
        : [];
    for (const address of unseen) {
      let proof: SenderProofVendor | null = null;
      if (eligible.has(address)) {
        const code = byAddress.get(address)?.vendorId;
        const proven = code && vendors.find((row) => row.shortcode === code);
        const domain = distinctSenderDomain(address);
        // Never blindly attribute a less-specific sibling domain address
        // (e.g. `@amazon.com`) to a more-specific sibling (Whole Foods Market)
        // without inspecting the authenticated message via `mailProofVendor`.
        const learnedOnMoreSpecificSibling =
          !!proven &&
          !!domain &&
          isMoreSpecificSiblingVendor(proven, {
            website: `https://${domain}`,
            browserDomains: [],
          });
        const matches = domain
          ? vendors.filter((row) => vendorWebsiteDomain(row.website) === domain)
          : [];
        const match = learnedOnMoreSpecificSibling
          ? undefined
          : proven || (matches.length === 1 ? matches[0] : undefined);
        if (match) {
          const { id, shortcode, name, aliases } = match;
          const ownSite = !!domain && wholeSiteDomain(match.website) === domain;
          proof = { id, shortcode, name, aliases, ownSite };
        }
      }
      proofs.set(address, proof);
    }
  }
  for (const address of addresses) {
    const proof = proofs.get(address);
    if (proof) result.set(address, proof);
  }
  return result;
}

export async function senderProofVendor(db: Db, sender: string | null) {
  const address = senderAddress(sender);
  if (!address) return null;
  const vendor = (await senderProofVendors(db, [address])).get(address);
  return vendor ? { vendor, address } : null;
}

/**
 * The share of an address's accepted Emails its own Vendor must have. A
 * marketplace writes for sellers Cubby has never seen, naming only itself.
 */
const OWN_MAIL_SHARE = 0.9;

type Mail = Pick<RetainedMail, "sender" | "subject" | "content"> & {
  contentObjectKey?: string | null;
};

const words = (value: string) =>
  value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
const letters = (value: string) => words(value).replaceAll(" ", "");

/** Every letter an Email has, also of hidden text, links and addresses. */
function allLetters({ subject, sender, content }: Mail, read: string[]) {
  const { headers, snippet, bodyText, bodyHtml } = content;
  const html = bodyHtml ?? "";
  const all = [subject, sender, ...Object.values(headers ?? {}), snippet]
    .concat(bodyText, html, html.replace(/<[^>]*>/gu, " "), read)
    .join(" ");
  // A link may spell a name in percent codes, and a link inside it again.
  const decode = (text: string) =>
    new URLSearchParams(`t=${text.replace(/&(?:#?\w+;)?/gu, " ")}`).get("t")!;
  const once = decode(all);
  const twice = decode(once);
  return letters([all, once, twice, decode(twice)].join(" "));
}

/** Whether a reader sees this name as whole words; a link or an address is none. */
export function printsName(text: string, name: string) {
  const read = text
    .split(/\s+/u)
    .filter((word) => !/[/@]|[\p{L}\p{N}]\.[\p{L}\p{N}]/u.test(word));
  const normalizedName = words(name);
  return (
    !!normalizedName &&
    ` ${words(read.join(" "))} `.includes(` ${normalizedName} `)
  );
}

/**
 * The one Vendor that holds a disputed address, for an Email that prints its
 * name and has no trace of another Vendor the address has accepted orders of.
 */
async function disputedSenderVendor(
  db: Db,
  mail: Mail,
  { sender: address, vendors: owners }: SenderAttribution,
) {
  const domain = distinctSenderDomain(address);
  if (!domain || owners.length !== 1) return null;
  const accepted = await acceptedSenderEvidence(unwrapDb(db), [address]);
  const count = (rows: typeof accepted) =>
    new Set(rows.map(({ emailId }) => emailId)).size;
  const own = accepted.filter(({ vendorId }) => vendorId === owners[0]?.id);
  if (!own.length || count(own) < count(accepted) * OWN_MAIL_SHARE) return null;
  const seen = readCompleteMail(mail.content);
  // The HTML part too when the plain one is richer.
  const html = readCompleteMail({ ...mail.content, bodyText: null });
  // The reader decodes only text, so it gets the tags as text.
  const tags = htmlWasm.compact_email_html(
    (mail.content.bodyHtml ?? "").replace(/[<>]/gu, " "),
  );
  const reads = [seen, html, tags];
  if (reads.some(({ truncated }) => truncated)) return null;
  const vendors = await unwrapDb(db)
    .select({ ...senderVendorColumns, website: vendor.website })
    .from(vendor)
    .where(
      sql`${vendor.shortcode} = ANY(${textArrayParam(accepted.map(({ vendorId }) => vendorId))})`,
    );
  const holder = vendors.find(({ shortcode }) => shortcode === owners[0]?.id);
  const texts = reads.map(({ text }) => text);
  const all = allLetters(mail, [...texts, ...html.links]);
  const rival = vendors.some(
    (row) =>
      row !== holder &&
      [row.name, ...row.aliases].some((name) => all.includes(letters(name))),
  );
  if (
    !holder ||
    rival ||
    !printsName(`${mail.subject ?? ""} ${seen.text}`, holder.name)
  )
    return null;
  const { website, ...rest } = holder;
  const ownSite = wholeSiteDomain(website) === domain;
  return { vendor: { ...rest, ownSite }, address, byText: true as const };
}

/**
 * A learned address without one accepted Email left proves what it did before
 * Cubby learned it: the Vendor it was learned for, by that Vendor's own website.
 */
async function unlearnedSenderVendor(
  db: Db,
  { sender: address, vendors: [owner] }: SenderAttribution,
) {
  const [excluded] = await unwrapDb(db)
    .select({ id: vendor.id })
    .from(vendor)
    .where(
      and(
        notDeleted(vendor),
        sql`${vendor.orderEmailSenderPolicies} ->> ${address} = ${"excluded"}`,
      ),
    )
    .limit(1);
  if (excluded) return null;
  const site = (await senderProofVendors(db, [address], [])).get(address);
  return site?.shortcode === owner?.id && site
    ? { vendor: site, address }
    : null;
}

export type MailVendorProof = {
  vendor: SenderProofVendor;
  address: string;
  byText?: true;
  /**
   * When an authenticated platform sender (e.g. `@amazon.com`) proves a
   * more-specific sibling seller (Whole Foods Market), settlement stays on the
   * platform Vendor (`vendor`) to match bank lumps without duplicates, and
   * reconciliation promotes atomically post-match to `promotedSiblingVendor`.
   */
  promotedSiblingVendor?: SenderProofVendor;
};

type SiblingMailProofResult =
  | { handled: true; proof: MailVendorProof | null }
  | { handled: false };

/**
 * Read BOTH the complete plain-text part AND the complete HTML part of a
 * retained mail, plus every unbounded link from compacted HTML, so
 * contradictory plain-text or trailing links are never masked.
 */
function readFullMailEvidence(content: Mail["content"]): {
  text: string;
  links: string[];
  truncated: boolean;
} {
  const plain = content.bodyText
    ? readCompleteMail({ ...content, bodyHtml: null })
    : { text: "", links: [], truncated: false };
  const html = content.bodyHtml
    ? readCompleteMail({ ...content, bodyText: null })
    : { text: "", links: [], truncated: false };
  const htmlLinks = content.bodyHtml
    ? htmlWasm.compact_email_html(content.bodyHtml).links.map((l) => l.href)
    : [];
  const text = [plain.text, html.text].filter(Boolean).join("\n");
  const links = [...new Set([...plain.links, ...html.links, ...htmlLinks])];
  return { text, links, truncated: plain.truncated || html.truncated };
}

async function resolveSiblingMailProof(
  db: Db,
  mail: Mail,
  address: string,
  baseVendor: {
    id: VendorId;
    shortcode: string;
    name: string;
    aliases: string[];
    website: string | null;
    browserDomains: string[] | null;
  },
  options: {
    requireStrictAuth: boolean;
    excludedVendorCodes: readonly string[];
    orderId?: string | null;
    fullEvidence?: ReturnType<typeof readFullMailEvidence>;
  },
): Promise<SiblingMailProofResult> {
  if (!isLessSpecificSiblingVendor(baseVendor)) return { handled: false };
  const full = options.fullEvidence ?? readFullMailEvidence(mail.content);
  if (full.truncated)
    return options.requireStrictAuth
      ? { handled: true, proof: null }
      : { handled: false };
  const doubt = senderDoubt(
    { ...mail, contentObjectKey: mail.contentObjectKey ?? null },
    full.text,
    false,
  );
  if (options.requireStrictAuth && doubt) return { handled: true, proof: null };
  const combinedText = full.text;
  const links = full.links;
  const domain = distinctSenderDomain(address);
  const baseProof: SenderProofVendor = {
    id: baseVendor.id,
    shortcode: baseVendor.shortcode,
    name: baseVendor.name,
    aliases: baseVendor.aliases,
    ownSite: !!domain && wholeSiteDomain(baseVendor.website) === domain,
  };
  const targetDomain = siblingDomainFromMailEvidence(
    {
      subject: mail.subject,
      text: combinedText,
      links,
      orderId: options.orderId,
    },
    baseVendor,
  );
  if (targetDomain) {
    // Never promote a Purchase to a more-specific sibling from unauthenticated
    // or forwarded mail.
    if (doubt) return { handled: false };
    const sibling = await resolveMoreSpecificSiblingVendor(
      db,
      baseVendor,
      targetDomain,
    );
    if (!sibling) return { handled: false };
    // Never silently file a proven sibling-store email under Amazon when
    // either Vendor explicitly excluded this sender.
    if (
      options.excludedVendorCodes.includes(sibling.shortcode) ||
      options.excludedVendorCodes.includes(baseVendor.shortcode)
    )
      return { handled: true, proof: null };
    return {
      handled: true,
      proof: {
        vendor: baseProof,
        address,
        byText: true,
        promotedSiblingVendor: {
          id: sibling.id,
          shortcode: sibling.shortcode,
          name: sibling.name,
          aliases: sibling.aliases,
          ownSite: false,
        },
      },
    };
  }
  if (!options.requireStrictAuth) return { handled: false };
  if (
    hasExplicitAmazonMailEvidence({
      subject: mail.subject,
      text: combinedText,
      links,
      orderId: options.orderId,
    }) &&
    !options.excludedVendorCodes.includes(baseVendor.shortcode)
  ) {
    return {
      handled: true,
      proof: {
        vendor: baseProof,
        address,
        byText: true,
      },
    };
  }
  return { handled: true, proof: null };
}

async function loadLessSpecificSiblingBaseForDomain(db: Db, domain: string) {
  const rows = await unwrapDb(db)
    .select({
      ...senderVendorColumns,
      website: vendor.website,
      browserDomains: vendor.browserDomains,
    })
    .from(vendor)
    .where(and(notDeleted(vendor), websiteCouldBeOn([domain])));
  const matches = rows.filter(
    (row) =>
      vendorWebsiteDomain(row.website) === domain &&
      isLessSpecificSiblingVendor(row),
  );
  return matches.length === 1 ? matches[0]! : null;
}

/** Whether `sender` belongs to a less-specific sibling platform domain (e.g. `@amazon.com`). */
export async function isSiblingPlatformMailSender(
  db: Db,
  sender: string | null,
): Promise<boolean> {
  const address = senderAddress(sender);
  const domain = address ? distinctSenderDomain(address) : null;
  if (!domain) return false;
  return (await loadLessSpecificSiblingBaseForDomain(db, domain)) !== null;
}

/**
 * When a sender address is `shared` or `disputed` solely across members of one
 * known sibling pair (Amazon ↔ Whole Foods Market), resolve the authenticated
 * mail to the proven platform Vendor plus any sibling promotion target (or
 * null if ambiguous/unauthenticated/excluded).
 */
async function siblingSharedSenderVendor(
  db: Db,
  mail: Mail,
  address: string,
  details: SenderAttributionDetails | undefined,
  options?: MailProofOptions,
): Promise<SiblingMailProofResult> {
  const domain = distinctSenderDomain(address);
  if (!domain || !details || details.allVendorCodes.length < 1)
    return { handled: false };
  const rows = await unwrapDb(db)
    .select({
      ...senderVendorColumns,
      website: vendor.website,
      browserDomains: vendor.browserDomains,
    })
    .from(vendor)
    .where(
      and(
        notDeleted(vendor),
        or(
          sql`${vendor.shortcode} = ANY(${textArrayParam(details.allVendorCodes)})`,
          websiteCouldBeOn([domain]),
        ),
      ),
    );
  const byCode = new Map(rows.map((row) => [row.shortcode, row]));
  const involved = details.allVendorCodes.map((code) => byCode.get(code));
  if (involved.some((row) => row === undefined)) return { handled: false };
  const baseCandidates = rows.filter(
    (row) =>
      vendorWebsiteDomain(row.website) === domain &&
      isLessSpecificSiblingVendor(row),
  );
  if (baseCandidates.length !== 1) return { handled: false };
  const baseVendor = baseCandidates[0]!;
  if (details.allVendorCodes.length === 1 && involved[0]!.id === baseVendor.id)
    return { handled: false };
  if (
    !involved.every(
      (row) =>
        row!.id === baseVendor.id ||
        areSiblingRetailerVendors(baseVendor, row!),
    )
  )
    return { handled: false };
  return resolveSiblingMailProof(db, mail, address, baseVendor, {
    requireStrictAuth: true,
    excludedVendorCodes: details.excludedVendorCodes,
    ...options,
  });
}

type MailProofOptions = {
  orderId?: string | null;
  fullEvidence?: ReturnType<typeof readFullMailEvidence>;
};

/** The Vendor this Email's sender proves, by its address or by its own text. */
export async function mailProofVendor(
  db: Db,
  mail: Mail,
  options?: MailProofOptions,
): Promise<MailVendorProof | null> {
  const address = senderAddress(mail.sender);
  if (!address) return null;
  const { attributions: known, detailsBySender } =
    await readSenderAttributionContext(db, [address]);
  const [sender] = known;
  const details = detailsBySender.get(address);
  if (sender?.state === "shared" || sender?.state === "disputed") {
    const siblingResult = await siblingSharedSenderVendor(
      db,
      mail,
      address,
      details,
      options,
    );
    if (siblingResult.handled) return siblingResult.proof;
    if (sender.state === "disputed")
      return sender.origin === "learned" && !sender.evidenceCount
        ? unlearnedSenderVendor(db, sender)
        : disputedSenderVendor(db, mail, sender);
    return null;
  }
  const resolved = (await senderProofVendors(db, [address], known)).get(
    address,
  );
  const excludedVendorCodes = details?.excludedVendorCodes ?? [];
  const domain = distinctSenderDomain(address);
  if (domain && sender?.state !== "excluded") {
    const baseRow = await loadLessSpecificSiblingBaseForDomain(db, domain);
    if (baseRow && (resolved || sender?.state === "verified")) {
      // If a less-specific sibling domain address (e.g. `@amazon.com`) was
      // learned or assigned onto the more-specific sibling (WFM), still
      // require strict per-message classification so ordinary Amazon / Fresh
      // emails are never misclassified as WFM.
      const learnedOnSibling = !resolved || resolved.id !== baseRow.id;
      const siblingResult = await resolveSiblingMailProof(
        db,
        mail,
        address,
        baseRow,
        {
          requireStrictAuth: learnedOnSibling,
          excludedVendorCodes,
          ...options,
        },
      );
      if (siblingResult.handled) return siblingResult.proof;
    }
  }
  if (!resolved) return null;
  return { vendor: resolved, address };
}

/**
 * Inspect retained accepted/linked order emails (and same-member exact
 * order-key mail within the order-ID reuse window) through `mailProofVendor`
 * to verify whether authenticated, non-excluded mail seller proof names a
 * more-specific sibling retailer (Whole Foods Market) without conflicting
 * Amazon Fresh body/link evidence.
 */
export async function resolveSiblingDomainFromOrderMails(
  db: Database,
  input: {
    vendorRow: {
      id: string;
      website: string | null;
      browserDomains: readonly string[] | null;
    };
    purchaseId: PurchaseId;
    observationEmailId?: EntityId<"email"> | null;
    canonOrderId: string | null;
    purchaserId: LedgerPartyId | null;
    referenceDate: string | null;
  },
): Promise<{ domain: string | null; conflict: boolean }> {
  const q = repositoryQueries(db);
  const normKey = input.canonOrderId
    ? normalizeOrderKey(input.canonOrderId)
    : null;
  const linkedPredicate = or(
    ...(input.observationEmailId
      ? [eq(email.id, input.observationEmailId)]
      : []),
    sql`EXISTS (
      SELECT 1 FROM ${emailPurchaseLink} epl
      WHERE epl."emailId" = ${email.id}
        AND epl."purchaseId" = ${input.purchaseId}
        AND epl.kind IN (${emailLinkEvidenceKind.enum.accepted}, ${emailLinkEvidenceKind.enum.linked})
    )`,
    sql`EXISTS (
      SELECT 1 FROM ${sourceOrderObservation} obs
      WHERE obs."emailId" = ${email.id}
        AND obs."purchaseId" = ${input.purchaseId}
    )`,
  );
  const keyPredicate =
    normKey && input.purchaserId
      ? and(
          sql`jsonb_typeof(${email.orderKeys}) = 'array'`,
          sql`jsonb_array_length(${email.orderKeys}) = 1`,
          sql`${email.orderKeys} ? ${normKey}`,
        )
      : undefined;
  const candidates = await q
    .select({
      orderMailId: email.orderMailId,
      ledgerPartyId: email.ledgerPartyId,
      receivedAt: email.receivedAt,
      isLinked: sql<boolean>`(${linkedPredicate})`,
    })
    .from(email)
    .where(
      and(
        notDeleted(email),
        input.purchaserId
          ? eq(email.ledgerPartyId, input.purchaserId)
          : undefined,
        keyPredicate ? or(linkedPredicate, keyPredicate) : linkedPredicate,
      ),
    );
  const eligible = candidates.filter((row) => {
    if (!row.orderMailId || !row.ledgerPartyId) return false;
    if (!row.isLinked && input.referenceDate && row.receivedAt) {
      const receivedDate = householdLocalDate(row.receivedAt);
      if (
        Math.abs(plainDateDaysBetween(receivedDate, input.referenceDate)) >
        ORDER_ID_REUSE_DAYS
      ) {
        return false;
      }
    }
    return true;
  });
  if (!eligible.length) return { domain: null, conflict: false };

  const retained = await readRetainedMail(db, {
    ledgerPartyIds: [...new Set(eligible.map((row) => row.ledgerPartyId))],
    orderMailIds: [...new Set(eligible.map((row) => row.orderMailId!))],
  });
  if (!retained.length) return { domain: null, conflict: false };

  const wfmVendor = await resolveMoreSpecificSiblingVendor(
    db,
    input.vendorRow,
    "wholefoodsmarket.com",
  );
  if (!wfmVendor) return { domain: null, conflict: false };

  let sawWfm = false;
  let sawFresh = false;
  for (const mail of retained) {
    const full = readFullMailEvidence(mail.content);
    if (full.truncated) continue;
    const authenticated = !senderDoubt(mail, full.text, false);
    const addr = senderAddress(mail.sender);
    const mailDomain = addr ? distinctSenderDomain(addr) : null;
    // Detect authenticated conflicting Fresh evidence BEFORE `mailProofVendor`
    // null-short-circuiting so a WFM+Fresh conflicting message still poisons
    // promotion even when `mailProofVendor` returns null.
    if (
      authenticated &&
      (mailDomain === "amazon.com" || mailDomain === "wholefoodsmarket.com") &&
      hasFreshMailSellerEvidence({
        subject: mail.subject,
        text: full.text,
        links: full.links,
        orderId: input.canonOrderId,
      })
    ) {
      sawFresh = true;
      continue;
    }
    const proof = await mailProofVendor(db, mail, {
      orderId: input.canonOrderId,
      fullEvidence: full,
    });
    if (!proof) continue;
    if (proof.promotedSiblingVendor?.id === wfmVendor.id) {
      sawWfm = true;
      continue;
    }
    if (proof.vendor.id === wfmVendor.id && authenticated) {
      sawWfm = true;
    }
  }
  return sawFresh
    ? { domain: null, conflict: true }
    : { domain: sawWfm ? "wholefoodsmarket.com" : null, conflict: false };
}
