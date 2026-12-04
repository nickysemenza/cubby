import { statementMerchantKey } from "@cubby/schemas/statement-answers";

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

export function distinctVendorPairs(
  rows: readonly {
    id: string;
    at: Date;
    subject: string;
    other: string | null;
    kind: string;
  }[],
) {
  const keys = new Map<string, string>();
  for (const row of [...rows].sort(
    (a, b) => b.at.getTime() - a.at.getTime() || b.id.localeCompare(a.id),
  )) {
    if (!row.other) continue;
    const key = `${row.subject}|${row.other}`;
    if (!keys.has(key)) keys.set(key, row.kind);
  }
  return new Set(
    [...keys].filter(([, kind]) => kind === "distinct").map(([key]) => key),
  );
}
