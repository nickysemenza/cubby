import { readdirSync } from "node:fs";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { MIGRATIONS_FOLDER, migrateDatabase } from "./db-migrate";

/** Advance a migration test database through `through` (or all migrations when omitted). */
export function migrateThrough(
  db: NodePgDatabase,
  through?: string,
  migrationsFolder = MIGRATIONS_FOLDER,
): Promise<void> {
  return migrateDatabase(
    db,
    through === undefined
      ? { migrationsFolder }
      : { migrationsFolder, through },
  );
}

/** Return the migration folder immediately preceding `migration` in `migrationsFolder`. */
export function predecessorMigration(
  migration: string,
  migrationsFolder = MIGRATIONS_FOLDER,
): string {
  const folders = readdirSync(migrationsFolder, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d+_/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  const targetIndex = folders.indexOf(migration);
  const previous = targetIndex > 0 ? folders[targetIndex - 1] : undefined;
  if (!previous) {
    throw new Error(`Missing predecessor migration before ${migration}`);
  }
  return previous;
}
