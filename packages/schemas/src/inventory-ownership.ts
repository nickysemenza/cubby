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
  purchaseShortcode,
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
});
export const storedProductOwnership = z.object({
  owners: resolvedListSchema,
  ownerFilters: z.array(z.string()),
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
