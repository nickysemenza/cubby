import type { VendorId, VendorShortcode } from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq, isNull } from "drizzle-orm";

import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import { vendorNamedSql } from "~/domains/vendor/server/repo/vendor-name-match";
import { enterVendorNameWrite } from "~/domains/vendor/server/repo/vendor-name-write";
import type { Database, DrizzleTransaction } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { vendor } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

export const GENERIC_BRAND_SYSTEM_KEY = "generic-unbranded";

/**
 * The one reading of an external brand claim: blank and "(unspecified)" name
 * no brand; the generic spellings name the generic system Vendor.
 */
export const parseBrandClaim = (raw: string | null | undefined) => {
  const name = raw?.trim();
  if (!name || name.toLowerCase() === "(unspecified)") return null;
  const generic = ["generic", "unbranded", "generic / unbranded"].includes(
    name.toLowerCase(),
  );
  return { name, generic };
};

function matchingBrands(
  db: RepositoryQueryInput,
  { name, generic }: NonNullable<ReturnType<typeof parseBrandClaim>>,
) {
  return repositoryQueries(db)
    .select({ id: vendor.id, shortcode: vendor.shortcode })
    .from(vendor)
    .where(
      and(
        notDeleted(vendor),
        generic
          ? eq(vendor.systemKey, GENERIC_BRAND_SYSTEM_KEY)
          : and(isNull(vendor.systemKey), vendorNamedSql(name)),
      ),
    )
    .limit(2);
}

// Automatic repairs can undo a brand link but cannot retire a new Vendor.
export async function needsProductBrandReview(
  db: Database,
  raw: string | undefined | null,
) {
  const claim = parseBrandClaim(raw);
  return claim !== null && (await matchingBrands(db, claim)).length !== 1;
}

/** The Brand Vendor a name already means, without creating one. */
export async function knownProductBrand(
  db: RepositoryQueryInput,
  raw: string,
): Promise<VendorId | null> {
  const claim = parseBrandClaim(raw);
  const matches = claim ? await matchingBrands(db, claim) : [];
  return matches.length === 1 ? matches[0]!.id : null;
}

/** External evidence names a marketed brand; ordinary domain writes use its reference. */
export async function resolveProductBrandName(
  db: Database,
  raw: string | null | undefined,
  options?: { existingOnly: boolean },
): Promise<VendorShortcode | null> {
  const claim = parseBrandClaim(raw);
  if (!claim) return null;
  const { name, generic } = claim;
  return withTransaction(db, async (tx) => {
    await enterVendorNameWrite(tx);
    if (!generic) {
      await advisoryXactLock(
        tx,
        "vendor-name",
        name.replace(/\s+/g, " ").toLowerCase(),
      );
    }
    const matches = await matchingBrands(tx, claim);
    if (matches.length > 1)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Brand name "${name}" is ambiguous; select the intended Vendor reference.`,
      );
    if (matches[0]) return parseShortcodeFor("vendor", matches[0].shortcode);
    if (generic)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "The system Generic / Unbranded brand is missing.",
      );
    if (options?.existingOnly)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Creating a brand requires review.",
      );
    const id = await findOrCreateVendor(tx, name, {
      website: null,
      brand: true,
    });
    const [created] = await tx
      .select({ shortcode: vendor.shortcode })
      .from(vendor)
      .where(eq(vendor.id, id))
      .limit(1);
    return parseShortcodeFor("vendor", created!.shortcode);
  });
}

export const resolveProductBrand = async (
  db: DrizzleTransaction,
  code: VendorShortcode | null | undefined,
): Promise<VendorId | null> => {
  if (!code) return null;
  // Hold the selected live identity through the Product write, so a concurrent
  // Vendor merge/delete cannot leave the new reference on a tombstone.
  const [row] = await db
    .select({ id: vendor.id })
    .from(vendor)
    .where(and(eq(vendor.shortcode, code), notDeleted(vendor)))
    .for("share");
  return row?.id ?? resolveOrThrow(db, "vendor", code);
};
