import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/shared";
import { normalizeEvidenceText } from "@cubby/shared/evidence-text";

import { canonicalJson } from "~/server/lib/canonical-json";

type Candidate = ExtractedOrderCandidate | null | undefined;

const lineFacts = (candidate: ExtractedOrderCandidate) =>
  candidate.lines
    .map((line) =>
      canonicalJson([
        normalizeEvidenceText(line.title).toLowerCase(),
        line.lineKind ?? null,
        line.amount == null ? null : moneyToMinor(line.amount).toString(),
      ]),
    )
    .sort();

/**
 * Explicit whole-capture evidence: the cancellation prints the capture's
 * total and every one of its lines. A total alone, or a capture without a
 * printed total and lines, restates nothing.
 */
export function restatesOrderCapture(cancel: Candidate, capture: Candidate) {
  if (
    cancel?.sourceEvent !== "cancelled" ||
    !capture ||
    capture.sourceEvent === "cancelled" ||
    capture.sourceEvent === "refunded" ||
    cancel.currency !== capture.currency ||
    cancel.printedGrandTotal == null ||
    capture.printedGrandTotal == null ||
    moneyToMinor(cancel.printedGrandTotal) !==
      moneyToMinor(capture.printedGrandTotal) ||
    !cancel.lines.length ||
    capture.lines.some((line) => line.amount == null)
  )
    return false;
  return canonicalJson(lineFacts(cancel)) === canonicalJson(lineFacts(capture));
}

/**
 * The captures of one order a cancellation restates while another capture of
 * it stands: a revision or reinstatement replaces them. When every capture is
 * restated the order is cancelled whole, and none is dropped here.
 */
export function supersededByCancellation<
  T extends { extraction: { candidate?: Candidate } },
>(captures: readonly T[], cancellations: readonly T[]) {
  const restated = (row: T) =>
    cancellations.some((cancel) =>
      restatesOrderCapture(
        cancel.extraction.candidate,
        row.extraction.candidate,
      ),
    );
  const charges = captures.filter(
    (row) => row.extraction.candidate?.sourceEvent !== "refunded",
  );
  return charges.some((row) => !restated(row))
    ? new Set(charges.filter(restated))
    : new Set<T>();
}
