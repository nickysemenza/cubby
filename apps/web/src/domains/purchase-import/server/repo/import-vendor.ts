import type { ActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor, type VendorId } from "@cubby/schemas/identifiers";
import type {
  DistinctFromVendor,
  PreparedVendorCandidate,
} from "@cubby/schemas/purchase-import";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { and, eq, sql } from "drizzle-orm";

import { senderProofVendor } from "~/domains/purchase-money/server/repo/sender-vendors";
import {
  findOrCreateVendor,
  vendorIdentityMatches,
} from "~/domains/vendor/server/repo/vendor";
import { enterVendorNameWrite } from "~/domains/vendor/server/repo/vendor-name-write";
import {
  distinctSenderDomain,
  distinctWebsiteDomain,
  senderAddress,
  broadcastSender,
  SHARED_PLATFORM_DOMAINS,
  vendorWebsiteDomain,
} from "~/lib/vendor/domains";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb, withTransactionOn } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { purchase, vendor } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";

type Db = Database | DrizzleTransaction;

/** Publish an independently verified new seller inside the booking transaction. */
export async function createReceiptImportVendor(
  db: Database,
  actor: ActorContext,
  seller: { name: string; domain: string },
) {
  const website = `https://${seller.domain}`;
  const id = await findOrCreateVendor(db, seller.name, { website, actor });
  const [created] = await unwrapDb(db)
    .select({ id: vendor.id })
    .from(vendor)
    .where(
      and(
        eq(vendor.id, id),
        sql`${vendor.createdAt} >= transaction_timestamp()`,
      ),
    );
  if (!created)
    throw createAppError(
      "VENDOR_IDENTITY_CHANGED",
      "The verified seller matches an existing Vendor. Prepare the order again.",
    );
  await logAuditEntry(db, actor, {
    entityKind: "vendor",
    entityId: id,
    action: "create",
    changes: {
      name: { from: null, to: seller.name },
      website: { from: null, to: website },
    },
  });
  await recordChange(db, { kind: "source", categories: ["vendor"] });
  return id;
}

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
        websiteDomainMatch: domain !== null && site === domain,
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
  const research = `Order Email ${input.evidence ?? "(unknown message)"} (${address}) names the merchant "${name}".`;
  // The gate, the alias write and its key report commit together.
  return withTransactionOn(db, async (tx) => {
    await enterVendorNameWrite(tx);
    const [before] = await tx
      .select()
      .from(vendor)
      .where(and(eq(vendor.id, owner.id), notDeleted(vendor)));
    if (!before)
      throw createAppError(
        "VENDOR_IDENTITY_CHANGED",
        "The sender’s Vendor changed during import.",
      );
    if (exactName(before, name)) return before.id;
    const others = (
      await vendorIdentityMatches(tx, { names: [name], website: null })
    ).filter((row) => row.id !== before.id);
    if (others.length)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `The sender identifies a Vendor, but the merchant name belongs to ${others.map(({ shortcode }) => shortcode).join(", ")}. Name the intended Vendor by id.`,
      );
    const aliases = [...before.aliases, name];
    await tx
      .update(vendor)
      .set({
        aliases,
        notes: sql`concat_ws(E'\n\n', nullif(${vendor.notes}, ''), ${research}::text)`,
      })
      .where(eq(vendor.id, owner.id));
    await logAuditEntry(tx, actor, {
      entityKind: "vendor",
      entityId: owner.id,
      action: "update",
      changes: {
        aliases: { from: before.aliases, to: aliases },
        notes: { from: null, to: null },
      },
    });
    await recordChange(tx, { kind: "source", categories: ["vendor"] });
    return owner.id;
  });
}

/**
 * An imported order's Vendor (terminology "Sender proof", "Vendor alias"):
 * an exact sender address one Vendor records, else the one Vendor whose
 * website registrable domain is the sender's (a shared domain never counts),
 * else the exact name or alias. On a shared domain, an exact address can
 * corroborate a known merchant name. A new Vendor beside a same-domain or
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
    (distinctSenderDomain(proof.address) || exactName(proof.vendor, name))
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
  const cleared = new Set(
    (input.distinctFrom ?? []).map(({ vendorId }) => vendorId),
  );
  if (candidates.some(({ candidate }) => candidate.exactNameMatch))
    return findOrCreateVendor(db, name, {
      website: null,
      distinctFrom: [...cleared],
      actor,
    });
  const website = distinctWebsiteDomain(input.website ?? null)
    ? (input.website ?? null)
    : null;
  // A coincident domain or spelling key requires a sourced identity decision.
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
    actor,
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
