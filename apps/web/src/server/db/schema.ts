// Canonical table definitions are shared; Drizzle `defineRelations(...)` lives
// in `~/server/db/relations` so plain table imports never build the relational
// graph across all tables on cold start.
export * from "~/server/db/retained-tables";
export * from "~/server/generated/entity-tables.gen";
