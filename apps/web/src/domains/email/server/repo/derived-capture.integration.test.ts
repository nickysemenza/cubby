import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import { syntheticEmailPurchaseLinkFixture } from "~/domains/email/server/repo/email-purchase-links.fixtures";
import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import { getDb } from "~/server/db/helpers/core";
import { email } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { readCapturedWrites } from "~/server/generic/derived/repo/write-capture";
import { captureBackgroundQueue } from "~/server/testing/background-queue";

describe("derived capture for the Email relationship declaration", () => {
  const ctx = withTestDb();
  it("refreshes after deleting a link Decision whose match comes from JSON", async () => {
    const queue = captureBackgroundQueue();
    try {
      const { vendor, purchase, event, mail, checksum } =
        await syntheticEmailPurchaseLinkFixture(ctx);
      const link = await publishEmailLinkDecision(
        ctx.db,
        {
          eventId: event.id,
          purchaseId: purchase.id,
          decision: "linked",
          evidenceChecksum: checksum,
          decidedByUserId: ctx.actor.userId,
          proposedBy: "agent",
        },
        "automatic",
      );
      const read = async () => {
        const [row] = await getDb(ctx.db)
          .select({
            funnelLinked: email.funnelLinked,
            linkState: email.linkState,
          })
          .from(email)
          .where(eq(email.id, mail.id));
        return {
          linked: row?.funnelLinked ?? false,
          linkState: row?.linkState ?? "none",
        };
      };
      await queue.drain(ctx.db);
      expect(queue.messages).toEqual([]);
      expect(queue.fieldFills).toContainEqual(
        expect.objectContaining({ entity: "vendor", recordId: vendor.id }),
      );
      expect(await read()).toEqual({ linked: true, linkState: "linked" });
      await getDb(ctx.db).delete(decision).where(eq(decision.id, link.id));
      const captured = (await readCapturedWrites(ctx.db, 100)).some(
        (row) => row.table === "Decision",
      );
      const pending = await read();
      await queue.drain(ctx.db);
      const drained = await read();
      await reconcileEmail(ctx.db, mail.id);
      const reconciled = await read();
      expect({ captured, pending, drained, reconciled }).toEqual({
        captured: true,
        pending: { linked: true, linkState: "linked" },
        drained: { linked: false, linkState: "suggested" },
        reconciled: { linked: false, linkState: "suggested" },
      });
    } finally {
      queue.restore();
    }
  });
});
