import { z } from "zod";
import { fieldDecisionStep } from "./field-explanation-evidence";
import {
  fieldResolutionSourceSchema,
  resolvedListSchema,
} from "./field-resolution";

import {
  expenseShortcode,
  inventoryShortcode,
  ledgerPartyShortcode,
  locationShortcode,
  productShortcode,
  purchaseShortcode,
  vendorAccountShortcode,
} from "./identifier-fields";
import {
  ledgerAttributionInput,
  ledgerPartyPersonSummary,
} from "./ledger-party-fields";

/** The shared inheritance-mode vocabulary: `explicit` with a null owner is
 * household stock (no individual owner). */
export const inventoryOwnershipModeValues = ["inherit", "explicit"] as const;
export const inventoryOwnershipMode = z.enum(inventoryOwnershipModeValues);
export type InventoryOwnershipMode = z.infer<typeof inventoryOwnershipMode>;

const inventoryOwner = ledgerPartyPersonSummary;
z.globalRegistry.add(inventoryOwner, {
  ...z.globalRegistry.get(inventoryOwner),
  id: "InventoryOwner",
});

const inventoryOwnershipSourceValues = [
  "explicit",
  "household",
  "inherited_beneficiary",
  "inherited_vendor_account",
  "inherited_payment_account",
  "unresolved",
] as const;
const inventoryOwnershipSource = z
  .enum(inventoryOwnershipSourceValues)
  .meta({ id: "InventoryOwnershipSource" });

const inventoryOwnershipEvidence = z
  .object({
    purchaseId: purchaseShortcode.nullable(),
    expenseIds: z.array(expenseShortcode),
    acquisitionKey: z.string().nullable(),
  })
  .meta({ id: "InventoryOwnershipEvidence" });

/**
 * The resolved value and its trace are one value so a consumer cannot render
 * an owner from one read and explain it with evidence from another.
 */
export const effectiveInventoryOwnership = z.object({
  mode: inventoryOwnershipMode,
  explicitOwner: inventoryOwner.nullable(),
  effectiveOwner: inventoryOwner.nullable(),
  /** What the acquisition evidence alone would hand an inherit-mode entry. */
  inheritedOwner: inventoryOwner.nullable(),
  source: inventoryOwnershipSource,
  evidence: inventoryOwnershipEvidence.nullable(),
  evidenceFingerprint: z.string(),
  matchesInheritedOwner: z.boolean(),
});
export type EffectiveInventoryOwnership = z.infer<
  typeof effectiveInventoryOwnership
>;

const inventoryOwnershipStep = fieldDecisionStep
  .pick({ reason: true, effect: true, observed: true })
  .extend({
    source: z.enum([
      "acquisition",
      "inherited_beneficiary",
      "inherited_vendor_account",
      "inherited_payment_account",
    ]),
    owner: inventoryOwner.nullable(),
    decides: z.boolean(),
    ref: z
      .object({
        entityKind: z.enum([
          "purchase",
          "expense",
          "vendorAccount",
          "financialAccount",
        ]),
        entityId: z.string(),
      })
      .nullable(),
  });

/** Disposable ownership output; confirmation always resolves live evidence. */
export const storedInventoryOwnership = z.object({
  ownership: effectiveInventoryOwnership,
  // Existing publications lack steps until their next targeted recompute.
  steps: z.array(inventoryOwnershipStep).optional(),
  effectiveOwnerId: ledgerPartyShortcode.nullable(),
  ownerFilter: z.string(),
  inheritedFilter: z.string(),
  inheritedSource: inventoryOwnershipSource,
  fallbackSource: fieldResolutionSourceSchema.nullable(),
  ruleVersion: z.number().int().positive().optional(),
});
export const storedProductOwnership = z.object({
  owners: resolvedListSchema,
  ownerFilters: z.array(z.string()),
  ruleVersion: z.number().int().positive().optional(),
});

export const inventoryOwnershipSelection = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("inherit"), ownerId: z.null().optional() }),
  /** A null owner is household stock. */
  z.object({
    mode: z.literal("explicit"),
    ownerId: ledgerPartyShortcode.nullable(),
  }),
]);
export type InventoryOwnershipSelection = z.infer<
  typeof inventoryOwnershipSelection
>;

export const setInventoryOwnershipInput = z.object({
  inventoryEntryId: inventoryShortcode,
  ownership: inventoryOwnershipSelection,
  quantity: z.number().positive().optional(),
});

export const confirmInventoryOwnershipInput = z.object({
  inventoryEntryId: inventoryShortcode,
  evidenceFingerprint: z.string().min(1),
  quantity: z.number().positive().optional(),
});

export const inventoryOwnershipMutationOut = z.object({
  entries: z.array(inventoryShortcode),
});

export const productOwnerPlanInput = z.object({ productId: productShortcode });

const productOwnerPerson = z.object({
  id: ledgerPartyShortcode,
  name: z.string(),
});

/** Where a Product's Owner can be recorded, and what each choice would touch. */
export const productOwnerPlanOut = z.object({
  /** The one purchase line stock inherits from; `null` with a `reason` when it cannot take the owner. */
  purchaseLine: z
    .object({
      expenseId: expenseShortcode,
      name: z.string(),
      cost: z.number().nullable(),
      /** Who the line already counts toward. */
      beneficiary: productOwnerPerson.nullable(),
    })
    .nullable(),
  purchaseLineReason: z.string().nullable(),
  entries: z.array(
    z.object({
      id: inventoryShortcode,
      locationId: locationShortcode,
      locationName: z.string(),
      amount: z.object({ value: z.number(), unit: z.string() }),
      mode: inventoryOwnershipMode,
      owner: productOwnerPerson.nullable(),
    }),
  ),
  /** Pass back unchanged; a write refuses when anything above has moved on. */
  fingerprint: z.string(),
});
export type ProductOwnerPlan = z.infer<typeof productOwnerPlanOut>;

export const setProductOwnerInput = z.object({
  productId: productShortcode,
  /** A member or guest; null is Household, which only stock can hold. */
  ownerId: ledgerPartyShortcode.nullable(),
  /**
   * `purchaseLine` records who the purchase was for, so spending follows and
   * stock inherits it. `stock` marks the entries themselves and leaves
   * spending alone, for something that changed hands.
   */
  writeTo: z.enum(["purchaseLine", "stock"]),
  /** Stock entries to mark; every live entry when omitted. */
  entryIds: z.array(inventoryShortcode).min(1).optional(),
  fingerprint: z.string().min(1),
});
export type SetProductOwnerInput = z.infer<typeof setProductOwnerInput>;

/** What a set changed; undo restores it only while nothing has touched it since. */
export const productOwnerUndo = z.object({
  productId: productShortcode,
  purchaseLine: z
    .object({
      expenseId: expenseShortcode,
      /** The shares the line held before, unattributed ones included. */
      beneficiaries: z.array(ledgerAttributionInput),
    })
    .nullable(),
  entries: z.array(
    z.object({
      id: inventoryShortcode,
      mode: inventoryOwnershipMode,
      ownerId: ledgerPartyShortcode.nullable(),
    }),
  ),
  fingerprint: z.string().min(1),
});
export type ProductOwnerUndo = z.infer<typeof productOwnerUndo>;

export const setProductOwnerOut = z.object({
  message: z.string(),
  /** Null when the record already said so. */
  undo: productOwnerUndo.nullable(),
});

export const undoProductOwnerOut = z.object({ message: z.string() });

export const setVendorAccountOwnerDefaultInput = z.object({
  vendorAccountId: vendorAccountShortcode,
  enabled: z.boolean(),
  /** Expected current setting; refuses when another member already changed it. */
  expectedEnabled: z.boolean(),
  /** Expected account member; refuses when the store account was reassigned. */
  expectedLedgerPartyId: ledgerPartyShortcode,
  /** Required for undo: refuses when anything modified the account since. */
  expectedUpdatedAt: z.string().min(1).optional(),
});
export type SetVendorAccountOwnerDefaultInput = z.infer<
  typeof setVendorAccountOwnerDefaultInput
>;

const vendorAccountOwnerDefaultUndo = z.object({
  vendorAccountId: vendorAccountShortcode,
  enabled: z.boolean(),
  expectedEnabled: z.boolean(),
  expectedLedgerPartyId: ledgerPartyShortcode,
  expectedUpdatedAt: z.string().min(1),
});
export type VendorAccountOwnerDefaultUndo = z.infer<
  typeof vendorAccountOwnerDefaultUndo
>;

export const setVendorAccountOwnerDefaultOut = z.object({
  message: z.string(),
  /** Null when the account already matched or when the call itself was an undo. */
  undo: vendorAccountOwnerDefaultUndo.nullable(),
});

export const expenseInventoryOwnershipContextInput = z.object({
  inventoryEntryId: inventoryShortcode,
});

export const expenseInventoryOwnershipContextOut = z.object({
  inventoryEntryId: inventoryShortcode,
  effectiveOwnership: effectiveInventoryOwnership,
  suggestedBeneficiaries: z.array(ledgerAttributionInput),
});

export const vendorAttributionDefaultsInput = z.object({
  vendor: z.string(),
});

export const vendorAttributionDefaultsOut = z.object({
  beneficiaries: z.array(ledgerAttributionInput),
  funders: z.array(ledgerAttributionInput),
});
export type VendorAttributionDefaultsOut = z.infer<
  typeof vendorAttributionDefaultsOut
>;

export const confirmInventoryExpenseBeneficiaryInput = z.object({
  inventoryEntryId: inventoryShortcode,
  expenseId: expenseShortcode,
  evidenceFingerprint: z.string().min(1),
});

export const confirmInventoryExpenseBeneficiaryOut = z.object({
  expenseId: expenseShortcode,
  beneficiaries: z.array(ledgerAttributionInput),
});
