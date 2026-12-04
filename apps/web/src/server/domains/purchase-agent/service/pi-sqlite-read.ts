import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";

/**
 * Schema 2 adds sleeping tasks and schema 3 stores indexed string columns as
 * plain text instead of JSON literals; committed entries, task statuses, and
 * usage documents keep their schema-1 layouts. Observation must not
 * open/migrate an execution store.
 */
export function assertReadablePiSqliteSchema(
  retainedVersion: number | undefined,
) {
  const knownLayout = (version: number | undefined) =>
    version === 1 || version === 2 || version === 3;
  if (
    !knownLayout(CURRENT_SQLITE_SCHEMA_VERSION) ||
    !knownLayout(retainedVersion)
  )
    throw new Error(
      `Retained pi SQLite schema ${retainedVersion}, installed schema ${CURRENT_SQLITE_SCHEMA_VERSION}; read adapters support 1, 2, and 3`,
    );
}
