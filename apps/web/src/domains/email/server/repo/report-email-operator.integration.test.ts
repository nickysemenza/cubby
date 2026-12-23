import type { ReportRecordRow } from "@cubby/schemas/entity-report";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { email as emailTable, runOperation } from "~/server/db/schema";

import { emailOperatorReport } from "./report-email-operator";

// Synthetic only: invented mailbox, messages and Runs.
describe("email.operator Mail import queue state", () => {
  const ctx = withTestDb();
  const mailboxId = "synthetic-operator-mailbox";

  async function pendingEmail() {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Operator queue member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "synthetic-operator-message",
      checksum: "d".repeat(64),
    });
    if (!mail) throw new Error("Synthetic mail fixture did not persist");
    const [row] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.orderMailId, mail.id));
    if (!row) throw new Error("Synthetic Email did not persist");
    return { party, mail, email: row };
  }

  const report = (code: string) =>
    emailOperatorReport(ctx.db, code, async () => null, ctx.actor);

  const importStage = async (code: string): Promise<ReportRecordRow> => {
    const block = (await report(code)).blocks.find(
      (candidate) =>
        candidate.kind === "records" && candidate.key === "operator:pipeline",
    );
    const row =
      block?.kind === "records"
        ? block.rows.find((candidate) => candidate.key === "stage:import")
        : undefined;
    if (!row) throw new Error("The pipeline has no import stage");
    return row;
  };

  it("reports a related pending Email without a holder as queued for import", async () => {
    const { email } = await pendingEmail();
    const out = await report(email.shortcode);
    expect(out.operator?.summary).toContain("Queued for import");
    expect(out.operator?.health).toBe("ok");
    expect((await importStage(email.shortcode)).state).toEqual({
      kind: "not_reached",
      label: "Queued for import",
    });
  });

  it("reports a pending Email awaiting classification as waiting on it", async () => {
    const { email } = await pendingEmail();
    await getDb(ctx.db)
      .update(emailTable)
      .set({ classification: "uncertain" })
      .where(eq(emailTable.id, email.id));
    const out = await report(email.shortcode);
    expect(out.operator?.summary).toContain("Waiting on classification");
    expect((await importStage(email.shortcode)).state).toEqual({
      kind: "not_reached",
      label: "Waiting on classification",
    });
  });

  it("warns when every durable extraction slot is charged", async () => {
    const { party, email } = await pendingEmail();
    const holder = await insertWithShortcode(ctx.db, "run", {
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic actor",
      actorEmail: "synthetic@example.test",
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: party.kind,
      trigger: "discovery",
      purpose: "mail_import",
      coordinatorModel: coordinatorModelFor("mail_import"),
      status: "completed",
      endedAt: new Date(),
    });
    const source = {
      mailboxId,
      messageId: email.messageId,
      checksum: email.checksum,
      evidenceVersion: "synthetic-evidence-v1",
    };
    await getDb(ctx.db)
      .insert(runOperation)
      .values(
        (
          [
            ["primary", "candidate-a"],
            ["primary", "candidate-b"],
            ["escalation", "candidate-c"],
          ] as const
        ).map(([stage, identity]) => ({
          runId: holder.id,
          operationId: `mail-attempt:${identity}`,
          kind: "mail_extraction_attempt",
          state: "completed" as const,
          inputFingerprint: identity,
          result: {
            generation: "synthetic-generation",
            source,
            identity,
            invocation: `call-${identity}`,
            publicationPossible: false,
            stage,
            action: "admit",
            charged: true,
            pending: false,
          },
        })),
      );
    const out = await report(email.shortcode);
    expect(out.operator?.health).toBe("warning");
    expect(out.operator?.summary).toContain("Extraction attempts exhausted");
    expect(out.operator?.summary).toContain(
      "extraction attempts: 2/2 primary · 1/1 escalation",
    );
    const stage = await importStage(email.shortcode);
    expect(stage.state).toEqual({
      kind: "warning",
      label: "Extraction attempts exhausted",
    });
    expect(stage.lines).toContainEqual({
      text: "extraction attempts: 2/2 primary · 1/1 escalation",
      tone: "warning",
    });
  });
});
