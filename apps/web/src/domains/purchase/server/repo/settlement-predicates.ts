import { purchaseSettlementKinds } from "@cubby/schemas/financial-transaction";
import { and, inArray, ne, type SQL } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import {
  financialTransaction,
  financialTransactionAllocation,
} from "~/server/db/retained-tables";

export const SETTLEMENT_CANDIDATE_WINDOW_DAYS = 45;
export const SETTLEMENT_FX_TOLERANCE_PERCENT = 6;
export const SETTLEMENT_FX_MINIMUM_TOLERANCE_CENTS = 100;

/** Caller joins each allocation to its transaction. Both must be live. */
export const liveSettlementAllocationWhere: SQL = and(
  notDeleted(financialTransactionAllocation),
  inArray(financialTransaction.kind, [...purchaseSettlementKinds]),
  notDeleted(financialTransaction),
  ne(financialTransaction.status, "void"),
)!;

export const bankSettlementAllocationWhere: SQL = and(
  liveSettlementAllocationWhere,
  ne(financialTransaction.status, "expected"),
)!;
