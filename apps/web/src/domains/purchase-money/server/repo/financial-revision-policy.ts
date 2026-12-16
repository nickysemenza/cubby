import { AMOUNT_REVISION_TIP_CEILING_PERCENT } from "@cubby/schemas/financial-booking";

/**
 * Pure checks for a pending→posted amount revision. Every amount is integer
 * minor units (positive = money out), so the ceiling never rounds.
 */

export type TipDeltaCheck =
  | { ok: true; delta: bigint }
  | { ok: false; reason: string };

/** `0 < delta` and `delta × 100 ≤ 35 × original`, on a positive original charge. */
export function tipRevisionDelta(
  originalMinor: bigint,
  revisedMinor: bigint,
): TipDeltaCheck {
  if (originalMinor <= 0n)
    return {
      ok: false,
      reason: "Only a positive pending charge can gain a tip.",
    };
  const delta = revisedMinor - originalMinor;
  if (delta <= 0n)
    return {
      ok: false,
      reason:
        "The posted amount does not exceed the pending amount, so it is not a tip. Review the posting.",
    };
  if (
    delta * 100n >
    BigInt(AMOUNT_REVISION_TIP_CEILING_PERCENT) * originalMinor
  )
    return {
      ok: false,
      reason: `The posted increase exceeds ${AMOUNT_REVISION_TIP_CEILING_PERCENT}% of the pending amount. Review the posting.`,
    };
  return { ok: true, delta };
}

export type RevisionObservation = {
  id: string;
  providerStatus: string | null;
  providerTransactionId: string | null;
  providerAccountId: string | null;
  accountDescriptor: string;
  amount: bigint;
  createdAt: Date;
};

export type RevisionOccurrence = {
  id: string;
  identityKind: string | null;
  reviewState: string | null;
  currentObservationId: string | null;
  withdrawnAt: Date | null;
};

export type PendingPostedPair<O extends RevisionObservation> =
  | { ok: true; pending: O; posted: O }
  | { ok: false; reason: string };

/**
 * The unique pending and posted observation of one provider occurrence: one
 * live pending row at the accepted amount, one live posted row observed later,
 * the same provider transaction and the same account. Anything else is
 * ambiguous and stays in review.
 */
export function pendingPostedPair<O extends RevisionObservation>(
  occurrence: RevisionOccurrence,
  observations: readonly O[],
  acceptedAmountMinor: bigint,
): PendingPostedPair<O> {
  if (occurrence.identityKind !== "provider")
    return {
      ok: false,
      reason:
        "Only a provider-identified occurrence proves that the pending and posted rows are one charge.",
    };
  if (occurrence.withdrawnAt !== null)
    return { ok: false, reason: "The source occurrence was withdrawn." };
  if (
    occurrence.reviewState !== "revision_order_unknown" &&
    occurrence.reviewState !== "ready"
  )
    return {
      ok: false,
      reason: `The source occurrence is ${occurrence.reviewState}; resolve that review first.`,
    };
  const pending = observations.filter(
    (row) => row.providerStatus === "pending",
  );
  const posted = observations.filter((row) => row.providerStatus === "posted");
  if (pending.length !== 1 || posted.length !== 1)
    return {
      ok: false,
      reason: `The occurrence has ${pending.length} pending and ${posted.length} posted observations; a revision needs exactly one of each.`,
    };
  const [before] = pending as [O];
  const [after] = posted as [O];
  if (observations.some((row) => row !== before && row !== after))
    return {
      ok: false,
      reason:
        "The occurrence has observations beyond one pending and one posted row.",
    };
  if (before.amount !== acceptedAmountMinor)
    return {
      ok: false,
      reason:
        "The transaction amount no longer matches its pending observation.",
    };
  if (
    !before.providerTransactionId ||
    before.providerTransactionId !== after.providerTransactionId
  )
    return {
      ok: false,
      reason:
        "The pending and posted rows name different provider transactions.",
    };
  if (
    before.accountDescriptor !== after.accountDescriptor ||
    (before.providerAccountId !== null &&
      after.providerAccountId !== null &&
      before.providerAccountId !== after.providerAccountId)
  )
    return {
      ok: false,
      reason: "The pending and posted rows name different accounts.",
    };
  if (after.createdAt.getTime() <= before.createdAt.getTime())
    return {
      ok: false,
      reason: "The posted row was not observed after the pending row.",
    };
  if (
    occurrence.reviewState === "ready" &&
    occurrence.currentObservationId !== before.id &&
    occurrence.currentObservationId !== after.id
  )
    return {
      ok: false,
      reason: "The occurrence's current observation is neither row.",
    };
  return { ok: true, pending: before, posted: after };
}

export type TipEvidenceLine = {
  code: string;
  lineKind: string;
  economicRole: string;
  costMinor: bigint | null;
  future: boolean;
  foreign: boolean;
};

export type TipEvidenceReceipt = {
  id: string;
  currency: string | null;
  printedGrandTotalMinor: bigint | null;
  tipMinor: bigint | null;
};

export type TipEvidence =
  | {
      ok: true;
      evidence:
        | { kind: "tip_lines"; expenseCodes: string[]; tipMinor: bigint }
        | {
            kind: "receipt";
            observationId: string;
            tipMinor: bigint;
            printedGrandTotalMinor: bigint;
          };
      tipLine: "create" | "existing";
    }
  | { ok: false; reason: string };

/**
 * Exact tip evidence on the one Purchase the charge settles. Either its
 * itemized tip lines already total the delta and its lines total the posted
 * amount, or it has no tip line, its lines total the pending amount and every
 * ready retained receipt that prints a tip agrees on exactly the delta and the
 * posted grand total. Conflicting or partial evidence refuses.
 */
export function tipEvidence(input: {
  originalMinor: bigint;
  revisedMinor: bigint;
  lines: readonly TipEvidenceLine[];
  receipts: readonly TipEvidenceReceipt[];
}): TipEvidence {
  const { originalMinor, revisedMinor, lines, receipts } = input;
  const delta = revisedMinor - originalMinor;
  if (!lines.length)
    return { ok: false, reason: "The Purchase has no Expense lines." };
  if (
    lines.some(
      (line) =>
        line.costMinor === null ||
        line.future ||
        line.foreign ||
        line.economicRole !== "vendor",
    )
  )
    return {
      ok: false,
      reason:
        "Every Expense on the Purchase must be a priced, landed, same-currency vendor line before its tip can be proven.",
    };
  const total = lines.reduce((sum, line) => sum + line.costMinor!, 0n);
  const printed = receipts.filter(
    (receipt) =>
      receipt.printedGrandTotalMinor !== null || receipt.tipMinor !== null,
  );
  if (
    printed.some(
      (receipt) =>
        receipt.currency !== "USD" ||
        receipt.printedGrandTotalMinor !== revisedMinor ||
        (receipt.tipMinor ?? 0n) !== delta,
    )
  )
    return {
      ok: false,
      reason:
        "A retained receipt disagrees with the posted amount or tip. Review the receipts.",
    };
  const tips = lines.filter((line) => line.lineKind === "tip");
  if (tips.length) {
    const tipTotal = tips.reduce((sum, line) => sum + line.costMinor!, 0n);
    if (tipTotal !== delta || total !== revisedMinor)
      return {
        ok: false,
        reason:
          "The Purchase's itemized tip lines do not account exactly for the posted increase.",
      };
    return {
      ok: true,
      evidence: {
        kind: "tip_lines",
        expenseCodes: tips.map((line) => line.code).toSorted(),
        tipMinor: tipTotal,
      },
      tipLine: "existing",
    };
  }
  if (total !== originalMinor)
    return {
      ok: false,
      reason:
        "The Purchase's lines do not total the pending amount, so the increase cannot be attributed to a tip.",
    };
  const [proof] = printed.toSorted((a, b) => a.id.localeCompare(b.id));
  if (!proof)
    return {
      ok: false,
      reason:
        "No ready retained receipt prints this tip and posted total. Attach the receipt first.",
    };
  return {
    ok: true,
    evidence: {
      kind: "receipt",
      observationId: proof.id,
      tipMinor: delta,
      printedGrandTotalMinor: revisedMinor,
    },
    tipLine: "create",
  };
}
