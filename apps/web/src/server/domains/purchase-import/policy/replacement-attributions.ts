/** Recorded integer weights become exact party margins before itemization. */
export function recordedAttributionMargins(input: {
  expenses: readonly { id: string; cost: bigint | null }[];
  attributions: readonly {
    expenseId: string;
    role: "beneficiary" | "funder";
    ledgerPartyId: string | null;
    weight: number;
    deletedAt: Date | null;
  }[];
  parties: readonly { id: string; shortcode: string }[];
}) {
  return input.expenses.flatMap((expense) =>
    (["beneficiary", "funder"] as const).flatMap((role) => {
      const rows = input.attributions.filter(
        (row) =>
          !row.deletedAt && row.expenseId === expense.id && row.role === role,
      );
      const total = rows.reduce((sum, row) => sum + BigInt(row.weight), 0n);
      if (expense.cost === null || !total) return [];
      const abs = expense.cost < 0n ? -expense.cost : expense.cost;
      const shares = rows
        .map((row) => ({
          ...row,
          allocationKey:
            input.parties.find((party) => party.id === row.ledgerPartyId)
              ?.shortcode ?? "~unattributed",
          base: (abs * BigInt(row.weight)) / total,
          remainder: (abs * BigInt(row.weight)) % total,
        }))
        .sort((a, b) =>
          a.remainder === b.remainder
            ? a.allocationKey.localeCompare(b.allocationKey)
            : a.remainder > b.remainder
              ? -1
              : 1,
        );
      const rest = abs - shares.reduce((sum, row) => sum + row.base, 0n);
      return shares.map((row, index) => ({
        expenseId: expense.id,
        role,
        ledgerPartyId: row.ledgerPartyId,
        allocationKey: row.allocationKey,
        basis: "recorded" as const,
        cents:
          (expense.cost! < 0n ? -1n : 1n) *
          (row.base + (BigInt(index) < rest ? 1n : 0n)),
      }));
    }),
  );
}

/** Expense allocation cents by role and party, and accepted receipt line cents. */
export function replacementAttributions(input: {
  allocations: readonly {
    role: "beneficiary" | "funder";
    ledgerPartyId: string | null;
    allocationKey: string;
    cents: bigint;
  }[];
  lines: readonly { amountMinor: bigint | null }[];
}) {
  const abs = (value: bigint) => (value < 0n ? -value : value);
  const sign = (value: bigint) => (value < 0n ? -1n : value > 0n ? 1n : 0n);
  const result: {
    lineIndex: number;
    role: "beneficiary" | "funder";
    partyId: string | null;
    partyCode: string;
    weightMinor: bigint;
    amountMinor: bigint;
  }[] = [];
  for (const role of new Set(input.allocations.map((row) => row.role))) {
    const targets = input.allocations.filter((row) => row.role === role);
    const direction =
      targets.reduce((sum, row) => sum + row.cents, 0n) < 0n ? -1n : 1n;
    const totalWeight = targets.reduce((sum, row) => sum + abs(row.cents), 0n);
    const opposite = input.lines.reduce(
      (sum, row) =>
        sum +
        (row.amountMinor !== null && sign(row.amountMinor) === -direction
          ? abs(row.amountMinor)
          : 0n),
      0n,
    );
    const denominator =
      totalWeight === 0n ? BigInt(targets.length) : totalWeight;
    const shares = targets
      .map((row) => {
        const weight = totalWeight === 0n ? 1n : abs(row.cents);
        return {
          row,
          base: (opposite * weight) / denominator,
          remainder: (opposite * weight) % denominator,
        };
      })
      .sort((a, b) =>
        a.remainder !== b.remainder
          ? a.remainder > b.remainder
            ? -1
            : 1
          : a.row.allocationKey.localeCompare(b.row.allocationKey),
      );
    const remaining =
      opposite - shares.reduce((sum, row) => sum + row.base, 0n);
    const margins = shares
      .map((share, index) => ({
        ...share.row,
        share: share.base + (BigInt(index) < remaining ? 1n : 0n),
      }))
      .sort((a, b) => a.allocationKey.localeCompare(b.allocationKey));
    for (const side of [direction, -direction]) {
      let partyStart = 0n;
      for (const target of margins) {
        const partyFinish =
          partyStart +
          (side === direction
            ? abs(target.cents) + target.share
            : target.share);
        let lineStart = 0n;
        for (const [lineIndex, line] of input.lines.entries()) {
          if (line.amountMinor === null || sign(line.amountMinor) !== side)
            continue;
          const lineFinish = lineStart + abs(line.amountMinor);
          const start = lineStart > partyStart ? lineStart : partyStart;
          const finish = lineFinish < partyFinish ? lineFinish : partyFinish;
          if (finish > start)
            result.push({
              lineIndex,
              role,
              partyId: target.ledgerPartyId,
              partyCode: target.allocationKey,
              weightMinor: finish - start,
              amountMinor: side * (finish - start),
            });
          lineStart = lineFinish;
        }
        partyStart = partyFinish;
      }
    }
  }
  return result.sort(
    (a, b) =>
      a.lineIndex - b.lineIndex ||
      a.role.localeCompare(b.role) ||
      a.partyCode.localeCompare(b.partyCode),
  );
}

type ExpenseAllocation = {
  expenseId: string;
  role: "beneficiary" | "funder";
  ledgerPartyId: string | null;
  allocationKey: string;
  cents: bigint;
};

const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcd(b, a % b));

/**
 * Whether several lines would share Expenses whose attributions differ, by
 * party or by each party's share of its role. Pooling their cents would pour
 * one Expense's split over another's lines, so the replacement is held for
 * review unless every Expense splits the same way.
 */
export function ambiguousCorrespondence(
  allocations: readonly ExpenseAllocation[],
  lines: readonly { amountMinor: bigint | null }[],
) {
  const abs = (value: bigint) => (value < 0n ? -value : value);
  const totals = new Map<string, bigint>();
  for (const row of allocations) {
    const key = `${row.expenseId}:${row.role}`;
    totals.set(key, (totals.get(key) ?? 0n) + abs(row.cents));
  }
  const splits = new Map<string, string[]>();
  for (const row of allocations.filter((item) => item.cents !== 0n)) {
    const total = totals.get(`${row.expenseId}:${row.role}`)!;
    const divisor = gcd(abs(row.cents), total);
    const shares = splits.get(row.expenseId) ?? [];
    shares.push(
      `${row.role}:${row.allocationKey}:${abs(row.cents) / divisor}/${total / divisor}`,
    );
    splits.set(row.expenseId, shares);
  }
  return (
    lines.filter((line) => line.amountMinor !== null && line.amountMinor !== 0n)
      .length > 1 &&
    new Set([...splits.values()].map((shares) => shares.sort().join(",")))
      .size > 1
  );
}

/**
 * Replacement attributions that keep each reused Expense's parties on its own
 * lines. A reused Expense whose bound lines conserve its cost splits only its
 * own party cents across them; every other line shares the remaining
 * Expenses' cents. Null when those remaining lines have no unambiguous
 * correspondence ({@link ambiguousCorrespondence}).
 */
export function boundReplacementAttributions(input: {
  expenses: readonly { expenseId: string; costMinor: bigint | null }[];
  allocations: readonly ExpenseAllocation[];
  lines: readonly { amountMinor: bigint | null; expenseId: string | null }[];
}) {
  const exact = new Set(
    input.expenses
      .filter((expense) => {
        const bound = input.lines.filter(
          (line) => line.expenseId === expense.expenseId,
        );
        return (
          expense.costMinor !== null &&
          bound.length > 0 &&
          bound.every((line) => line.amountMinor !== null) &&
          bound.reduce((sum, line) => sum + line.amountMinor!, 0n) ===
            expense.costMinor
        );
      })
      .map((expense) => expense.expenseId),
  );
  const rest = (expenseId: string | null) =>
    expenseId === null || !exact.has(expenseId);
  if (
    ambiguousCorrespondence(
      input.allocations.filter((row) => rest(row.expenseId)),
      input.lines.filter((line) => rest(line.expenseId)),
    )
  )
    return null;
  const groups = [
    ...[...exact].map((id) => (expenseId: string | null) => expenseId === id),
    rest,
  ];
  return groups
    .flatMap((member) => {
      const lines = [...input.lines.entries()].filter(([, line]) =>
        member(line.expenseId),
      );
      const totals = new Map<string, ExpenseAllocation>();
      for (const row of input.allocations.filter((item) =>
        member(item.expenseId),
      )) {
        const key = `${row.role}:${row.allocationKey}`;
        totals.set(key, {
          ...row,
          cents: row.cents + (totals.get(key)?.cents ?? 0n),
        });
      }
      return replacementAttributions({
        allocations: [...totals.values()],
        lines: lines.map(([, line]) => line),
      }).map((row) => ({ ...row, lineIndex: lines[row.lineIndex]![0] }));
    })
    .sort(
      (a, b) =>
        a.lineIndex - b.lineIndex ||
        a.role.localeCompare(b.role) ||
        a.partyCode.localeCompare(b.partyCode),
    );
}
/** Record keys for the complete attribution plan accepted with an order review. */
export const reviewedAttributionPrefix = (observationId: string) =>
  `review:${observationId}:`;
