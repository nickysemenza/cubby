import type {
  OrderExportAmount,
  OrderExportRow,
} from "@cubby/schemas/order-export";
import {
  extractedOrderCandidate,
  type ExtractedOrderCandidate,
} from "@cubby/schemas/purchase-import";
import { minorToMoney } from "@cubby/schemas/values/money";
import { z } from "zod";

import { parseSettlementMinor } from "~/domains/message-intake/server/policy/settlement-notice-amount";
import { createAppError } from "~/server/errors/app-error";

import { parsePrintedUsd } from "./printed-usd";

const csvError = (message: string): never => {
  throw createAppError("CONSTRAINT_VIOLATION", message);
};

/** Comma-delimited UTF-8 with quoted cells, embedded newlines and doubled quotes. */
function readCsv(csv: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  const tokens = /"((?:[^"]|"")*)"|([^",\r\n]+)|(,)|(\r\n|\n|\r)/guy;
  const text = csv.replace(/^\uFEFF/u, "");
  let offset = 0;
  let cell: string | undefined;
  while (offset < text.length) {
    const token = tokens.exec(text);
    if (!token) csvError(`Malformed CSV near record ${records.length + 1}.`);
    const [, quoted, unquoted, comma] = token!;
    offset = tokens.lastIndex;
    if (quoted !== undefined || unquoted !== undefined) {
      if (cell !== undefined)
        csvError(`Unexpected quote in CSV record ${records.length + 1}.`);
      cell = quoted?.replaceAll('""', '"') ?? unquoted;
      continue;
    }
    record.push(cell ?? "");
    cell = undefined;
    if (!comma) {
      records.push(record);
      record = [];
    }
  }
  if (record.length || cell !== undefined)
    records.push([...record, cell ?? ""]);
  return records;
}

function value(cell: string | undefined) {
  const text = cell?.trim();
  return text && !/^(?:--|n\/a|not applicable|not available)$/iu.test(text)
    ? text
    : null;
}

const currencyCode = (literal: string | null) =>
  literal && /^[A-Z]{3}$/u.test(literal) ? literal : null;

function printedAmount(
  literal: string | null,
  currency: string | null,
  label: string,
): OrderExportAmount | null {
  if (!literal || !currency) return null;
  const dollars =
    currency === "USD" ? literal.replace(/^(-?)\$/u, "$1") : literal;
  // Share the exact printed USD grammar with browser capture. Export files
  // may also contain integers, lower precision decimals and other currencies.
  if (currency === "USD" && /^-?[0-9,]+\.\d{2}$/u.test(dollars)) {
    const minor = parsePrintedUsd(
      dollars.startsWith("-") ? "-$" + dollars.slice(1) : "$" + dollars,
    );
    return Number.isSafeInteger(minor) && Math.abs(minor) <= 100_000_000_000_000
      ? { label, minor, currency }
      : null;
  }
  const minor = parseSettlementMinor(dollars, currency);
  return minor === null ? null : { label, minor, currency };
}

type CsvRow = { number: number; get: (...names: string[]) => string | null };
type AmazonShipment = {
  tracking: string;
  shipDate: string;
  cardLastFour: string;
  amountMinor: bigint;
};
export type ParsedOrderExportRow = {
  row: OrderExportRow;
  candidate?: ExtractedOrderCandidate;
  /** Shipment evidence for review. The export gives no card charge timestamp. */
  amazonShipments?: AmazonShipment[];
  /** Canonical seller-side event identity, separate from a payout grouping ID. */
  settlementKey?: string;
  unparsedAmounts?: [column: string, literal: string][];
  settlementDetails?: {
    type: string;
    orderId: string | null;
    payoutId: string | null;
    itemId: string | null;
    payoutDate: string | null;
    payoutStatus: string | null;
    exchangeRate: string | null;
  };
};

function amazonShipments(
  rows: CsvRow[],
  amounts: (OrderExportAmount | null)[],
): AmazonShipment[] {
  const packages = new Map<string, AmazonShipment>();
  for (const [index, entry] of rows.entries()) {
    const tracking = entry.get("carrier name & tracking number")?.toUpperCase();
    const shippedAt = entry.get("ship date");
    const cardLastFour =
      /^(?:visa|mastercard|americanexpress|discover) - (\d{4})$/iu.exec(
        entry.get("payment method type") ?? "",
      )?.[1];
    const amount = amounts[index];
    // An item spread across multiple tracking IDs has no per-package amount.
    if (
      !tracking ||
      !/^[A-Z0-9_ -]+\([A-Z0-9-]{5,}\)$/u.test(tracking) ||
      !shippedAt ||
      !z.iso.datetime({ offset: true }).safeParse(shippedAt).success ||
      !cardLastFour ||
      !amount ||
      amount.currency !== "USD" ||
      entry.get("shipment status")?.toLowerCase() !== "shipped"
    )
      return [];
    const shipDate = shippedAt.slice(0, 10);
    const prior = packages.get(tracking);
    if (
      prior &&
      (prior.shipDate !== shipDate || prior.cardLastFour !== cardLastFour)
    )
      return [];
    packages.set(tracking, {
      tracking,
      shipDate,
      cardLastFour,
      amountMinor: (prior?.amountMinor ?? 0n) + BigInt(amount.minor),
    });
  }
  return [...packages.values()].filter(({ amountMinor }) => amountMinor > 0n);
}

function amazonRows(rows: CsvRow[]): ParsedOrderExportRow[] {
  const groups = new Map<string, CsvRow[]>();
  for (const row of rows) {
    const key = row.get("order id") ?? `csv-row-${row.number}`;
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return [...groups].map(([key, group]) => {
    const first = group[0]!;
    const date = first.get("order date");
    const row: OrderExportRow = {
      key,
      row: first.number,
      reference: first.get("order id"),
      date,
      description: `${group.length} ${group.length === 1 ? "item" : "items"}`,
      status: "held",
      detail: null,
      purchaseId: null,
      selectable: false,
      targetFingerprint: null,
      amounts: [],
      items: [],
    };
    const facts = group.map((entry) => {
      const currency = currencyCode(entry.get("currency"));
      const quantityText = entry.get("original quantity", "quantity");
      const quantity =
        quantityText && /^[1-9][0-9]*$/u.test(quantityText)
          ? Number(quantityText)
          : 0;
      return {
        date: entry.get("order date"),
        title: entry.get("product name"),
        status: entry.get("order status"),
        quantity,
        asin: entry.get("asin"),
        website: entry.get("website"),
        total: printedAmount(
          entry.get("total amount", "total owed"),
          currency,
          "Item total",
        ),
        unit: printedAmount(entry.get("unit price"), currency, "Unit price"),
      };
    });
    row.items = facts.flatMap(({ title, quantity, total }) =>
      title
        ? [
            {
              title,
              quantity:
                Number.isSafeInteger(quantity) && quantity > 0
                  ? quantity
                  : null,
              amount: total,
            },
          ]
        : [],
    );
    const totals = new Map<string, bigint>();
    for (const { total } of facts) {
      if (total)
        totals.set(
          total.currency,
          (totals.get(total.currency) ?? 0n) + BigInt(total.minor),
        );
    }
    row.amounts = [...totals].flatMap(([currency, minor]) =>
      Number.isSafeInteger(Number(minor))
        ? [{ label: "Printed total", currency, minor: Number(minor) }]
        : [],
    );
    function hold(detail: string, status: OrderExportRow["status"] = "held") {
      return { row: { ...row, status, detail } };
    }
    if (!row.reference || !/^\d{3}-\d{7}-\d{7}$/u.test(row.reference))
      return hold("Missing or unrecognized Amazon order ID.");
    if (
      facts.some(
        ({ status }) => status && /cancel|refund|return/iu.test(status),
      )
    )
      return hold(
        "The order contains a cancellation, refund or return.",
        "adjustment",
      );
    if (
      facts.some(
        ({ status }) =>
          !status ||
          !/^(?:shipped|delivered|completed|complete|closed)$/iu.test(status),
      )
    )
      return hold(
        "The export does not show every item as completed or shipped.",
      );
    if (
      totals.size > 1 ||
      [...totals.keys()].some((currency) => currency !== "USD")
    )
      return hold("Foreign or mixed currency requires settlement review.");
    if (
      facts.some(
        (item) => item.date !== date || item.website !== facts[0]!.website,
      )
    )
      return hold(
        "Order rows disagree on the date or marketplace.",
        "conflict",
      );
    if (
      facts.some(
        ({ total, unit, quantity, title, asin }) =>
          !total ||
          total.minor < 0 ||
          !unit ||
          unit.minor < 0 ||
          !Number.isSafeInteger(quantity) ||
          quantity <= 0 ||
          !title ||
          !asin ||
          !/^[A-Z0-9]{10}$/u.test(asin),
      )
    )
      return hold(
        "An item is missing an exact total, unit price, quantity, name or ASIN.",
      );
    // An identical tuple can be a file duplicate or a separate shipment. The CSV gives neither a line ID nor a safe way to tell them apart.
    if (
      new Set(facts.map((item) => JSON.stringify(item))).size !== facts.length
    )
      return hold(
        "Identical item rows require review before counting either occurrence.",
        "conflict",
      );
    const totalMinor = totals.get("USD")!;
    if (totalMinor > 100_000_000_000_000n || facts.length > 499)
      return hold("The order exceeds the supported amount or line limit.");
    let adjustment = 0n;
    const lines = facts.map((item) => {
      const net = BigInt(item.total!.minor);
      const principal = BigInt(item.unit!.minor) * BigInt(item.quantity);
      adjustment += net - principal;
      return {
        title: item.title!,
        amountMinor: principal,
        quantity: item.quantity,
        ...(item.website?.toLowerCase() === "amazon.com"
          ? { productUrl: `https://www.amazon.com/dp/${item.asin!}` }
          : { itemNumber: item.asin! }),
      };
    });
    if (
      lines.some(({ amountMinor }) => amountMinor > 100_000_000_000_000n) ||
      adjustment > 100_000_000_000_000n ||
      adjustment < -100_000_000_000_000n
    )
      return hold("The principal or adjustment exceeds the supported amount.");
    const bindingKeys = lines.map(({ title, amountMinor, quantity }) =>
      JSON.stringify([title.toLowerCase(), String(amountMinor), quantity]),
    );
    if (new Set(bindingKeys).size !== bindingKeys.length)
      return hold(
        "Repeated principal lines cannot be bound to distinct items from this export.",
        "conflict",
      );
    if (adjustment)
      row.amounts.push({
        label: "Net adjustment",
        currency: "USD",
        minor: Number(adjustment),
      });
    const orderedAt =
      date &&
      (z.iso.date().safeParse(date).success ||
        z.iso.datetime({ offset: true }).safeParse(date).success)
        ? date
        : null;
    const candidate = extractedOrderCandidate.safeParse({
      orderId: row.reference,
      orderedAt,
      merchant: "Amazon",
      currency: "USD",
      printedGrandTotal: minorToMoney(totalMinor),
      payments: [],
      lines: [
        ...lines.map(({ amountMinor, ...line }) => ({
          ...line,
          lineKind: "principal",
          amount: minorToMoney(amountMinor),
        })),
        ...(adjustment
          ? [
              {
                title: "Amazon export net adjustment",
                lineKind: "other_adjustment",
                amount: minorToMoney(adjustment),
              },
            ]
          : []),
      ],
    });
    if (!orderedAt || !candidate.success)
      return hold("Order facts exceed the supported format.");
    return {
      row: { ...row, status: "unmatched" },
      candidate: candidate.data,
      amazonShipments: amazonShipments(
        group,
        facts.map(({ total }) => total),
      ),
    };
  });
}

const ebayAmounts = [
  ["gross transaction amount", "Gross", "transaction"],
  ["net amount", "Net", "payout"],
  ["payout amount", "Payout", "payout"],
  ["final value fee - fixed", "Fixed final value fee", "transaction"],
  ["final value fee - variable", "Variable final value fee", "transaction"],
  ["final value fee", "Final value fee", "transaction"],
  ["international fee", "International fee", "transaction"],
  ["regulatory operating fee", "Regulatory operating fee", "transaction"],
  [
    "very high item not as described fee",
    "Item-not-as-described fee",
    "transaction",
  ],
  ["below standard performance fee", "Performance fee", "transaction"],
  ["express payout fee", "Express payout fee", "payout"],
  ["other fees", "Other fees", "transaction"],
  ["seller collected tax", "Seller collected tax", "transaction"],
  ["ebay collected tax", "eBay collected tax", "transaction"],
] as const;

function ebayRows(rows: CsvRow[]) {
  return rows.map((entry): ParsedOrderExportRow => {
    const type = entry.get("type", "transaction type") ?? "";
    const orderId = entry.get("order id", "order number");
    const payoutId = entry.get("payout id");
    const referenceId = entry.get("reference id");
    const transactionId = entry.get("transaction id");
    const itemId = entry.get("item id");
    const date = entry.get(
      "transaction creation date",
      "transaction date",
      "date",
    );
    const transactionCurrency = currencyCode(entry.get("transaction currency"));
    const payoutCurrency = currencyCode(entry.get("payout currency"));
    const isPayout = /^(?:payout|withdrawal)$/iu.test(type);
    const reference =
      (isPayout ? payoutId : null) ?? referenceId ?? orderId ?? transactionId;
    const settlementKey =
      isPayout && payoutId
        ? `payout:${payoutId}`
        : /^order$/iu.test(type) && orderId
          ? `order:${orderId}`
          : referenceId && type
            ? `reference:${referenceId}`
            : null;
    const exchangeRate = entry.get("exchange rate");
    const amounts: OrderExportAmount[] = [];
    const unparsedAmounts: NonNullable<
      ParsedOrderExportRow["unparsedAmounts"]
    > = [];
    for (const [header, label, basis] of ebayAmounts) {
      const literal = entry.get(header);
      if (!literal) continue;
      const amount = printedAmount(
        literal,
        basis === "payout" ? payoutCurrency : transactionCurrency,
        label,
      );
      if (amount) amounts.push(amount);
      else unparsedAmounts.push([header, literal]);
    }
    const invalidAmount = unparsedAmounts.length > 0;
    const adjustment = /refund|fee|label|dispute|claim|charge|credit/iu.test(
      type,
    );
    const detail =
      !type && itemId
        ? "Item detail row. The parent report row carries the settlement amounts."
        : invalidAmount
          ? "A printed monetary field has an unsupported amount or no explicit currency."
          : (transactionCurrency &&
                payoutCurrency &&
                transactionCurrency !== payoutCurrency) ||
              amounts.some(({ currency }) => currency !== "USD")
            ? "Foreign currency requires settlement review."
            : !settlementKey || !date || !amounts.length
              ? "No unique settlement event with a printed date and monetary amount."
              : "Seller-side evidence. Review the posted transaction and any allocations separately.";
    const status =
      invalidAmount ||
      !settlementKey ||
      !date ||
      !amounts.length ||
      (transactionCurrency &&
        payoutCurrency &&
        transactionCurrency !== payoutCurrency) ||
      amounts.some(({ currency }) => currency !== "USD")
        ? "held"
        : adjustment
          ? "adjustment"
          : "unmatched";
    return {
      row: {
        key: `row-${entry.number}`,
        row: entry.number,
        reference,
        date,
        description: [
          type || "Item detail",
          !isPayout && payoutId ? `Payout ${payoutId}` : null,
        ]
          .filter(Boolean)
          .join(" · "),
        status,
        detail,
        purchaseId: null,
        selectable: false,
        targetFingerprint: null,
        amounts,
        items: [],
      },
      settlementKey: settlementKey ?? undefined,
      unparsedAmounts,
      settlementDetails: {
        type,
        orderId,
        payoutId,
        itemId,
        payoutDate: entry.get("payout date"),
        payoutStatus: entry.get("payout status"),
        exchangeRate,
      },
    };
  });
}

export function parseOrderExport(csv: string) {
  const records = readCsv(csv);
  const normalizeHeader = (cell: string) =>
    cell
      .trim()
      .toLowerCase()
      .replace(/[–—]/gu, "-")
      .replace(/["'‘’“”]/gu, "")
      .replace(/\s+/gu, " ");
  const header = records.findIndex((record) => {
    const names = record.map(normalizeHeader);
    return (
      (names.includes("order id") && names.includes("product name")) ||
      ((names.includes("type") || names.includes("transaction type")) &&
        names.includes("net amount") &&
        names.includes("payout id"))
    );
  });
  if (header < 0)
    csvError(
      "Choose an Amazon physical order history CSV or an eBay Seller Hub transaction report CSV.",
    );
  const fields = records[header]!.map(normalizeHeader);
  const indexes = new Map(
    fields.flatMap((field, index) => (field ? [[field, index] as const] : [])),
  );
  if (indexes.size !== fields.filter(Boolean).length)
    csvError("The CSV repeats a column name.");
  const provider = indexes.has("product name") ? "amazon" : "ebay";
  const rows = records.slice(header + 1).flatMap((record, index): CsvRow[] => {
    if (record.every((cell) => !cell.trim())) return [];
    const number = header + index + 2;
    if (record.length !== fields.length)
      csvError(`CSV record ${number} has the wrong number of columns.`);
    return [
      {
        number,
        get: (...names) => {
          for (const name of names) {
            const index = indexes.get(name);
            if (index !== undefined) return value(record[index]);
          }
          return null;
        },
      },
    ];
  });
  if (!rows.length) csvError("The CSV has no order or settlement rows.");
  const parsed = provider === "amazon" ? amazonRows(rows) : ebayRows(rows);
  if (provider === "ebay") {
    const keys = new Map<string, ParsedOrderExportRow[]>();
    for (const entry of parsed) {
      if (!entry.settlementKey) continue;
      const group = keys.get(entry.settlementKey) ?? [];
      group.push(entry);
      keys.set(entry.settlementKey, group);
    }
    for (const group of keys.values()) {
      if (group.length < 2) continue;
      const facts = new Set(
        group.map(({ row, settlementDetails, unparsedAmounts }) =>
          JSON.stringify([
            row.date,
            row.status,
            row.amounts,
            unparsedAmounts,
            settlementDetails,
          ]),
        ),
      );
      for (const [index, entry] of group.entries()) {
        if (facts.size > 1) {
          entry.row.status = "conflict";
          entry.row.detail =
            "This event ID has conflicting rows in the report.";
        } else if (index > 0) {
          entry.row.status = "duplicate";
          entry.row.detail = "This identical event was already shown above.";
        }
      }
    }
  }
  return { provider, rows: parsed } as const;
}
