import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import {
  relationCreateRequest,
  resolveCreateSeed,
  type RelationSectionPlan,
} from "~/entity/entity-detail/entity-relation-table";
import { entityMetadata } from "~/entity/metadata";

import type { DisplayField } from "./field-value-renderers";
import { renderFieldCell } from "./list-cell-renderer";

const envelopeValue = <T,>(value: T) => ({
  current: {
    assignment: null,
    controls: { kind: "readonly" as const, reason: "computed" as const },
  },
  result: {
    kind: "live" as const,
    decision: {
      outcome: { kind: "value" as const, value },
      provenance: { kind: "computed" as const },
    },
  },
});

afterEach(cleanup);

function makeField(
  queryClient: ReturnType<typeof createEditorBrowserTestHarness>["queryClient"],
  entity: "product" | "shipment" | "cookbook" | "meal" | "run",
  key: string,
): DisplayField {
  const field = entityMetadata(queryClient, entity).fields.fields.find(
    (candidate) => candidate.key === key,
  );
  if (!field) throw new Error(`Missing field ${entity}.${key}`);
  return field;
}

describe("FieldDisplay.cell generic list renderer", () => {
  it("renders money (with tooltipPath and labelPath), badge, chips, entityRef, count (with denominatorPath/noun), date, and code", () => {
    const harness = createEditorBrowserTestHarness();
    try {
      const { queryClient } = harness;
      const trackingField = makeField(
        queryClient,
        "shipment",
        "trackingNumber",
      );
      const countField = makeField(queryClient, "product", "componentCount");
      const priceField = makeField(queryClient, "product", "price");
      const runCostField = makeField(queryClient, "run", "chargedCost");
      const tagsField = makeField(queryClient, "product", "tags");
      const statusField = makeField(queryClient, "shipment", "deliveryStatus");
      const dateField = makeField(
        queryClient,
        "shipment",
        "expectedDeliveryDate",
      );
      const memberField = makeField(queryClient, "shipment", "purchaserId");

      render(
        <div>
          <div data-testid="code">
            {renderFieldCell(
              queryClient,
              "shipment",
              { trackingNumber: "1Z999AA10123456784" },
              trackingField,
              { kind: "code" },
            )}
          </div>
          <div data-testid="money-tooltip">
            {renderFieldCell(
              queryClient,
              "product",
              { price: 14.5, priceNote: "Estimated from 2 purchases" },
              priceField,
              { kind: "money", tooltipPath: "priceNote" },
            )}
          </div>
          <div data-testid="money-label">
            {renderFieldCell(
              queryClient,
              "run",
              {
                fields: {
                  chargedCostLabel: envelopeValue("$0.12"),
                },
              },
              runCostField,
              { kind: "money" },
            )}
          </div>
          <div data-testid="badge">
            {renderFieldCell(
              queryClient,
              "shipment",
              { deliveryStatus: "delivered" },
              statusField,
              { kind: "badge", tone: "positive" },
            )}
          </div>
          <div data-testid="chips">
            {renderFieldCell(
              queryClient,
              "product",
              { tags: ["m18", "cordless", "brushless"] },
              tagsField,
              { kind: "chips", limit: 2 },
            )}
          </div>
          <div data-testid="count-ratio">
            {renderFieldCell(
              queryClient,
              "product",
              { componentCount: 3, totalComponents: 8 },
              countField,
              { kind: "count", denominatorPath: "totalComponents" },
            )}
          </div>
          <div data-testid="count-noun">
            {renderFieldCell(
              queryClient,
              "product",
              { componentCount: 2 },
              countField,
              { kind: "count", noun: "part" },
            )}
          </div>
          <div data-testid="date-non-relative">
            {renderFieldCell(
              queryClient,
              "shipment",
              { expectedDeliveryDate: "2026-04-15" },
              dateField,
              { kind: "date", relative: false },
            )}
          </div>
          <div data-testid="entity-ref-empty">
            {renderFieldCell(
              queryClient,
              "shipment",
              { purchaserId: null },
              memberField,
              { kind: "entityRef", entity: "ledgerParty" },
            )}
          </div>
          <div data-testid="entity-ref-join-row">
            {renderFieldCell(
              queryClient,
              "meal",
              {
                recipes: [
                  {
                    id: "00000000-0000-4000-8000-000000000099",
                    recipeId: "RCP-2A3B",
                    recipe: { id: "RCP-2A3B", name: "Pasta" },
                  },
                ],
              },
              makeField(queryClient, "meal", "recipes"),
              { kind: "entityRef", entity: "recipe" },
            )}
          </div>
        </div>,
        { wrapper: harness.wrapper },
      );

      expect(screen.getByTestId("code")).toHaveTextContent(
        "1Z999AA10123456784",
      );
      expect(
        screen.getByTestId("money-tooltip").querySelector("[title]"),
      ).toHaveAttribute("title", "Estimated from 2 purchases");
      expect(screen.getByTestId("money-label")).toHaveTextContent("$0.12");
      expect(screen.getByTestId("badge").textContent).toMatch(/delivered/iu);
      expect(screen.getByTestId("chips")).toHaveTextContent("m18");
      expect(screen.getByTestId("count-ratio")).toHaveTextContent("3 / 8");
      expect(screen.getByTestId("count-noun")).toHaveTextContent("2 parts");
      expect(screen.getByTestId("date-non-relative").textContent).toBeTruthy();
      expect(screen.getByTestId("entity-ref-empty")).toHaveTextContent(
        "Unknown",
      );
      const joinLink = screen
        .getByTestId("entity-ref-join-row")
        .querySelector("a");
      expect(joinLink).toHaveTextContent("Pasta");
      expect(joinLink?.getAttribute("href")).toContain("RCP-2A3B");
      expect(joinLink?.getAttribute("href")).not.toContain(
        "00000000-0000-4000-8000-000000000099",
      );
    } finally {
      harness.dispose();
    }
  });
});

describe("resolveCreateSeed & relationCreateRequest", () => {
  it("resolves parent record paths (including field envelopes) and literal seeds", () => {
    const record = {
      id: "PUR-1001",
      fields: {
        vendorId: envelopeValue("VEN-2002"),
      },
    };
    expect(
      resolveCreateSeed(record, {
        purchaseId: { from: "id" },
        vendorId: { from: "vendorId" },
        notes: { value: "seeded-note" },
      }),
    ).toEqual({
      purchaseId: "PUR-1001",
      vendorId: "VEN-2002",
      notes: "seeded-note",
    });

    const plan: RelationSectionPlan = {
      source: "purchase",
      relation: "expenses",
      target: "expense",
      descriptorId: "purchaseId",
      filterKey: "purchaseId",
      urlKey: "purchaseId",
      subtree: null,
      seed: { intent: "capture", field: "purchaseId", fields: ["purchaseId"] },
      seedMultiple: false,
      createSeed: {
        vendorId: { from: "vendorId" },
        future: { value: false },
      },
      columns: null,
      sort: { field: "date", direction: "desc" },
      limit: null,
      pageSize: 25,
      groupBy: null,
      backReferenceColumn: "purchaseId",
      derived: false,
    };
    expect(relationCreateRequest(plan, record)).toEqual({
      entity: "expense",
      operation: "create",
      intent: "capture",
      seed: {
        purchaseId: "PUR-1001",
        vendorId: "VEN-2002",
        future: false,
      },
    });
  });
});
