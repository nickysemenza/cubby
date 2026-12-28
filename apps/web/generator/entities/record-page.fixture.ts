import { createSchemaPrimitives } from "@cubby/schemas/entity-definitions/definition-constants";
import type { CompiledRelationSectionPlan } from "@cubby/schemas/entity-definitions/relation-plan";
import { buildSectionSchemas } from "@cubby/schemas/entity-definitions/sections";
import type { z } from "zod";

import { resolveRecordPage, type RecordPageFacts } from "./record-page.ts";

const schemas = buildSectionSchemas(createSchemaPrimitives());
type SectionInput = z.input<typeof schemas.sections>[number];

const relation = (
  key: string,
  target: string,
  over: Partial<RecordPageFacts["relations"][number]> = {},
): RecordPageFacts["relations"][number] => ({
  key,
  label: `${key[0]!.toUpperCase()}${key.slice(1)}`,
  target,
  cardinality: "many",
  connectable: true,
  counted: true,
  field: null,
  ...over,
});

const plan = (
  over: Partial<CompiledRelationSectionPlan> = {},
): CompiledRelationSectionPlan => ({
  target: "product",
  descriptorId: "synthetic",
  filterKey: "synthetic",
  urlKey: "synthetic",
  subtree: null,
  seed: { intent: "create", field: "parentId", fields: [] },
  seedMultiple: false,
  columns: null,
  sort: { field: "name", direction: "asc" },
  limit: null,
  pageSize: 25,
  groupBy: null,
  backReferenceColumn: null,
  derived: false,
  ...over,
});

/**
 * An invented category-like record: a tree, two tables, and two links to the
 * same record type (`seller` and `brand`).
 */
const FIELDS = [
  "name",
  "parentId",
  "sellerId",
  "brandId",
  "position",
  "notes",
  "computedTotal",
];
const FACTS: Omit<RecordPageFacts, "sections"> = {
  entity: "productCategory",
  sameOutput: [],
  leftOut: [],
  headerDraws: ["field:name"],
  actions: ["edit", "delete"],
  detailFields: FIELDS,
  readableFields: new Set(FIELDS),
  relations: [
    relation("parent", "productCategory", {
      cardinality: "one",
      field: "parentId",
    }),
    relation("seller", "vendor", { cardinality: "one", field: "sellerId" }),
    relation("brand", "vendor", { cardinality: "one", field: "brandId" }),
    relation("children", "productCategory", { label: "Subcategories" }),
    relation("products", "product"),
  ],
  reports: [],
  storedUpdates: FIELDS.filter((key) => key !== "computedTotal"),
  photos: null,
  timeline: false,
  checks: [],
};

export const syntheticPage = (
  sections: readonly SectionInput[],
  facts: Partial<Omit<RecordPageFacts, "sections">> = {},
  relationPlan: Partial<CompiledRelationSectionPlan> = {},
) =>
  resolveRecordPage({
    ...FACTS,
    // The invented record borrows real slots: whatever its page names is its own.
    reports: [
      ...new Set(
        [
          ...JSON.stringify(sections).matchAll(
            /"(?:report:)?([a-zA-Z]+\.[a-z-]+)"/gu,
          ),
        ].map(([, slot]) => slot!),
      ),
    ],
    ...facts,
    sections: schemas.sections
      .parse(sections)
      .map((section) =>
        section.kind === "relation"
          ? { ...section, plan: plan(relationPlan) }
          : section,
      ),
  });

export const productTable = {
  kind: "relation",
  id: "products",
  title: "Products",
  relation: "products",
  filter: { descriptor: "categoryId" },
} as const satisfies SectionInput;
