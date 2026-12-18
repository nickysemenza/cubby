// Pi's direct tool renders one JSON line. Keep ordinary pages below its
// 50 KiB default and reserve half the page for evidence and envelope fields.
export const repairPageBytes = 44 * 1024;

// Select the prefix before fetching line evidence or catalog candidates.
// The transport can still return one large purchase under its hard ceiling.
export function accountIndex<
  T extends { shortcode: string; orderId: string | null },
>(rows: T[], total: number) {
  const encoder = new TextEncoder();
  const purchases: T[] = [];
  const knownOrderIds = new Set<string>();
  let used = 0;
  for (const row of rows) {
    const id = row.orderId?.trim();
    used += encoder.encode(JSON.stringify([row, id])).byteLength;
    if (purchases.length && used > repairPageBytes / 2) break;
    purchases.push(row);
    if (id) knownOrderIds.add(id);
  }
  const remainingPurchases = total - purchases.length;
  return {
    purchases,
    knownOrderIds: [...knownOrderIds],
    remainingPurchases,
    nextAfterPurchase:
      remainingPurchases > 0 ? purchases.at(-1)!.shortcode : null,
  };
}
