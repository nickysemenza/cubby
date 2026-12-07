const direction = (amount: bigint) => (amount > 0n ? 1 : amount < 0n ? -1 : 0);

/**
 * The recorded item a `line-record:` decision retains for one source line.
 *
 * Every capture of an order answers under the order's one subject, keyed by
 * line position, so a refund capture's answer for its line 0 replaces the
 * confirmation's answer for its own line 0. A decided item supplies a line
 * only when it moves money the same way: a charge line never retains a
 * refunded item, and a refund line never retains the charged one. A line
 * whose decision fails that falls back to matching like an undecided line.
 */
export function heldLineRecord<
  Choice extends { kind: string; value?: unknown },
>(
  choice: Choice | undefined,
  lineAmountMinor: bigint | null,
  recorded: (id: string) => { cost: bigint | null } | undefined,
): Choice | undefined {
  if (
    choice?.kind !== "set" ||
    typeof choice.value !== "string" ||
    lineAmountMinor === null
  )
    return choice;
  const cost = recorded(choice.value)?.cost;
  return cost === undefined ||
    cost === null ||
    direction(cost) === direction(lineAmountMinor)
    ? choice
    : undefined;
}
