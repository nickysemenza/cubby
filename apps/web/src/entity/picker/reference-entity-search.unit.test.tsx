import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";

import {
  productCategorySearchItems,
  referenceEntitySearch,
  spendingCategorySearchItems,
  type ProductCategoryRow,
  type SpendingCategoryRow,
} from "./reference-entity-search";

const rootId = testShortcode("productCategory", "CAT-1ABC");
const groupId = testShortcode("productCategory", "CAT-2ABC");
const leafId = testShortcode("productCategory", "CAT-3ABC");
const toolsId = testShortcode("productCategory", "CAT-4ABC");

const spcRootId = testShortcode("spendingCategory", "SPC-1ABC");
const spcGroupId = testShortcode("spendingCategory", "SPC-2ABC");
const spcLeafId = testShortcode("spendingCategory", "SPC-3ABC");
const spcCycleAId = testShortcode("spendingCategory", "SPC-4ABC");
const spcCycleBId = testShortcode("spendingCategory", "SPC-5ABC");

const spendingEmoji = (value: string | null) =>
  fieldValueFixture(
    entityFieldEnvelopeSchemas.spendingCategory.list.shape.fields.shape[
      "emoji"
    ],
    value,
  );

const categories: ProductCategoryRow[] = [
  {
    fields: {
      path: fieldValueFixture(
        entityFieldEnvelopeSchemas.productCategory.list.shape.fields.shape[
          "path"
        ],
        [{ id: rootId, name: "Apparel" }],
      ),
    },
    id: rootId,
    name: "Apparel",
    parentId: null,
    aliases: [],
    description: null,
    groupOnly: true,
  },
  {
    fields: {
      path: fieldValueFixture(
        entityFieldEnvelopeSchemas.productCategory.list.shape.fields.shape[
          "path"
        ],
        [
          { id: rootId, name: "Apparel" },
          { id: groupId, name: "Outerwear" },
        ],
      ),
    },
    id: groupId,
    name: "Outerwear",
    parentId: rootId,
    aliases: [],
    description: null,
    groupOnly: true,
  },
  {
    fields: {
      path: fieldValueFixture(
        entityFieldEnvelopeSchemas.productCategory.list.shape.fields.shape[
          "path"
        ],
        [
          { id: rootId, name: "Apparel" },
          { id: groupId, name: "Outerwear" },
          { id: leafId, name: "Rain shell" },
        ],
      ),
    },
    id: leafId,
    name: "Rain shell",
    parentId: groupId,
    aliases: ["waterproof jacket"],
    description: "Outer layer for wet weather.",
    groupOnly: false,
  },
  {
    fields: {
      path: fieldValueFixture(
        entityFieldEnvelopeSchemas.productCategory.list.shape.fields.shape[
          "path"
        ],
        [{ id: toolsId, name: "Tools" }],
      ),
    },
    id: toolsId,
    name: "Tools",
    parentId: null,
    aliases: [],
    description: null,
    groupOnly: false,
  },
];

const spendingCategories: SpendingCategoryRow[] = [
  {
    id: spcRootId,
    name: "Home",
    parentId: null,
    aliases: ["household"],
    groupOnly: true,
    fields: {
      emoji: spendingEmoji(null),
    },
  },
  {
    id: spcGroupId,
    name: "Utilities",
    parentId: spcRootId,
    aliases: ["bills"],
    groupOnly: true,
    fields: {
      emoji: spendingEmoji(null),
    },
  },
  {
    id: spcLeafId,
    name: "Electricity",
    parentId: spcGroupId,
    aliases: ["power", "pg&e"],
    groupOnly: false,
    fields: {
      emoji: spendingEmoji(null),
    },
  },
];

describe("productCategorySearchItems", () => {
  it("emits flat full-path rows once a query is typed", () => {
    const items = productCategorySearchItems(categories, "rain");

    expect(items).toEqual([
      expect.objectContaining({
        id: leafId,
        name: "Apparel / Outerwear / Rain shell",
      }),
    ]);
    // No tree presentation on the flat search path for assignable categories.
    expect(items[0]?.presentation).toBeUndefined();
  });

  it("matches a query against aliases and description, not just name", () => {
    expect(
      productCategorySearchItems(categories, "waterproof").map((i) => i.id),
    ).toEqual([leafId]);
    expect(
      productCategorySearchItems(categories, "wet weather").map((i) => i.id),
    ).toEqual([leafId]);
  });

  it("keeps groupOnly categories visible and disabled on blank tree queries by default", () => {
    const items = productCategorySearchItems(categories, "");
    const byId = new Map(items.map((item) => [item.id, item]));

    expect(byId.get(rootId)?.presentation?.disabledReason).toBe("Group only");
    expect(byId.get(groupId)?.presentation?.disabledReason).toBe("Group only");
    expect(byId.get(groupId)?.presentation?.depth).toBe(1);
    expect(byId.get(leafId)?.presentation?.disabledReason).toBeUndefined();
    expect(byId.get(toolsId)?.presentation?.disabledReason).toBeUndefined();
  });

  it("marks groupOnly categories disabled on typed queries by default", () => {
    const items = productCategorySearchItems(categories, "outerwear");
    const byId = new Map(items.map((item) => [item.id, item]));

    expect(byId.get(groupId)?.presentation?.disabledReason).toBe("Group only");
    expect(byId.get(leafId)?.presentation?.disabledReason).toBeUndefined();
  });

  it("allows selecting groupOnly categories when allowGroupOnly is true", () => {
    const blankItems = productCategorySearchItems(categories, "", {
      allowGroupOnly: true,
    });
    const typedItems = productCategorySearchItems(categories, "outerwear", {
      allowGroupOnly: true,
    });

    expect(
      blankItems.find((item) => item.id === rootId)?.presentation
        ?.disabledReason,
    ).toBeUndefined();
    expect(
      blankItems.find((item) => item.id === groupId)?.presentation
        ?.disabledReason,
    ).toBeUndefined();
    expect(
      typedItems.find((item) => item.id === groupId)?.presentation,
    ).toBeUndefined();
  });
});

describe("spendingCategorySearchItems", () => {
  it("renders a grouped tree on blank queries and disables groupOnly by default", () => {
    const items = spendingCategorySearchItems(spendingCategories, "");
    const byId = new Map(items.map((item) => [item.id, item]));

    expect(byId.get(spcRootId)?.presentation?.disabledReason).toBe(
      "Group only",
    );
    expect(byId.get(spcGroupId)?.presentation?.disabledReason).toBe(
      "Group only",
    );
    expect(byId.get(spcGroupId)?.presentation?.depth).toBe(1);
    expect(byId.get(spcLeafId)?.presentation?.disabledReason).toBeUndefined();
    expect(byId.get(spcLeafId)?.name).toBe("Home / Utilities / Electricity");
  });

  it("matches typed queries by name, aliases, and full ancestor path while disabling groupOnly", () => {
    const byAlias = spendingCategorySearchItems(spendingCategories, "power");
    expect(byAlias).toEqual([
      expect.objectContaining({
        id: spcLeafId,
        name: "Electricity",
        detail: "Home / Utilities",
      }),
    ]);
    expect(byAlias[0]?.presentation).toBeUndefined();

    const byAncestorPath = spendingCategorySearchItems(
      spendingCategories,
      "utilities",
    );
    const byId = new Map(byAncestorPath.map((item) => [item.id, item]));
    expect(byId.get(spcGroupId)?.presentation?.disabledReason).toBe(
      "Group only",
    );
    expect(byId.get(spcGroupId)?.detail).toBe("Home");
    expect(byId.get(spcLeafId)?.presentation?.disabledReason).toBeUndefined();
    expect(byId.get(spcLeafId)?.detail).toBe("Home / Utilities");
  });

  it("allows selecting groupOnly rows when allowGroupOnly is true", () => {
    const blankItems = spendingCategorySearchItems(spendingCategories, "", {
      allowGroupOnly: true,
    });
    const typedItems = spendingCategorySearchItems(
      spendingCategories,
      "household",
      { allowGroupOnly: true },
    );

    expect(
      blankItems.find((item) => item.id === spcRootId)?.presentation
        ?.disabledReason,
    ).toBeUndefined();
    expect(typedItems.map((item) => item.id)).toEqual([spcRootId]);
    expect(typedItems[0]?.presentation).toBeUndefined();
  });

  it("terminates cleanly on cyclic parent links during typed search", () => {
    const cyclic: SpendingCategoryRow[] = [
      {
        id: spcCycleAId,
        name: "Alpha",
        parentId: spcCycleBId,
        aliases: [],
        groupOnly: false,
        fields: {
          emoji: spendingEmoji(null),
        },
      },
      {
        id: spcCycleBId,
        name: "Beta",
        parentId: spcCycleAId,
        aliases: [],
        groupOnly: false,
        fields: {
          emoji: spendingEmoji(null),
        },
      },
    ];

    expect(
      spendingCategorySearchItems(cyclic, "alpha").map((item) => ({
        id: item.id,
        name: item.name,
        detail: item.detail,
      })),
    ).toEqual([
      { id: spcCycleAId, name: "Alpha", detail: "Beta" },
      { id: spcCycleBId, name: "Beta", detail: "Alpha" },
    ]);
  });
});

describe("referenceEntitySearch caching", () => {
  it("returns stable provider identities per (entity, allowGroupOnly)", () => {
    expect(referenceEntitySearch("productCategory")).toBe(
      referenceEntitySearch("productCategory", { allowGroupOnly: false }),
    );
    expect(
      referenceEntitySearch("productCategory", { allowGroupOnly: true }),
    ).toBe(referenceEntitySearch("productCategory", { allowGroupOnly: true }));
    expect(referenceEntitySearch("productCategory")).not.toBe(
      referenceEntitySearch("productCategory", { allowGroupOnly: true }),
    );

    expect(referenceEntitySearch("spendingCategory")).toBe(
      referenceEntitySearch("spendingCategory", { allowGroupOnly: false }),
    );
    expect(
      referenceEntitySearch("spendingCategory", { allowGroupOnly: true }),
    ).toBe(referenceEntitySearch("spendingCategory", { allowGroupOnly: true }));
    expect(referenceEntitySearch("spendingCategory")).not.toBe(
      referenceEntitySearch("spendingCategory", { allowGroupOnly: true }),
    );
  });
});
