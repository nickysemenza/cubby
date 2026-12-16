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

export function resolveBankPostedDate(input: {
  currentStatus: FinancialTransactionStatus;
  incomingStatus: FinancialTransactionStatus | null | undefined;
  currentPostedDate: string | null;
  incomingPostedDate: string | null;
  preferCurrentOnEqual?: boolean;
}): string | null {
  const {
    currentStatus,
    incomingStatus,
    currentPostedDate,
    incomingPostedDate,
    preferCurrentOnEqual = false,
  } = input;
  if (incomingPostedDate === null || currentStatus === "void")
    return currentPostedDate;
  if (currentStatus === "posted") {
    if (incomingStatus !== "posted") return currentPostedDate;
    return preferCurrentOnEqual
      ? (currentPostedDate ?? incomingPostedDate)
      : incomingPostedDate;
  }
  if (incomingStatus === "posted") return incomingPostedDate;
  return preferCurrentOnEqual
    ? (currentPostedDate ?? incomingPostedDate)
    : incomingPostedDate;
}
