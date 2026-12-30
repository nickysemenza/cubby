/**
 * The assembled Drizzle table model, for schema drift checks and whole-schema
 * enumeration. Relational query assembly (`relationalSchema`) lives separately
 * in `relations.ts` so plain table imports skip `defineRelations()`. Import a
 * table by name from `schema.ts`; the Job table belongs to kernel claims, and
 * the import fence also rejects them as `schema.<table>`.
 */
export * as drizzleSchema from "./schema";
