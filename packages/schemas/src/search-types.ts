import { withNativeMeta } from "@cubby/schemas/values/native-schema-meta";
import type { SearchableEntity } from "./entity-manifest";
import { z } from "zod";
import { searchableEntities } from "./generated/entity-roster.gen";

const searchTypeOptions = ["all", ...searchableEntities] as const;
export const searchTypeSchema = z.enum(searchTypeOptions);
export type SearchType = z.infer<typeof searchTypeSchema>;

/**
 * Search hits name their entity by key, but the roster of searchable entities
 * is not the catalog `EntityKey`; native reads the raw string and drops unknown kinds.
 */
export const searchableEntitySchema = withNativeMeta(
  z.enum(searchableEntities),
  { swiftType: "Swift.String" },
);

export const fuzzyExcludedEntityKinds = [
  "sourceTransactionRecord",
  "financialTransaction",
  "expense",
  "transactionImport",
  "shipment",
] as const satisfies readonly SearchableEntity[];
