import type {
  ExtractedOrderCandidate,
  ExtractedPurchaseLine,
} from "@cubby/schemas/purchase-import";

import type {
  importSourceOrder,
  importSourceProduct,
} from "~/server/db/retained-tables";
import {
  decideLineWrite,
  importedLineMatchesExpense,
  originalItemFacts,
  type ExistingExpenseSnapshot,
} from "~/server/domains/purchase-import/policy/import-lines";

type OriginalLineBindings = {
  sources: Pick<
    typeof importSourceOrder.$inferSelect,
    "id" | "originalOrder"
  >[];
  bindings: Pick<
    typeof importSourceProduct.$inferSelect,
    "lineIndex" | "expenseId" | "sourceOrderId"
  >[];
};

export function planLineMatch(
  candidate: ExtractedOrderCandidate,
  current: ExistingExpenseSnapshot[],
  /** Lines are written without cost: a foreign receipt or an unpriced itemization. */
  unpriced: boolean,
  valuation: "USD" | "unknown",
  { sources, bindings }: OriginalLineBindings,
) {
  const originalExpenses = new Map<number, string>();
  for (const source of sources) {
    const prior = source.originalOrder?.extraction.candidate;
    const lines = bindings.filter((row) => row.sourceOrderId === source.id);
    if (
      !prior ||
      JSON.stringify(originalItemFacts(prior)) !==
        JSON.stringify(originalItemFacts(candidate)) ||
      lines.length !== candidate.lines.length ||
      lines.length !== current.length ||
      new Set(lines.map((row) => row.expenseId)).size !== lines.length ||
      lines.some(
        (row) =>
          !row.expenseId || !current.some((item) => item.id === row.expenseId),
      )
    )
      continue;
    for (const line of lines)
      originalExpenses.set(line.lineIndex, line.expenseId!);
    break;
  }
  const matchingExpenses = (line: ExtractedPurchaseLine, lineIndex: number) =>
    current.filter(
      (row) =>
        (!originalExpenses.size ||
          originalExpenses.get(lineIndex) === row.id) &&
        importedLineMatchesExpense(row, line, valuation),
    );
  const decision =
    unpriced && current.length && !originalExpenses.size
      ? { kind: "conflict" as const, reason: "duplicate_lines" as const }
      : decideLineWrite(current, candidate.lines, valuation);
  return { matchingExpenses, decision, originalExpenses };
}

/**
 * A priced source restates recorded item lines only when every line that
 * carries money or acquires a Product has exactly one recorded counterpart of
 * the same amount and kind, on the source's date. An item must also name the
 * recorded Product and quantity; an adjustment must be the only one of its
 * kind and hold neither. A zero adjustment such as free shipping needs no
 * record. Titles are not compared.
 */
export function restatesRecordedLines(
  lines: readonly {
    amountMinor: bigint | null;
    lineKind: string;
    productId: string | null;
    quantity?: number;
  }[],
  recorded: readonly {
    cost: bigint | null;
    lineKind: string;
    productId: string | null;
    productQuantity: number | null;
    date: string | null;
  }[],
  date: string | null,
) {
  const item = (line: { lineKind: string }) => line.lineKind === "principal";
  const restated = lines.filter(
    (line) => item(line) || line.amountMinor !== 0n,
  );
  return (
    restated.length > 0 &&
    restated.length === recorded.length &&
    restated.every((line) => {
      const same = (other: { lineKind: string }, amount: bigint | null) =>
        other.lineKind === line.lineKind &&
        (item(line) ? amount === line.amountMinor : true);
      const [row, rival] = recorded.filter((row) => same(row, row.cost));
      return (
        line.amountMinor !== null &&
        restated.filter((other) => same(other, other.amountMinor)).length ===
          1 &&
        row !== undefined &&
        rival === undefined &&
        row.cost === line.amountMinor &&
        row.date === date &&
        (item(line)
          ? line.productId !== null &&
            row.productId === line.productId &&
            line.quantity !== undefined &&
            row.productQuantity === line.quantity
          : line.productId === null &&
            row.productId === null &&
            row.productQuantity === null)
      );
    })
  );
}
