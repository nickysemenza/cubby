import {
  searchableEntitySchema,
  type SearchableEntity,
} from "@cubby/schemas/search";
import { type AnyColumn, sql, type SQL } from "drizzle-orm";

import { sqlEnumList } from "./sql-enum";

export const FUZZY_EXCLUDED_ENTITY_KINDS = [
  "sourceTransactionRecord",
  "financialTransaction",
  "expense",
  "transactionImport",
  "shipment",
] as const satisfies readonly SearchableEntity[];

export const fuzzyEntityKindSql = (entityKind: SQL | AnyColumn): SQL =>
  sql`${entityKind} NOT IN (${sqlEnumList(searchableEntitySchema, FUZZY_EXCLUDED_ENTITY_KINDS)})`;
