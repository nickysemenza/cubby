import {
  compactStatementMerchantKey,
  MIN_COMPACT_MERCHANT_KEY_LENGTH,
  statementMerchantKey,
} from "@cubby/schemas/statement-answers";

export const vendorPair = (left: string, right: string): [string, string] =>
  left < right
    ? [`vendor:${left}`, `vendor:${right}`]
    : [`vendor:${right}`, `vendor:${left}`];

type VendorKeyRow = {
  id: string;
  name: string;
  shortcode: string;
  aliases: readonly string[];
};

/** Whitespace- and punctuation-stripped Vendor label key for spacing/punctuation collision checks. */
export const compactVendorNameKey = (name: string): string =>
  compactStatementMerchantKey(name);

/**
 * True when two labels differ by whitespace or punctuation alone (never exact
 * `statementMerchantKey` matches) and have enough alphanumeric characters to
 * be a probable spelling duplicate (e.g., "Acme Ofwidgets" vs "Acme of Widgets").
 */
export function isCompactVendorNameCollision(
  left: string,
  right: string,
): boolean {
  const leftKey = statementMerchantKey(left);
  const rightKey = statementMerchantKey(right);
  if (!leftKey || !rightKey || leftKey === rightKey) return false;
  const leftCompact = compactVendorNameKey(left);
  if (leftCompact.length < MIN_COMPACT_MERCHANT_KEY_LENGTH) return false;
  return leftCompact === compactVendorNameKey(right);
}

/**
 * Live Vendors whose name or alias collides with `name` once whitespace and
 * punctuation are stripped, excluding exact `statementMerchantKey` matches,
 * cleared shortcodes, and pairs already decided distinct.
 */
export function compactVendorNameCollisions<Row extends VendorKeyRow>(
  rows: readonly Row[],
  name: string,
  distinct: ReadonlySet<string>,
  cleared: readonly string[] = [],
  excludeId?: string,
): Row[] {
  const exactKey = statementMerchantKey(name);
  const compactKey = compactVendorNameKey(name);
  if (!exactKey || compactKey.length < MIN_COMPACT_MERCHANT_KEY_LENGTH) {
    return [];
  }
  return rows.filter((row) => {
    if (excludeId && row.id === excludeId) return false;
    if (cleared.includes(row.shortcode)) return false;
    if (excludeId && distinct.has(vendorPair(excludeId, row.id).join("|"))) {
      return false;
    }
    const labels = [row.name, ...row.aliases];
    if (labels.some((label) => statementMerchantKey(label) === exactKey)) {
      return false;
    }
    return labels.some((label) => compactVendorNameKey(label) === compactKey);
  });
}

export function preferredVendor<Row extends { name: string }>(
  rows: readonly Row[],
  name: string,
) {
  return (
    rows.find((row) => row.name === name.trim()) ??
    (rows.length === 1 ? rows[0] : undefined)
  );
}

export function vendorNameResolution<Row extends VendorKeyRow>(
  rows: readonly Row[],
  name: string,
  distinct: ReadonlySet<string>,
  cleared: readonly string[] = [],
  options: { allowLoose?: boolean } = {},
):
  | { kind: "match"; row: Row }
  | { kind: "ambiguous"; candidates: Row[] }
  | { kind: "none" } {
  const key = statementMerchantKey(name);
  const candidates = rows.filter(
    (row) =>
      !cleared.includes(row.shortcode) &&
      [row.name, ...row.aliases].some(
        (label) => statementMerchantKey(label) === key,
      ),
  );
  if (!candidates.length) return { kind: "none" };
  if (options.allowLoose !== false) {
    const preferred = preferredVendor(candidates, name);
    if (preferred) return { kind: "match", row: preferred };
    const remaining = candidates.filter(
      (row) =>
        !candidates.some(
          (other) =>
            row.id !== other.id &&
            statementMerchantKey(other.name) === key &&
            distinct.has(vendorPair(other.id, row.id).join("|")),
        ),
    );
    if (remaining.length === 1 && remaining[0])
      return { kind: "match", row: remaining[0] };
  }
  return { kind: "ambiguous", candidates };
}

/**
 * Resolves exact name/alias matches first, then surfaces probable compact-name
 * (spacing/punctuation) collisions without auto-merging unverified Vendors.
 */
export function vendorDescriptorResolution<Row extends VendorKeyRow>(
  rows: readonly Row[],
  name: string,
  distinct: ReadonlySet<string>,
  cleared: readonly string[] = [],
  options: { allowLoose?: boolean; excludeId?: string } = {},
):
  | { kind: "match"; row: Row }
  | { kind: "ambiguous"; candidates: Row[] }
  | { kind: "collision"; candidates: Row[] }
  | { kind: "none" } {
  const exact = vendorNameResolution(rows, name, distinct, cleared, options);
  if (exact.kind !== "none") return exact;
  const collisions = compactVendorNameCollisions(
    rows,
    name,
    distinct,
    cleared,
    options.excludeId,
  );
  return collisions.length
    ? { kind: "collision", candidates: collisions }
    : { kind: "none" };
}
