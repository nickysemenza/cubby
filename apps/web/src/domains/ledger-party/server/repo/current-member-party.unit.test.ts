import { userId } from "@cubby/schemas/identifiers";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createDatabase,
  type DatabaseRuntime,
} from "~/server/db/database-runtime";

import { currentMemberLedgerParty } from "./current-member-party";

/** The database scope of the inbound request `inRequest` is running. */
const activeScope = vi.hoisted(() => ({
  current: undefined as { kind: "http" | "background" } | undefined,
}));
vi.mock("~/server/db/request-scope", () => ({
  getRequestDbScope: () => activeScope.current,
}));

/** Runs `run` as one inbound HTTP request (or background invocation). */
async function inRequest<T>(
  run: () => Promise<T>,
  kind: "http" | "background" = "http",
): Promise<T> {
  activeScope.current = { kind };
  try {
    return await run();
  } finally {
    activeScope.current = undefined;
  }
}

const member = {
  id: "00000000-0000-4000-8000-000000000001",
  shortcode: "LPY-AAAA",
  name: "Synthetic Member",
};

/** A pool stand-in that counts member lookups and answers from `rows`. */
function countingPool(rows: () => (typeof member)[]) {
  const calls = { pool: 0, transaction: 0 };
  const transaction = {
    rollback: () => undefined,
    execute: async () => {
      calls.transaction += 1;
      return { rows: rows() };
    },
  };
  const pool = {
    execute: async () => {
      calls.pool += 1;
      return { rows: rows() };
    },
  };
  // SAFETY: the lookup only calls `execute` on the resolved client.
  const runtime = {
    client: pool,
    withConnection: (fn: (c: object) => unknown) => fn(pool),
  } as unknown as DatabaseRuntime;
  return { db: createDatabase(() => runtime), transaction, calls };
}

const actor = { userId: userId.parse("synthetic-user") };

describe("currentMemberLedgerParty", () => {
  it("reads a pool handle once per inbound request", async () => {
    const { db, calls } = countingPool(() => [member]);
    await inRequest(async () => {
      const [first, second] = await Promise.all([
        currentMemberLedgerParty(db, actor),
        currentMemberLedgerParty(db, actor),
      ]);
      expect(first).toEqual(second);
      expect(await currentMemberLedgerParty(db, actor)).toMatchObject({
        name: "Synthetic Member",
      });
    });
    expect(calls.pool).toBe(1);
    await inRequest(() => currentMemberLedgerParty(db, actor));
    expect(calls.pool).toBe(2);
  });

  it("reads every time outside a request and inside a transaction", async () => {
    const { db, transaction, calls } = countingPool(() => [member]);
    await currentMemberLedgerParty(db, actor);
    await currentMemberLedgerParty(db, actor);
    await inRequest(async () => {
      await currentMemberLedgerParty(db, actor);
      await currentMemberLedgerParty(db, actor);
    }, "background");
    expect(calls.pool).toBe(4);
    await inRequest(async () => {
      // SAFETY: the stand-in carries the transaction discriminator and `execute`.
      const tx = transaction as unknown as Parameters<
        typeof currentMemberLedgerParty
      >[0];
      await currentMemberLedgerParty(tx, actor);
      await currentMemberLedgerParty(tx, actor);
    });
    expect(calls.transaction).toBe(2);
  });

  it("never remembers a missing party", async () => {
    let claimed = false;
    const { db, calls } = countingPool(() => (claimed ? [member] : []));
    await inRequest(async () => {
      expect(await currentMemberLedgerParty(db, actor)).toBeNull();
      claimed = true;
      expect(await currentMemberLedgerParty(db, actor)).toMatchObject({
        name: "Synthetic Member",
      });
      await currentMemberLedgerParty(db, actor);
    });
    expect(calls.pool).toBe(2);
  });
});
