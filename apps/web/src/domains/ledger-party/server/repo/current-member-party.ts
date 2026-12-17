import type {
  LedgerPartyId,
  LedgerPartyShortcode,
  UserId,
} from "@cubby/schemas/identifiers";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import { sql } from "drizzle-orm";

import { type Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { type RepositoryQueryTransaction as DrizzleTransaction } from "~/server/db/repository-access.boundary";
import { repositoryQueries as unwrapDb } from "~/server/db/repository-access.boundary";
import { getRequestDbScope } from "~/server/db/request-scope";

export type CurrentParty = {
  id: LedgerPartyId;
  shortcode: LedgerPartyShortcode;
  name: string;
};

/**
 * Pool reads shared by one inbound HTTP request, keyed by its database scope.
 * Queue, cron and Durable Object work reads every time.
 */
const requestPartyReads = new WeakMap<
  object,
  Map<string, Promise<CurrentParty | null>>
>();

/** Memo keys name each pool handle, so strong and stale reads never share. */
const poolHandleIds = new WeakMap<object, number>();
let nextPoolHandleId = 0;
const poolHandleId = (client: object) => {
  let id = poolHandleIds.get(client);
  if (id === undefined) poolHandleIds.set(client, (id = ++nextPoolHandleId));
  return id;
};

/**
 * The live `member` ledger party the acting login is linked to, if any. A
 * pool read is shared by the rest of the inbound request; a transaction reads
 * its own uncommitted state every time. A missing party is never remembered,
 * so a party claimed later in the request is found.
 */
export async function currentMemberLedgerParty(
  db: Database | DrizzleTransaction,
  actor: { userId: UserId },
): Promise<CurrentParty | null> {
  const client = unwrapDb(db);
  const scope = getRequestDbScope();
  if ("rollback" in client || scope?.kind !== "http")
    return readMemberLedgerParty(client, actor.userId);
  let reads = requestPartyReads.get(scope);
  if (!reads) requestPartyReads.set(scope, (reads = new Map()));
  const key = `${poolHandleId(client)}:${actor.userId}`;
  const existing = reads.get(key);
  if (existing) return existing;
  const pending = readMemberLedgerParty(client, actor.userId);
  reads.set(key, pending);
  const forget = () => {
    if (reads.get(key) === pending) reads.delete(key);
  };
  void pending.then((party) => party ?? forget(), forget);
  return pending;
}

async function readMemberLedgerParty(
  client: ReturnType<typeof unwrapDb>,
  userId: UserId,
): Promise<CurrentParty | null> {
  const result = await client.execute<{
    id: string;
    shortcode: string;
    name: string;
  }>(sql`
    SELECT lp.id, lp.shortcode, lp.name
    FROM "LedgerParty" lp
    WHERE lp."userId" = ${userId}
      AND lp.kind = ${ledgerPartyKind.enum.member}
      AND ${notDeleted("lp")}
    LIMIT 1
  `);
  const party = result.rows[0];
  return party
    ? {
        id: parseEntityId("ledgerParty", party.id),
        shortcode: parseShortcodeFor("ledgerParty", party.shortcode),
        name: party.name,
      }
    : null;
}
