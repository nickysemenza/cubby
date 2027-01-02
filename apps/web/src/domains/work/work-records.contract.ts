import { dataQuality } from "@cubby/schemas/data-quality";
import type { WayfindingDomain } from "@cubby/schemas/entity-summary";
import { dataTypeEnum } from "@cubby/schemas/usda-food";
import { mapRecord } from "@cubby/schemas/values/record";
import { z } from "zod";

import { ENTITY_ROOT_TAGS, type CacheTag } from "~/contracts/cache-policy";
import { defineContract, query } from "~/contracts/define";
import { listEntities, type ListEntity } from "~/entity/model/list-contracts";

const WORK_RECORDS_TAGS: readonly CacheTag[] = [
  ...ENTITY_ROOT_TAGS,
  ["usda-food"],
  ["workRecords"],
];

export const workRecordEntities = [...listEntities, "usda-food"] as const;
export const workRecordEntitySchema = z.enum(workRecordEntities);
export type WorkRecordEntity = z.infer<typeof workRecordEntitySchema>;

export type WorkRecordGroup = {
  readonly id: string;
  readonly label: string;
  readonly domain: WayfindingDomain | null;
  readonly entities: readonly WorkRecordEntity[];
};

/**
 * Canonical grouping of all 39 Cubby record types for Work → All records,
 * matching Cubby's domain taxonomy and the approved Queue table sidebar.
 */
export const WORK_RECORD_GROUPS = [
  {
    id: "purchases",
    label: "Purchases",
    domain: "purchases",
    entities: [
      "purchase",
      "shipment",
      "shopOrder",
      "email",
      "vendor",
      "vendorAccount",
      "wishlistItem",
      "price",
    ],
  },
  {
    id: "finance",
    label: "Finance",
    domain: "finance",
    entities: [
      "expense",
      "financialTransaction",
      "financialAccount",
      "transactionImport",
      "sourceTransactionRecord",
      "spendingCategory",
      "ledgerTransfer",
      "ledgerParty",
    ],
  },
  {
    id: "pantry",
    label: "Inventory",
    domain: "pantry",
    entities: [
      "product",
      "inventory",
      "location",
      "productCategory",
      "inventorySet",
    ],
  },
  {
    id: "cook",
    label: "Cook",
    domain: "cook",
    entities: ["recipe", "ingredient", "cookbook", "usda-food"],
  },
  {
    id: "plan",
    label: "Plan",
    domain: "plan",
    entities: ["meal", "outing", "place", "artist"],
  },
  {
    id: "garden",
    label: "Garden",
    domain: "garden",
    entities: ["plant", "planting", "gardenEntry"],
  },
  {
    id: "house",
    label: "House",
    domain: "house",
    entities: ["project", "task"],
  },
  {
    id: "system",
    label: "Records & system",
    domain: null,
    entities: ["image", "imageJob", "run", "device", "deviceInstall"],
  },
] as const satisfies readonly WorkRecordGroup[];

export const WORK_RECORD_ORDER: readonly WorkRecordEntity[] =
  WORK_RECORD_GROUPS.flatMap((group) => group.entities);

export const workRecordCountsByListEntitySchema = z.object(
  mapRecord(listEntities, () => z.number().int().nonnegative()),
);

export type WorkRecordCountsByListEntity = Record<ListEntity, number>;

export const workRecordCountsOut = z.object({
  observedAt: z.iso.datetime(),
  counts: workRecordCountsByListEntitySchema,
  usdaLinked: z.object({
    available: z.boolean(),
    count: z.number().int().nonnegative().nullable(),
    error: z.string().nullable(),
  }),
  totalKnown: z.number().int().nonnegative(),
});
export type WorkRecordCountsOut = z.infer<typeof workRecordCountsOut>;

export const workRecordUsdaMetaSchema = z.object({
  fdcId: z.number().int(),
  dataType: dataTypeEnum,
  linkedProductCount: z.number().int().nonnegative(),
  linkedProducts: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string(),
    }),
  ),
});

export const workRecordBrowseItemSchema = z.object({
  entity: workRecordEntitySchema,
  id: z.string().min(1),
  name: z.string(),
  qualifier: z.string().nullable(),
  keyFact: z.string().nullable(),
  keyFactNegative: z.boolean().optional(),
  dataQuality: dataQuality.nullable(),
  usdaMeta: workRecordUsdaMetaSchema.optional(),
});
export type WorkRecordBrowseItem = z.infer<typeof workRecordBrowseItemSchema>;

export const workRecordBrowseInput = z.strictObject({
  type: workRecordEntitySchema.optional(),
  query: z.string().trim().max(200).optional(),
  pageIndex: z.number().int().min(0).default(0),
  pageSize: z.number().int().min(1).max(100).default(50),
});
export type WorkRecordBrowseInput = z.input<typeof workRecordBrowseInput>;

export const workRecordBrowseOut = z.object({
  observedAt: z.iso.datetime(),
  items: z.array(workRecordBrowseItemSchema),
  totalCount: z.number().int().nonnegative(),
  pageIndex: z.number().int().min(0),
  pageSize: z.number().int().min(1),
  hasNextPage: z.boolean(),
  partialWarnings: z.array(z.string()),
});
export type WorkRecordBrowseOut = z.infer<typeof workRecordBrowseOut>;

export const workRecordsContract = defineContract(
  "workRecords",
  {
    counts: query({
      note: "Per-type visible record counts verified against each owning generic list plus linked USDA foods",
      input: z.strictObject({}),
      output: workRecordCountsOut,
      cache: { tags: WORK_RECORDS_TAGS, profile: "browse" },
    }),
    browse: query({
      note: "Paginated cross-type or fallback search read for Work → All records, delegating row projections to owning entity lists and linked USDA foods",
      input: workRecordBrowseInput,
      output: workRecordBrowseOut,
      cache: { tags: WORK_RECORDS_TAGS, profile: "browse" },
    }),
  },
  { exposure: "view" },
);
