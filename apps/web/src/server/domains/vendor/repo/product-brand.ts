import type { VendorId, VendorShortcode } from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq, isNull } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { vendor } from "~/server/db/schema";
import { findOrCreateVendor } from "~/server/domains/vendor/repo/vendor";
import { vendorNamedSql } from "~/server/domains/vendor/repo/vendor-name-match";
import { enterVendorNameWrite } from "~/server/domains/vendor/repo/vendor-name-write";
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

/** External evidence names a marketed brand; ordinary domain writes use its reference. */
export async function resolveProductBrandName(
  db: Database,
  raw: string | null | undefined,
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
    const matches = await tx
      .select({ id: vendor.id, shortcode: vendor.shortcode })
      .from(vendor)
      .where(
        and(
          notDeleted(vendor),
          generic
            ? eq(vendor.systemKey, GENERIC_BRAND_SYSTEM_KEY)
            : and(isNull(vendor.systemKey), vendorNamedSql(name)),
        ),
      );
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
