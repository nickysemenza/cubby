import { z } from "zod";
import { uniqueBy } from "./base-entity";
import { externalIdSource } from "./external-id";
import {
  ledgerPartyShortcode,
  purchaseShortcode,
  vendorShortcode,
} from "./identifier-fields";
import { settledMoney } from "./money";
import { plainDate } from "./base-entity";

const financialTransactionKindValues = [
  "purchase",
  "refund",
  "account_transfer",
  "credit_card_payment",
  "fee",
  "interest",
  "income",
  "adjustment",
  "other",
] as const;
const financialTransactionStatusValues = [
  "expected",
  "observed",
  "pending",
  "posted",
  "void",
] as const;
export const financialTransactionKind = z.enum(financialTransactionKindValues);
export type FinancialTransactionKind = z.infer<typeof financialTransactionKind>;

/**
 * Kinds that may carry a `purchaseId`, i.e. that can act as settlement evidence
 * for a Purchase.
 *
 * `income` is here for sale proceeds. A disposal is modelled as a Purchase whose
 * Expenses are negative, and the marketplace payout that settles it is an
 * inflow — not a `refund` (which means "the vendor gave money back for goods I
 * returned", and is separately needed on sale Purchases for real refunds to
 * buyers) and not a `purchase` (which is validated positive).
 *
 * The database allocation integrity rules reuse this roster and the sign table
 * through purchaseSettlementKindAllowedExpression and
 * purchaseSettlementSignSatisfiedExpression in financial-transaction.ts.
 */
export const purchaseSettlementKinds = [
  "purchase",
  "refund",
  "adjustment",
  "fee",
  "interest",
  "income",
] as const satisfies readonly FinancialTransactionKind[];

export const financialTransactionStatus = z.enum(
  financialTransactionStatusValues,
);
export type FinancialTransactionStatus = z.infer<
  typeof financialTransactionStatus
>;

/**
 * How firmly Cubby knows a booked transaction's classification and links.
 * Every row books at its best hypothesis immediately; the tier says how that
 * hypothesis was reached. `member_pinned` is a member's explicit answer and is
 * never overwritten by automation.
 */
export const financialTransactionProofTier = z.enum([
  "member_pinned",
  "proven",
  "inferred",
  "assumed",
]);
export type FinancialTransactionProofTier = z.infer<
  typeof financialTransactionProofTier
>;

/** Strength of each proof tier; higher is firmer. */
export const PROOF_TIER_RANK: Record<FinancialTransactionProofTier, number> = {
  assumed: 1,
  inferred: 2,
  proven: 3,
  member_pinned: 4,
};

/** Posting state reported by the source, independent of Cubby classification. */
export const financialTransactionProviderStatus = z.enum(["posted", "pending"]);

export const financialTransactionNonZeroAmount = settledMoney.refine(
  (amount) => amount !== 0,
  "amount must be non-zero",
);

export const financialTransactionSourceRef = z.strictObject({
  // Same slug rule as every other source column: `ExternalSource.slug` is a
  // kebab-case CHECK, so a hand-typed "Monarch " must normalize, not fail it.
  source: externalIdSource,
  externalId: z.string().min(1),
});
export type FinancialTransactionSourceRef = z.infer<
  typeof financialTransactionSourceRef
>;
export const financialTransactionSourceRefs = z
  .array(financialTransactionSourceRef)
  .refine(
    ...uniqueBy<FinancialTransactionSourceRef>(
      (ref) => `${ref.source}\u0000${ref.externalId}`,
      "sourceRefs must not contain duplicate source/externalId pairs",
    ),
  );

const financialTransactionAllocation = z.object({
  purchaseId: purchaseShortcode,
  amount: settledMoney,
  confirmsMerchant: z
    .boolean()
    .optional()
    .meta({ opaque: true })
    .describe(
      "Whether this write independently confirms the statement merchant's Vendor. Set false when copying an inferred Vendor; automatic settlement never adds confirmation. Existing independent confirmation survives inferred replays until the allocation is removed.",
    ),
});
export const financialTransactionAllocations = z.array(
  financialTransactionAllocation,
);

/**
 * How well a charge's purchase is itemized against it. `shared` wins over every
 * other verdict: a charge that is one of several on a purchase (installments,
 * combined orders) is never compared to that purchase's lines.
 */
const financialTransactionItemizationValues = [
  "bare",
  "lump",
  "itemized_match",
  "itemized_mismatch",
  "shared",
] as const;
export const financialTransactionItemization = z.enum(
  financialTransactionItemizationValues,
);
export type FinancialTransactionItemization = z.infer<
  typeof financialTransactionItemization
>;

export const merchantVendorCandidate = z.object({
  vendorId: vendorShortcode,
  vendorName: z.string().min(1),
  supportingTransactionCount: z.number().int().positive(),
  lastSeenDate: plainDate.nullable(),
});
const noMerchantVendorCandidates = z.object({
  status: z.literal("none"),
  candidates: z.tuple([]),
});
export const merchantVendorInference = z.discriminatedUnion("status", [
  noMerchantVendorCandidates,
  z.object({
    status: z.literal("suggested"),
    candidates: z.tuple([merchantVendorCandidate]),
  }),
  z.object({
    status: z.literal("ambiguous"),
    candidates: z.array(merchantVendorCandidate).min(2),
  }),
]);

export const financialTransactionPurchaserCertainty = z.enum([
  "confirmed",
  "likely",
]);
export type FinancialTransactionPurchaserCertainty = z.infer<
  typeof financialTransactionPurchaserCertainty
>;

const financialTransactionPurchaserBasisSource = z.enum([
  "purchase_purchaser",
  "sole_cardholder",
  "vendor_account",
  "vendor_history",
  "merchant_history",
  "mixed_history",
  "none",
]);

const financialTransactionPurchaserSplit = z.object({
  partyId: ledgerPartyShortcode,
  partyName: z.string().min(1),
  count: z.number().int().positive(),
});
export type FinancialTransactionPurchaserSplit = z.infer<
  typeof financialTransactionPurchaserSplit
>;

export const financialTransactionPurchaserBasis = z.object({
  certainty: z.enum(["confirmed", "likely", "unknown"]),
  source: financialTransactionPurchaserBasisSource,
  partyId: ledgerPartyShortcode.nullable(),
  partyName: z.string().nullable(),
  vendorName: z.string().nullable(),
  matchedCount: z.number().int().nonnegative().nullable(),
  totalCount: z.number().int().nonnegative().nullable(),
  splits: z.array(financialTransactionPurchaserSplit),
});
export type FinancialTransactionPurchaserBasis = z.infer<
  typeof financialTransactionPurchaserBasis
>;

/**
 * Payment processors recognized by a bank descriptor's prefix
 * (`SQ *BLUE BOTTLE`, `TST* JOES PIZZA`). Each pattern is a POSIX regex that
 * Postgres (`~*`) and JavaScript evaluate the same way, so the list filter
 * and {@link parseBankDescriptor} cannot disagree. The raw descriptor stays
 * the record; the processor is derived on read.
 */
export const descriptorProcessor = z.enum([
  "square",
  "toast",
  "paypal",
  "shopify",
  "instacart",
  "py",
]);
// Whitespace is the explicit `[ \t]` class: Postgres classifies non-ASCII
// spaces by locale, so `\s` would let the parser and the SQL filter disagree.
// The parser matches the untrimmed descriptor for the same reason.
export const descriptorProcessors = [
  {
    value: "square",
    label: "Square",
    pattern: "^[ \\t]*(SQ|SQUARE)[ \\t]*\\*",
  },
  { value: "toast", label: "Toast", pattern: "^[ \\t]*TST[ \\t]*\\*" },
  {
    value: "paypal",
    label: "PayPal",
    pattern: "^[ \\t]*(PAYPAL|PP)[ \\t]*\\*",
  },
  { value: "shopify", label: "Shopify", pattern: "^[ \\t]*SP[ \\t]+" },
  { value: "instacart", label: "Instacart", pattern: "^[ \\t]*IC[ \\t]*\\*" },
  { value: "py", label: "PY", pattern: "^[ \\t]*PY[ \\t]*\\*" },
] as const satisfies readonly {
  value: z.infer<typeof descriptorProcessor>;
  label: string;
  pattern: string;
}[];

const US_STATE =
  /^(A[KLRZ]|C[AOT]|D[CE]|FL|GA|HI|I[ADLN]|K[SY]|LA|M[ADEINOST]|N[CDEHJMVY]|O[HKR]|PA|RI|S[CD]|T[NX]|UT|V[AT]|W[AIVY])$/u;

// Multiword US cities common in descriptors; a trailing match is removed
// whole, so a merchant word like `LAKE` survives unless the full name matches.
const MULTIWORD_CITIES = new Set([
  "SAN FRANCISCO",
  "SAN JOSE",
  "SAN DIEGO",
  "SAN ANTONIO",
  "SAN MATEO",
  "SANTA MONICA",
  "SANTA CLARA",
  "SANTA BARBARA",
  "SANTA CRUZ",
  "SANTA FE",
  "LOS ANGELES",
  "LOS ALTOS",
  "LAS VEGAS",
  "NEW YORK",
  "NEW ORLEANS",
  "SALT LAKE CITY",
  "KANSAS CITY",
  "JERSEY CITY",
  "OKLAHOMA CITY",
  "ST LOUIS",
  "ST PAUL",
  "SAINT LOUIS",
  "SAINT PAUL",
  "FORT WORTH",
  "FORT LAUDERDALE",
  "PALO ALTO",
  "PALM SPRINGS",
  "EL PASO",
  "LONG BEACH",
  "BATON ROUGE",
  "COLORADO SPRINGS",
  "DES MOINES",
  "ANN ARBOR",
  "LITTLE ROCK",
  "VIRGINIA BEACH",
  "BEVERLY HILLS",
  "CULVER CITY",
  "DALY CITY",
  "REDWOOD CITY",
  "MOUNTAIN VIEW",
  "NORTH BEND",
  "PORT ANGELES",
]);

/**
 * Splits a bank descriptor into its processor and a searchable merchant
 * phrase: the processor prefix, store and reference numbers, a trailing
 * phone number, and a trailing `CITY ST` are removed. A run of two or more
 * spaces is the bank's fixed-width field padding, so the name ends there.
 * `merchant` is null when fewer than three letters remain.
 */
export function parseBankDescriptor(raw: string | null | undefined) {
  let text = raw ?? "";
  const matched = descriptorProcessors.find((processor) =>
    new RegExp(processor.pattern, "iu").test(text),
  );
  if (matched) text = text.replace(new RegExp(matched.pattern, "iu"), "");
  text = text.trim();
  const padded = text.split(/[ \t]{2,}|\t/u).filter(Boolean);
  const words = (padded[0] ?? "")
    .replace(/\(?\d{3}\)?[-. ]?\d{3}[-. ]?\d{4}\s*$/u, " ")
    .replace(/#\s*\d+/gu, " ")
    // A long ticket or reference run may be glued to the city that follows
    // (`0123456789012SEATTLE`); five or more digits are never a name, while
    // short alphanumerics (`7ELEVEN`, `3M`, `SFO2`) stay whole.
    .replace(/\d{5,}/gu, " ")
    .replace(/\b\d{3,}\b/gu, " ")
    .replace(/[*#]+/gu, " ")
    .trim()
    .split(/\s+/u)
    .filter(Boolean);
  // A trailing state code and its city: a known multiword city whole,
  // otherwise one word, while a name remains.
  if (words.length >= 3 && US_STATE.test(words.at(-1)?.toUpperCase() ?? "")) {
    words.pop();
    const city = [3, 2].find(
      (size) =>
        words.length > size &&
        MULTIWORD_CITIES.has(words.slice(-size).join(" ").toUpperCase()),
    );
    words.splice(-(city ?? 1));
  }
  const merchant = words.join(" ").toLowerCase();
  return {
    processor: matched?.value ?? null,
    merchant: (merchant.match(/\p{L}/gu)?.length ?? 0) >= 3 ? merchant : null,
  };
}

const postedDateStatusSchema = z.object({
  status: financialTransactionStatus,
  transactionDate: plainDate.nullable(),
  postedDate: plainDate.nullable(),
});

export const postedRequiresDate = <T extends z.ZodType>(schema: T) =>
  schema.refine(
    (value) => {
      const result = postedDateStatusSchema.safeParse(value);
      // The underlying schema already reports malformed date and status fields.
      if (!result.success) return true;
      const transaction = result.data;
      return (
        transaction.status !== "posted" ||
        transaction.transactionDate !== null ||
        transaction.postedDate !== null
      );
    },
    {
      message: "Posted transactions require a transaction date or posting date",
      path: ["postedDate"],
    },
  );

export function financialTransactionReadSchemas<S extends z.ZodRawShape>(
  base: z.ZodObject<S>,
) {
  const output = postedRequiresDate(base);
  return { output, list: output, detail: output };
}
