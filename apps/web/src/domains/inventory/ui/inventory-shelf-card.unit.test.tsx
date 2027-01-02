import type { EntityFieldEnvelopeRead } from "@cubby/schemas/entity-field-envelopes";
import { testEntityId } from "@cubby/schemas/testing";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";

import { buildInventoryShelfCard } from "./inventory-shelf-card";

type InventoryListItem = EntityFieldEnvelopeRead<"inventory", "list">;

const missingField = { result: { kind: "missing" as const } };
const presentField = <T,>(value: T) => ({
  result: {
    kind: "present" as const,
    decision: { outcome: { kind: "value" as const, value } },
  },
});

function makeInventoryRow(amount: {
  value: number;
  unit: string;
}): InventoryListItem {
  const id = testEntityId("inventory", "shelf-card-item");
  const productId = testEntityId("product", "shelf-card-product");
  return {
    id,
    shortcode: "INV-SHLF1",
    entityId: id,
    product: {
      id: productId,
      shortcode: "PRD-SHLF1",
      name: "Synthetic Storage Jar",
      size: null,
      color: null,
      colorFact: null,
      category: null,
      fields: {
        categoryFeature: missingField,
        price: missingField,
        brandName: missingField,
        colorFamily: missingField,
        secondaryColorFamily: missingField,
      },
    },
    location: null,
    fields: {
      valuation: missingField,
      amount: presentField(amount),
      effectiveOwnership: missingField,
    },
  } as unknown as InventoryListItem;
}

describe("buildInventoryShelfCard", () => {
  it("formats non-single quantities in specStrip, compact lead, and figure slots", () => {
    const row = makeInventoryRow({ value: 2.5, unit: "each" });
    const fullCard = buildInventoryShelfCard(row, {
      compact: false,
      columnFilters: [],
      activeView: undefined,
    });
    const fullSpec = render(<div>{fullCard.specStrip}</div>);
    expect(fullSpec.container.textContent).toBe("2½ each");

    const compactCard = buildInventoryShelfCard(row, {
      compact: true,
      columnFilters: [],
      activeView: undefined,
    });
    const compactLead = render(<div>{compactCard.facts?.[0]?.node}</div>);
    expect(compactLead.container.textContent).toBe("2½ each");

    const figureOnlyCard = buildInventoryShelfCard(row, {
      compact: false,
      columnFilters: [],
      activeView: {
        inventoryPresentation: { cardFields: ["quantity"] },
      } as never,
    });
    expect(figureOnlyCard.figure).toBe("2½ each");
  });

  it("elides single 1 each quantities", () => {
    const row = makeInventoryRow({ value: 1, unit: "each" });
    const card = buildInventoryShelfCard(row, {
      compact: false,
      columnFilters: [],
      activeView: undefined,
    });
    expect(card.specStrip).toBeUndefined();
  });
});
