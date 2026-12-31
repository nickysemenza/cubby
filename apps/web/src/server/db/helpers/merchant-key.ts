import { sql, type SQLWrapper } from "drizzle-orm";

/**
 * SQL twin of `statementMerchantKey`, matching `FinancialTransaction_merchant_key_idx`.
 */
export const statementMerchantKeySql = (value: SQLWrapper) =>
  sql<string>`btrim(regexp_replace(lower(${value}), '\\s+', ' ', 'g'))`;

/**
 * Coarse SQL form of `compactStatementMerchantKey`. Postgres has no class for
 * numerals such as `²` or `Ⅲ` and drops them, so confirm matches in TypeScript.
 */
export const compactStatementMerchantKeySql = (value: SQLWrapper) =>
  sql<string>`regexp_replace(lower(${value} COLLATE "und-x-icu"), '[^[:alnum:]]+', '', 'g')`;
