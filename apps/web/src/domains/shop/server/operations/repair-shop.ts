import { externalAccountStub } from "~/server/generic/external-account/client";

import type { ShopOrders } from "../policy/read";
import { scrubRecord } from "../policy/scrub";

export async function searchRepairShop(
  partyId: string,
  query: string,
): Promise<ShopOrders | null> {
  const account = externalAccountStub("shop", partyId);
  if (!account || !(await account.status()).connected) return null;
  const result = await account.searchOrders({
    query,
    filters: { status: "all" },
    pagination: { limit: 10 },
  });
  return result.ok
    ? {
        ...result.data,
        orders: result.data.orders?.map(scrubRecord) ?? [],
      }
    : null;
}

export async function readLinkedShopOrder(
  partyId: string,
  id: string,
): Promise<ShopOrders | null> {
  const account = externalAccountStub("shop", partyId);
  if (!account || !(await account.status()).connected) return null;
  const result = await account.getOrder(id);
  return result.ok ? scrubRecord(result.data) : null;
}
