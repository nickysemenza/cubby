import type { FinancialTransactionStatus } from "@cubby/schemas/financial-transaction-fields";

const BANK_STATUS_RANK = {
  expected: 0,
  observed: 1,
  pending: 2,
  posted: 3,
} as const;

export function promoteBankStatus(
  current: FinancialTransactionStatus,
  incoming: FinancialTransactionStatus | null | undefined,
): FinancialTransactionStatus {
  if (current === "void" || incoming == null || incoming === "void")
    return current;
  return BANK_STATUS_RANK[incoming] > BANK_STATUS_RANK[current]
    ? incoming
    : current;
}

export function fillBankPostedDate(
  status: FinancialTransactionStatus,
  current: string | null,
  incoming: string | null,
): string | null {
  return status === "posted" ? (current ?? incoming) : current;
}
