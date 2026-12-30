import {
  parseEntityId,
  parseShortcodeFor,
  userId as userIdSchema,
} from "@cubby/schemas/identifiers";
import { describe, expect, it, vi } from "vite-plus/test";

import { runWithExecutionCtx } from "~/server/cf-env";
import { browserCompanionGrant } from "~/server/db/browser-companion-schema";
import {
  createDatabase,
  type DatabaseClient,
} from "~/server/db/database-runtime";
import { ledgerParty } from "~/server/generated/entity-table-definitions.gen";
import { product } from "~/server/generated/identity-storage-tables.gen";

import type { ActiveGrant } from "./capture-endpoint";
import { captureDepsForDatabase } from "./capture-routes";

const INSTANCE_ID = "00000000-0000-4000-8000-0000000000bb";
const GRANT_ID = "00000000-0000-4000-8000-0000000000aa";
const USER_ID = userIdSchema.parse("user-synthetic-config-test");
const PARTY_ID = parseEntityId(
  "ledgerParty",
  "00000000-0000-4000-8000-000000000001",
);

const activeGrant: ActiveGrant = {
  grantId: GRANT_ID,
  deviceLabel: "Synthetic Chrome",
  member: { userId: USER_ID, ledgerPartyId: PARTY_ID },
  memberName: "Synthetic member",
};

const PRODUCT_ID = "00000000-0000-4000-8000-0000000000cc";

function makeFakeConfigDb(options: {
  lastSeenAt: Date | null;
  revokedOnTouch?: boolean;
  liveProduct?: boolean;
}) {
  const locks: Array<{ table: unknown; mode: string }> = [];
  const updateCalls: Array<{ table: unknown }> = [];
  let releaseTouchTransaction: (() => void) | undefined;

  const makeSelectChain = (rowsForTable: (table: unknown) => unknown[]) => ({
    from: vi.fn((table: unknown) => {
      const rows = rowsForTable(table);
      const chain = Object.assign(Promise.resolve(rows), {
        innerJoin: vi.fn(() => chain),
        leftJoin: vi.fn(() => chain),
        where: vi.fn(() => chain),
        orderBy: vi.fn(() => chain),
        limit: vi.fn(() => chain),
        as: vi.fn(() => table),
        for: vi.fn(async (mode: string) => {
          locks.push({ table, mode });
          return rows;
        }),
      });
      return chain;
    }),
  });

  const tx = {
    rollback: vi.fn(),
    execute: vi.fn(async () => ({ rows: [] })),
    select: vi.fn(() =>
      makeSelectChain((table) => {
        if (table === browserCompanionGrant) {
          return options.revokedOnTouch ? [] : [{ id: GRANT_ID }];
        }
        if (table === ledgerParty) {
          return [{ id: PARTY_ID }];
        }
        if (options.liveProduct && table === product) {
          return [{ id: PRODUCT_ID, price: 10 }];
        }
        return [];
      }),
    ),
    update: vi.fn((table: unknown) => ({
      set: vi.fn(() => ({
        where: vi.fn(() => ({
          returning: vi.fn(async () => {
            updateCalls.push({ table });
            return [{ id: GRANT_ID }];
          }),
        })),
      })),
    })),
  };

  const client = {
    select: vi.fn(() =>
      makeSelectChain((table) => {
        if (table === ledgerParty) {
          return [{ id: PARTY_ID, name: "Synthetic member" }];
        }
        if (table === browserCompanionGrant) {
          return [
            {
              grant: {
                id: GRANT_ID,
                userId: USER_ID,
                ledgerPartyId: PARTY_ID,
                installationId: INSTANCE_ID,
                deviceLabel: "Synthetic Chrome",
                extensionVersion: null,
                grantedOrigins: [],
                createdAt: new Date(0),
                revokedAt: null,
                lastSeenAt: options.lastSeenAt,
                lastCaptureAt: null,
                captureCount: 0,
              },
              unattended: false,
            },
          ];
        }
        return [];
      }),
    ),
    transaction: vi.fn(
      async <T>(run: (transaction: typeof tx) => Promise<T>) => {
        if (releaseTouchTransaction) {
          await new Promise<void>((resolve) => {
            const release = releaseTouchTransaction;
            releaseTouchTransaction = () => {
              release?.();
              resolve();
            };
          });
        }
        return run(tx);
      },
    ),
  };

  const db = createDatabase(() => ({
    client: client as unknown as DatabaseClient,
    withConnection: (fn) => fn(client as unknown as DatabaseClient),
  }));

  return {
    db,
    client,
    locks,
    updateCalls,
    holdTransaction: () => {
      let release!: () => void;
      const ready = new Promise<void>((resolve) => {
        release = resolve;
      });
      client.transaction.mockImplementationOnce(
        async <T>(run: (transaction: typeof tx) => Promise<T>) => {
          await ready;
          return run(tx);
        },
      );
      return release;
    },
  };
}

describe("captureDepsForDatabase config grant touch throttling", () => {
  it("skips opening any write fence transaction when lastSeenAt is fresh", async () => {
    const { db, client, updateCalls } = makeFakeConfigDb({
      lastSeenAt: new Date(Date.now() - 60_000),
    });
    const deps = captureDepsForDatabase(db);
    const waitUntil: Promise<unknown>[] = [];

    await runWithExecutionCtx(
      { waitUntil: (task) => waitUntil.push(task) },
      async () => {
        const lookup = await deps.resolveInstance(USER_ID, INSTANCE_ID, {
          autoRegister: false,
        });
        expect(lookup.kind).toBe("active");
        const cfg = await deps.config(activeGrant);
        expect(cfg.grant.id).toBe(GRANT_ID);
      },
    );

    expect(client.transaction).not.toHaveBeenCalled();
    expect(waitUntil).toHaveLength(0);
    expect(updateCalls).toHaveLength(0);
  });

  it("defers the fenced touchGrant write via afterResponse when lastSeenAt is stale", async () => {
    const { db, client, locks, updateCalls, holdTransaction } =
      makeFakeConfigDb({
        lastSeenAt: new Date(Date.now() - 10 * 60_000),
      });
    const release = holdTransaction();
    const deps = captureDepsForDatabase(db);
    const waitUntil: Promise<unknown>[] = [];

    await runWithExecutionCtx(
      { waitUntil: (task) => waitUntil.push(task) },
      async () => {
        await deps.resolveInstance(USER_ID, INSTANCE_ID, {
          autoRegister: false,
        });
        const cfg = await deps.config(activeGrant);
        expect(cfg.grant.id).toBe(GRANT_ID);
        // The config response is ready before the deferred write finishes.
        expect(waitUntil).toHaveLength(1);
        expect(updateCalls).toHaveLength(0);
      },
    );

    release();
    await Promise.all(waitUntil);

    expect(client.transaction).toHaveBeenCalledTimes(1);
    expect(locks).toEqual([
      { table: browserCompanionGrant, mode: "no key update" },
      { table: ledgerParty, mode: "share" },
    ]);
    expect(updateCalls).toEqual([{ table: browserCompanionGrant }]);
  });

  it("swallows GrantFenceError cleanly if the grant is revoked before afterResponse runs", async () => {
    const { db, client, updateCalls } = makeFakeConfigDb({
      lastSeenAt: null,
      revokedOnTouch: true,
    });
    const deps = captureDepsForDatabase(db);
    const waitUntil: Promise<unknown>[] = [];

    await runWithExecutionCtx(
      { waitUntil: (task) => waitUntil.push(task) },
      async () => {
        await deps.resolveInstance(USER_ID, INSTANCE_ID, {
          autoRegister: false,
        });
        await deps.config(activeGrant);
      },
    );

    await expect(Promise.all(waitUntil)).resolves.toBeDefined();
    expect(client.transaction).toHaveBeenCalledTimes(1);
    expect(updateCalls).toHaveLength(0);
  });

  it("does not take a FOR UPDATE lock on Product when recording a matched price", async () => {
    const { db, locks } = makeFakeConfigDb({
      lastSeenAt: null,
      liveProduct: true,
    });
    const deps = captureDepsForDatabase(db, {
      classifyPage: async () => null,
      extractProduct: async () => null,
    });

    await deps.clip(
      activeGrant,
      {
        destination: "product",
        pageUrl: "https://unknown.example.test/products/widget",
        title: "Synthetic Widget",
        targetProductId: parseShortcodeFor("product", "PRD-AAAA"),
        jsonLd: [
          {
            "@type": "Product",
            name: "Synthetic Widget",
            offers: [
              { "@type": "Offer", price: "19.00", priceCurrency: "USD" },
              { "@type": "Offer", price: "39.00", priceCurrency: "USD" },
            ],
          },
        ],
      },
      new Request("https://cubby.invalid/"),
    );

    expect(locks).toEqual([
      { table: browserCompanionGrant, mode: "no key update" },
      { table: ledgerParty, mode: "share" },
    ]);
    expect(locks).not.toContainEqual({ table: product, mode: "update" });
  });
});
