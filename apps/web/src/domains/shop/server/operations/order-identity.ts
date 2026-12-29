import type { PurchaseId } from "@cubby/schemas/identifiers";

import { purchaseForOrderAliases } from "~/domains/purchase-money/server/repo/order-aliases";
import { findErrorCause } from "~/lib/error-diagnostics";
import type { Database } from "~/server/db";
import { AppError } from "~/server/errors/app-error";

import { shopifyOrderAliases, type MappedShopOrder } from "../policy/order";
import { readShopSellerIdentifiers } from "../repo/shop-seller-identifiers";

export async function shopSellerIdentityConflict(
  db: Database,
  row: Pick<MappedShopOrder["row"], "shopifyShopId" | "myshopifyDomain">,
) {
  const { known } = await readShopSellerIdentifiers(db, row);
  return new Set(known.map(({ id }) => id)).size > 1;
}

export async function shopOrderAliasOwner(
  db: Database,
  row: Pick<MappedShopOrder["row"], "shopifyOrderId" | "orderStatusToken">,
) {
  try {
    const owner = await purchaseForOrderAliases(db, shopifyOrderAliases(row));
    return { owner, conflict: false } as const;
  } catch (error) {
    if (
      findErrorCause(
        error,
        (cause): cause is AppError =>
          cause instanceof AppError && cause.reason === "EXTERNAL_ID_CONFLICT",
      )
    )
      return { owner: null, conflict: true } as const;
    throw error;
  }
}

/** Identity conflicts hold associations; financial conflicts alone do not. */
export async function shopIdentityConflict(
  db: Database,
  row: Pick<
    MappedShopOrder["row"],
    "shopifyShopId" | "myshopifyDomain" | "shopifyOrderId" | "orderStatusToken"
  >,
  linkedPurchaseId: PurchaseId | null,
  allowUnlinkedAlias = false,
) {
  if (await shopSellerIdentityConflict(db, row)) return true;
  const { owner, conflict } = await shopOrderAliasOwner(db, row);
  return (
    conflict ||
    Boolean(
      owner &&
      owner !== linkedPurchaseId &&
      !(allowUnlinkedAlias && !linkedPurchaseId),
    )
  );
}
