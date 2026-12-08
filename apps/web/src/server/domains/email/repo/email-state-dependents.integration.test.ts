import type { LedgerPartyId, VendorId } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { email, runOperation } from "~/server/db/schema";
import { emailState } from "~/server/domains/email/repo/email-state";
import { startPhotoInventoryRun } from "~/server/domains/photo-import/repo/run/photo-run";
import { syntheticRetainedMail } from "~/server/domains/purchase-import/service/gmail/retained-mail.fixtures";
import {
  purchaserKey,
  standingPurchasers,
} from "~/server/domains/vendor-account/repo/purchaser-key";
import { dependentsSql } from "~/server/kernel/dependents";

describe("emailState standing purchaser dependents", () => {
  const ctx = withTestDb();

  it("wakes only the party's purchaser-question Emails for the changed Vendor", async () => {
    const partyA = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic purchaser A",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const partyB = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic purchaser B",
      kind: "member",
    });
    const vendor1 = await insert(ctx.db, "vendor", {
      name: "Synthetic purchaser shop one",
    });
    const vendor2 = await insert(ctx.db, "vendor", {
      name: "Synthetic purchaser shop two",
    });
    const run = await startPhotoInventoryRun(ctx.db, {
      actorUserId: ctx.actor.userId,
    });

    let sequence = 0;
    const mail = async (input: {
      partyId: LedgerPartyId;
      vendorId: VendorId | null;
      outcome?: Record<string, unknown>;
    }) => {
      sequence += 1;
      const original = await syntheticRetainedMail(ctx.db, {
        ledgerPartyId: input.partyId,
        vendorId: input.vendorId,
        mailboxId: `synthetic-mailbox-${input.partyId}`,
        messageId: `synthetic-purchaser-message-${sequence}`,
        threadId: `synthetic-purchaser-thread-${sequence}`,
        sender: "orders@example.test",
        subject: `Synthetic order ${sequence}`,
        receivedAt: new Date("2026-10-01T12:00:00Z"),
        rawChecksum: sequence.toString(16).padStart(64, "0"),
      });
      const [row] = await getDb(ctx.db)
        .select({ id: email.id })
        .from(email)
        .where(eq(email.orderMailId, original.id));
      if (!row) throw new Error("Synthetic Email missing");
      if (input.outcome)
        await getDb(ctx.db)
          .insert(runOperation)
          .values({
            runId: run.id,
            operationId: `synthetic-outcome-${sequence}`,
            kind: "target_outcome",
            state: "completed",
            inputFingerprint: "c".repeat(64),
            completedAt: new Date("2026-10-02T12:00:00Z"),
            result: {
              target: { entityKind: "email", entityId: row.id },
              mailOutcome: {
                id: `synthetic-mail-outcome-${sequence}`,
                ...input.outcome,
              },
            },
          });
      return row.id;
    };
    const question = { judgment: { question: "purchaser" } };
    const grouped = (partyId: string, vendorId: string) => ({
      ...question,
      purchaserGroup: { partyId, vendorId },
    });

    const groupedA1 = await mail({
      partyId: partyA.id,
      vendorId: vendor1.id,
      outcome: grouped(partyA.id, vendor1.id),
    });
    const openA1 = await mail({
      partyId: partyA.id,
      vendorId: vendor1.id,
      outcome: question,
    });
    const openUnknownVendor = await mail({
      partyId: partyA.id,
      vendorId: null,
      outcome: question,
    });
    // Settled, ungrouped or other-Vendor mail in the same mailbox stays quiet.
    await mail({
      partyId: partyA.id,
      vendorId: vendor1.id,
      outcome: { judgment: { kind: "settled" } },
    });
    await mail({ partyId: partyA.id, vendorId: vendor1.id });
    await mail({
      partyId: partyA.id,
      vendorId: vendor2.id,
      outcome: grouped(partyA.id, vendor2.id),
    });
    await mail({ partyId: partyA.id, vendorId: vendor2.id, outcome: question });
    // Another party's question for the same Vendor stays quiet.
    await mail({
      partyId: partyB.id,
      vendorId: vendor1.id,
      outcome: grouped(partyB.id, vendor1.id),
    });
    await mail({ partyId: partyB.id, vendorId: null, outcome: question });

    const query = dependentsSql(emailState, [
      `index:${standingPurchasers.name}:${purchaserKey(partyA.id, vendor1.id)}`,
    ]);
    if (!query) throw new Error("No emailState rule for standing purchasers");
    const { rows } = await getDb(ctx.db).execute<{ key: string }>(query);
    expect(rows.map((row) => row.key).sort()).toEqual(
      [groupedA1, openA1, openUnknownVendor].sort(),
    );
  });
});
