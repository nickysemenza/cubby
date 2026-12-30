import { normalizeBrowserDomain } from "@cubby/schemas/browser-companion";
import type { ActorContext } from "@cubby/schemas/context";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import type { VendorId } from "@cubby/schemas/identifiers";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";

import { compactVendorNameCollisions } from "~/domains/vendor/server/policy/vendor-identity";
import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import { enterVendorNameWrite } from "~/domains/vendor/server/repo/vendor-name-write";
import { distinctWebsiteDomain } from "~/lib/vendor/domains";
import type { Database, DrizzleTransaction } from "~/server/db";
import { withTransactionOn } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { vendor } from "~/server/db/schema";
import { patchEntityRows } from "~/server/entity-kernel/repo/entity-patch";
import { AppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";

/**
 * Create a new Vendor with `website` (`https://${domain}`), auditing and
 * recording the change only when this transaction inserted the row. Returns
 * `null` if an existing Vendor was resolved instead.
 */
export async function createAuditedDomainVendor(
  db: Database | DrizzleTransaction,
  actor: ActorContext,
  input: { name: string; domain: string },
): Promise<VendorId | null> {
  const name = input.name.trim();
  const website = `https://${input.domain}`;
  return withTransactionOn(db, async (tx) => {
    await enterVendorNameWrite(tx);
    const existed = new Set(
      (
        await tx
          .select({ id: vendor.id })
          .from(vendor)
          .where(notDeleted(vendor))
      ).map((row) => row.id),
    );
    const id = await findOrCreateVendor(tx, name, { website, actor });
    if (existed.has(id)) return null;
    await logAuditEntry(tx, actor, {
      entityKind: "vendor",
      entityId: id,
      action: "create",
      changes: {
        name: { from: null, to: name },
        website: { from: null, to: website },
      },
    });
    await recordChange(tx, { kind: "source", categories: ["vendor"] });
    return id;
  });
}

const matchesDomain = (
  row: { website: string | null; browserDomains: readonly string[] },
  site: string,
): boolean =>
  distinctWebsiteDomain(row.website) === site ||
  row.browserDomains.some(
    (entry) => distinctWebsiteDomain(`https://${entry}`) === site,
  );

/**
 * Resolve or create the store Vendor for a clipped product page inside the
 * caller's transaction: reuses an exact-name ordinary Vendor with no website
 * or browser domains (filling its website through the audited patch path),
 * returns an existing exact-name Vendor already on the same domain, creates a
 * new Vendor when unambiguous, and returns `null` on any identity collision.
 */
export async function findOrCreateStoreVendor(
  db: Database,
  actor: ActorContext,
  store: { name: string; domain: string },
): Promise<{ id: VendorId; created: boolean } | null> {
  const name = store.name.trim();
  const domain = normalizeBrowserDomain(store.domain);
  const nameKey = statementMerchantKey(name);
  if (!nameKey || !domain) return null;
  const website = `https://${domain}`;
  const site = distinctWebsiteDomain(website);
  if (!site) return null;

  return withTransactionOn(db, async (tx) => {
    await enterVendorNameWrite(tx);
    const allRows = await tx
      .select({
        id: vendor.id,
        shortcode: vendor.shortcode,
        name: vendor.name,
        aliases: vendor.aliases,
        website: vendor.website,
        browserDomains: vendor.browserDomains,
        systemKey: vendor.systemKey,
        deletedAt: vendor.deletedAt,
      })
      .from(vendor);
    const rows = allRows.filter((row) => row.deletedAt === null);

    if (compactVendorNameCollisions(rows, name, new Set()).length > 0)
      return null;

    const exactNameMatches = rows.filter(
      (row) => statementMerchantKey(row.name) === nameKey,
    );
    const aliasMatches = rows.filter(
      (row) =>
        statementMerchantKey(row.name) !== nameKey &&
        row.aliases.some((alias) => statementMerchantKey(alias) === nameKey),
    );
    if (aliasMatches.length > 0 || exactNameMatches.length > 1) return null;

    const domainMatches = rows.filter((row) => matchesDomain(row, site));

    if (exactNameMatches.length === 1) {
      const existing = exactNameMatches[0]!;
      if (
        existing.systemKey !== null ||
        domainMatches.some((row) => row.id !== existing.id)
      )
        return null;
      if (distinctWebsiteDomain(existing.website) === site)
        return { id: existing.id, created: false };
      if (!existing.website?.trim() && existing.browserDomains.length === 0) {
        await patchEntityRows(
          tx,
          actor,
          {
            entity: "vendor",
            table: vendor,
            fields: [...entityFieldModels.vendor.audit, "notes"],
          },
          [existing.id],
          { website },
        );
        await recordChange(tx, { kind: "source", categories: ["vendor"] });
        return { id: existing.id, created: false };
      }
      return null;
    }

    if (domainMatches.length > 0) return null;

    // Never recreate a store Vendor the member previously deleted.
    if (
      allRows.some(
        (row) =>
          row.deletedAt !== null &&
          statementMerchantKey(row.name) === nameKey &&
          matchesDomain(row, site),
      )
    )
      return null;

    try {
      const id = await createAuditedDomainVendor(tx, actor, { name, domain });
      return id ? { id, created: true } : null;
    } catch (error) {
      if (error instanceof AppError && error.reason === "CONSTRAINT_VIOLATION")
        return null;
      throw error;
    }
  });
}
