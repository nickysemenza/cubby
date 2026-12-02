/**
 * Failures: a settled Mail import whose every admitted Email has an outcome
 * ends in review with a false "Coordinator ended without finishing the run"
 * finding; a Run with an Email Pi resolved unresolved (an Amazon Pay notice
 * converge cannot settle) ends in review with no finding naming that Email,
 * so the member's queue never shows it; excluded Email blocks completion.
 */
import type { ActorContext } from "@cubby/schemas/context";
import type { LedgerPartyId, RunId } from "@cubby/schemas/identifiers";
import { mailResearchRunInput } from "@cubby/schemas/run-fields";
import { sha256Hex } from "@cubby/shared/sha256";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it, vi } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  email as emailTable,
  purchase,
  run,
  runOperation,
} from "~/server/db/schema";
import type { RetainedMail } from "~/server/domains/mail/repo/retained-mail";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { canDispatchRunCoordinator } from "~/server/domains/run/repo/run-control";
import { publishRunFinding } from "~/server/domains/run/repo/run-finding";
import { reconcileNow } from "~/server/kernel/api";
import { runFinding } from "~/server/testing/run-finding.fixtures";

import * as intent from "../repo/email-review-intent";
import { resolveRunFinding } from "../repo/findings";
import * as settlement from "../repo/mail-run-settlement";
import { settleReviewedMailRun } from "../repo/mail-run-settlement";
import * as extraction from "./agents/extract";
import { claimMailImportWork } from "./mail-import-claim";
import { resolveMail, settleMail } from "./mail-tool";
import {
  mailSource,
  memberImportWorld,
  prepareMemberImport,
  retainedMailFixture,
} from "./order-import.fixtures";
import { reconcileSettledRun, stopRunForReview } from "./run-review";

const mailboxId = "synthetic-settlement-mailbox";
const generation = "00000000-0000-4000-8000-0000000000d1";

describe("Mail import settlement", () => {
  const ctx = withTestDb();

  async function unresolvedCommit(purpose: "mail_import" | "file_import") {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const first = await retain(party.id, "synthetic-first-order");
    const next = await retain(party.id, "synthetic-next-order");
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose,
      trigger: "foreground",
      input: mailResearchRunInput.parse({
        kind: "mail_research",
        sources: [first, next].map((mail) => ({
          orderMailId: mail.id,
          checksum: mail.rawChecksum,
        })),
      }),
    });
    await getDb(ctx.db)
      .update(emailTable)
      .set({ runId, status: "researching" })
      .where(eq(emailTable.ledgerPartyId, party.id));
    const actor = { ...ctx.actor, runId };
    await getDb(ctx.db)
      .update(run)
      .set({ agentSessionId: "synthetic-batch-agent" })
      .where(eq(run.id, runId));
    const audit = vi
      .spyOn(extraction, "auditPurchaseImportBatch")
      .mockResolvedValue({ findings: [] });
    const preparation = await prepareMemberImport(ctx.db, actor, {
      key: "synthetic-unresolved",
      orders: [
        {
          stableOrderId: "synthetic-order",
          vendorId: vendor.shortcode,
          source: mailSource(first),
          extraction: {
            status: "ready",
            candidate: {
              orderId: "SYNTHETIC-ORDER",
              merchant: vendor.name,
              orderedAt: "2026-09-20T12:00:00.000Z",
              currency: "USD",
              printedGrandTotal: 12,
              lines: [
                {
                  title: "Synthetic garden tool",
                  amount: 12,
                  lineKind: "principal",
                },
              ],
              payments: [],
              allShipmentsDelivered: false,
            },
          },
          resolutions: [
            {
              kind: "unresolved",
              reason: "Synthetic variant needs confirmation",
            },
          ],
        },
      ],
    });
    const committed = await preparation.commit();
    return { runId, first, next, committed, audit, preparation };
  }

  it("continues a Mail batch after an unresolved principal commit and completes at batch end", async () => {
    const { runId, next, committed, audit, preparation } =
      await unresolvedCommit("mail_import");
    expect(committed.status).toBe("running");
    expect(await preparation.commit()).toEqual(committed);
    expect(
      (await getDb(ctx.db).select().from(run).where(eq(run.id, runId)))[0],
    ).toMatchObject({ status: "running", endedAt: null });
    expect(await claimMailImportWork(ctx.db, runId)).toMatchObject({
      kind: "email",
      email: { messageId: next.messageId },
    });
    await resolveMail(
      ctx.db,
      {
        mailboxId,
        messageId: next.messageId,
        checksum: next.rawChecksum,
        disposition: {
          kind: "unrelated",
          reason: "Synthetic unrelated notice",
        },
      },
      { ...ctx.actor, runId },
    );
    expect(
      await reconcileSettledRun(ctx.db, {
        runId,
        operationId: "settled:commit-findings",
        generation: null,
      }),
    ).toMatchObject({ status: "completed" });
    const findings = await getDb(ctx.db)
      .select()
      .from(runFinding)
      .where(eq(runFinding.runId, runId));
    expect(findings).toEqual([]);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        runId,
        renderedBatch: expect.arrayContaining([
          expect.objectContaining({ orderId: "SYNTHETIC-ORDER" }),
        ]),
      }),
    );
  });

  it("finishes a member file import with an unresolved principal during quiet hours", async () => {
    vi.stubGlobal(
      Symbol.for("cubby.test.admission-clock-offset"),
      Date.parse("2026-01-15T10:00:00Z") - Date.now(),
    );
    const { runId, committed } = await unresolvedCommit("file_import");
    expect(committed.status).toBe("completed");
    expect(
      (await getDb(ctx.db).select().from(run).where(eq(run.id, runId)))[0],
    ).toMatchObject({ status: "completed", endedAt: expect.any(Date) });
  });

  it.each(["review", "settlement"] as const)(
    "releases unclaimed Email when %s revisits a Run already stopped for review",
    async (path) => {
      const { party } = await memberImportWorld(ctx.db, ctx.actor);
      const mail = await retain(party.id, "synthetic-unclaimed");
      const runId = await ensureRun(ctx.db, ctx.actor, {
        purpose: "mail_import",
        trigger: "manual",
        input: {
          kind: "mail_research",
          sources: [{ orderMailId: mail.id, checksum: mail.rawChecksum }],
        },
      });
      await getDb(ctx.db)
        .update(emailTable)
        .set({ runId, status: "researching" })
        .where(eq(emailTable.orderMailId, mail.id));
      // A historical terminal write omitted source release; both entry points must repair it idempotently.
      await getDb(ctx.db)
        .update(run)
        .set({
          status: "needs_review",
          endedAt: new Date(),
          agentSessionId: "synthetic-review-agent",
        })
        .where(eq(run.id, runId));
      if (path === "review")
        await stopRunForReview(ctx.db, {
          runId,
          operationId: "review:again",
          kind: "other",
          summary: "Synthetic batch review",
        });
      else
        await reconcileSettledRun(ctx.db, {
          runId,
          operationId: "settled:already-review",
          generation: null,
        });
      expect(
        (
          await getDb(ctx.db)
            .select()
            .from(emailTable)
            .where(eq(emailTable.orderMailId, mail.id))
        )[0],
      ).toMatchObject({ runId: null, status: "pending" });
    },
  );

  async function retain(partyId: LedgerPartyId, messageId: string) {
    return retainedMailFixture(ctx.db, {
      ledgerPartyId: partyId,
      mailboxId,
      messageId,
      checksum: await sha256Hex(messageId),
      // The Vendor writes from its own website domain (seller-bound mail).
      sender: "notices@shop.example",
      content: {
        snippet: null,
        bodyText: `Synthetic notice ${messageId}`,
        bodyHtml: null,
      },
    });
  }

  async function settledRun(
    statuses: Record<
      string,
      "completed" | "excluded" | "unsettled" | "researching"
    >,
    openFinding = false,
  ) {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const roster: RetainedMail[] = [];
    for (const messageId of Object.keys(statuses))
      roster.push(await retain(party.id, messageId));
    const owner = await insertWithShortcode(ctx.db, "run", {
      purpose: "mail_import",
      status: "running",
      trigger: "discovery",
      dispatchEventId: generation,
      agentSessionId: "synthetic-settlement-agent",
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
      actorName: party.name,
      actorEmail: "synthetic@example.test",
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: "member",
      input: mailResearchRunInput.parse({
        kind: "mail_research",
        sources: roster.map((mail) => ({
          orderMailId: mail.id,
          checksum: mail.rawChecksum,
        })),
      }),
    });
    const runId = owner.id as RunId;
    const actor: ActorContext = { ...ctx.actor, runId };
    if (openFinding)
      await publishRunFinding(ctx.db, {
        runId,
        ledgerPartyId: party.id,
        entityKind: "run",
        entityId: runId,
        kind: "variant_doubt",
        summary: "Synthetic commit identity needs review",
        proposedFix: null,
        evidenceFingerprint: "synthetic-open-commit-finding",
      });
    for (const mail of roster) {
      await getDb(ctx.db)
        .update(emailTable)
        .set({ runId, status: "researching" })
        .where(eq(emailTable.orderMailId, mail.id));
      const status = statuses[mail.messageId];
      if (status === "unsettled")
        await resolveMail(
          ctx.db,
          {
            mailboxId,
            messageId: mail.messageId,
            checksum: mail.rawChecksum,
            disposition: {
              kind: "unresolved",
              category: "unknown" as const,
              reason:
                "finance.converge review_required: needs a dated, confirmed funding account",
            },
          },
          actor,
        );
      else if (status !== "researching")
        await getDb(ctx.db)
          .update(emailTable)
          .set({ status })
          .where(eq(emailTable.orderMailId, mail.id));
    }
    const outcome = await reconcileSettledRun(ctx.db, {
      runId,
      operationId: "settled:1",
      generation,
      sequence: 1,
      receivedEventIds: new Set([generation]),
    });
    const findings = await getDb(ctx.db)
      .select({ kind: runFinding.kind, summary: runFinding.summary })
      .from(runFinding)
      .where(eq(runFinding.runId, runId));
    return {
      outcome,
      findings,
      status: await runStatusOf(runId),
      runId,
      vendor,
      roster,
    };
  }

  async function runStatusOf(runId: RunId) {
    const [stored] = await getDb(ctx.db)
      .select({ status: run.status })
      .from(run)
      .where(eq(run.id, runId));
    return stored?.status;
  }

  it("keeps live holders and dated retries out of Agent work and surfaces failed mail", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const roster = await Promise.all(
      ["held", "transient", "no-outcome"].map((name) => retain(party.id, name)),
    );
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_import",
      trigger: "manual",
      input: {
        kind: "mail_research",
        sources: roster.map((mail) => ({
          orderMailId: mail.id,
          checksum: mail.rawChecksum,
        })),
      },
    });
    await getDb(ctx.db)
      .update(emailTable)
      .set({ runId, status: "researching" })
      .where(eq(emailTable.ledgerPartyId, party.id));
    const gapsFor = async (mail: RetainedMail) => {
      const [source] = await getDb(ctx.db)
        .select({ id: emailTable.id })
        .from(emailTable)
        .where(eq(emailTable.orderMailId, mail.id));
      if (!source) throw new Error("Missing synthetic Email");
      const [result] = await reconcileNow(ctx.db, [
        { kind: "emailState", key: source.id },
      ]);
      return result?.gaps ?? [];
    };
    const [held, transient, failed] = roster;
    await settleMail(ctx.db, {
      mail: held!,
      importRunId: runId,
      status: "unsettled",
      detail: "Synthetic Run holds this Email",
      judgment: {
        kind: "unresolved",
        category: "source_held",
        reason: "Synthetic Run holds this Email",
      },
    });
    await settleMail(ctx.db, {
      mail: transient!,
      importRunId: runId,
      status: "unsettled",
      detail: "Synthetic transient provider failure",
      judgment: {
        kind: "unresolved",
        category: "transient_failure",
        reason: "Synthetic transient provider failure",
      },
    });
    const [owner] = await getDb(ctx.db)
      .select({ shortcode: run.shortcode })
      .from(run)
      .where(eq(run.id, runId));
    expect(await gapsFor(held!)).toEqual([
      expect.objectContaining({
        kind: "evidence",
        input: `Mail import Run ${owner?.shortcode} to end`,
      }),
    ]);
    // Model a failed historical Run whose attempted Email has no outcome receipt.
    const endedAt = new Date(Date.now() - 600_000);
    await getDb(ctx.db)
      .update(run)
      .set({ status: "failed", endedAt })
      .where(eq(run.id, runId));
    expect(await gapsFor(transient!)).toEqual([
      expect.objectContaining({
        kind: "evidence",
        input: expect.stringContaining(endedAt.toISOString()),
      }),
    ]);
    expect(await gapsFor(failed!)).toEqual([
      expect.objectContaining({
        kind: "decision",
        actor: "agent",
        input: expect.stringContaining("ended without an Email outcome"),
      }),
    ]);
  });

  it.each(["completed", "holder wait"] as const)(
    "closes an already settled %s roster at the undispatched generation fence",
    async (disposition) => {
      const { party } = await memberImportWorld(ctx.db, ctx.actor);
      const mail = await retain(party.id, "settled-before-dispatch");
      const runId = await ensureRun(ctx.db, ctx.actor, {
        purpose: "mail_import",
        trigger: "manual",
        input: {
          kind: "mail_research",
          sources: [{ orderMailId: mail.id, checksum: mail.rawChecksum }],
        },
      });
      await getDb(ctx.db)
        .update(run)
        .set({
          status: "running",
          dispatchEventId: generation,
          clientKey: "synthetic-empty-roster",
        })
        .where(eq(run.id, runId));
      await getDb(ctx.db)
        .update(emailTable)
        .set({
          runId,
          status: disposition === "completed" ? "completed" : "researching",
        })
        .where(eq(emailTable.orderMailId, mail.id));
      if (disposition === "holder wait") {
        await settleMail(ctx.db, {
          mail,
          importRunId: runId,
          status: "unsettled",
          detail: "Synthetic import holder",
          judgment: {
            kind: "unresolved",
            category: "source_held",
            reason: "Synthetic import holder",
          },
        });
      }
      const audit = vi.spyOn(extraction, "auditPurchaseImportBatch");
      expect(
        await canDispatchRunCoordinator(ctx.db, { runId, eventId: generation }),
      ).toBe(false);
      expect(await runStatusOf(runId)).toBe("completed");
      const [finished] = await getDb(ctx.db)
        .select({ clientKey: run.clientKey })
        .from(run)
        .where(eq(run.id, runId));
      expect(finished?.clientKey).toBe(
        disposition === "completed" ? "synthetic-empty-roster" : null,
      );
      const [email] = await getDb(ctx.db)
        .select({ status: emailTable.status, runId: emailTable.runId })
        .from(emailTable)
        .where(eq(emailTable.orderMailId, mail.id));
      expect(email).toEqual(
        disposition === "completed"
          ? { status: "completed", runId }
          : { status: "pending", runId: null },
      );
      expect(audit).not.toHaveBeenCalled();
      audit.mockRestore();
    },
  );

  /** A member's own import of an Email its ended Mail import held. */
  async function takeOver(
    settled: Awaited<ReturnType<typeof settledRun>>,
    messageId = "synthetic-left-unresolved",
  ) {
    const mail = settled.roster.find(
      (source) => source.messageId === messageId,
    )!;
    const preparation = await prepareMemberImport(ctx.db, ctx.actor, {
      key: "synthetic-takeover",
      orders: [
        {
          stableOrderId: "synthetic-takeover",
          vendorId: settled.vendor.shortcode,
          source: mailSource(mail),
          extraction: {
            status: "ready",
            candidate: {
              orderId: "SYNTHETIC-TAKEOVER",
              merchant: settled.vendor.name,
              orderedAt: "2026-09-20T12:00:00.000Z",
              currency: "USD",
              printedGrandTotal: 12,
              lines: [
                {
                  title: "Synthetic garden tool",
                  amount: 12,
                  lineKind: "principal",
                },
              ],
              payments: [],
              allShipmentsDelivered: false,
            },
          },
        },
      ],
    });
    const source = async () =>
      (
        await getDb(ctx.db)
          .select({ runId: emailTable.runId, status: emailTable.status })
          .from(emailTable)
          .where(eq(emailTable.orderMailId, mail.id))
      )[0];
    const transfers = () =>
      getDb(ctx.db)
        .select({ runId: runOperation.runId, result: runOperation.result })
        .from(runOperation)
        .where(eq(runOperation.kind, "mail_source_transfer"));
    const openFindings = async () =>
      (
        await getDb(ctx.db)
          .select({ kind: runFinding.kind, status: runFinding.status })
          .from(runFinding)
          .where(eq(runFinding.runId, settled.runId))
      )
        .filter((finding) => finding.status === "open")
        .map((finding) => finding.kind)
        .sort();
    return { mail, preparation, source, transfers, openFindings };
  }

  // The ended Run left the Email unresolved; the member's own import settles
  // it. Only a successful commit moves it, and the old Run completes only once
  // nothing else keeps it in review.
  it.each([
    {
      name: "a genuine finding keeps the old Run in review",
      sibling: "completed",
      dismissGenuine: false,
      status: "needs_review",
      open: ["variant_doubt"],
    },
    {
      name: "a stale derived summary alone completes the old Run",
      sibling: "completed",
      dismissGenuine: true,
      status: "completed",
      open: [],
    },
    {
      name: "a sibling still researching keeps the old Run in review",
      sibling: "researching",
      dismissGenuine: true,
      status: "needs_review",
      open: ["other"],
    },
  ] as const)(
    "moves an Email its ended Run left unresolved to the member's import: $name",
    async ({ sibling, dismissGenuine, status, open }) => {
      const settled = await settledRun(
        {
          "synthetic-left-unresolved": "unsettled",
          "synthetic-sibling": sibling,
        },
        true,
      );
      expect(settled.status).toBe("needs_review");
      if (dismissGenuine) {
        const [genuine] = (
          await getDb(ctx.db)
            .select({ id: runFinding.id, kind: runFinding.kind })
            .from(runFinding)
            .where(eq(runFinding.runId, settled.runId))
        ).filter((finding) => finding.kind === "variant_doubt");
        await resolveRunFinding(
          ctx.db,
          { id: genuine!.id, action: "dismiss" },
          ctx.actor,
        );
      }
      const { mail, preparation, source, transfers, openFindings } =
        await takeOver(settled);
      // Prepare observes and moves nothing.
      expect(await source()).toEqual({
        runId: settled.runId,
        status: "unsettled",
      });
      expect(await transfers()).toEqual([]);

      const committed = await preparation.commit();
      expect(committed.items[0]?.purchaseId).toBeTruthy();
      const [importRun] = await getDb(ctx.db)
        .select({ id: run.id })
        .from(run)
        .where(eq(run.shortcode, preparation.prepared.runId));
      expect(await source()).toEqual({
        runId: importRun!.id,
        status: "completed",
      });
      expect(await transfers()).toEqual([
        {
          runId: settled.runId,
          result: {
            toRunId: importRun!.id,
            sources: [{ orderMailId: mail.id, checksum: mail.rawChecksum }],
          },
        },
      ]);
      expect(await runStatusOf(settled.runId)).toBe(status);
      expect(await openFindings()).toEqual(open);
      expect(await preparation.commit()).toEqual(committed);
      expect(await transfers()).toHaveLength(1);
      if (open[0] !== "variant_doubt") return;
      // The derived summary went with the moved Email, so the genuine
      // finding's later dismissal completes the old Run.
      const [genuine] = await getDb(ctx.db)
        .select({ id: runFinding.id })
        .from(runFinding)
        .where(eq(runFinding.kind, "variant_doubt"));
      await resolveRunFinding(
        ctx.db,
        { id: genuine!.id, action: "dismiss" },
        ctx.actor,
      );
      await settleReviewedMailRun(ctx.db, genuine!.id, ctx.actor.userId);
      expect(await runStatusOf(settled.runId)).toBe("completed");
    },
  );

  // A finished Mail import already settled this unchanged Email: the member's
  // own import links its target and leaves the Email with that Run.
  it("imports an unchanged Email a completed Mail import settled without moving it", async () => {
    const settled = await settledRun({ "synthetic-settled": "completed" });
    expect(settled.status).toBe("completed");
    const { preparation, source, transfers } = await takeOver(
      settled,
      "synthetic-settled",
    );
    expect((await preparation.commit()).items[0]?.purchaseId).toBeTruthy();
    expect(await source()).toEqual({
      runId: settled.runId,
      status: "completed",
    });
    expect(await transfers()).toEqual([]);
    expect(await runStatusOf(settled.runId)).toBe("completed");
  });

  it("rolls the takeover back when the commit fails after releasing the old Run", async () => {
    const settled = await settledRun(
      {
        "synthetic-left-unresolved": "unsettled",
        "synthetic-sibling": "completed",
      },
      true,
    );
    const { preparation, source, transfers } = await takeOver(settled);
    const failure = vi
      .spyOn(settlement, "settleMailRunInReview")
      .mockRejectedValueOnce(new Error("Synthetic failure after release"));
    await expect(preparation.commit()).rejects.toThrow(
      "Synthetic failure after release",
    );
    failure.mockRestore();
    expect(await source()).toEqual({
      runId: settled.runId,
      status: "unsettled",
    });
    expect(await transfers()).toEqual([]);
    expect(
      await getDb(ctx.db).select({ id: purchase.id }).from(purchase),
    ).toEqual([]);
    expect(await runStatusOf(settled.runId)).toBe("needs_review");
  });

  // Commit compares the holder with what prepare stored. A preparation
  // recorded without that observation never takes an Email over.
  it("refuses a takeover its preparation did not observe", async () => {
    const settled = await settledRun(
      {
        "synthetic-left-unresolved": "unsettled",
        "synthetic-sibling": "completed",
      },
      true,
    );
    const { preparation, source, transfers } = await takeOver(settled);
    await getDb(ctx.db)
      .update(runOperation)
      .set({ result: sql`${runOperation.result} - 'sourceOwnerObservations'` })
      .where(eq(runOperation.operationId, "prepare:synthetic-takeover"));
    await expect(preparation.commit()).rejects.toMatchObject({
      code: "CONFLICT",
      reason: "MAIL_EVIDENCE_STALE",
      message: expect.stringContaining("prepare it again"),
    });
    expect(await source()).toEqual({
      runId: settled.runId,
      status: "unsettled",
    });
    expect(await transfers()).toEqual([]);
  });

  // A member decision on the Email outranks the takeover.
  it("leaves a protected Email with its ended Run", async () => {
    const settled = await settledRun(
      {
        "synthetic-left-unresolved": "unsettled",
        "synthetic-sibling": "completed",
      },
      true,
    );
    const [held] = await getDb(ctx.db)
      .select({ id: emailTable.id })
      .from(emailTable)
      .where(eq(emailTable.messageId, "synthetic-left-unresolved"));
    const protect = vi
      .spyOn(intent, "readEmailProtectingIntent")
      .mockResolvedValue({
        status: "captured",
        emailId: held!.id,
        feedbackIds: ["00000000-0000-4000-8000-0000000000f1"],
      });
    await expect(takeOver(settled)).rejects.toMatchObject({
      code: "CONFLICT",
      reason: "MAIL_SOURCE_ADMISSION_REFUSED",
      message: expect.stringContaining("member decision"),
    });
    protect.mockRestore();
  });

  it("completes a Run whose admitted Email is all imported, linked or excluded", async () => {
    const settled = await settledRun({
      "settled-imported": "completed",
      "settled-excluded": "excluded",
    });
    expect(settled).toMatchObject({
      outcome: { reconciled: true, status: "completed" },
      findings: [],
      status: "completed",
    });
  });

  it.each(["completed", "unsettled"] as const)(
    "reviews open commit findings alongside %s Emails, then completes once they are resolved",
    async (status) => {
      const settled = await settledRun(
        { "synthetic-imported": "completed", "synthetic-with-finding": status },
        true,
      );
      expect(settled.status).toBe("needs_review");
      expect(settled.findings).toContainEqual(
        expect.objectContaining({
          kind: "unresolved_targets",
          summary: expect.stringMatching(/variant_doubt/u),
        }),
      );
      // The derived summary only restates the genuine finding: resolving
      // that finding completes the Run and closes the summary.
      const [genuine] = await getDb(ctx.db)
        .select({ id: runFinding.id })
        .from(runFinding)
        .where(eq(runFinding.kind, "variant_doubt"));
      await resolveRunFinding(
        ctx.db,
        { id: genuine!.id, action: "dismiss" },
        ctx.actor,
      );
      await settleReviewedMailRun(ctx.db, genuine!.id, ctx.actor.userId);
      expect(await runStatusOf(settled.runId)).toBe("completed");
      expect(
        await getDb(ctx.db)
          .select({ kind: runFinding.kind, status: runFinding.status })
          .from(runFinding)
          .where(eq(runFinding.kind, "unresolved_targets")),
      ).not.toContainEqual({ kind: "unresolved_targets", status: "open" });
    },
  );

  it("completes a Run whose unresolved Email has a recorded outcome", async () => {
    const settled = await settledRun({
      "settled-imported": "completed",
      "payment-notice": "unsettled",
    });
    expect(settled).toMatchObject({
      outcome: { reconciled: true, status: "completed" },
      findings: [],
      status: "completed",
    });
  });

  it("keeps the unfinished-coordinator finding for Email still being researched", async () => {
    const settled = await settledRun({
      "settled-imported": "completed",
      "still-open": "researching",
    });
    expect(settled.status).toBe("needs_review");
    expect(settled.findings).toEqual([
      {
        kind: "other",
        summary: expect.stringContaining(
          "Coordinator ended without finishing the run",
        ),
      },
    ]);
  });
});
