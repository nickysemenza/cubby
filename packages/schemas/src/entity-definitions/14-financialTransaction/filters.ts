import { historicalDateRangePresets } from "../../date-range";
import { defineEntityFilters } from "../definition.js";
import {
  booleanOptions,
  presenceOptions,
  relatedFilterTriplet,
} from "../filter-helpers";

export const financialTransactionFilters = defineEntityFilters({
  schema: {
    module: "@cubby/schemas/financial-transaction",
    export: "financialTransactionFilterFields",
  },
  descriptors: [
    {
      columnId: "itemizationExpectation",
      deriveSchema: true,
    },

    {
      columnId: "sourceTransactionRecordId",
      kind: "idMulti",
      brandRef: { entity: "sourceTransactionRecord" },
      deriveSchema: true,
      placeholder: "Filter source records...",
    },
    {
      columnId: "allocationIntegrity",
      kind: "multiselect",
      options: [{ value: "defect", label: "Problem" }],
      placeholder: "Filter allocation integrity...",
    },
    {
      columnId: "descriptorProcessor",
      kind: "multiselect",
      placeholder: "Filter payment processor...",
    },
    {
      columnId: "transaction",
      field: "search",
      urlKey: "q",
      kind: "text",
      placeholder: "Search transactions...",
      deriveSchema: true,
      schemaDescription: "Substring match on merchant or raw description",
      anyOf: ["merchant", "rawDescription"],
    },
    {
      columnId: "kind",
      deriveSchema: true,
      schemaFromRead: true,
      options: [
        { value: "purchase", label: "Purchase" },
        { value: "refund", label: "Refund" },
        { value: "account_transfer", label: "Account transfer" },
        { value: "credit_card_payment", label: "Credit card payment" },
        { value: "fee", label: "Fee" },
        { value: "interest", label: "Interest" },
        { value: "income", label: "Income" },
        { value: "adjustment", label: "Adjustment" },
        { value: "other", label: "Other" },
      ],
    },
    {
      columnId: "status",
      deriveSchema: true,
      schemaFromRead: true,
      options: [
        { value: "expected", label: "Expected" },
        { value: "observed", label: "Observed" },
        { value: "pending", label: "Pending" },
        { value: "posted", label: "Posted" },
        { value: "void", label: "Void" },
      ],
    },
    {
      columnId: "proofTier",
      deriveSchema: true,
      schemaFromRead: true,
      options: [
        { value: "member_pinned", label: "Confirmed" },
        { value: "proven", label: "Proven" },
        { value: "inferred", label: "Inferred" },
        { value: "assumed", label: "Assumed" },
      ],
    },
    {
      columnId: "postedDate",
      deriveSchema: true,
      stored: true,
      options: [...historicalDateRangePresets],
      expandRef: {
        module: "~/entity/filter-behavior",
        export: "resolvePostedDate",
      },
    },
    {
      columnId: "accountId",
      deriveSchema: true,
    },
    {
      columnId: "merchantVendorId",
      deriveSchema: true,
    },
    {
      columnId: "likelyPurchaserId",
      urlKey: "person",
      kind: "idMulti",
      label: "Person",
      brandRef: { entity: "ledgerParty" },
      currentMember: true,
      deriveSchema: true,
      derived: true,
      nullable: {
        field: "likelyPurchaserIdPresenceFilter",
        label: "person",
      },
      schemaDescription:
        "Confirmed or likely member who made the charge (linked Purchase purchaser, sole cardholder, or Vendor Account / order-history heuristic). Ledger Party codes or @me; values OR together. The presence filter's none matches charges with no confirmed or likely person.",
    },
    {
      columnId: "likelyPurchaserCertainty",
      urlKey: "certainty",
      label: "Certainty",
      deriveSchema: true,
      derived: true,
      placeholder: "Filter attribution certainty...",
      options: [
        { value: "confirmed", label: "Confirmed" },
        { value: "likely", label: "Likely" },
      ],
    },
    {
      columnId: "cardholderId",
      urlKey: "cardholder",
      kind: "idMulti",
      label: "Cardholder",
      brandRef: { entity: "ledgerParty" },
      currentMember: true,
      deriveSchema: true,
      derived: true,
      // No cardholder: none named, or an authorized user could have paid.
      nullable: { field: "cardholderIdPresenceFilter", label: "cardholder" },
      schemaDescription:
        "The one member who could have made the charge: the account's primary cardholder, when no authorized user's access covers its date. Ledger Party codes or @me; values OR together. The presence filter's none matches charges with no known cardholder.",
    },
    {
      columnId: "accountOwnerId",
      urlKey: "accountOwner",
      kind: "idMulti",
      label: "Account owner",
      brandRef: { entity: "ledgerParty" },
      currentMember: true,
      deriveSchema: true,
      derived: true,
      nullable: {
        field: "accountOwnerIdPresenceFilter",
        label: "account owner",
      },
      schemaDescription:
        "The member Ledger Party that owns the transaction's financial account. Ledger Party codes or @me; values OR together. The presence filter's none matches charges on accounts with no member owner.",
    },
    {
      columnId: "unmatchedPurchaseCharge",
      kind: "boolean",
      label: "Unmatched purchase charge",
      placeholder: "Filter unmatched purchase charges...",
      deriveSchema: true,
      derived: true,
      options: booleanOptions(
        "Unmatched purchase charge",
        "Matched or non-purchase",
      ),
      schemaDescription:
        "Live purchase charge (status neither void nor expected) with no live Purchase allocation and no live Expense booked via bookingTransactionCode.",
    },
    {
      columnId: "purchaseId",
      derived: "purchase",
    },
    {
      columnId: "purchasePresence",
      field: "purchasePresenceFilter",
      kind: "presence",
      derived: "purchase",
      placeholder: "Filter purchase links...",
      options: presenceOptions("Has purchase"),
    },
    {
      columnId: "itemization",
      placeholder: "Filter itemization...",
    },
    {
      columnId: "sourceRefs",
      field: "source",
      urlKey: "source",
      wire: { kind: "param", name: "source" },
      kind: "multiselect",
      placeholder: "Filter by source...",
      optionsKey: "source",
    },
    {
      columnId: "externalId",
      kind: "multiselect",
    },
    {
      columnId: "merchant",
      kind: "text",
      deriveSchema: true,
      anyOf: ["merchant"],
    },
    {
      columnId: "merchantExact",
      kind: "multiselect",
      label: "Exact merchant",
      deriveSchema: true,
      derived: true,
      nullable: { field: "merchantExactPresenceFilter", label: "merchant" },
      schemaDescription:
        "Exact trimmed bank merchant text. Values OR together; the presence filter's none matches blank or unnamed merchants.",
    },
    {
      columnId: "transactionDate",
      deriveSchema: true,
      stored: true,
    },
    {
      columnId: "amount",
      deriveSchema: true,
      stored: true,
      options: [
        {
          value: "gte1000",
          label: "$1,000 and up",
          expand: { amountMin: 1000 },
        },
        {
          value: "gte250",
          label: "$250 and up",
          expand: { amountMin: 250 },
        },
        { value: "gte50", label: "$50 and up", expand: { amountMin: 50 } },
        {
          value: "credits",
          label: "Credits (≤ $0)",
          expand: { amountMax: 0 },
        },
      ],
    },
    {
      columnId: "amountMin",
      kind: "text",
      placeholder: "Minimum amount...",
    },
    {
      columnId: "amountMax",
      kind: "text",
      placeholder: "Maximum amount...",
    },
    {
      columnId: "transactionDateFrom",
      kind: "text",
      placeholder: "Transaction date from...",
    },
    {
      columnId: "transactionDateTo",
      kind: "text",
      placeholder: "Transaction date to...",
    },
    {
      columnId: "postedDateFrom",
      kind: "text",
      placeholder: "Posted date from...",
    },
    {
      columnId: "postedDateTo",
      kind: "text",
      placeholder: "Posted date to...",
    },
    ...relatedFilterTriplet({
      columnId: "related:financialTransaction.vendor",
      field: "vendorSearch",
      urlKey: "related-vendor",
      entity: "vendor",
      label: "related vendor",
      idColumnId: "vendorId",
      presenceColumnId: "vendorPresenceFilter",
    }),
    ...relatedFilterTriplet({
      columnId: "related:financialTransaction.expenses",
      field: "expenseSearch",
      urlKey: "related-expense",
      entity: "expense",
      label: "related expenses",
      idColumnId: "expenseId",
      presenceColumnId: "expensePresenceFilter",
    }),
    ...relatedFilterTriplet({
      columnId: "related:financialTransaction.products",
      field: "productSearch",
      urlKey: "related-product",
      entity: "product",
      label: "related products",
      idColumnId: "productId",
      presenceColumnId: "productPresenceFilter",
    }),
  ],
});
