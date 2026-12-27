import { duplicateProductIdentitySchema } from "./problem-identities";
export { duplicateProductIdentitySchema } from "./problem-identities";
import { withFieldEnvelopes } from "./field-envelope";
import {
  productFieldEnvelopeFields,
  productPublicReadFields,
} from "./generated/entity-field-envelope-fields.product.gen";
import { z } from "zod";
import { locationRefOut } from "./location-fields";
import { amount, baseKind, dateTime } from "./codec";
import { money, moneyNullable } from "./money";
import { entityConnectionItem } from "./entity-connections";
import { referentialLivenessViolationSchema } from "./entity-integrity";
import {
  cookbookShortcode,
  expenseShortcode,
  financialAccountShortcode,
  financialTransactionShortcode,
  ingredientShortcode,
  productShortcode,
  projectShortcode,
  purchaseShortcode,
  recipeShortcode,
  shortcodeSchema,
  taskShortcode,
  vendorShortcode,
} from "./identifiers";
import { plainDate } from "./project";
import type { MemberDecision } from "./work-queue";

export { baseKind } from "./codec";

const productProblemFields = {
  id: productShortcode,
  name: z.string(),
  brandName: z.string().nullable(),
};
const coverageFields = {
  covered: z.array(baseKind),
  applicable: z.array(baseKind),
};

const rawDuplicateUniqueProductSchema = z.object({
  ...productProblemFields,
  expectedQuantity: z.number().nullable(),
  locations: z.array(locationRefOut),
});

export const duplicateUniqueProductSchema = withFieldEnvelopes(
  rawDuplicateUniqueProductSchema,
  { brandName: productFieldEnvelopeFields.brandName },
  productPublicReadFields,
);

const rawOrphanedProductSchema = z.object({
  ...productProblemFields,
  createdAt: dateTime,
});

const orphanedProductSchema = withFieldEnvelopes(
  rawOrphanedProductSchema,
  { brandName: productFieldEnvelopeFields.brandName },
  productPublicReadFields,
);

/**
 * A product sold by weight whose expense lines nonetheless claim a fixed
 * quantity, so `derivedPrice` averages line totals for items that each weighed
 * something different. The average is not a unit price, and a gram-denominated
 * recipe line reading through it gets no money path at all — it drops out of
 * `costCovered` silently rather than erroring.
 *
 * Distinct from `productsWithoutMappings`, which needs the pack size in the
 * product NAME (a weight-sold item never carries one — the line reads
 * "1 Each"), and from `productMissingPrice`, which these products pass: they
 * look priced, which is exactly why the gap is invisible.
 *
 * The signature is a repeat-purchase one, so it needs history to fire:
 * `distinctPriceFraction` separates weight-sold goods (nearly every purchase a
 * different amount) from packaged goods whose price merely drifted across sales
 * and years (a handful of prices repeated many times). Measured on this
 * household's ledger, weight-sold produce and meat sit at 0.80-0.97 while
 * per-each and packaged goods sit at 0.19-0.32.
 *
 * The fix is a weight-to-money unit mapping; `price` is the wrong shape here
 * and setting it papers over the gap.
 */
const rawWeightSoldProductSchema = z.object({
  ...productProblemFields,
  /** Priced principal expense lines behind the verdict. */
  lineCount: z.number().int().positive(),
  /** Distinct unit costs ÷ `lineCount`. Near 1 means priced by weight. */
  distinctPriceFraction: z.number(),
  lowUnitCost: money,
  highUnitCost: money,
  /** Non-null means a recipe can already read through it and mis-cost. */
  ingredientId: ingredientShortcode.nullable(),
});

const weightSoldProductSchema = withFieldEnvelopes(
  rawWeightSoldProductSchema,
  { brandName: productFieldEnvelopeFields.brandName },
  productPublicReadFields,
);

// A recorded `projectTool` link for a tool we did not own while the project
// ran. The `trade_match` suggestion lane shipped without consulting ownership
// dates, so it drew candidates from the whole present-day tool shelf — for a
// 2020 project, 293 of the 295 inventoried tools were acquired after it ended.
// Suggestion and every write path now refuse these; this reports the ones that
// were already recorded before the gate existed.
//
// Converges to zero and each row is unambiguously wrong, but the fix is not
// always "detach": a tool bought before the ledger's coverage of it begins
// looks acquired-late, in which case the missing acquisition Expense is the
// real defect. Both dates ride along so the row says which.
const rawToolUsedOutsideOwnershipSchema = z.object({
  ...productProblemFields,
  projectId: projectShortcode,
  projectName: z.string(),
  conflict: z.enum(["acquired_after_end", "disposed_before_start"]),
  toolDate: plainDate,
  projectBoundary: plainDate,
});

const toolUsedOutsideOwnershipSchema = withFieldEnvelopes(
  rawToolUsedOutsideOwnershipSchema,
  { brandName: productFieldEnvelopeFields.brandName },
  productPublicReadFields,
);

/**
 * A product whose own NAME states a pack size it has no unit mapping for —
 * "Bagged Yellow Onions, 32 OZ" with no `1 each = 32 oz` edge, so it can show
 * no comparable unit price.
 *
 * `proposed` is the parsed amount, pre-computed server-side by the Rust
 * grammar, and `token` is the exact substring it came from so the card can show
 * its own evidence rather than asking the reader to trust it. Accepting is a
 * human act: titles that carry a pack count are refused upstream precisely
 * because they parse to a per-each size 6-12x too small.
 */
const rawProductWithTitleDerivableSizeSchema = z.object({
  ...productProblemFields,
  // The category path as text ("Produce > Onions"). Not `category`: Product's
  // public read field of that name is the embedded ProductCategory row.
  categoryPath: z.string().nullable(),
  // `amount` — the Rust title grammar that produces `proposed` always parses
  // a real unit token (that's the substring `token` echoes), so the added
  // `unit.min(1)` can't reject it.
  proposed: amount,
  token: z.string(),
});

const productWithTitleDerivableSizeSchema = withFieldEnvelopes(
  rawProductWithTitleDerivableSizeSchema,
  { brandName: productFieldEnvelopeFields.brandName },
  productPublicReadFields,
);

export const rawIngredientWithPartialCoverageSchema = z.object({
  ...productProblemFields,
  coverage: z.object(coverageFields),
  hasPrice: z.boolean(),
  hasUsdaLink: z.boolean(),
  usdaUnavailable: z.boolean(),
  ingredientId: ingredientShortcode,
});

const ingredientWithPartialCoverageSchema = withFieldEnvelopes(
  rawIngredientWithPartialCoverageSchema,
  { brandName: productFieldEnvelopeFields.brandName },
  productPublicReadFields,
);

// An ingredient carrying ≥1 "unused" alias — one that's redundant (case-only dup
// of the name/another alias) or never matched by a recipe line. `aliases` is the
// full current list so the card can compute the keep-set; `unusedAliases` is the
// subset to strip (the delete removes only these, never the ingredient).
export const ingredientWithUnusedAliasesSchema = z.object({
  id: ingredientShortcode,
  name: z.string(),
  aliases: z.array(z.string()),
  unusedAliases: z.array(z.string()),
});

// --- Recount staleness (tenet 1: inventory truth is restored only by a
// deliberate recount, so an uncounted bin is unverified, not accurate). ---

const labelVariantFields = {
  value: z.string(),
  /**
   * How much backs this spelling: products carrying it for a brandName, live
   * purchases pointing at it for a vendor (whose name is unique per row, so
   * counting rows there could never produce a majority).
   */
  count: z.number().int(),
  canonical: z.string(),
  canonicalCount: z.number().int(),
};

const duplicateVendorSchema = z.object({
  ...labelVariantFields,
  sampleId: vendorShortcode,
  canonicalSampleId: vendorShortcode,
  additional: z
    .array(
      z.object({
        value: z.string(),
        count: z.number().int(),
        sampleId: vendorShortcode,
      }),
    )
    .optional(),
});

export const rawProductWithIslandedMappingsSchema = z.object({
  ...productProblemFields,
  islandCount: z.number(),
  islands: z.array(
    z.object({
      units: z.array(z.string()),
      exampleUnit: z.string(),
    }),
  ),
  coverage: z.object(coverageFields),
});

const productWithIslandedMappingsSchema = withFieldEnvelopes(
  rawProductWithIslandedMappingsSchema,
  { brandName: productFieldEnvelopeFields.brandName },
  productPublicReadFields,
);

// A planned meal whose cost rollup is knowingly incomplete: at least one of
export const staleIngredientParseSchema = z.object({
  // A RecipeSectionIngredient row id — an internal child row, not one of the
  // shortcode entities, so it stays a plain uuid string.
  recipeSectionIngredientId: z.string(),
  recipeId: recipeShortcode,
  recipeName: z.string(),
  ingredientId: ingredientShortcode,
  storedName: z.string(),
  rawLine: z.string(),
  parsedName: z.string(),
  nameDrift: z.boolean(),
  storedAmounts: z.array(amount),
  parsedAmounts: z.array(amount),
  amountDrift: z.boolean(),
  storedModifier: z.string().nullable(),
  parsedModifier: z.string().nullable(),
  modifierDrift: z.boolean(),
});

const rawProductWithBetterUpcDataSchema = z.object({
  ...productProblemFields,
  upc: z.string(),
  // Each field is set only when a fresh lookup would fill it (stored value empty
  // AND lookup has one). null ⇒ no change for that field. A row always has ≥1
  // non-null field. `imageUrl` is an absolute URL ready to render.
  proposed: z.object({
    brandName: z.string().nullable(),
    price: moneyNullable, // dollars, matches product.price + lookup.priceDollars
    imageUrl: z.string().nullable(),
  }),
});

const productWithBetterUpcDataSchema = withFieldEnvelopes(
  rawProductWithBetterUpcDataSchema,
  { brandName: productFieldEnvelopeFields.brandName },
  productPublicReadFields,
);

/**
 * A provider export whose stored rows fall short of the count the client
 * declared — a chunked ingest that stopped partway.
 *
 * This is deliberately the ONLY statement-ledger detector. "Every unmatched row"
 * is not a defect list: it is the drift worklist, 15k rows at its widest, and
 * putting it here would make `activity_read.report` unusable. Unmatched rows are read
 * through `finance_read.source_transaction_records({matchState:"unmatched"})` instead.
 */
const incompleteTransactionImportSchema = z.object({
  source: z.string(),
  label: z.string(),
  fingerprint: z.string(),
  rowCountDeclared: z.number().int(),
  rowCountStored: z.number().int(),
});

const productIdentifierOutsideIssuerSchema = z.object({
  vendorId: vendorShortcode,
  vendorName: z.string(),
  source: z.string(),
  issuer: z.string().nullable(),
  identifierCount: z.number().int(),
  kinds: z.array(z.string()),
});

/** One stored Product barcode that fails its GS1 check digit, verbatim. */
const productInvalidBarcodeSchema = z.object({
  id: productShortcode,
  name: z.string(),
  source: z.string(),
  kind: z.string(),
  barcode: z.string(),
  isPrimary: z.boolean(),
});

const invalidFinancialJsonSchema = z.discriminatedUnion("entity", [
  z.object({
    entity: z.literal("financialAccount"),
    id: financialAccountShortcode,
    field: z.enum(["identity", "sourceAliases", "cardNumbers"]),
    message: z.string(),
  }),
  z.object({
    entity: z.literal("financialTransaction"),
    id: financialTransactionShortcode,
    field: z.literal("sourceRefs"),
    message: z.string(),
  }),
]);

// Grouped output shapes — the Problems page loads detectors in cost-grouped
// chunks (one Start operation each, so every group runs in
// its own Worker invocation/CPU budget; see root-provider.tsx). The groups split
// by cost: `fast` is all DB-only detectors; the rest isolate the heavier ones
// (USDA-coverage, UPC) so no single invocation sums all the CPU. The two WASM
// parse-sweeps (stale parses, unused aliases) are NOT here — they re-parse every
// recipe line and blew the CPU/memory budget on the request path, so they live as
// manual dry-run/fix-all actions in Settings → Maintenance instead.
const sectionTotalsSchema = z.record(z.string(), z.number().int());

/**
 * Which cost-grouped query a detector runs in. `fast` is DB-only (no WASM, no
 * network); `coverage` tolerates a per-product WASM call; `upc` calls the UPC
 * provider.
 */
export type ProblemLane = "fast" | "coverage" | "upc";

/**
 * `defect` rows are unambiguously wrong and converge to zero; only they reach
 * `totalProblems` and the navbar badge. `coverage` rows are a standing backlog
 * (or ambiguous) and are counted separately.
 */
export type ProblemClass = "defect" | "coverage";

const detector = <
  const L extends ProblemLane,
  const C extends ProblemClass,
  I extends z.ZodType,
>(
  lane: L,
  problemClass: C,
  item: I,
) => ({ lane, problemClass, item });

/**
 * Every Problems detector: its cost lane, class, and row schema. The lane
 * schemas, `PROBLEM_CLASS`, the count payload, and `ProblemItem` are all
 * derived from this one table.
 */
export const rawProblemDetectors = {
  // --- fast lane ---
  // Two rows for one brand and model split spend, stock, and identifiers
  // across both, and the group converges to zero once merged. No auto-fix:
  // which row survives decides which identifiers and name stand.
  duplicateProductIdentities: detector(
    "fast",
    "defect",
    duplicateProductIdentitySchema,
  ),
  orphanedProducts: detector("fast", "defect", rawOrphanedProductSchema),
  // Unambiguously wrong and converges to zero: a live record of a checked kind
  // (see `ORPHAN_CHECK_KINDS`) with no physical connection at all is nothing
  // in the house refers to it, same reasoning as `orphanedProducts` but read
  // from the generic EntityEdge source rather than a product-specific scan.
  // No auto-fix: which side is stale is an operator call.
  unconnectedEntities: detector("fast", "defect", entityConnectionItem),
  // The edge asserts something that could not have happened, and the gate that
  // now rejects new ones means the list only shrinks. No auto-fix: detaching is
  // usually right, but a missing acquisition Expense produces the same row and
  // deleting the edge would bury the real defect.
  toolsUsedOutsideOwnership: detector(
    "fast",
    "defect",
    rawToolUsedOutsideOwnershipSchema,
  ),
  // COVERAGE for the same reason as `productsWithTitleDerivableSize` below: a
  // household keeps buying weight-sold groceries, so new rows keep arriving no
  // matter how diligently the backlog is worked. Classing it `defect` would put
  // a standing population into the navbar badge, which is what that class is
  // meant to keep clear. Each row is still real work — the fix is a
  // weight-to-money mapping — it just never reaches zero and stays there.
  weightSoldProducts: detector("fast", "coverage", rawWeightSoldProductSchema),
  // Two roster rows for one real vendor is simply wrong — that vendor's spend is
  // split across both — and it converges to zero: `mergeVendors` folds the pair
  // and the pair never comes back (the live roster sits at 0 across 114 vendors).
  // Not `coverage`: there is no backlog being worked through and no denominator,
  // and a reported row is never legitimately
  // correct as it stands.
  duplicateVendors: detector("fast", "defect", duplicateVendorSchema),
  // Converges to zero: moving the rows under the issuer (or making the source
  // the issuer) clears it. No auto-fix: the move rewrites identity evidence.
  productIdentifiersOutsideIssuer: detector(
    "fast",
    "defect",
    productIdentifierOutsideIssuerSchema,
  ),
  // Converges to zero: each row clears when a reviewed correction replaces the
  // stored barcode through the `gtin` write boundary. No auto-fix: the right
  // digits come only from label or retailer evidence, and recomputing a check
  // digit would invent an identifier that may belong to another product.
  productsWithInvalidBarcodes: detector(
    "fast",
    "defect",
    productInvalidBarcodeSchema,
  ),
  invalidFinancialJson: detector("fast", "defect", invalidFinancialJsonSchema),
  // A live row still pointing at a soft-deleted target — see
  // `findReferentialLivenessViolations`. DB-only and cheap (one UNION ALL over
  // 34 indexed FK joins), so it belongs in `fast` rather than earning its own
  // cost group: the expense is I/O, not the CPU the other groups isolate.
  // A dangling reference is unambiguously wrong and converges to zero — it can
  // only appear when a removal path forgets to detach, re-point, or cascade.
  // Production sat at zero when this detector landed, so any row is a real
  // regression rather than a backlog to work through. No auto-fix is offered:
  // clearing the FK and deleting the source row are both plausible and not
  // interchangeable, and picking wrong destroys data with no restore path.
  referentialLivenessViolations: detector(
    "fast",
    "defect",
    referentialLivenessViolationSchema,
  ),
  // Links declared acyclic (Project/Task blocked-by, Product components) are
  // DAGs. New writes are locked and checked, so a reported cycle is
  // out-of-band corruption that can make actionable work, tracker chains and
  // kit rollups contradict one another or terminate defensively. The detector
  // checks every acyclic link kind whose entity this row admits.
  dependencyCycles: detector(
    "fast",
    "defect",
    z.object({
      entity: z.enum(["product", "project", "task"]),
      path: z
        .array(z.union([productShortcode, projectShortcode, taskShortcode]))
        .min(2),
      description: z.string().min(1),
    }),
  ),
  incompleteTransactionImports: detector(
    "fast",
    "defect",
    incompleteTransactionImportSchema,
  ),
  // Duplicate settled money: over-allocated bank transactions or multiple live
  // bookings sharing one provider transaction identity.
  duplicateSettledMoney: detector(
    "fast",
    "defect",
    z.object({
      kind: z.enum([
        "over_allocated_transaction",
        "duplicate_provider_booking",
      ]),
      transactionId: financialTransactionShortcode,
      peerTransactionIds: z.array(financialTransactionShortcode),
      purchaseIds: z.array(purchaseShortcode),
      amountMinor: z.number().int(),
      allocatedMinor: z.number().int(),
      description: z.string().min(1),
    }),
  ),
  // Issuer-scoped order-ID duplicates detected regardless of date or amount.
  duplicateIssuerOrderIds: detector(
    "fast",
    "defect",
    z.object({
      vendorId: vendorShortcode,
      vendorName: z.string().min(1),
      normalizedOrderId: z.string().min(1),
      purchaseIds: z.array(purchaseShortcode).min(2),
      statedTotalsMinor: z.array(z.number().int().nullable()),
      description: z.string().min(1),
    }),
  ),
  // Unsettled or partially settled itemized order Purchases sitting beside one
  // or more candidate bank-booked lump Purchases (including signed USD deltas,
  // bounded multi-lump subsets, compact-name/cross-Vendor candidates, and
  // delayed forward-window charges). Never treats candidate[0] as proof.
  unsettledOrdersWithBankDuplicates: detector(
    "fast",
    "coverage",
    z.object({
      vendorId: vendorShortcode,
      vendorName: z.string().min(1),
      orderPurchaseId: purchaseShortcode,
      orderDate: z.string().min(1),
      // Null for an order without a total, line or payment yet.
      orderTotalMinor: z.number().int().nullable(),
      settledMinor: z.number().int(),
      remainingCapacityMinor: z.number().int().nullable(),
      isPartiallySettled: z.boolean(),
      reviewDigest: z.string().min(1),
      candidates: z.array(
        z.object({
          candidateKey: z.string().min(1),
          bankPurchaseIds: z.array(purchaseShortcode).min(1),
          lumps: z
            .array(
              z.object({
                purchaseId: purchaseShortcode,
                vendorId: vendorShortcode,
                vendorName: z.string().min(1),
                date: z.string().min(1),
                amountMinor: z.number().int(),
                dayOffsetFromOrder: z.number().int(),
              }),
            )
            .min(1),
          bankTotalMinor: z.number().int(),
          signedDeltaMinor: z.number().int(),
          vendorRelation: z.enum([
            "same_vendor",
            "compact_name_collision",
            "cross_vendor",
          ]),
          isMultiLump: z.boolean(),
          isDelayed: z.boolean(),
          evidenceReasons: z
            .array(
              z.enum([
                "same_vendor",
                "compact_name_collision",
                "cross_vendor",
                "order_corroborated",
                "exact_amount",
                "amount_delta",
                "multi_lump_subset",
                "partially_settled_order",
                "delayed_settlement",
              ]),
            )
            .min(1),
          requiresNonConfirmingMerchant: z.boolean(),
        }),
      ),
      competingCandidateCount: z.number().int().nonnegative(),
      subsetSearchOverflow: z.boolean(),
      ambiguityReasons: z.array(
        z.enum([
          "multiple_candidates",
          "subset_search_overflow",
          "amount_delta",
          "cross_vendor_candidate",
          "compact_name_collision",
          "delayed_settlement",
          "multi_lump_subset",
        ]),
      ),
      recommendedActions: z
        .array(
          z.enum([
            "retrieve_final_receipt",
            "reconcile_with_evidence",
            "keep_distinct",
          ]),
        )
        .min(1),
      description: z.string().min(1),
    }),
  ),
  // Cross-check anomalies across Shipments, ShopOrders, Purchases, and delivery Emails.
  shipmentFulfillmentAnomalies: detector(
    "fast",
    "defect",
    z.object({
      kind: z.enum([
        "delivered_email_open_shipment",
        "phantom_untracked_shipment",
        "duplicate_tracking_number",
        "unlinked_shop_order_match",
      ]),
      shipmentIds: z.array(shortcodeSchema("shipment")),
      purchaseId: purchaseShortcode.nullable(),
      shopOrderId: shortcodeSchema("shopOrder").nullable(),
      emailId: shortcodeSchema("email").nullable(),
      trackingNumber: z.string().nullable(),
      description: z.string().min(1),
    }),
  ),
  // Cancellation/refund cent and quantity conservation violations, including
  // unlinked negative cancellation offsets beside product-linked lines.
  cancellationConservationViolations: detector(
    "fast",
    "defect",
    z.object({
      kind: z.enum([
        "unlinked_cancellation_offset",
        "cancelled_purchase_nonzero_net",
        "cancelled_product_nonzero_quantity",
      ]),
      purchaseId: purchaseShortcode,
      productId: productShortcode.nullable(),
      expenseIds: z.array(expenseShortcode),
      netCents: z.number().int(),
      netQuantity: z.number(),
      description: z.string().min(1),
    }),
  ),
  conflictingOrderLineDecisions: detector(
    "fast",
    "defect",
    z.object({
      purchaseId: purchaseShortcode,
      expenseId: expenseShortcode.nullable(),
      currentKind: z.enum(["none", "set"]),
      missingShares: z.number().int().nonnegative(),
      description: z.string().min(1),
    }),
  ),
  // Active Purchases sitting beside current whole-order cancellation evidence
  // that has not been applied and not dismissed or resolved in DecisionCurrentState.
  unappliedOrderCancellation: detector(
    "fast",
    "defect",
    z.object({
      purchaseId: purchaseShortcode,
      vendorId: vendorShortcode,
      vendorName: z.string().min(1),
      orderId: z.string().nullable(),
      statedTotalMinor: z.number().int().nullable(),
      netVendorCents: z.number().int(),
      evidenceKind: z.enum(["observation", "email_link"]),
      emailId: shortcodeSchema("email").nullable(),
      observationId: z.string().nullable(),
      description: z.string().min(1),
    }),
  ),
  // Cookbook source-recipe ID coverage: missing persisted IDs, duplicates,
  // orphaned IDs, or uncovered extraction entries.
  cookbookSourceCoverageGaps: detector(
    "fast",
    "defect",
    z.object({
      cookbookId: cookbookShortcode,
      cookbookName: z.string().min(1),
      totalSourceRecipes: z.number().int().nonnegative(),
      missingSourceIdCount: z.number().int().nonnegative(),
      duplicateSourceIds: z.array(z.string()),
      orphanedSourceIds: z.array(z.string()),
      uncoveredSourceCount: z.number().int().nonnegative(),
      description: z.string().min(1),
    }),
  ),
  // --- coverage lane ---
  // USDA-coverage detectors — share one product scan + USDA enrichment.
  //
  // `productsWithTitleDerivableSize` needs no USDA and no network, but it does
  // run WASM per candidate, which is exactly what the `fast` lane's "DB-only,
  // no WASM/network" contract excludes. It lives here rather than there because
  // this is the lane that already tolerates a per-product WASM call, and because
  // a WASM sweep on the cheap hot path is the specific mistake that took the
  // Worker down once (see the parse-sweep note above `sectionTotalsSchema`).
  ingredientsWithPartialCoverage: detector(
    "coverage",
    "defect",
    rawIngredientWithPartialCoverageSchema,
  ),
  productsWithIslandedMappings: detector(
    "coverage",
    "defect",
    rawProductWithIslandedMappingsSchema,
  ),
  // COVERAGE, not defect, and the distinction is load-bearing: only `defect`
  // rows reach `totalProblems` and the navbar badge, and there are ~1,400 of
  // these. It is also genuinely never-zero — new products keep arriving with a
  // size in the title — which is the definition of coverage here.
  productsWithTitleDerivableSize: detector(
    "coverage",
    "coverage",
    rawProductWithTitleDerivableSizeSchema,
  ),
  // --- upc lane ---
  // COVERAGE, not defect: the proposals come from an external provider, so the
  // count snapshot skips this lane and the navbar badge must not include it.
  // The Problems page still loads it (`getUpc`) and lists the rows.
  productsWithBetterUpcData: detector(
    "upc",
    "coverage",
    rawProductWithBetterUpcDataSchema,
  ),
};

const problemDetectors = {
  ...rawProblemDetectors,
  orphanedProducts: {
    ...rawProblemDetectors.orphanedProducts,
    item: orphanedProductSchema,
  },
  weightSoldProducts: {
    ...rawProblemDetectors.weightSoldProducts,
    item: weightSoldProductSchema,
  },
  toolsUsedOutsideOwnership: {
    ...rawProblemDetectors.toolsUsedOutsideOwnership,
    item: toolUsedOutsideOwnershipSchema,
  },
  productsWithTitleDerivableSize: {
    ...rawProblemDetectors.productsWithTitleDerivableSize,
    item: productWithTitleDerivableSizeSchema,
  },
  ingredientsWithPartialCoverage: {
    ...rawProblemDetectors.ingredientsWithPartialCoverage,
    item: ingredientWithPartialCoverageSchema,
  },
  productsWithIslandedMappings: {
    ...rawProblemDetectors.productsWithIslandedMappings,
    item: productWithIslandedMappingsSchema,
  },
  productsWithBetterUpcData: {
    ...rawProblemDetectors.productsWithBetterUpcData,
    item: productWithBetterUpcDataSchema,
  },
};

/** Live entity projections are explicit; Run proposal evidence is never traversed. */
export const problemLiveReadProjections = {
  orphanedProducts: { entity: "product", schema: orphanedProductSchema },
  weightSoldProducts: { entity: "product", schema: weightSoldProductSchema },
  toolsUsedOutsideOwnership: {
    entity: "product",
    schema: toolUsedOutsideOwnershipSchema,
  },
  productsWithTitleDerivableSize: {
    entity: "product",
    schema: productWithTitleDerivableSizeSchema,
  },
  ingredientsWithPartialCoverage: {
    entity: "product",
    schema: ingredientWithPartialCoverageSchema,
  },
  productsWithIslandedMappings: {
    entity: "product",
    schema: productWithIslandedMappingsSchema,
  },
  productsWithBetterUpcData: {
    entity: "product",
    schema: productWithBetterUpcDataSchema,
  },
} as const;

type Detectors = typeof problemDetectors;
export type ProblemKey = keyof Detectors;
/** The row type a detector returns. */
export type ProblemItem<K extends ProblemKey> = z.infer<Detectors[K]["item"]>;
type ProblemRows<K extends ProblemKey> = z.ZodArray<Detectors[K]["item"]>;
type LaneKey<L extends ProblemLane> = {
  [K in ProblemKey]: Detectors[K]["lane"] extends L ? K : never;
}[ProblemKey];

const detectorEntries = Object.entries(problemDetectors);

const mapDetectors = <T>(
  keep: (entry: Detectors[ProblemKey]) => boolean,
  value: (entry: Detectors[ProblemKey]) => T,
): Record<string, T> =>
  Object.fromEntries(
    detectorEntries.flatMap(([key, entry]) =>
      keep(entry) ? [[key, value(entry)]] : [],
    ),
  );

const laneFields = <L extends ProblemLane>(
  lane: L,
): { [K in LaneKey<L>]: ProblemRows<K> } =>
  // SAFETY: exactly the detectors whose lane is L, each keyed by its own name
  // with `z.array` of its own item schema.
  mapDetectors(
    (entry) => entry.lane === lane,
    (entry) => z.array(entry.item),
  ) as { [K in LaneKey<L>]: ProblemRows<K> };

const problemsFastFields = laneFields("fast");
const problemsCoverageFields = laneFields("coverage");
const problemsUpcFields = laneFields("upc");

/**
 * The catalog-level truthfulness signal for filters backed by the conversion
 * projection. A ready row from another engine version is deliberately stale:
 * the list filters fail closed in that case, so reporting it as fresh would
 * turn a partial result into a healthy-looking empty Problem.
 */
const conversionCoverageFreshnessSchema = z.object({
  state: z.enum(["fresh", "stale", "unavailable"]),
  computedAt: dateTime.nullable(),
  expectedEngineVersion: z.string(),
  readyCount: z.number().int().nonnegative(),
  staleCount: z.number().int().nonnegative(),
  unavailableCount: z.number().int().nonnegative(),
  missingCount: z.number().int().nonnegative(),
});
export type ProductConversionCoverageFreshness = z.infer<
  typeof conversionCoverageFreshnessSchema
>;

// Combined output schema for all problems: every detector key is required, so
// lazy loading/cost grouping never makes fields appear optional on the
// aggregate response.
const allProblemArrayFields = {
  ...problemsFastFields,
  ...problemsCoverageFields,
  ...problemsUpcFields,
} satisfies { [K in ProblemKey]: ProblemRows<K> };

const allProblemsSchema = z.object({
  incompleteProjectIds: z.array(projectShortcode),
  ...allProblemArrayFields,
  sectionTotals: sectionTotalsSchema.default({}),
  conversionCoverageFreshness: conversionCoverageFreshnessSchema.optional(),
  totalProblems: z.number(),
});

const referentialLivenessViolationMcpOut =
  referentialLivenessViolationSchema.omit({
    targetId: true,
    sourceId: true,
  });

export const referentialLivenessViolationsMcpOut = z.array(
  referentialLivenessViolationMcpOut,
);

// SAFETY: every detector keyed by name with its own declared class.
const problemClasses = mapDetectors(
  () => true,
  (entry) => entry.problemClass,
) as { [K in ProblemKey]: Detectors[K]["problemClass"] };
export { problemClasses as PROBLEM_CLASS };

/**
 * The member decision each Problem's resolution takes (ADR 0028 §1); null
 * routes its rows to the agent backlog. A new detector must declare one.
 */
export const PROBLEM_DECISION = {
  duplicateProductIdentities: "merge",
  orphanedProducts: "delete",
  unconnectedEntities: "delete",
  toolsUsedOutsideOwnership: "contradiction",
  weightSoldProducts: null,
  duplicateVendors: "merge",
  productIdentifiersOutsideIssuer: null,
  productsWithInvalidBarcodes: null,
  invalidFinancialJson: null,
  referentialLivenessViolations: null,
  dependencyCycles: "contradiction",
  // The statement file is the member's own; an agent cannot re-import it.
  incompleteTransactionImports: "personal",
  duplicateSettledMoney: null,
  duplicateIssuerOrderIds: "merge",
  unsettledOrdersWithBankDuplicates: null,
  shipmentFulfillmentAnomalies: null,
  cancellationConservationViolations: null,
  conflictingOrderLineDecisions: null,
  unappliedOrderCancellation: null,
  cookbookSourceCoverageGaps: null,
  ingredientsWithPartialCoverage: null,
  productsWithIslandedMappings: null,
  productsWithTitleDerivableSize: null,
  productsWithBetterUpcData: null,
} as const satisfies Record<ProblemKey, MemberDecision | null>;

// SAFETY: one `z.number()` per detector key.
const byTypeFields = mapDetectors(
  () => true,
  () => z.number(),
) as { [K in ProblemKey]: z.ZodNumber };

const problemCountByType = z.object(byTypeFields);

export const problemsCountSchema = z.object({
  /** Defect rows that need a decision — what the homepage banner and Today show. */
  total: z.number().int(),
  /** Coverage-backlog rows, reported separately so they never inflate `total`. */
  coverageTotal: z.number().int(),
  byType: problemCountByType,
  /** Categories skipped or timed out. Their zeroes are omitted from the totals. */
  incompleteTypes: z.array(problemCountByType.keyof()).optional(),
});

export type AllProblems = z.infer<typeof allProblemsSchema>;
export type ProblemsCount = z.infer<typeof problemsCountSchema>;

// Per-detector item types — the canonical shapes the problems repo's find*
// functions return, inferred from the schemas above so the repo never restates
// them. `coverage.covered` carries the BaseKind union natively (via baseKind).
export type IngredientWithUnusedAliases = z.infer<
  typeof ingredientWithUnusedAliasesSchema
>;
export type StaleIngredientParse = z.infer<typeof staleIngredientParseSchema>;

// Counts powering the Settings → Maintenance "N affected" dry-run. A focused
// subset (the batch tools shown there), kept separate from problemsCount so it
// can run only cheap DB/WASM detectors — no USDA/UPC network. Keys mirror the
// canonical `problemsCount.byType` names (a Pick of them) so the Maintenance row
// and the Problems section read the same field — no third naming convention.
export const maintenanceCountsSchema = z.object({
  productsWithNoImages: z.number().int(),
  locationsWithoutAiDescription: z.number().int(),
  staleRecipeTotals: z.number().int(),
  cullablePendingImages: z.number().int(),
});
export type MaintenanceCounts = z.infer<typeof maintenanceCountsSchema>;

export const dryRunReparseOut = z.object({
  wouldChange: z.number().int(),
  total: z.number().int(),
  sample: z.array(staleIngredientParseSchema).max(20),
});

export const dryRunPruneAliasesOut = z.object({
  wouldPrune: z.number().int(),
  ingredients: z.number().int(),
  sample: z.array(ingredientWithUnusedAliasesSchema).max(20),
});

// These existing streams accept general numbers, unlike integer batch progress.
const problemMaintenanceProgressEvent = z.object({
  type: z.literal("progress"),
  done: z.number(),
  total: z.number(),
});

export const problemsReparseEventSchema = z.discriminatedUnion("type", [
  problemMaintenanceProgressEvent,
  z.object({
    type: z.literal("done"),
    result: z.object({ updated: z.number(), recipesAffected: z.number() }),
  }),
]);

export const problemsPruneAliasesEventSchema = z.discriminatedUnion("type", [
  problemMaintenanceProgressEvent,
  z.object({
    type: z.literal("done"),
    result: z.object({ pruned: z.number() }),
  }),
]);

export const deleteUnusedIngredientsInput = z.object({
  ingredientIds: z.array(ingredientShortcode).min(1),
  alsoDeleteProducts: z.boolean(),
});

export const deleteUnusedIngredientsOut = z.object({
  deleted: z.number(),
  failed: z.array(z.object({ id: ingredientShortcode, reason: z.string() })),
});
