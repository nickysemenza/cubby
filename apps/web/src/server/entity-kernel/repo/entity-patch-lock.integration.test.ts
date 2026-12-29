import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { updateVendorAccount } from "~/domains/vendor-account/server/repo/vendor-account";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { auditLog, vendorAccount } from "~/server/db/schema";

describe("scalar patch row locks", () => {
  const ctx = withTestDb();

  it.each([true, false])(
    "diffs a concurrent flag request for %s against the committed row",
    async (requested) => {
      const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
        kind: "member",
        name: "Synthetic owner",
      });
      const vendor = await insertFieldsFixture(ctx.db, "vendor", {
        name: "Synthetic vendor",
      });
      const account = await insertFieldsFixture(ctx.db, "vendorAccount", {
        vendorId: vendor.id,
        ledgerPartyId: party.id,
        standingMailPurchaser: false,
      });
      const secondPid = Promise.withResolvers<number>();
      let second: Promise<void> | undefined;
      try {
        await withTransactionDatabase(ctx.db, async (firstDb) => {
          await updateVendorAccount(
            firstDb,
            account.shortcode,
            { standingMailPurchaser: true },
            ctx.actor,
          );
          second = withTransactionDatabase(ctx.db, async (secondDb) => {
            const { rows } = await repositoryQueries(secondDb).execute<{
              pid: number;
            }>(sql`SELECT pg_backend_pid() AS pid`);
            secondPid.resolve(rows[0]!.pid);
            await updateVendorAccount(
              secondDb,
              account.shortcode,
              { standingMailPurchaser: requested },
              ctx.actor,
            );
          });
          const pid = await Promise.race([
            secondPid.promise,
            second.then(() => {
              throw new Error(
                "Second write completed before opening a session",
              );
            }),
          ]);
          await expect
            .poll(
              async () => {
                const { rows } = await repositoryQueries(firstDb).execute<{
                  blocked: boolean;
                }>(
                  sql`SELECT pg_backend_pid() = ANY(pg_blocking_pids(${pid})) AS blocked`,
                );
                return rows[0]?.blocked;
              },
              { timeout: 5000 },
            )
            .toBe(true);
        });
      } finally {
        await second;
      }
      const updates = await repositoryQueries(ctx.db)
        .select({ changes: auditLog.changes })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.entityKind, "vendorAccount"),
            eq(auditLog.entityId, account.id),
            eq(auditLog.action, "update"),
          ),
        );
      const flagChanges = updates.map(
        ({ changes }) => changes?.standingMailPurchaser,
      );
      const expectedChanges = [{ from: false, to: true }];
      if (!requested) expectedChanges.push({ from: true, to: false });
      expect(flagChanges).toHaveLength(expectedChanges.length);
      expect(flagChanges).toEqual(expect.arrayContaining(expectedChanges));
      const [saved] = await repositoryQueries(ctx.db)
        .select({ flag: vendorAccount.standingMailPurchaser })
        .from(vendorAccount)
        .where(eq(vendorAccount.id, account.id));
      expect(saved?.flag).toBe(requested);
    },
  );
});
