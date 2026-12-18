import { financialTransactionKind } from "./financial-transaction-fields";
import { z } from "zod";

export const STATEMENT_ANSWER_VERSIONS = {
  escrow: "2026-11-12.1",
  merchantIdentity: "2026-11-13.1",
  merchantSupport: "2026-11-13.1",
} as const;

/** One merchant key for prompts, answer reuse and Vendor alias matching. */
export const statementMerchantKey = (merchant: string): string =>
  merchant.trim().replace(/\s+/g, " ").toLowerCase();

/** Minimum alphanumeric length before two compact merchant keys count as a spelling collision. */
export const MIN_COMPACT_MERCHANT_KEY_LENGTH = 3;

/** Whitespace- and punctuation-stripped merchant key for probable spelling-collision checks. */
export const compactStatementMerchantKey = (merchant: string): string =>
  statementMerchantKey(merchant).replace(/[^\p{L}\p{N}]+/gu, "");

const statementKindVotes = z.object({
  /** The provider-category rule, or an own-account move the descriptor names. */
  rule: financialTransactionKind.nullable(),
  /** A high-confidence decision-model label. */
  label: financialTransactionKind.nullable(),
  /** Earlier member-made transactions on the account with the same merchant. */
  history: z.union([financialTransactionKind, z.literal("mixed")]).nullable(),
});
export type StatementKindVotes = z.infer<typeof statementKindVotes>;

const counterpartyKind = z.enum(["person", "business"]);
/** Who is on the other side; a person counterparty is never bulk-acceptable. */
const statementCounterparty = z.object({
  /** A high-confidence decision-model label. */
  label: counterpartyKind.nullable(),
  history: counterpartyKind.nullable(),
  /**
   * The charge's account holds stored value (a payment app). Its payees are
   * mostly people whose notes read like merchants, so only history, never the
   * label alone, establishes a business there.
   */
  storedValue: z.boolean().default(false),
});
export type StatementCounterparty = z.infer<typeof statementCounterparty>;
