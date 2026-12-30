import type { NodePgQueryResultHKT } from "drizzle-orm/node-postgres";
import {
  PgAsyncDatabase,
  type PgAsyncSession,
  type PgDialect,
} from "drizzle-orm/pg-core";

import type { DrizzleClient, DrizzleTransaction } from "~/server/db";
import type { Database } from "~/server/db/database";
import { getDb } from "~/server/db/helpers/core";
import { relationalSchema } from "~/server/db/relations";

/**
 * Relational query view (`.query.<tableName>.find*`) layered on top of a
 * schema-less Drizzle client or transaction. Exposes only `.query` so callers
 * cannot start a nested `.transaction()` from the relational wrapper.
 */
export type RelationalDatabaseClient = Pick<
  PgAsyncDatabase<NodePgQueryResultHKT, typeof relationalSchema>,
  "query"
>;

export type RelationalDbInput = Database | DrizzleClient | DrizzleTransaction;

type InternalPgDatabase = {
  readonly dialect: PgDialect;
  readonly session: PgAsyncSession<
    NodePgQueryResultHKT,
    typeof relationalSchema
  >;
};

const relationalClients = new WeakMap<object, RelationalDatabaseClient>();

/**
 * Opt-in Drizzle v2 relational query builder over a `Database` handle,
 * `DrizzleClient`, or `DrizzleTransaction`.
 *
 * Keyed by the resolved underlying client/transaction (never the lazy
 * `Database` handle) so request-scoped handles always follow the active
 * connection while repeated calls within a request or transaction reuse the
 * same cached view.
 */
export function getRelationalDb(
  db: RelationalDbInput,
): RelationalDatabaseClient {
  const base = "select" in db ? db : getDb(db);
  const cached = relationalClients.get(base);
  if (cached) return cached;
  // SAFETY: Every DrizzleClient / DrizzleTransaction is a PgAsyncDatabase
  // backed by NodePgSession. NodePgSession.prepareQuery never inspects its
  // relations map (only .transaction() forwards it), and
  // RelationalDatabaseClient exposes only `.query` so `.transaction()` cannot
  // be called on this view.
  const { dialect, session } = base as unknown as InternalPgDatabase;
  const view: RelationalDatabaseClient = new PgAsyncDatabase<
    NodePgQueryResultHKT,
    typeof relationalSchema
  >(dialect, session, relationalSchema);
  relationalClients.set(base, view);
  return view;
}
