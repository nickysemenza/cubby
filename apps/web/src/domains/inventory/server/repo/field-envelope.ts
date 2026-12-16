import { fieldEnvelopeFor } from "@cubby/schemas/field-envelope";
import { storedInventoryOwnership } from "@cubby/schemas/inventory-ownership";

import type { FieldEnvelopeProjector } from "~/server/generic/derived/repo/envelope";
import { currentReadFacts } from "~/server/generic/derived/repo/read-context";

/**
 * Projects `sourcePurchaseId` from the shared `ownership` snapshot without
 * inheriting `ownerLedgerPartyId`'s unrelated decision provenance (e.g. an
 * explicit owner must not mask an inferred acquisition purchase, nor attribute
 * the purchase to a vendor/payment account owner default).
 */
export function projectInventoryFieldEnvelopes({
  stored,
  built,
}: Parameters<FieldEnvelopeProjector>[0]): ReturnType<FieldEnvelopeProjector> {
  const sourcePurchase = fieldEnvelopeFor(built, "sourcePurchaseId");
  if (!sourcePurchase) return built;
  // An explicitly stored link on InventoryEntry is already live and decisive.
  if (sourcePurchase.current.assignment?.kind === "value") return built;

  const ownershipRead = stored?.get("ownership");
  const parsed = ownershipRead?.resultExists
    ? storedInventoryOwnership.safeParse(ownershipRead.value)
    : null;
  const inferredPurchaseId = parsed?.success
    ? (parsed.data.ownership.evidence?.purchaseId ?? null)
    : null;

  const fields = currentReadFacts.parse(built.fields);
  fields.sourcePurchaseId = {
    current: sourcePurchase.current,
    result:
      !ownershipRead?.resultExists ||
      !ownershipRead.computedAt ||
      !parsed?.success
        ? { kind: "missing" }
        : inferredPurchaseId !== null
          ? {
              kind: "cached",
              computedAt: ownershipRead.computedAt,
              freshness: ownershipRead.stale ? "stale" : "fresh",
              decision: {
                outcome: { kind: "value", value: inferredPurchaseId },
                provenance: {
                  kind: "inherited",
                  source: {
                    entityKind: "purchase",
                    entityId: inferredPurchaseId,
                    name: null,
                  },
                },
              },
            }
          : {
              kind: "cached",
              computedAt: ownershipRead.computedAt,
              freshness: ownershipRead.stale ? "stale" : "fresh",
              decision: {
                outcome: { kind: "empty", reason: "unset" },
                provenance: null,
              },
            },
  };
  return { ...built, fields };
}
