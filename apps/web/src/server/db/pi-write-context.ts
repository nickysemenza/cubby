import { AsyncLocalStorage } from "node:async_hooks";

import type { AgentToolArguments } from "@cubby/schemas/import-run-agent";
import { sql } from "drizzle-orm";

import type { Database } from "./database";
import { repositoryQueries } from "./repository-access.boundary";

/**
 * A queued Pi writer keeps the gate's member-priority admission. After
 * acquisition it has four seconds for fenced reads and publication.
 */
export async function setPiWriteBudget(tx: Database) {
  await repositoryQueries(tx).execute(sql`
    WITH reset AS MATERIALIZED (
      SELECT set_config('transaction_timeout', '0', true) AS prior
    )
    SELECT set_config('transaction_timeout', '4s', true),
      set_config('statement_timeout', '3s', true),
      set_config('idle_in_transaction_session_timeout', '3s', true)
    FROM reset WHERE prior IS NOT NULL
  `);
}

/** Self-governed writers recheck the dispatcher's claim after replay, under their write lock. */
export type PiWriteScope = (
  db: Database,
  item?: { action: string; args: AgentToolArguments },
) => Promise<PublicationCheck | void>;
const scope = new AsyncLocalStorage<{
  check: PiWriteScope;
  publication?: PublicationCheck | void;
  preparedImport?: true;
}>();
export const withPiWriteScope = <T>(
  check: PiWriteScope,
  work: () => Promise<T>,
  options?: { preparedImport: true },
) => scope.run({ check, ...options }, work);
export const checkPiWriteScope = async (
  db: Database,
  item?: { action: string; args: AgentToolArguments },
) => {
  const current = scope.getStore();
  if (current) current.publication = await current.check(db, item);
};

export const hasPiWriteScope = () => scope.getStore() !== undefined;

export const inDelegatedPreparedImport = () =>
  scope.getStore()?.preparedImport === true;

/** A transactional writer supplies the actual dependency and child record IDs
 * it is about to publish. Only the dispatcher installs lease and script checks. */
type PublicationCheck = (
  records: string[],
  children?: string[],
  writeDb?: Database,
) => Promise<void>;
const publication = new AsyncLocalStorage<PublicationCheck>();
export function withPiPublicationCheck<T>(
  check: PublicationCheck | void,
  work: () => Promise<T>,
) {
  return check ? publication.run(check, work) : work();
}
export const piPublicationCheck = () =>
  publication.getStore() ?? scope.getStore()?.publication;

export async function recordPiWrites(db: Database, ids: readonly string[]) {
  if (ids.length) await piPublicationCheck()?.([], [...ids], db);
}

/** A real conflict between claimed records is settled on the retained Email. */
export class PiEvidenceHold extends Error {
  constructor(
    readonly source: { mailboxId: string; messageId: string; checksum: string },
    readonly category: "identity_ambiguity" | "member_decision",
    reason: string,
  ) {
    super(reason);
  }
}

/** A cohort cannot verify the retained evidence required by a proposed write. */
export class PiCohortEvidenceWait extends Error {}
