import type {
  ExpenseAnalyzeAggregate,
  ExpenseAnalyzeReadyOut,
} from "@cubby/schemas/project";
// oxlint-disable-next-line cubby/no-inline-display-format -- machine-readable export names
import { format } from "date-fns";

type ExportPeriod = "current" | "previous";
type ExportRecordType =
  | "bucket"
  | "scope_total"
  | "grid_total"
  | "reconciliation_tail"
  | "unallocated_explanation"
  | "unattributed_project_explanation"
  | "unattributed_vendor_explanation";

const HEADER = [
  "record_type",
  "period",
  "row_dimension",
  "row_key",
  "row_label",
  "column_dimension",
  "column_key",
  "column_label",
  "actual",
  "committed",
  "credits",
  "net",
  "count",
  "suggested_net",
] as const;

const csvCell = (value: string | number) => {
  const text = String(value);
  return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

interface CsvRowIdentity {
  recordType: ExportRecordType;
  period: ExportPeriod;
  rowKey?: string;
  rowLabel?: string;
  columnKey?: string;
  columnLabel?: string;
}

function csvRow(
  data: ExpenseAnalyzeReadyOut,
  identity: CsvRowIdentity,
  value: ExpenseAnalyzeAggregate,
) {
  return [
    identity.recordType,
    identity.period,
    data.rowDimension,
    identity.rowKey ?? "",
    identity.rowLabel ?? "",
    data.columnDimension ?? "",
    identity.columnKey ?? "",
    identity.columnLabel ?? "",
    value.actual,
    value.committed,
    value.credits,
    value.net,
    value.count,
    value.suggestedNet ?? "",
  ].map(csvCell);
}

function pairRows(
  data: ExpenseAnalyzeReadyOut,
  identity: Omit<CsvRowIdentity, "period">,
  pair: {
    current: ExpenseAnalyzeAggregate;
    previous: ExpenseAnalyzeAggregate | null;
  },
) {
  const rows = [csvRow(data, { ...identity, period: "current" }, pair.current)];
  if (pair.previous) {
    rows.push(csvRow(data, { ...identity, period: "previous" }, pair.previous));
  }
  return rows;
}

/**
 * Complete, machine-friendly export of the bounded server result. Explanatory
 * causes are deliberately separate records because they may overlap and must
 * never be summed as though they were reconciliation buckets.
 */
export function expenseAnalyzeCsv(data: ExpenseAnalyzeReadyOut): string {
  const rows: string[][] = [HEADER.map(csvCell)];
  const rowByKey = new Map(data.rows.map((row) => [row.key, row]));
  const columnByKey = new Map(
    data.columns.map((column) => [column.key, column]),
  );

  for (const cell of data.cells) {
    const row = rowByKey.get(cell.rowKey);
    const column = cell.columnKey ? columnByKey.get(cell.columnKey) : undefined;
    const identity = {
      recordType: "bucket" as const,
      rowKey: cell.rowKey,
      rowLabel: row?.label ?? cell.rowKey,
      columnKey: cell.columnKey ?? undefined,
      columnLabel: column?.label,
    };
    rows.push(...pairRows(data, identity, cell));
  }

  rows.push(
    ...pairRows(data, { recordType: "scope_total" }, data.totals.scope),
    ...pairRows(data, { recordType: "grid_total" }, data.totals.grid),
    ...pairRows(
      data,
      { recordType: "reconciliation_tail" },
      data.reconciliation.tail,
    ),
  );

  if (data.rowDimension === "trade" || data.columnDimension === "trade") {
    rows.push(
      ...pairRows(
        data,
        { recordType: "unallocated_explanation" },
        data.reconciliation.causes.unallocated,
      ),
    );
  }
  if (data.rowDimension === "project") {
    rows.push(
      ...pairRows(
        data,
        { recordType: "unattributed_project_explanation" },
        data.reconciliation.causes.unattributedProject,
      ),
    );
  }
  if (data.rowDimension === "vendor" || data.columnDimension === "vendor") {
    rows.push(
      ...pairRows(
        data,
        { recordType: "unattributed_vendor_explanation" },
        data.reconciliation.causes.unattributedVendor,
      ),
    );
  }

  return `${rows.map((row) => row.join(",")).join("\r\n")}\r\n`;
}

export function expenseAnalyzeCsvFilename(
  data: Pick<ExpenseAnalyzeReadyOut, "rowDimension" | "columnDimension">,
  date = new Date(),
) {
  const layout = data.columnDimension
    ? `${data.rowDimension}-by-${data.columnDimension}`
    : data.rowDimension;
  return `expenses-analysis-${layout}-${format(date, "yyyy-MM-dd")}.csv`;
}
