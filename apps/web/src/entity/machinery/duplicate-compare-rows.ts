import type { Entity } from "@cubby/schemas/entity";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { FinancialReconciliationSummary } from "@cubby/schemas/financial-reconciliation";
import type { NeedsYouQuestionWire } from "@cubby/schemas/needs-you";
import { countLabel } from "@cubby/schemas/values/pluralize";

import { comparedRefs } from "~/entity/machinery/needs-you-parts";
import type { EntityListResultByEntity } from "~/entity/model/list-contracts";
import { plainDateDaysBetween } from "~/lib/household-date";
import { formatCount, formatCurrency } from "~/lib/number-format";

const COMPARE_ENTITIES = [
  "purchase",
  "financialTransaction",
  "product",
  "vendor",
] as const;

export type CompareEntity = (typeof COMPARE_ENTITIES)[number];

const isCompareEntity = (entity: Entity): entity is CompareEntity =>
  COMPARE_ENTITIES.some((candidate) => candidate === entity);

export type PurchaseCompareRecord =
  EntityListResultByEntity["purchase"]["items"][number];
export type FinancialTransactionCompareRecord =
  EntityListResultByEntity["financialTransaction"]["items"][number];
export type ProductCompareRecord =
  EntityListResultByEntity["product"]["items"][number];
export type VendorCompareRecord =
  EntityListResultByEntity["vendor"]["items"][number];
export type LinkedExpenseRecord =
  EntityListResultByEntity["expense"]["items"][number];

export type CompareRecordByEntity = {
  purchase: PurchaseCompareRecord;
  financialTransaction: FinancialTransactionCompareRecord;
  product: ProductCompareRecord;
  vendor: VendorCompareRecord;
};

type CompareListItem =
  | { kind: "text"; text: string }
  | {
      kind: "ref";
      entity: Entity;
      id: string;
      label?: string | null;
      trailing?: string;
      detail?: string;
    };

export type CompareCellValue =
  | { kind: "empty" }
  | { kind: "unavailable" }
  | { kind: "text"; text: string; mono?: boolean }
  | { kind: "date"; iso: string; note?: string }
  | { kind: "currency"; amount: number; note?: string }
  | {
      kind: "badge";
      label: string;
      tone: "positive" | "warning" | "destructive" | "secondary" | "info";
    }
  | {
      kind: "ref";
      entity: Entity;
      id: string;
      label?: string | null;
      note?: string;
    }
  | {
      kind: "list";
      items: readonly CompareListItem[];
      truncated?: boolean;
    };

export type CompareRow = {
  id: string;
  label: string;
  cells: readonly CompareCellValue[];
  differs: boolean;
  /** True when differing values block or endanger a merge (e.g. purchaser override, vendor, account, both allocated). */
  conflict: boolean;
};

export type PurchaseLinkedEvidence = {
  expensesByPurchaseId: ReadonlyMap<string, readonly LinkedExpenseRecord[]>;
  transactionsByPurchaseId: ReadonlyMap<
    string,
    readonly FinancialTransactionCompareRecord[]
  >;
  expensesTruncated: boolean;
  transactionsTruncated: boolean;
  loaded: boolean;
};

/**
 * Returns the shared supported entity when every compared record on a
 * `duplicate_or_conflict` question has the same compare-capable entity kind.
 * Heterogeneous comparisons (e.g. email vs purchase, statement row vs bank
 * transaction) return null and retain the standard pill presentation.
 */
export function sameCompareEntity(
  item: NeedsYouQuestionWire,
): CompareEntity | null {
  if (item.kind !== "duplicate_or_conflict") return null;
  const refs = comparedRefs(item);
  if (refs.length === 0) return null;
  if (!isCompareEntity(item.primaryRef.entity)) return null;
  const entity = item.primaryRef.entity;
  return refs.every((ref) => ref.entity === entity) ? entity : null;
}

type CellSpec = {
  cell: CompareCellValue;
  /**
   * Canonical key for equality checks:
   * - `null` means genuinely empty on a loaded record
   * - `undefined` means unavailable (loading, missing, or truncated)
   * - `string` is a normalized comparable value
   */
  canonical: string | null | undefined;
};

const emptyCell = (): CellSpec => ({
  cell: { kind: "empty" },
  canonical: null,
});
const unavailableCell = (): CellSpec => ({
  cell: { kind: "unavailable" },
  canonical: undefined,
});

const normText = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
};

const normKey = (value: string): string =>
  value.trim().replace(/\s+/gu, " ").toLowerCase();

const stringSetKey = (values: readonly string[]) =>
  JSON.stringify([...new Set(values.map(normKey))].sort());

function textCell(
  value: string | null | undefined,
  options?: { mono?: boolean },
): CellSpec {
  const clean = normText(value);
  if (!clean) return emptyCell();
  return {
    cell: { kind: "text", text: clean, mono: options?.mono },
    canonical: normKey(clean),
  };
}

function refCell(
  entity: Entity,
  id: string | null | undefined,
  options?: { label?: string | null; note?: string },
): CellSpec {
  const clean = normText(id);
  if (!clean) return emptyCell();
  return {
    cell: {
      kind: "ref",
      entity,
      id: clean,
      label: options?.label,
      note: options?.note,
    },
    canonical: `${entity}:${clean}`,
  };
}

function currencyCell(amount: number | null | undefined): CellSpec {
  if (amount == null || Number.isNaN(amount)) return emptyCell();
  return {
    cell: { kind: "currency", amount },
    // oxlint-disable-next-line cubby/no-raw-to-fixed -- canonical dedupe equality key
    canonical: amount.toFixed(2),
  };
}

function makeRow(
  id: string,
  label: string,
  specs: readonly CellSpec[],
  options?: { conflict?: boolean; keepWhenUnavailable?: boolean },
): CompareRow | null {
  // Skip rows empty everywhere. Keep rows with at least one rendered value
  // (even when truncated), or explicit unavailable rows when requested.
  const anyPresent = specs.some(
    (spec) => spec.cell.kind !== "empty" && spec.cell.kind !== "unavailable",
  );
  const anyUnavailable = specs.some((spec) => spec.canonical === undefined);
  if (!anyPresent && !(options?.keepWhenUnavailable && anyUnavailable))
    return null;

  let differs = anyUnavailable;
  if (!differs) {
    const first = specs[0]?.canonical;
    differs = specs.some((spec) => spec.canonical !== first);
  }
  return {
    id,
    label,
    cells: specs.map((spec) => spec.cell),
    differs,
    conflict: Boolean(options?.conflict && differs),
  };
}

function sortRows(rows: readonly (CompareRow | null)[]): CompareRow[] {
  const present = rows.filter((row): row is CompareRow => row !== null);
  const conflicts: CompareRow[] = [];
  const diffs: CompareRow[] = [];
  const matching: CompareRow[] = [];
  for (const row of present) {
    if (row.conflict) conflicts.push(row);
    else if (row.differs) diffs.push(row);
    else matching.push(row);
  }
  return [...conflicts, ...diffs, ...matching];
}

function hasDistinctNonNull(
  values: readonly (string | null | undefined)[],
): boolean {
  const defined = new Set<string>();
  for (const value of values) {
    const clean = normText(value);
    if (clean) defined.add(normKey(clean));
  }
  return defined.size > 1;
}

function settlementTone(
  status: FinancialReconciliationSummary["status"] | undefined,
): "positive" | "warning" | "destructive" | "secondary" {
  switch (status) {
    case "match":
      return "positive";
    case "mismatch":
      return "destructive";
    case "pending":
    case "partly_settled":
      return "warning";
    default:
      return "secondary";
  }
}

function formatDayDelta(
  baseDate: string,
  otherDate: string,
): string | undefined {
  try {
    const days = plainDateDaysBetween(baseDate, otherDate);
    if (days === 0) return undefined;
    const abs = Math.abs(days);
    return days < 0
      ? `${formatCount(abs)}d earlier`
      : `${formatCount(abs)}d later`;
  } catch {
    return undefined;
  }
}

export function buildPurchaseCompareRows(
  records: readonly (PurchaseCompareRecord | null | undefined)[],
  linked?: PurchaseLinkedEvidence,
): CompareRow[] {
  const map = (
    fn: (record: PurchaseCompareRecord, index: number) => CellSpec,
  ) =>
    records.map((record, index) =>
      record ? fn(record, index) : unavailableCell(),
    );

  const baseDate = records[0]?.date ?? null;
  const purchaserConflict = hasDistinctNonNull(
    records.map((record) => record?.purchaserOverrideId),
  );
  const vendorConflict = hasDistinctNonNull(
    records.map((record) =>
      record ? fieldValueOf(record.fields.vendorId) : null,
    ),
  );
  const orderIdConflict = hasDistinctNonNull(
    records.map((record) => record?.orderId),
  );

  const rows: (CompareRow | null)[] = [
    makeRow(
      "purchaser",
      "Paid by",
      map((record) =>
        refCell("ledgerParty", record.purchaserId, {
          note:
            record.purchaserOverrideId &&
            record.purchaserOverrideId === record.purchaserId
              ? undefined
              : record.purchaserId
                ? "inferred"
                : undefined,
        }),
      ),
      { conflict: purchaserConflict },
    ),
    makeRow(
      "settlement",
      "Settlement",
      map((record) => {
        const label = normText(
          fieldValueOf(record.fields.financialReconciliationLabel),
        );
        const rec = fieldValueOf(record.fields.financialReconciliation);
        const text = label ?? rec?.status;
        if (!text) return emptyCell();
        const canonical = rec
          ? `${rec.status}:${rec.transactionCount}:${rec.postedTotal}`
          : normKey(text);
        return {
          cell: {
            kind: "badge",
            label: text,
            tone: settlementTone(rec?.status),
          },
          canonical,
        };
      }),
    ),
    makeRow(
      "date",
      "Date",
      map((record, index) => {
        const iso = normText(record.date);
        if (!iso) return emptyCell();
        const note =
          index > 0 && baseDate ? formatDayDelta(baseDate, iso) : undefined;
        return { cell: { kind: "date", iso, note }, canonical: iso };
      }),
    ),
    makeRow(
      "label",
      "Label",
      map((record) => textCell(record.displayLabel)),
    ),
    makeRow(
      "orderId",
      "Order ID",
      map((record) => textCell(record.orderId, { mono: true })),
      { conflict: orderIdConflict },
    ),
    makeRow(
      "vendor",
      "Vendor",
      map((record) => {
        const vendorId = fieldValueOf(record.fields.vendorId);
        if (vendorId) {
          return refCell("vendor", vendorId, { label: record.vendorName });
        }
        return textCell(record.vendorName);
      }),
      { conflict: vendorConflict },
    ),
    makeRow(
      "statedTotal",
      "Stated total",
      map((record) => currencyCell(record.statedTotal)),
    ),
    makeRow(
      "expenseTotal",
      "Expense total",
      map((record) => {
        const total = fieldValueOf(record.fields.expenseTotal);
        const count = fieldValueOf(record.fields.expenseCount);
        if (total == null || Number.isNaN(total)) return emptyCell();
        const note =
          count != null && count > 0
            ? countLabel(count, "line", { formatted: true })
            : undefined;
        return {
          cell: { kind: "currency", amount: total, note },
          // oxlint-disable-next-line cubby/no-raw-to-fixed -- canonical dedupe equality key
          canonical: `${total.toFixed(2)}:${count ?? ""}`,
        };
      }),
    ),
    makeRow(
      "category",
      "Category",
      map((record) => {
        const summary = fieldValueOf(record.fields.spendingCategorySummary);
        if (!summary || summary.categories.length === 0) return emptyCell();
        const names = summary.categories
          .map((cat) => cat.name.trim())
          .filter(Boolean);
        if (names.length === 0) return emptyCell();
        const canonical = stringSetKey(names);
        return {
          cell: { kind: "text", text: names.join(", ") },
          canonical,
        };
      }),
    ),
    makeRow(
      "project",
      "Project",
      map((record) =>
        refCell("project", fieldValueOf(record.fields.defaultProjectId)),
      ),
    ),
    makeRow(
      "expenses",
      "Expenses",
      map((record) => {
        if (!linked?.loaded) return emptyCell();
        const list = linked.expensesByPurchaseId.get(record.id) ?? [];
        if (list.length === 0) {
          return linked.expensesTruncated ? unavailableCell() : emptyCell();
        }
        const items: CompareListItem[] = list.map((exp) => ({
          kind: "ref",
          entity: "expense",
          id: exp.id,
          label: exp.name,
          trailing: exp.cost != null ? formatCurrency(exp.cost) : undefined,
        }));
        const canonical = list
          .map((exp) => `${normKey(exp.name)}:${exp.cost ?? ""}`)
          .sort()
          .join("|");
        return {
          cell: { kind: "list", items, truncated: linked.expensesTruncated },
          canonical: linked.expensesTruncated ? undefined : canonical,
        };
      }),
      {
        keepWhenUnavailable: Boolean(
          linked?.loaded && linked.expensesTruncated,
        ),
      },
    ),
    makeRow(
      "account",
      "Account",
      map((record) => {
        if (!linked?.loaded) return emptyCell();
        const list = linked.transactionsByPurchaseId.get(record.id) ?? [];
        const accounts = new Map<string, string | null>();
        for (const tx of list) {
          const accountId = normText(tx.accountId);
          if (!accountId || accounts.has(accountId)) continue;
          accounts.set(accountId, normText(tx.accountName));
        }
        if (accounts.size === 0) {
          return linked.transactionsTruncated ? unavailableCell() : emptyCell();
        }
        const entries = [...accounts.entries()].sort((a, b) =>
          a[0].localeCompare(b[0]),
        );
        if (entries.length === 1 && !linked.transactionsTruncated) {
          const [accountId, accountName] = entries[0]!;
          return refCell("financialAccount", accountId, {
            label: accountName,
          });
        }
        const items: CompareListItem[] = entries.map(([accountId, name]) => ({
          kind: "ref",
          entity: "financialAccount",
          id: accountId,
          label: name,
        }));
        return {
          cell: {
            kind: "list",
            items,
            truncated: linked.transactionsTruncated,
          },
          canonical: linked.transactionsTruncated
            ? undefined
            : entries.map(([accountId]) => accountId).join("|"),
        };
      }),
      {
        conflict:
          Boolean(linked?.loaded) &&
          hasDistinctNonNull(
            records.flatMap((record) =>
              record
                ? (linked?.transactionsByPurchaseId.get(record.id) ?? []).map(
                    (tx) => tx.accountId,
                  )
                : [],
            ),
          ),
      },
    ),
    makeRow(
      "transactions",
      "Bank txns",
      map((record) => {
        if (!linked?.loaded) return emptyCell();
        const list = linked.transactionsByPurchaseId.get(record.id) ?? [];
        if (list.length === 0) {
          return linked.transactionsTruncated ? unavailableCell() : emptyCell();
        }
        const purchaseDate = normText(record.date);
        const items: CompareListItem[] = list.map((tx) => {
          const merchant = normText(fieldValueOf(tx.fields.merchant));
          const rawDesc = normText(tx.rawDescription);
          const label = merchant ?? rawDesc ?? tx.id;
          const slice = tx.allocations.find(
            (allocation) => allocation.purchaseId === record.id,
          );
          const trailing =
            slice && tx.allocations.length > 1
              ? `${formatCurrency(slice.amount)} of ${formatCurrency(tx.amount)}`
              : formatCurrency(tx.amount);
          const detailParts: string[] = [];
          const txDate = normText(tx.transactionDate ?? tx.postedDate);
          if (txDate && txDate !== purchaseDate) {
            detailParts.push(txDate);
          }
          if (rawDesc && merchant && normKey(rawDesc) !== normKey(merchant)) {
            detailParts.push(rawDesc);
          }
          return {
            kind: "ref",
            entity: "financialTransaction",
            id: tx.id,
            label,
            trailing,
            ...(detailParts.length > 0
              ? { detail: detailParts.join(" · ") }
              : {}),
          };
        });
        const canonical = list
          .map((tx) => {
            const slice = tx.allocations.find(
              (allocation) => allocation.purchaseId === record.id,
            );
            const allocated = slice ? slice.amount : tx.amount;
            // oxlint-disable-next-line cubby/no-raw-to-fixed -- canonical dedupe equality key
            return `${tx.id}:${allocated.toFixed(2)}:${tx.amount.toFixed(2)}`;
          })
          .sort()
          .join("|");
        return {
          cell: {
            kind: "list",
            items,
            truncated: linked.transactionsTruncated,
          },
          canonical: linked.transactionsTruncated ? undefined : canonical,
        };
      }),
      {
        keepWhenUnavailable: Boolean(
          linked?.loaded && linked.transactionsTruncated,
        ),
      },
    ),
    makeRow(
      "emails",
      "Emails",
      map((record) => {
        const list = record.emails ?? [];
        if (list.length === 0) return emptyCell();
        const items: CompareListItem[] = list.map((mail) => ({
          kind: "ref",
          entity: "email",
          id: mail.id,
          label: mail.name,
        }));
        const canonical = list
          .map((mail) => mail.id)
          .sort()
          .join("|");
        return {
          cell: { kind: "list", items },
          canonical,
        };
      }),
    ),
    makeRow(
      "shipments",
      "Shipments",
      map((record) => {
        const list = record.shipments ?? [];
        if (list.length === 0) return emptyCell();
        const items: CompareListItem[] = list.map((parcel) => ({
          kind: "ref",
          entity: "shipment",
          id: parcel.id,
          label: parcel.name,
        }));
        const canonical = list
          .map((parcel) => parcel.id)
          .sort()
          .join("|");
        return {
          cell: { kind: "list", items },
          canonical,
        };
      }),
    ),
    makeRow(
      "notes",
      "Notes",
      map((record) => textCell(record.notes)),
    ),
  ];

  return sortRows(rows);
}

export function buildFinancialTransactionCompareRows(
  records: readonly (FinancialTransactionCompareRecord | null | undefined)[],
): CompareRow[] {
  const map = (
    fn: (record: FinancialTransactionCompareRecord, index: number) => CellSpec,
  ) =>
    records.map((record, index) =>
      record ? fn(record, index) : unavailableCell(),
    );

  const baseDate =
    records[0]?.postedDate ?? records[0]?.transactionDate ?? null;
  const accountConflict = hasDistinctNonNull(
    records.map((record) => record?.accountId),
  );
  const bothAllocated =
    records.filter((record) => (record?.allocations.length ?? 0) > 0).length >
    1;

  const rows: (CompareRow | null)[] = [
    makeRow(
      "account",
      "Account",
      map((record) =>
        refCell("financialAccount", record.accountId, {
          label: record.accountName,
        }),
      ),
      { conflict: accountConflict },
    ),
    makeRow(
      "merchant",
      "Merchant",
      map((record) => textCell(fieldValueOf(record.fields.merchant))),
    ),
    makeRow(
      "amount",
      "Amount",
      map((record) => currencyCell(record.amount)),
    ),
    makeRow(
      "date",
      "Date",
      map((record, index) => {
        const iso = normText(record.postedDate ?? record.transactionDate);
        if (!iso) return emptyCell();
        const notes: string[] = [];
        if (
          record.postedDate &&
          record.transactionDate &&
          record.postedDate !== record.transactionDate
        ) {
          notes.push(`tx ${record.transactionDate}`);
        }
        if (index > 0 && baseDate) {
          const delta = formatDayDelta(baseDate, iso);
          if (delta) notes.push(delta);
        }
        return {
          cell: {
            kind: "date",
            iso,
            note: notes.length > 0 ? notes.join(" · ") : undefined,
          },
          canonical: `${iso}:${normText(record.transactionDate) ?? ""}`,
        };
      }),
    ),
    makeRow(
      "status",
      "Status",
      map((record) => {
        const parts = [record.status, record.proofTier].filter(Boolean);
        const label = parts.join(" · ");
        return {
          cell: {
            kind: "badge",
            label,
            tone: record.status === "posted" ? "positive" : "warning",
          },
          canonical: normKey(label),
        };
      }),
    ),
    makeRow(
      "allocations",
      "Allocated to",
      map((record) => {
        if (record.allocations.length === 0) return emptyCell();
        const items: CompareListItem[] = record.allocations.map(
          (allocation) => ({
            kind: "ref",
            entity: "purchase",
            id: allocation.purchaseId,
            trailing: formatCurrency(allocation.amount),
          }),
        );
        const canonical = record.allocations
          .map((allocation) => `${allocation.purchaseId}:${allocation.amount}`)
          .sort()
          .join("|");
        return { cell: { kind: "list", items }, canonical };
      }),
      { conflict: bothAllocated },
    ),
    makeRow(
      "sources",
      "Sources",
      map((record) => textCell(fieldValueOf(record.fields.sourceRefsLabel))),
    ),
    makeRow(
      "rawDescription",
      "Statement text",
      map((record) => textCell(record.rawDescription, { mono: true })),
    ),
    makeRow(
      "category",
      "Category",
      map((record) => textCell(record.spendingCategoryName)),
    ),
    makeRow(
      "notes",
      "Notes",
      map((record) => textCell(record.notes)),
    ),
  ];

  return sortRows(rows);
}

export function buildProductCompareRows(
  records: readonly (ProductCompareRecord | null | undefined)[],
): CompareRow[] {
  const map = (fn: (record: ProductCompareRecord) => CellSpec) =>
    records.map((record) => (record ? fn(record) : unavailableCell()));

  const gtinConflict = hasDistinctNonNull(
    records.map((record) =>
      record ? fieldValueOf(record.fields.primaryGtin) : null,
    ),
  );

  const rows: (CompareRow | null)[] = [
    makeRow(
      "name",
      "Name",
      map((record) => textCell(record.name)),
    ),
    makeRow(
      "brand",
      "Brand",
      map((record) => textCell(fieldValueOf(record.fields.brandName))),
    ),
    makeRow(
      "gtin",
      "Barcode",
      map((record) =>
        textCell(fieldValueOf(record.fields.primaryGtin), { mono: true }),
      ),
      { conflict: gtinConflict },
    ),
    makeRow(
      "category",
      "Category",
      map((record) => {
        const categoryId =
          fieldValueOf(record.fields.categoryId) ?? record.category?.id;
        const categoryName = record.category?.name ?? null;
        return categoryId
          ? refCell("productCategory", categoryId, { label: categoryName })
          : textCell(categoryName);
      }),
    ),
    makeRow(
      "model",
      "Model",
      map((record) => textCell(record.model, { mono: true })),
    ),
    makeRow(
      "size",
      "Size",
      map((record) =>
        textCell([record.size, record.sizeSystem].filter(Boolean).join(" ")),
      ),
    ),
    makeRow(
      "color",
      "Color",
      map((record) => textCell(record.color)),
    ),
    makeRow(
      "fit",
      "Fit",
      map((record) => textCell(record.fit)),
    ),
    makeRow(
      "kind",
      "Kind",
      map((record) => textCell(record.kind)),
    ),
    makeRow(
      "price",
      "Price",
      map((record) => currencyCell(fieldValueOf(record.fields.price))),
    ),
    makeRow(
      "notes",
      "Notes",
      map((record) => textCell(record.notes)),
    ),
  ];

  return sortRows(rows);
}

export function buildVendorCompareRows(
  records: readonly (VendorCompareRecord | null | undefined)[],
): CompareRow[] {
  const map = (fn: (record: VendorCompareRecord) => CellSpec) =>
    records.map((record) => (record ? fn(record) : unavailableCell()));

  const rows: (CompareRow | null)[] = [
    makeRow(
      "name",
      "Name",
      map((record) => textCell(record.name)),
    ),
    makeRow(
      "kind",
      "Kind",
      map((record) => textCell(record.kind)),
    ),
    makeRow(
      "role",
      "Role",
      map((record) => textCell(fieldValueOf(record.fields.role))),
    ),
    makeRow(
      "website",
      "Website",
      map((record) => textCell(record.website)),
    ),
    makeRow(
      "aliases",
      "Aliases",
      map((record) => {
        if (!record.aliases.length) return emptyCell();
        const canonical = stringSetKey(record.aliases);
        return {
          cell: { kind: "text", text: record.aliases.join(", ") },
          canonical,
        };
      }),
    ),
    makeRow(
      "statementLabels",
      "Statement labels",
      map((record) => {
        const labels = fieldValueOf(record.fields.statementLabels) ?? [];
        if (labels.length === 0) return emptyCell();
        const canonical = stringSetKey(labels);
        return {
          cell: { kind: "text", text: labels.join(", ") },
          canonical,
        };
      }),
    ),
    makeRow(
      "purchases",
      "Purchases",
      map((record) => {
        const count = fieldValueOf(record.fields.purchaseCount);
        const spend = fieldValueOf(record.fields.spend);
        if (count == null && spend == null) return emptyCell();
        const parts: string[] = [];
        if (count != null)
          parts.push(countLabel(count, "purchase", { formatted: true }));
        if (spend != null) parts.push(formatCurrency(spend));
        return {
          cell: { kind: "text", text: parts.join(" · "), mono: true },
          // oxlint-disable-next-line cubby/no-raw-to-fixed -- canonical dedupe equality key
          canonical: `${count ?? ""}:${spend?.toFixed(2) ?? ""}`,
        };
      }),
    ),
    makeRow(
      "notes",
      "Notes",
      map((record) => textCell(record.notes)),
    ),
  ];

  return sortRows(rows);
}
