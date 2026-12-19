import type { FinancialTransactionKind } from "@cubby/schemas/financial-transaction-fields";

/** Kinds admitted as transfer anchors and retained transfer legs. */
export const TRANSFER_PAIR_KINDS = [
  "account_transfer",
  "credit_card_payment",
] as const satisfies readonly FinancialTransactionKind[];

/** Maximum days between opposite legs of a matched transfer pair. */
export const TRANSFER_WINDOW_DAYS = 5;

/** Kinds admitted as transfer anchors and retained transfer legs. */
export function isTransferPairKind(kind: string): boolean {
  return (TRANSFER_PAIR_KINDS as readonly string[]).includes(kind);
}
