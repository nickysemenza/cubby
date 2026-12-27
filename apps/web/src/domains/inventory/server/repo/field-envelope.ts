import { fieldEnvelopeFor } from "@cubby/schemas/field-envelope";
import { storedInventoryOwnership } from "@cubby/schemas/inventory-ownership";

import type { FieldEnvelopeProjector } from "~/server/generic/derived/repo/envelope";
import { currentReadFacts } from "~/server/generic/derived/repo/read-context";

/**
 * Projects `ownerLedgerPartyId` and `sourcePurchaseId` from the one shared
 * `ownership` snapshot. Each keeps its own provenance: an explicit owner must
 * not mask an inferred acquisition purchase, nor attribute the purchase to a
 * vendor/payment account owner default. Intent saved on the entry is already
 * live and decisive, so only inherited answers come from the snapshot.
 */
export function projectInventoryFieldEnvelopes({
  stored,
  built,
}: Parameters<FieldEnvelopeProjector>[0]): ReturnType<FieldEnvelopeProjector> {
  const owner = fieldEnvelopeFor(built, "ownerLedgerPartyId");
  const sourcePurchase = fieldEnvelopeFor(built, "sourcePurchaseId");
  const inheritsOwner = owner?.current.assignment?.kind === "inherit";
  const infersPurchase =
    sourcePurchase !== null &&
    sourcePurchase !== undefined &&
    sourcePurchase.current.assignment?.kind !== "value";
  if (!inheritsOwner && !infersPurchase) return built;

  const ownershipRead = stored?.get("ownership");
  const parsed = ownershipRead?.resultExists
    ? storedInventoryOwnership.safeParse(ownershipRead.value)
    : null;
  const inferredPurchaseId = parsed?.success
    ? (parsed.data.ownership.evidence?.purchaseId ?? null)
    : null;

  const fields = currentReadFacts.parse(built.fields);
  if (owner && inheritsOwner) {
    const inherited = parsed?.success
      ? parsed.data.ownership.inheritedOwner
      : null;
    const source = parsed?.success ? parsed.data.fallbackSource : null;
    fields.ownerLedgerPartyId = {
      current: owner.current,
      result:
        !ownershipRead?.computedAt || !parsed?.success
          ? { kind: "missing" }
          : {
              kind: "cached",
              computedAt: ownershipRead.computedAt,
              freshness: ownershipRead.stale ? "stale" : "fresh",
              decision: inherited
                ? {
                    outcome: { kind: "value", value: inherited.id },
                    provenance: source
                      ? { kind: "inherited", source }
                      : { kind: "computed" },
                  }
                : {
                    outcome: { kind: "empty", reason: "unset" },
                    provenance: null,
                  },
            },
    };
  }
  if (!infersPurchase) return { ...built, fields };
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
