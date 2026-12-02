import type { ActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor, type VendorId } from "@cubby/schemas/identifiers";
import type {
  DistinctFromVendor,
  PreparedVendorCandidate,
} from "@cubby/schemas/purchase-import";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { and, eq, ilike, or, sql } from "drizzle-orm";

import {
  distinctSenderDomain,
  senderAddress,
  broadcastSender,
  SHARED_SENDER_DOMAINS,
  SHARED_PLATFORM_DOMAINS,
  vendorWebsiteDomain,
} from "~/lib/vendor/domains";
import type { Database, DrizzleTransaction } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb, withTransactionOn } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { purchase, vendor } from "~/server/db/schema";
import { readSenderAttributions } from "~/server/domains/purchase-import/repo/sender-attribution-read";
import {
  findOrCreateVendor,
  vendorIdentityMatches,
} from "~/server/domains/vendor/repo/vendor";
import {
  enterVendorNameWrite,
  reportVendorNameWrite,
} from "~/server/domains/vendor/repo/vendor-name-write";
import { resolveNames } from "~/server/entity-kernel/resolve";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";

type Db = Database | DrizzleTransaction;

export type ImportVendorInput = {
  name: string;
  sender: string | null;
  /** The order Email's external key, retained in research notes. */
  evidence: string | null;
  distinctFrom?: readonly DistinctFromVendor[];
  /** The seller's official website from identity research. */
  website?: string | null;
  /** Identity research sources a new Vendor keeps in its notes. */
  sources?: readonly { url: string; quote: string }[];
};

const SIMILAR_NAME_REASON =
  "Similar Vendor name: reuse it by vendorId, or mark it distinctFrom with research notes.";
const SAME_DOMAIN_REASON =
  "Same website domain as the order Email's sender, shared by several Vendors.";

const exactName = (
  row: { name: string; aliases: readonly string[] },
  name: string,
) =>
  [row.name, ...row.aliases].some(
    (value) => statementMerchantKey(value) === statementMerchantKey(name),
  );

const words = (value: string) =>
  statementMerchantKey(value)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
/** One name is the other, or a whole-word run inside it, apart from punctuation. */
const similarName = (left: string, right: string) => {
  const [a, b] = [words(left), words(right)];
  if (!a || !b) return false;
  if (a.replaceAll(" ", "") === b.replaceAll(" ", "")) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 4 && ` ${long} `.includes(` ${short} `);
};

/**
 * Existing Vendors an imported seller might be, strongest first: website
 * registrable domain equal to the sender's distinct domain, exact name or
 * alias, then a similar name or alias.
 */
export async function importVendorCandidates(
  db: Db,
  input: Pick<ImportVendorInput, "name" | "sender">,
) {
  const name = input.name.trim();
  const address = senderAddress(input.sender);
  const domain = address ? distinctSenderDomain(address) : null;
  const rows = await unwrapDb(db)
    .select({
      id: vendor.id,
      shortcode: vendor.shortcode,
      name: vendor.name,
      aliases: vendor.aliases,
      website: vendor.website,
      orderEmailSenders: vendor.orderEmailSenders,
    })
    .from(vendor)
    .where(notDeleted(vendor));
  return rows
    .map((row) => {
      const site = vendorWebsiteDomain(row.website);
      const known = [row.name, ...row.aliases];
      const candidate: PreparedVendorCandidate = {
        vendorId: parseShortcodeFor("vendor", row.shortcode),
        name: row.name,
        website: row.website,
        exactNameMatch: exactName(row, name),
        websiteDomainMatch:
          domain !== null &&
          site === domain &&
          !SHARED_SENDER_DOMAINS.has(site),
      };
      return {
        id: row.id,
        candidate,
        sharedPlatform:
          SHARED_PLATFORM_DOMAINS.has(site ?? "") ||
          row.orderEmailSenders.some((sender) =>
            broadcastSender(senderAddress(sender) ?? ""),
          ),
        similar: known.some((value) => similarName(value, name)),
      };
    })
    .filter(
      ({ candidate, similar }) =>
        candidate.websiteDomainMatch || candidate.exactNameMatch || similar,
    )
    .sort(
      (a, b) =>
        Number(b.candidate.websiteDomainMatch) -
          Number(a.candidate.websiteDomainMatch) ||
        Number(b.candidate.exactNameMatch) -
          Number(a.candidate.exactNameMatch) ||
        a.candidate.name.localeCompare(b.candidate.name),
    )
    .slice(0, 20)
    .map(({ id, candidate, sharedPlatform }) => ({
      id,
      sharedPlatform,
      candidate: {
        ...candidate,
        ...(candidate.exactNameMatch
          ? {}
          : {
              matchReason: candidate.websiteDomainMatch
                ? SAME_DOMAIN_REASON
                : SIMILAR_NAME_REASON,
            }),
      },
    }));
}

/**
 * Learn the order's merchant name as an alias of the Vendor its sender, or its
 * researched website domain or spelling key, identifies.
 */
async function learnSenderAlias(
  db: Db,
  owner: { id: VendorId; name: string; aliases: string[] },
  input: { name: string; address: string; evidence: string | null },
  actor: ActorContext,
) {
  const { name, address } = input;
  if (exactName(owner, name)) return owner.id;
  // Sender identity never takes a name another Vendor already answers to: that
  // alias would make the name ambiguous (or misroute it) for every later lookup.
  const [named] = await resolveNames(db, "vendor", [{ name }], {
    create: false,
  });
  const others = named?.row ? [named.row, ...named.candidates] : [];
  if (others.length > 0)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `The order evidence (${address}) identifies Vendor "${owner.name}", but the merchant name "${name}" belongs to ${others
        .map(({ shortcode }) => shortcode)
        .join(", ")}; name the order's vendorId explicitly.`,
    );
  const aliases = [...owner.aliases, name];
  const research = `Order Email ${input.evidence ?? "(unknown message)"} (${address}) names the merchant "${name}".`;
  // The gate, the alias write and its key report commit together.
  return withTransactionOn(db, async (tx) => {
    await enterVendorNameWrite(tx);
    const [before] = await tx
      .select()
      .from(vendor)
      .where(eq(vendor.id, owner.id));
    await tx
      .update(vendor)
      .set({
        aliases,
        notes: sql`concat_ws(E'\n\n', nullif(${vendor.notes}, ''), ${research}::text)`,
      })
      .where(eq(vendor.id, owner.id));
    await reportVendorNameWrite(tx, owner.id, ["aliases", "notes"], before);
    await logAuditEntry(tx, actor, {
      entityKind: "vendor",
      entityId: owner.id,
      action: "update",
      changes: {
        aliases: { from: owner.aliases, to: aliases },
        notes: { from: null, to: null },
      },
    });
    await recordChange(tx, { kind: "source", categories: ["vendor"] });
    return owner.id;
  });
}

async function eligibleSender(db: Db, sender: string | null) {
  const address = senderAddress(sender);
  if (!address) return null;
  const [attribution] = await readSenderAttributions(db, [address]);
  if (
    attribution &&
    ["shared", "disputed", "excluded"].includes(attribution.state)
  )
    return null;
  return { address, attribution };
}

const senderVendorColumns = {
  id: vendor.id,
  shortcode: vendor.shortcode,
  name: vendor.name,
  aliases: vendor.aliases,
};

async function senderWebsiteVendors(db: Db, address: string) {
  const domain = distinctSenderDomain(address);
  if (!domain) return [];
  // SQL narrows to websites naming the domain; the registrable-domain match
  // stays in `vendorWebsiteDomain`, which SQL cannot reproduce. URL parsing
  // punycodes an internationalized website, so such a domain scans them all.
  const plainDomain = /^[a-z0-9.-]+$/u.test(domain) && !domain.includes("xn--");
  return (
    await unwrapDb(db)
      .select({ ...senderVendorColumns, website: vendor.website })
      .from(vendor)
      .where(
        plainDomain
          ? and(notDeleted(vendor), ilike(vendor.website, `%${domain}%`))
          : notDeleted(vendor),
      )
  ).filter((row) => vendorWebsiteDomain(row.website) === domain);
}

/** Exact sender attribution, otherwise the one Vendor whose website matches. */
export async function senderProofVendors(
  db: Db,
  senders: readonly (string | null)[],
) {
  const addresses = [
    ...new Set(
      senders.flatMap((sender) => {
        const address = senderAddress(sender);
        return address ? [address] : [];
      }),
    ),
  ];
  const result = new Map<
    string,
    {
      id: VendorId;
      shortcode: string;
      name: string;
      aliases: string[];
    }
  >();
  if (!addresses.length) return result;

  const attributions = await readSenderAttributions(db, addresses);
  const byAddress = new Map(attributions.map((row) => [row.sender, row]));
  const eligible = addresses.filter((address) => {
    const state = byAddress.get(address)?.state;
    return state !== "shared" && state !== "disputed" && state !== "excluded";
  });
  const codes = eligible.flatMap(
    (address) => byAddress.get(address)?.vendorId ?? [],
  );
  const domains = eligible.flatMap(
    (address) => distinctSenderDomain(address) ?? [],
  );
  const vendors = await unwrapDb(db)
    .select({ ...senderVendorColumns, website: vendor.website })
    .from(vendor)
    .where(
      and(
        notDeleted(vendor),
        or(
          sql`${vendor.shortcode} = ANY(${textArrayParam(codes)})`,
          domains.some(
            (domain) =>
              !/^[a-z0-9.-]+$/u.test(domain) || domain.includes("xn--"),
          )
            ? sql`true`
            : sql`${vendor.website} ILIKE ANY(${textArrayParam(domains.map((domain) => `%${domain}%`))})`,
        ),
      ),
    );
  for (const address of eligible) {
    const code = byAddress.get(address)?.vendorId;
    const proven = code && vendors.find((row) => row.shortcode === code);
    const domain = distinctSenderDomain(address);
    const matches = domain
      ? vendors.filter((row) => vendorWebsiteDomain(row.website) === domain)
      : [];
    const match = proven || (matches.length === 1 ? matches[0] : undefined);
    if (match) {
      const { id, shortcode, name, aliases } = match;
      result.set(address, { id, shortcode, name, aliases });
    }
  }
  return result;
}

export async function senderProofVendor(db: Db, sender: string | null) {
  const address = senderAddress(sender);
  if (!address) return null;
  const vendor = (await senderProofVendors(db, [address])).get(address);
  return vendor ? { vendor, address } : null;
}

/** Payment notices require a website-domain match after sender-policy checks. */
export async function paymentNoticeIssuerVendors(
  db: Db,
  sender: string | null,
) {
  const eligible = await eligibleSender(db, sender);
  return eligible ? senderWebsiteVendors(db, eligible.address) : [];
}

/**
 * An imported order's Vendor (terminology "Sender proof", "Vendor alias"):
 * an exact sender address one Vendor records, else the one Vendor whose
 * website registrable domain is the sender's (a shared domain never counts),
 * each learning the merchant name as an alias with the Email in research notes;
 * else the exact name or alias. A new Vendor beside a same-domain or
 * similar-name candidate needs a sourced Distinct-from decision.
 */
export async function resolveImportVendor(
  db: Db,
  input: ImportVendorInput,
  actor: ActorContext,
  knownCandidates?: Awaited<ReturnType<typeof importVendorCandidates>>,
): Promise<VendorId> {
  const name = input.name.trim();
  const proof = await senderProofVendor(db, input.sender);
  if (
    proof &&
    (!SHARED_PLATFORM_DOMAINS.has(
      vendorWebsiteDomain(`https://${proof.address.split("@").at(-1)}`) ?? "",
    ) ||
      exactName(proof.vendor, name))
  )
    return learnSenderAlias(
      db,
      proof.vendor,
      { name, address: proof.address, evidence: input.evidence },
      actor,
    );
  const candidates =
    knownCandidates ?? (await importVendorCandidates(db, input));
  const platformAlias = candidates.find(
    ({ candidate, sharedPlatform }) =>
      candidate.exactNameMatch &&
      statementMerchantKey(candidate.name) !== statementMerchantKey(name) &&
      sharedPlatform,
  );
  if (platformAlias) {
    // Retain historical data, but do not let an alias learned by an older
    // sender-proof policy silently attribute another merchant to a platform.
    const canonical = candidates.filter(
      ({ candidate }) =>
        statementMerchantKey(candidate.name) === statementMerchantKey(name),
    );
    if (canonical.length === 1 && canonical[0]) return canonical[0].id;
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Seller "${name}" is recorded as an alias of shared platform ${platformAlias.candidate.vendorId}. Correct the historical Vendor alias and name the actual seller by vendorId before importing.`,
    );
  }
  if (candidates.some(({ candidate }) => candidate.exactNameMatch))
    return findOrCreateVendor(db, name);
  const cleared = new Set(
    (input.distinctFrom ?? []).map(({ vendorId }) => vendorId),
  );
  // A researched website a shared platform hosts names no seller.
  const site = vendorWebsiteDomain(input.website ?? null);
  const website =
    site &&
    !SHARED_PLATFORM_DOMAINS.has(site) &&
    !SHARED_SENDER_DOMAINS.has(site)
      ? (input.website ?? null)
      : null;
  // A shared website domain or spelling key is a candidate, never proof:
  // separately operated sellers share both. Reuse needs the order's vendorId
  // (seller-specific evidence); creation needs each one in distinctFrom.
  const same = (
    await vendorIdentityMatches(db, { names: [name], website })
  ).filter((row) => !cleared.has(parseShortcodeFor("vendor", row.shortcode)));
  if (same.length)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Vendor "${name}" may be the same seller as ${same
        .map((row) => `${row.shortcode} ("${row.name}", same ${row.basis})`)
        .join(
          ", ",
        )}; name the order's vendorId when evidence shows it is that seller, or mark each in vendor.distinctFrom with research notes showing the difference.`,
    );
  const unreviewed = candidates.filter(
    ({ candidate }) => !cleared.has(candidate.vendorId),
  );
  if (unreviewed.length > 0)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Vendor "${name}" resembles ${unreviewed
        .map(({ candidate }) => `${candidate.vendorId} ("${candidate.name}")`)
        .join(
          ", ",
        )}; name the order's vendorId, or mark each in vendor.distinctFrom with research notes showing the difference.`,
    );
  const created = await findOrCreateVendor(db, name, {
    website,
    distinctFrom: [...cleared],
  });
  const research = [...(input.distinctFrom ?? []), ...(input.sources ?? [])]
    .map(({ url, quote }) => [quote, url].filter(Boolean).join("\n"))
    .join("\n\n");
  if (research) {
    await unwrapDb(db)
      .update(vendor)
      .set({
        notes: sql`concat_ws(E'\n\n', nullif(${vendor.notes}, ''), ${research}::text)`,
      })
      .where(eq(vendor.id, created));
    await logAuditEntry(db, actor, {
      entityKind: "vendor",
      entityId: created,
      action: "update",
      changes: { notes: { from: null, to: null } },
    });
    await recordChange(db, { kind: "source", categories: ["vendor"] });
  }
  return created;
}

/**
 * Under the commit's write gate: a Vendor the preparation created, still
 * without Purchases, must not now duplicate an older live Vendor by website
 * domain or spelling key (a website or alias set after preparation). Refuses
 * naming the older Vendor; leftovers surface in the duplicate-Vendor review.
 */
export async function assertCreatedVendorIdentity(
  db: Db,
  vendorId: VendorId,
  /** The Vendors the preparation's research showed are other sellers. */
  distinctFrom: readonly string[] = [],
) {
  const [created] = await unwrapDb(db)
    .select({
      name: vendor.name,
      aliases: vendor.aliases,
      website: vendor.website,
      createdAt: vendor.createdAt,
      purchases: sql<number>`(SELECT count(*)::int FROM ${purchase}
        WHERE ${purchase.vendorId} = ${vendor.id} AND ${purchase.deletedAt} IS NULL)`,
    })
    .from(vendor)
    .where(eq(vendor.id, vendorId))
    .limit(1);
  if (!created || created.purchases > 0) return;
  const older = (
    await vendorIdentityMatches(db, {
      names: [created.name, ...created.aliases],
      website: created.website,
      excludeIds: [vendorId],
    })
  ).filter(
    (row) =>
      row.createdAt < created.createdAt &&
      !distinctFrom.includes(row.shortcode),
  );
  if (older.length)
    throw createAppError(
      "VENDOR_IDENTITY_CHANGED",
      `The Vendor this preparation created ("${created.name}") is now the same seller as ${older
        .map((row) => `${row.shortcode} ("${row.name}", same ${row.basis})`)
        .join(
          ", ",
        )}. Prepare the order again under a new operation id naming that vendorId.`,
    );
}
