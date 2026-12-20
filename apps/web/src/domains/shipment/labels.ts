/**
 * A shipment's human display name, derived from its purchase/products, optional
 * custom description, vendor, and carrier — never embedding raw tracking numbers.
 */
export type ShipmentDisplayNameInput = {
  name?: string | null;
  vendorName?: string | null;
  carrierName?: string | null;
  trackingNumber?: string | null;
  productNames?: readonly string[];
};

export const AUTO_PLACEHOLDER_PATTERN =
  /^(?:Package|USPS|UPS|FedEx|DHL|OnTrac|LaserShip|Amazon|Amazon Shipping|Amazon Logistics|UniUni|GOFO|OSM Worldwide|Veho|SpeedX|Cirro)\s*·\s*[A-Z0-9-]{6,}$/iu;

export const shipmentPlaceholders = ["package", "amazon", "amazon package"];
const PLACEHOLDER_EXACT = new Set(shipmentPlaceholders);

/**
 * Legacy intake wrote `Carrier · <tracking>` or `"Package"` into `Shipment.name`
 * whenever no custom description existed. Those placeholders carry nothing that
 * `carrierId` and `trackingNumber` do not already hold, so display helpers skip them.
 */
export function isPlaceholderShipmentName(
  name: string | null | undefined,
  context: {
    carrierName?: string | null;
    trackingNumber?: string | null;
  } = {},
): boolean {
  const trimmed = name?.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  if (PLACEHOLDER_EXACT.has(lower)) return true;
  const carrier = context.carrierName?.trim();
  if (carrier) {
    const carrierLower = carrier.toLowerCase();
    if (lower === carrierLower || lower === `${carrierLower} package`)
      return true;
  }
  const tracking = context.trackingNumber?.trim();
  if (tracking && trimmed.includes(tracking)) return true;
  return AUTO_PLACEHOLDER_PATTERN.test(trimmed);
}

/**
 * Compact display ladder shared across calendar cards, record pills, tables,
 * Swift lists, Live Activity, and MCP reads:
 * 1. Vendor · Product (or Vendor · N items) when linked products are known
 * 2. Custom non-placeholder `name` (prefixed with vendor if distinct)
 * 3. Vendor name
 * 4. Linked products without a vendor
 * 5. `<Carrier> package`
 * 6. `Package`
 */
export function shipmentDisplayName(input: ShipmentDisplayNameInput): string {
  const vendor = input.vendorName?.trim() || null;
  const carrier = input.carrierName?.trim() || null;
  const products = (input.productNames ?? [])
    .map((name) => name.trim())
    .filter(Boolean);

  if (vendor && products.length > 0) {
    return products.length === 1
      ? `${vendor} · ${products[0]}`
      : `${vendor} · ${products.length} items`;
  }

  const customName = isPlaceholderShipmentName(input.name, {
    carrierName: carrier,
    trackingNumber: input.trackingNumber,
  })
    ? null
    : (input.name?.trim() ?? null);

  if (customName) {
    if (vendor && !customName.toLowerCase().startsWith(vendor.toLowerCase())) {
      return `${vendor} · ${customName}`;
    }
    return customName;
  }

  if (vendor) return vendor;

  if (products.length > 0) {
    return products.length === 1 ? products[0]! : `${products.length} items`;
  }

  if (carrier) return `${carrier} package`;

  return "Package";
}

/**
 * Short tail of a tracking number for narrow calendar cells, where people and
 * carriers match on the final digits rather than the shared carrier prefix.
 */
export function compactTrackingNumber(
  trackingNumber: string | null | undefined,
  tailLength = 7,
): string | null {
  const trimmed = trackingNumber?.trim();
  if (!trimmed) return null;
  if (trimmed.length <= tailLength + 2) return trimmed;
  return `…${trimmed.slice(-tailLength)}`;
}
