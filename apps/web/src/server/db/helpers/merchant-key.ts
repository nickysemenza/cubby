import { sql, type SQLWrapper } from "drizzle-orm";

/**
 * SQL twin of `statementMerchantKey`, matching `FinancialTransaction_merchant_key_idx`.
 */
export const statementMerchantKeySql = (value: SQLWrapper) =>
  sql<string>`btrim(regexp_replace(lower(${value}), '\\s+', ' ', 'g'))`;

/**
 * SQL twin of `compactStatementMerchantKey`, using ICU collation so Unicode
 * letters and digits are preserved instead of stripped to ASCII.
 */
export const compactStatementMerchantKeySql = (value: SQLWrapper) =>
  sql<string>`regexp_replace(lower(${value} COLLATE "und-x-icu"), '[^[:alnum:]]+', '', 'g')`;
