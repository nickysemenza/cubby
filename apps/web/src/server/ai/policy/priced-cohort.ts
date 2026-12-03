/** Round an enforceable ceiling up to the ledger's smallest unit before admission. */
export function pricedCohort(maximumUsd: number | null) {
  if (maximumUsd === null || !Number.isFinite(maximumUsd) || maximumUsd < 0)
    return { kind: "unknown" } as const;
  const micros = Math.ceil(Number((maximumUsd * 1_000_000).toPrecision(14)));
  if (!Number.isSafeInteger(micros)) return { kind: "unknown" } as const;
  return micros < 1_000_000
    ? ({ kind: "automatic", micros } as const)
    : ({ kind: "member", micros } as const);
}
