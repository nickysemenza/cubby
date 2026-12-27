import { statementMerchantKey } from "@cubby/schemas/statement-answers";

import {
  compactVendorNameCollisions,
  vendorNameResolution,
} from "~/domains/vendor/server/policy/vendor-identity";
import { merchantVendorInferenceFor } from "~/domains/vendor/server/repo/merchant-vendor-inference";
import { readDistinctVendorPairs } from "~/domains/vendor/server/repo/vendor-name-match";
import type { Database, DrizzleTransaction } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { vendor } from "~/server/db/schema";

function merchantNameTokens(value: string): string {
  return value.match(/[\p{L}\p{N}]+/gu)?.join(" ") ?? "";
}

export function merchantTextNamesVendor(
  txMerchant: string | null | undefined,
  txRawDescription: string | null | undefined,
  names: readonly (string | null | undefined)[],
): boolean {
  const merchant = statementMerchantKey(txMerchant ?? txRawDescription ?? "");
  if (!merchant) return false;
  const paddedMerchant = ` ${merchantNameTokens(merchant)} `;
  return names.some((raw) => {
    if (!raw) return false;
    const key = statementMerchantKey(raw);
    const tokens = merchantNameTokens(key);
    return (
      tokens.replaceAll(" ", "").length >= 4 &&
      paddedMerchant.includes(` ${tokens} `)
    );
  });
}

type LiveVendorIdentityRow = {
  id: string;
  name: string;
  shortcode: string;
  aliases: string[];
};

export type MerchantConfirmationContext = {
  liveVendors: readonly LiveVendorIdentityRow[];
  distinctVendors: ReadonlySet<string>;
};

export async function loadMerchantConfirmationContext(
  tx: Database | DrizzleTransaction,
): Promise<MerchantConfirmationContext> {
  const [liveVendors, distinctVendors] = await Promise.all([
    repositoryQueries(tx)
      .select({
        id: vendor.id,
        name: vendor.name,
        shortcode: vendor.shortcode,
        aliases: vendor.aliases,
      })
      .from(vendor)
      .where(notDeleted(vendor)),
    readDistinctVendorPairs(tx),
  ]);
  return { liveVendors, distinctVendors };
}

/**
 * Centralized merchant-confirmation policy for all settlement writers.
 *
 * Rules:
 * 1. Explicit `requested: false` always returns `false`.
 * 2. When a transaction's merchant is already linked to or conflicts with a
 *    different Vendor (exact name/alias match, compact-name collision, or
 *    inferred merchant history), NEVER allow `confirmsMerchant: true` — even
 *    if explicitly requested or defaulted by a member action.
 * 3. When a merchant has unresolved/ambiguous history or unmatched merchant
 *    text (e.g., card last-4 + timing links, portal charges, or generic
 *    descriptors), require independent merchant-identity agreement with the
 *    target Vendor before returning `true`; otherwise return explicit `false`.
 */
export async function resolveAllocationConfirmsMerchant(
  tx: Database | DrizzleTransaction,
  input: {
    merchant: string | null | undefined;
    rawDescription?: string | null;
    targetVendorId: string | null;
    requested?: boolean;
    context?: MerchantConfirmationContext;
  },
): Promise<boolean> {
  if (input.requested === false) return false;
  if (!input.targetVendorId) return false;
  const merchant = input.merchant?.trim() ?? "";
  if (!merchant) return false;

  const [context, inferred] = await Promise.all([
    input.context
      ? Promise.resolve(input.context)
      : loadMerchantConfirmationContext(tx),
    merchantVendorInferenceFor(tx, merchant),
  ]);

  const targetVendor = context.liveVendors.find(
    (row) => row.id === input.targetVendorId,
  );
  if (!targetVendor) return false;

  const nameMatch = vendorNameResolution(
    context.liveVendors,
    merchant,
    context.distinctVendors,
  );
  if (nameMatch.kind === "ambiguous") return false;
  if (nameMatch.kind === "match" && nameMatch.row.id !== targetVendor.id) {
    return false;
  }

  if (inferred.status === "ambiguous") return false;
  if (
    inferred.status === "suggested" &&
    inferred.candidates[0]?.vendorId !== targetVendor.shortcode
  ) {
    return false;
  }

  const compactCollisions = compactVendorNameCollisions(
    context.liveVendors,
    merchant,
    context.distinctVendors,
  );
  if (compactCollisions.some((row) => row.id !== targetVendor.id)) {
    return false;
  }

  // Require independent merchant-identity agreement with the target Vendor:
  // exact Vendor name/alias match, confirmed single-Vendor inference history,
  // or statement merchant text that explicitly names the target Vendor.
  if (nameMatch.kind === "match" && nameMatch.row.id === targetVendor.id) {
    return true;
  }
  if (
    inferred.status === "suggested" &&
    inferred.candidates[0]?.vendorId === targetVendor.shortcode
  ) {
    return true;
  }
  return merchantTextNamesVendor(merchant, input.rawDescription, [
    targetVendor.name,
    ...targetVendor.aliases,
  ]);
}
