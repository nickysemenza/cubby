import type { FinancialTransactionStatus } from "@cubby/schemas/financial-transaction-fields";

const BANK_STATUS_RANK = {
  expected: 0,
  observed: 1,
  pending: 2,
  posted: 3,
} as const;

// ECMAScript String.trim whitespace, shared with the SQL payload reader.
export const DESCRIPTION_TRIM_CHARACTERS =
  " \t\r\n\f\v\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

/**
 * Uber names its authorization in the descriptor, and a provider can still
 * export that row as posted, or with no status, and often under an id the
 * settled charge does not keep. Case-insensitive, and limited to syntax that
 * JavaScript and Postgres read alike, because statement selectors apply it too.
 */
export const AUTHORIZATION_DESCRIPTOR = `^[${DESCRIPTION_TRIM_CHARACTERS}]*((aplpay|apple pay|google pay|gpay) +)?ube?r *[*] *pending`;
const authorizationDescriptor = new RegExp(AUTHORIZATION_DESCRIPTOR, "i");

/**
 * Whether a bank row's own descriptor says it is an authorization hold. A hold
 * stays evidence and never becomes a transaction; the settled charge does.
 */
export const isAuthorizationHold = (description: string | null): boolean =>
  description !== null && authorizationDescriptor.test(description);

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
