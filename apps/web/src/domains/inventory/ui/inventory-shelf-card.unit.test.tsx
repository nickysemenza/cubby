import type { inventoryListItemOut } from "@cubby/schemas/entities/inventory";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";
import type { z } from "zod";

import { isSingleUnitEachAmount } from "~/entity/entity-list/record-caption";
import type { ViewDefinition } from "~/entity/model/view-manifest";

import {
  buildInventoryShelfCard,
  InventoryPriceDisplay,
} from "./inventory-shelf-card";

type InventoryListItem = z.infer<typeof inventoryListItemOut>;

const envelope = <T,>(value: T) =>
  ({
    current: {
      assignment:
        value === null
          ? null
          : {
              kind: "value" as const,
              value,
              ownership: { kind: "record" as const },
            },
      controls: {
        kind: "readonly" as const,
        reason: "computed" as const,
      },
    },
    result:
      value === null
        ? {
            kind: "live" as const,
            decision: {
              outcome: { kind: "empty" as const, reason: "unset" as const },
              provenance: { kind: "computed" as const },
            },
          }
        : {
            kind: "live" as const,
            decision: {
              outcome: { kind: "value" as const, value },
              provenance: { kind: "computed" as const },
            },
          },
  }) as never;

function makeRow(overrides?: {
  valuation?: number | null;
  productPrice?: number | null;
  amount?: { value: number; unit: string };
  size?: string | null;
  color?: string | null;
  brandName?: string | null;
}): InventoryListItem {
  return {
    id: "INV-2222",
    placement: "stock",
    sourceExpenseId: null,
    verifiedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    displayName: "Chelsea boots — Tan · Guest closet",
    location: {
      id: "LOC-2222",
      name: "Guest closet",
      fields: { type: envelope("room") },
    },
    product: {
      id: "PRD-2222",
      name: "Chelsea boots — Tan",
      fdc_id: null,
      model: null,
      size: overrides?.size === undefined ? "US M 10 D" : overrides.size,
      color: overrides?.color === undefined ? "Tan" : overrides.color,
      colorSwatchHex: "#815434",
      colorFact:
        overrides?.color === null
          ? null
          : {
              name: overrides?.color ?? "Tan",
              families: ["Brown"],
              pattern: "solid",
              hexes: ["#815434"],
              from: "product",
            },
      expectedQuantity: 1,
      usdaUnavailable: null,
      category: {
        id: "CAT-2222",
        name: "Boots",
        path: [{ id: "CAT-2222", name: "Boots" }],
        feature: "apparel",
      },
      fields: {
        brandName: envelope(
          overrides?.brandName === undefined
            ? "Northgate"
            : overrides.brandName,
        ),
        colorFamily: envelope("Brown"),
        secondaryColorFamily: envelope(null),
        garmentType: envelope("Boot"),
        categoryFeature: envelope("apparel"),
        price: envelope(
          overrides?.productPrice === undefined ? 195 : overrides.productPrice,
        ),
        primaryGtin: envelope(null),
      },
    },
    fields: {
      locationId: envelope("LOC-2222"),
      amount: envelope(overrides?.amount ?? { value: 1, unit: "each" }),
      ownerLedgerPartyId: envelope("LPY-2222"),
      sourcePurchaseId: envelope(null),
      effectiveOwnership: envelope({
        mode: "explicit",
        effectiveOwner: { id: "LPY-2222", name: "Sam", kind: "member" },
        inheritedOwner: null,
        evidence: null,
        evidenceFingerprint: null,
      }),
      valuation: envelope(
        overrides?.valuation === undefined ? 240 : overrides.valuation,
      ),
      dataQuality: envelope({ status: "good", score: 100, gaps: [] }),
      displayImages: envelope([]),
    },
  } as unknown as InventoryListItem;
}

const wardrobeView: ViewDefinition = {
  id: "wardrobe",
  label: "Wardrobe",
  description: "Your clothes and accessories",
  filters: [],
  inventoryPresentation: {
    layout: "grid",
    facets: ["maker", "color", "type", "size", "tag"],
    cardFields: ["valuation", "size", "color", "location", "maker", "quantity"],
    features: ["outfits", "garment"],
  },
};

describe("inventory-shelf-card", () => {
  it("elides single-unit 1 each amounts while preserving multi-unit and measured amounts", () => {
    expect(isSingleUnitEachAmount({ value: 1, unit: "each" })).toBe(true);
    expect(isSingleUnitEachAmount({ value: 2, unit: "each" })).toBe(false);
    expect(isSingleUnitEachAmount({ value: 1, unit: "lb" })).toBe(false);
  });

  it("shows paid valuation, retail List fallback, and Unpriced cleanly", () => {
    const { rerender } = render(
      <InventoryPriceDisplay valuation={240} productPrice={195} showUnpriced />,
    );
    expect(screen.getByText("$240")).toBeVisible();
    expect(screen.queryByText("List")).toBeNull();

    rerender(
      <InventoryPriceDisplay
        valuation={null}
        productPrice={195}
        showUnpriced
      />,
    );
    expect(screen.getByText("List")).toBeVisible();
    expect(screen.getByText("$195")).toBeVisible();
    expect(screen.getByText("List").parentElement).toHaveAttribute(
      "title",
      "Product valuation price per item (paid average, else best saved Price); this stock entry has no valuation",
    );

    rerender(
      <InventoryPriceDisplay
        valuation={null}
        productPrice={null}
        showUnpriced
      />,
    );
    expect(screen.getByText("Unpriced")).toBeVisible();
  });

  it("renders Wardrobe card with clean title, paid valuation, size chip, color label, and hides 1 each", () => {
    const card = buildInventoryShelfCard(makeRow(), {
      activeView: wardrobeView,
      columnFilters: [{ id: "ownerLedgerPartyId", value: ["@me"] }],
      compact: false,
    });

    expect(card.title).toBe("Chelsea boots — Tan");
    render(
      <div>
        <div data-testid="figure">{card.figure}</div>
        <div data-testid="spec">{card.specStrip}</div>
      </div>,
    );
    expect(screen.getByTestId("figure")).toHaveTextContent("$240");
    expect(screen.getByTestId("spec")).toHaveTextContent("US M 10 D");
    expect(screen.getByTestId("spec")).toHaveTextContent("Tan");
    expect(screen.getByTestId("spec")).not.toHaveTextContent("1 each");
    expect(card.facts?.some((fact) => fact.key === "owner")).toBe(false);
  });

  it("surfaces multi-unit quantity on the spec strip when quantity > 1", () => {
    const card = buildInventoryShelfCard(
      makeRow({
        valuation: null,
        productPrice: 48,
        amount: { value: 3, unit: "each" },
      }),
      {
        activeView: wardrobeView,
        columnFilters: [],
        compact: false,
      },
    );

    render(
      <div>
        <div data-testid="figure">{card.figure}</div>
        <div data-testid="spec">{card.specStrip}</div>
      </div>,
    );
    expect(screen.getByTestId("figure")).toHaveTextContent("List$48");
    expect(screen.getByTestId("spec")).toHaveTextContent("3 each");
  });

  it("keeps multi-unit quantities in compact mode and tolerates omitted field envelopes", () => {
    const sparseRow = makeRow({
      valuation: null,
      productPrice: 90,
      amount: { value: 2, unit: "each" },
    });
    sparseRow.location = null as never;
    const sparseFields = sparseRow.fields as Record<string, unknown>;
    delete sparseFields.effectiveOwnership;
    delete sparseFields.valuation;
    delete sparseFields.dataQuality;

    const card = buildInventoryShelfCard(sparseRow, {
      activeView: wardrobeView,
      columnFilters: [],
      compact: true,
    });

    expect(card.title).toBe("Chelsea boots — Tan");
    expect(card.facts?.[0]).toBeDefined();
    render(
      <div>
        <div data-testid="figure">{card.figure}</div>
        <div data-testid="lead">{card.facts?.[0]?.node}</div>
      </div>,
    );
    expect(screen.getByTestId("figure")).toHaveTextContent("List$90");
    expect(screen.getByTestId("lead")).toHaveTextContent("2 each");
  });
});
