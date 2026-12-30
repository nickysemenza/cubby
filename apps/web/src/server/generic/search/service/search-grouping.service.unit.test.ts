import type {
  SearchMatchField,
  SearchMatchKind,
  SearchableEntity,
} from "@cubby/schemas/search";
import { testEntityId, testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import type { InternalSearchCandidate } from "./search-candidate";
import { groupSearchCandidates } from "./search-grouping.service";

const candidate = (
  entityKind: SearchableEntity,
  seed: string,
  options: {
    matchField?: SearchMatchField;
    matchKind?: SearchMatchKind;
    product?: InternalSearchCandidate;
  } = {},
): InternalSearchCandidate => ({
  id: testShortcode(entityKind, seed),
  entityId: testEntityId(entityKind, seed),
  groupProductId:
    options.product?.entityId ??
    (entityKind === "product" ? testEntityId(entityKind, seed) : null),
  entityKind,
  imageUrl: null,
  title: `${entityKind} ${seed}`,
  subtitle: null,
  typeHint: null,
  matchKind: options.matchKind ?? "text",
  matchField: options.matchField ?? "title",
  matchReason: "unit fixture",
  facts: [],
  matchTerms: [seed],
});

describe("groupSearchCandidates", () => {
  it("collapses placements and linked activity under a Product", () => {
    const product = candidate("product", "driver");
    const placement = candidate("inventory", "placement", {
      matchKind: "prefix",
      product,
    });
    const expense = candidate("expense", "linked-expense", { product });
    const task = candidate("task", "linked-task", { product });
    const unlinkedExpense = candidate("expense", "unlinked-expense");
    const candidates = [product, placement, expense, task, unlinkedExpense];

    const groups = groupSearchCandidates(candidates, true);

    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      kind: "product",
      productId: product.entityId,
      activityCandidates: [expense, task],
    });
    expect(groups[1]).toMatchObject({
      kind: "entity",
      candidate: unlinkedExpense,
      linkedProductId: null,
    });
  });

  it("fills distinct result slots after duplicate placement candidates", () => {
    const products = Array.from({ length: 8 }, (_, index) =>
      candidate("product", `product-${index}`),
    );
    const placements = Array.from({ length: 40 }, (_, index) =>
      candidate("inventory", `placement-${index}`, { product: products[0]! }),
    );
    const candidates = [...placements, ...products];

    const groups = groupSearchCandidates(candidates, true);

    expect(groups).toHaveLength(8);
    expect(groups.every((group) => group.kind === "product")).toBe(true);
    expect(new Set(groups.map((group) => group.key)).size).toBe(8);
  });

  it("keeps explicit scopes direct", () => {
    const product = candidate("product", "scoped-product");
    const placement = candidate("inventory", "scoped-placement", { product });

    expect(groupSearchCandidates([placement], false)).toEqual([
      expect.objectContaining({
        kind: "entity",
        candidate: placement,
      }),
    ]);
  });

  it("prioritizes an exact or prefix Location for place intent", () => {
    const product = candidate("product", "garage-product", {
      matchKind: "exact",
    });
    const location = candidate("location", "garage-location", {
      matchKind: "exact",
      matchField: "alias",
    });

    const groups = groupSearchCandidates([product, location], true);

    expect(groups[0]).toMatchObject({
      kind: "entity",
      candidate: location,
    });
    expect(groups[1]).toMatchObject({ kind: "product" });
  });
});
