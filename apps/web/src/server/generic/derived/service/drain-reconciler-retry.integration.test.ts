import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { readCapturedWrites } from "~/server/generic/derived/repo/write-capture";
import { drainDerivedWrites } from "~/server/generic/derived/service/drain";
import type { DerivedReconcilers } from "~/server/generic/derived/service/refresh";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import { derivedComputes } from "~/server/workflows/derived-computes";

describe("derived drain reconciler retries", () => {
  const ctx = withTestDb();

  it.each(["rebuild", "reconcile"])(
    "replays Email reconciliation after a %s failure",
    async (phase) => {
      const queue = captureBackgroundQueue();
      try {
        const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
          kind: "member",
          name: "Synthetic mailbox owner",
        });
        await drainFixtureDerivedWrites(ctx.db);
        const email = await insertFieldsFixture(ctx.db, "email", {
          ledgerPartyId: party.id,
          mailboxId: "synthetic-mailbox",
          messageId: "synthetic-message",
          sender: "sender@example.test",
          receivedAt: new Date("2026-07-10T10:00:00Z"),
          checksum: "synthetic-checksum",
          status: "completed",
        });
        await insertFieldsFixture(ctx.db, "project", {
          name: "Synthetic unrelated project",
          costEstimate: 100,
        });
        const error = new Error("Transient refresh failure");
        const emailState = vi
          .fn<DerivedReconcilers[string]>()
          .mockResolvedValue(undefined);
        if (phase === "reconcile") emailState.mockRejectedValueOnce(error);
        const afterRefresh = vi.fn();
        const options = { reconcilers: { emailState }, afterRefresh };
        const computes =
          phase === "reconcile"
            ? derivedComputes
            : {
                ...derivedComputes,
                "project.rollups": async () => {
                  throw error;
                },
              };

        const failed = await drainDerivedWrites(ctx.db, computes, options);
        expect(failed).toMatchObject({ failure: error, more: true });
        expect(failed.broad).toContain("project.rollups");
        expect(await readCapturedWrites(ctx.db, 100)).toEqual([
          expect.objectContaining({ table: "Email", entityId: email.id }),
        ]);
        expect(afterRefresh).toHaveBeenCalledWith(
          expect.arrayContaining([
            expect.objectContaining({ table: "Project" }),
          ]),
          [],
        );
        expect(afterRefresh).not.toHaveBeenCalledWith(
          expect.arrayContaining([expect.objectContaining({ table: "Email" })]),
          expect.anything(),
        );

        const retried = await drainDerivedWrites(
          ctx.db,
          derivedComputes,
          options,
        );
        expect(retried).toMatchObject({ drained: 1, more: false });
        expect(retried.failure).toBeUndefined();
        expect(emailState).toHaveBeenCalledTimes(phase === "reconcile" ? 2 : 1);
        expect(emailState).toHaveBeenLastCalledWith(ctx.db, [email.id]);
      } finally {
        queue.restore();
      }
    },
  );
});
