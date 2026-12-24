import {
  parseEntityId,
  userId as userIdSchema,
} from "@cubby/schemas/identifiers";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vite-plus/test";

import { browserCompanionGrant } from "~/server/db/browser-companion-schema";
import {
  createDatabase,
  type DatabaseClient,
} from "~/server/db/database-runtime";
import { ledgerParty } from "~/server/generated/entity-table-definitions.gen";

import {
  GRANT_LAST_SEEN_THROTTLE_MS,
  GrantFenceError,
  isGrantLastSeenFresh,
  lockLiveGrant,
  touchGrant,
  withGrantFence,
  type CaptureMember,
} from "./grants";

const dialect = new PgDialect();
const GRANT_ID = "00000000-0000-4000-8000-0000000000aa";
const MEMBER: CaptureMember = {
  userId: userIdSchema.parse("user-synthetic-grant-test"),
  ledgerPartyId: parseEntityId(
    "ledgerParty",
    "00000000-0000-4000-8000-000000000001",
  ),
};

function makeFakeUpdateDb(returningRows: Array<{ id: string }>) {
  const updates: Array<{
    table: unknown;
    values: Record<string, unknown>;
    whereSql: string;
  }> = [];
  const client = {
    update: vi.fn((table: unknown) => ({
      set: vi.fn((values: Record<string, unknown>) => ({
        where: vi.fn((predicate: Parameters<PgDialect["sqlToQuery"]>[0]) => {
          const whereSql = dialect.sqlToQuery(predicate).sql;
          updates.push({ table, values, whereSql });
          return {
            returning: vi.fn(async () => returningRows),
          };
        }),
      })),
    })),
  };
  const db = createDatabase(() => ({
    client: client as unknown as DatabaseClient,
    withConnection: (fn) => fn(client as unknown as DatabaseClient),
  }));
  return { db, client, updates };
}

function makeFakeFenceDb(options: {
  grantFound: boolean;
  partyFound: boolean;
}) {
  const locks: Array<{ table: unknown; mode: string }> = [];
  const tx = {
    rollback: vi.fn(),
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => ({
        where: vi.fn(() => ({
          for: vi.fn(async (mode: string) => {
            locks.push({ table, mode });
            if (table === browserCompanionGrant) {
              return options.grantFound ? [{ id: GRANT_ID }] : [];
            }
            if (table === ledgerParty) {
              return options.partyFound ? [{ id: MEMBER.ledgerPartyId }] : [];
            }
            return [];
          }),
        })),
      })),
    })),
  };
  const client = {
    select: tx.select,
    transaction: vi.fn(async <T>(run: (transaction: typeof tx) => Promise<T>) =>
      run(tx),
    ),
  };
  const db = createDatabase(() => ({
    client: client as unknown as DatabaseClient,
    withConnection: (fn) => fn(client as unknown as DatabaseClient),
  }));
  return { db, client, locks };
}

describe("touchGrant throttling", () => {
  it("treats lastSeenAt under 5 minutes as fresh and >= 5 minutes or null as stale", () => {
    const now = Date.UTC(2026, 4, 1, 12, 0, 0);
    expect(isGrantLastSeenFresh(new Date(now - 60_000), now)).toBe(true);
    expect(
      isGrantLastSeenFresh(
        new Date(now - GRANT_LAST_SEEN_THROTTLE_MS + 1),
        now,
      ),
    ).toBe(true);
    expect(
      isGrantLastSeenFresh(new Date(now - GRANT_LAST_SEEN_THROTTLE_MS), now),
    ).toBe(false);
    expect(isGrantLastSeenFresh(new Date(now - 10 * 60_000), now)).toBe(false);
    expect(isGrantLastSeenFresh(null, now)).toBe(false);
    expect(isGrantLastSeenFresh(undefined, now)).toBe(false);
  });

  it("skips SQL UPDATE when options.lastSeenAt is already fresh", async () => {
    const { db, client, updates } = makeFakeUpdateDb([{ id: GRANT_ID }]);
    const now = new Date("2026-05-01T12:00:00.000Z");
    const touched = await touchGrant(db, GRANT_ID, {
      lastSeenAt: new Date("2026-05-01T11:57:00.000Z"),
      now,
    });
    expect(touched).toBe(false);
    expect(client.update).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
  });

  it("issues a 5-minute throttled SQL UPDATE when lastSeenAt is stale or omitted", async () => {
    const { db, updates } = makeFakeUpdateDb([{ id: GRANT_ID }]);
    const now = new Date("2026-05-01T12:00:00.000Z");
    const touched = await touchGrant(db, GRANT_ID, {
      lastSeenAt: new Date("2026-05-01T11:54:00.000Z"),
      now,
    });
    expect(touched).toBe(true);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.table).toBe(browserCompanionGrant);
    expect(updates[0]?.whereSql).toContain('"revokedAt" is null');
    expect(updates[0]?.whereSql).toContain('"lastSeenAt" is null');
    expect(updates[0]?.whereSql).toContain("now() - interval '5 minutes'");
  });

  it("returns false when Postgres skips the UPDATE due to the 5-minute predicate", async () => {
    const { db, updates } = makeFakeUpdateDb([]);
    const touched = await touchGrant(db, GRANT_ID);
    expect(touched).toBe(false);
    expect(updates).toHaveLength(1);
  });
});

describe("lockLiveGrant and withGrantFence revocation locks", () => {
  it("keeps FOR NO KEY UPDATE on the grant and FOR SHARE on the member party", async () => {
    const { db, client, locks } = makeFakeFenceDb({
      grantFound: true,
      partyFound: true,
    });
    const result = await withGrantFence(
      db,
      { member: MEMBER, grantId: GRANT_ID },
      async () => "committed",
    );
    expect(result).toBe("committed");
    expect(client.transaction).toHaveBeenCalledTimes(1);
    expect(locks).toEqual([
      { table: browserCompanionGrant, mode: "no key update" },
      { table: ledgerParty, mode: "share" },
    ]);
  });

  it("refuses with GrantFenceError('grant_revoked') before running the write", async () => {
    const { db, locks } = makeFakeFenceDb({
      grantFound: false,
      partyFound: true,
    });
    const write = vi.fn(async () => "should-not-run");
    await expect(
      withGrantFence(db, { member: MEMBER, grantId: GRANT_ID }, write),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof GrantFenceError && error.code === "grant_revoked",
    );
    expect(write).not.toHaveBeenCalled();
    expect(locks).toEqual([
      { table: browserCompanionGrant, mode: "no key update" },
    ]);
  });

  it("refuses with GrantFenceError('binding_invalid') when the member party lock misses", async () => {
    const { db, locks } = makeFakeFenceDb({
      grantFound: true,
      partyFound: false,
    });
    expect(await lockLiveGrant(db, MEMBER, GRANT_ID)).toBe("binding_invalid");
    expect(locks).toEqual([
      { table: browserCompanionGrant, mode: "no key update" },
      { table: ledgerParty, mode: "share" },
    ]);
  });
});
