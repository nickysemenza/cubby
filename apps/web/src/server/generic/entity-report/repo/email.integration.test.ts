import { entityReportOut } from "@cubby/schemas/entity-report";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { testUserId } from "@cubby/schemas/testing";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq } from "drizzle-orm";
import { seedEmailLinkDecision } from "tooling/test/shared-suggestion-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, onTestFinished } from "vite-plus/test";

import { emailScaffold } from "~/domains/email/server/repo/email";
import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import { emailReviewReport } from "~/domains/email/server/repo/report-email";
import { emailOperatorReport } from "~/domains/email/server/repo/report-email-operator";
import { expenseScaffold } from "~/domains/expense/server/repo/lookup";
import { updatePurchaseEventWhere } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { productScaffold } from "~/domains/product/server/repo/crud";
import { settleMail } from "~/domains/purchase-import/server/operations/mail-tool";
import { queueSearchClassification } from "~/domains/purchase-import/server/repo/gmail/reclassify-state";
import { startMailImport } from "~/domains/purchase-import/server/repo/mail-import-run";
import { syntheticRetainedMail } from "~/domains/purchase-import/server/service/gmail/retained-mail.fixtures";
import {
  retainAcceptedSourceFixture,
  startAgentRunFixture,
} from "~/domains/purchase-import/server/service/import-run.fixtures";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import {
  user,
  aiUsage,
  importSourceClaim,
  importSourceOrder,
  orderMailAttachment,
  orderMailEvent,
  email as emailTable,
  orderMail,
  purchase as purchaseTable,
  run,
} from "~/server/db/schema";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import {
  createProductFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { buildEntityReport } from "./index";

describe("Email review report", () => {
  const ctx = withTestDb();
  // Navigation failures: accepted aliases/attachments or lifecycle evidence vanish;
  // dismissed candidates become purchases; thread collisions or other owners leak.
  it("links a funding-paused classifier before it has any prediction", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic classification owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const email = await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-classification-mailbox",
      messageId: "synthetic-pending-classification",
      checksum: "a".repeat(64),
      classification: "uncertain",
      status: "pending",
    });
    const queue = captureBackgroundQueue();
    onTestFinished(() => setCfEnv(undefined));
    const classifier = await queueSearchClassification(
      ctx.db,
      ctx.actor,
      email,
    );
    expect(
      queue.messages.filter(
        (message) =>
          "kind" in message &&
          message.kind === "run_step" &&
          message.runId === classifier.id,
      ),
    ).toHaveLength(1);
    await getDb(ctx.db)
      .update(run)
      .set({
        status: "paused_auth",
        failureCode: "execution_limit",
        dispatchError: "Synthetic funding window exhausted",
      })
      .where(eq(run.id, classifier.id));
    const blocks = await emailReviewReport(
      ctx.db,
      email.shortcode,
      null,
      ctx.actor,
    );
    const pipeline = blocks.find(
      (block) => block.kind === "records" && block.title === "Email pipeline",
    );
    if (pipeline?.kind !== "records") throw new Error("Email pipeline missing");
    expect(
      pipeline.rows.find((row) => row.title === "Decision model"),
    ).toMatchObject({
      entity: "run",
      id: classifier.shortcode,
      state: { kind: "warning", label: "Paused" },
      lines: expect.arrayContaining([
        expect.objectContaining({ text: "Synthetic funding window exhausted" }),
      ]),
    });
  });

  it("navigates accepted families and lifecycle purchases without promoting dismissed or mailbox thread context", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic navigation owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const foreignUserId = testUserId("synthetic-navigation-other-member");
    await getDb(ctx.db)
      .insert(user)
      .values({
        id: foreignUserId,
        name: "Synthetic other navigation member",
        email: "navigation-other@example.test",
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoNothing();
    const foreignParty = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic other navigation owner",
      kind: "member",
      userId: foreignUserId,
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic navigation vendor",
    });
    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      orderId: "SYNTHETIC-NAVIGATION",
      date: "2026-09-01",
    });
    const item = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic navigation item" }),
      ctx.actor,
    );
    const expense = await insertWithShortcode(ctx.db, "expense", {
      purchaseId: purchase.id,
      productId: item.entityId,
      name: item.name,
      cost: 1200n,
      date: "2026-09-01",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      future: false,
    });
    const firstRunId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "ai_suggest",
    });
    const retain = async (
      messageId: string,
      options: {
        mailboxId?: string;
        threadId?: string;
        foreign?: boolean;
      } = {},
    ) => {
      const ownerId = options.foreign ? foreignParty.id : party.id;
      const [original] = await getDb(ctx.db)
        .insert(orderMail)
        .values({
          ledgerPartyId: ownerId,
          rawChecksum: await sha256Hex(`synthetic-navigation:${messageId}`),
        })
        .returning();
      if (!original) throw new Error("Synthetic original missing");
      const email = await insertWithShortcode(ctx.db, "email", {
        ledgerPartyId: ownerId,
        orderMailId: original.id,
        checksum: original.rawChecksum,
        mailboxId: options.mailboxId ?? "synthetic-navigation",
        messageId,
        threadId: options.threadId ?? "synthetic-thread",
        subject: `Synthetic ${messageId}`,
        classification: "related",
        status: "completed",
      });
      return { original, email };
    };
    const selected = await retain("accepted");
    const attachment = await retain("attachment", {
      threadId: "attachment-thread",
    });
    const lifecycle = await retain("lifecycle", {
      threadId: "lifecycle-thread",
    });
    const dismissed = await retain("dismissed");
    const context = await retain("context");
    const collision = await retain("other-mailbox", {
      mailboxId: "other-mailbox",
    });
    const foreign = await retain("other-owner", { foreign: true });
    for (const source of [selected, attachment]) {
      const kind = source === attachment ? "mail_attachment" : "mail_message";
      let externalKey = `gmail:${source.email.mailboxId}:${source.email.messageId}`;
      if (source === attachment) {
        await getDb(ctx.db).insert(orderMailAttachment).values({
          orderMailId: source.original.id,
          providerAttachmentId: "synthetic-receipt",
          filename: "receipt.png",
          mimeType: "image/png",
          checksum: "synthetic-attachment",
        });
        externalKey += ":attachment:synthetic-receipt";
      }
      const [root] = await getDb(ctx.db)
        .insert(importSourceClaim)
        .values({
          ledgerPartyId: party.id,
          kind,
          externalKey,
          checksum: source.original.rawChecksum,
          firstRunId,
          lastRunId: firstRunId,
        })
        .returning();
      if (!root) throw new Error("Synthetic claim missing");
      const [alias] = await getDb(ctx.db)
        .insert(importSourceClaim)
        .values({
          ledgerPartyId: party.id,
          kind,
          externalKey: `${externalKey}:historical-alias`,
          canonicalClaimId: root.id,
          checksum: source.original.rawChecksum,
          firstRunId,
          lastRunId: firstRunId,
        })
        .returning();
      if (!alias) throw new Error("Synthetic alias missing");
      const [accepted] = await getDb(ctx.db)
        .insert(importSourceOrder)
        .values({
          sourceClaimId: alias.id,
          orderKey: "synthetic-navigation",
          purchaseId: purchase.id,
          checksum: source.original.rawChecksum,
          outputFingerprint: "synthetic-navigation-output",
        })
        .returning();
      if (!accepted) throw new Error("Synthetic accepted source missing");
      await retainAcceptedSourceFixture(
        ctx.db,
        accepted.id,
        source.original.id,
      );
    }
    for (const source of [lifecycle, dismissed, foreign]) {
      const [event] = await getDb(ctx.db)
        .insert(orderMailEvent)
        .values({
          orderMailId: source.original.id,
          event: "shipment",
          sourceKey: `synthetic-navigation:${source.email.messageId}`,
        })
        .returning();
      if (!event) throw new Error("Synthetic event missing");
      await seedEmailLinkDecision(ctx.db, {
        eventId: event.id,
        purchaseId: purchase.id,
        decision: source === dismissed ? "dismissed" : "linked",
        evidenceChecksum: source.original.rawChecksum,
        decidedByUserId: ctx.actor.userId,
      });
    }
    for (const { email } of [
      selected,
      attachment,
      lifecycle,
      dismissed,
      context,
      collision,
      foreign,
    ])
      await reconcileEmail(ctx.db, email.id);
    const report = async (id: string) =>
      (
        await buildEntityReport(
          ctx.db,
          { slot: "email.review", scope: { kind: "record", id: id } },
          async () => null,
          ctx.actor,
        )
      ).blocks;
    const rows = (blocks: Awaited<ReturnType<typeof report>>, title: string) =>
      blocks.flatMap((block) =>
        block.kind === "records" && block.title === title ? block.rows : [],
      );
    const blocks = await report(selected.email.shortcode);
    expect(rows(blocks, "Purchase links")).toContainEqual(
      expect.objectContaining({ entity: "purchase", id: purchase.shortcode }),
    );
    // The Purchases' lines and other mail are derived relations (#2264):
    // `email.expenses`, `email.products`, `email.samePurchaseEmails`.
    const page = { sorts: [], pagination: { pageIndex: 0, pageSize: 50 } };
    const relations = async (code: string) => {
      const emailId = parseShortcodeFor("email", code);
      const [expenses, products, emails] = await Promise.all([
        expenseScaffold.read(ctx.db, {
          filters: { emailId: [emailId] },
          ...page,
        }),
        productScaffold.read(ctx.db, {
          filters: { emailId: [emailId] },
          ...page,
        }),
        emailScaffold.read(ctx.db, {
          filters: { samePurchaseEmailId: emailId },
          ...page,
        }),
      ]);
      return {
        expenses: expenses.data.map((row) => row.id),
        products: products.data.map((row) => row.id),
        emails: emails.data.map((row) => row.id),
      };
    };
    const selectedRelations = await relations(selected.email.shortcode);
    expect(selectedRelations.expenses).toEqual([expense.shortcode]);
    expect(selectedRelations.products).toEqual([item.id]);
    expect(selectedRelations.emails).toEqual(
      expect.arrayContaining([
        attachment.email.shortcode,
        lifecycle.email.shortcode,
      ]),
    );
    // The same membership and link state as the Purchase's own Emails
    // section, without the Email itself.
    const purchaseEmails = await emailScaffold.read(ctx.db, {
      filters: {
        purchaseId: parseShortcodeFor("purchase", purchase.shortcode),
      },
      ...page,
    });
    expect([...selectedRelations.emails].sort()).toEqual(
      purchaseEmails.data
        .map((row) => row.id)
        .filter((id) => id !== selected.email.shortcode)
        .sort(),
    );
    // A Product's and an Expense's Emails are their Purchases' Emails.
    const productEmails = await emailScaffold.read(ctx.db, {
      filters: { productId: parseShortcodeFor("product", item.id) },
      ...page,
    });
    const expenseEmails = await emailScaffold.read(ctx.db, {
      filters: { expenseId: parseShortcodeFor("expense", expense.shortcode) },
      ...page,
    });
    for (const scoped of [productEmails, expenseEmails])
      expect(scoped.data.map((row) => row.id)).toEqual(
        expect.arrayContaining([
          selected.email.shortcode,
          attachment.email.shortcode,
          lifecycle.email.shortcode,
        ]),
      );
    expect(rows(blocks, "Gmail thread context").map((row) => row.id)).toEqual(
      expect.arrayContaining([
        dismissed.email.shortcode,
        context.email.shortcode,
      ]),
    );
    // Received time is an instant each client formats, never preformatted trailing text.
    for (const row of rows(blocks, "Gmail thread context"))
      expect(row.trailing).toBeNull();
    const allRows = blocks.flatMap((block) =>
      block.kind === "records" ? block.rows : [],
    );
    expect(
      allRows.some(
        (row) =>
          row.id === collision.email.shortcode ||
          row.id === foreign.email.shortcode,
      ),
    ).toBe(false);
    expect(
      rows(await report(attachment.email.shortcode), "Purchase links").map(
        (row) => row.id,
      ),
    ).toContain(purchase.shortcode);
    expect(
      rows(await report(lifecycle.email.shortcode), "Purchase links").map(
        (row) => row.id,
      ),
    ).toContain(purchase.shortcode);
    const dismissedBlocks = await report(dismissed.email.shortcode);
    // A dismissal is a reviewed pair, never a link to the Purchase's money.
    const dismissedRelations = await relations(dismissed.email.shortcode);
    expect(dismissedRelations.expenses).toEqual([]);
    expect(dismissedRelations.products).toEqual([]);
    expect(rows(dismissedBlocks, "Purchase links")).toEqual([
      expect.objectContaining({
        entity: "purchase",
        id: purchase.shortcode,
        state: { kind: "skipped", label: "Dismissed" },
        badges: [],
      }),
    ]);
    // Another member's Email reads as metadata: no pipeline, no review.
    const foreignBlocks = await report(foreign.email.shortcode);
    expect(rows(foreignBlocks, "Email pipeline")).toEqual([]);
    expect(rows(foreignBlocks, "Import status")).toEqual([
      expect.objectContaining({ title: "Import outcome" }),
    ]);
    expect(
      foreignBlocks.flatMap((block) =>
        block.kind === "records"
          ? block.rows.flatMap((row) => row.commands ?? [])
          : [],
      ),
    ).toEqual([]);
    await updatePurchaseEventWhere(
      ctx.db,
      "purchase",
      { deletedAt: new Date() },
      eq(purchaseTable.id, purchase.id),
    );
    const historical = await report(selected.email.shortcode);
    expect(rows(historical, "Purchase links")).toContainEqual(
      expect.objectContaining({
        entity: null,
        id: null,
        state: { kind: "warning", label: "Purchase deleted" },
      }),
    );
    expect(
      rows(historical, "Email pipeline").find(
        (row) => row.title === "Linked Purchase",
      ),
    ).toMatchObject({
      entity: null,
      id: null,
      lines: expect.arrayContaining([
        expect.objectContaining({
          text: expect.stringContaining("Deleted Purchase"),
        }),
      ]),
    });
  });
  it("offers checksum-fenced import only for retained related content and distinguishes an unknown cost", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic review owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const [original] = await getDb(ctx.db)
      .insert(orderMail)
      .values({
        ledgerPartyId: party.id,
        rawChecksum: "a".repeat(64),
        hasRetainedText: true,
        hasRetainedBody: true,
      })
      .returning();
    const email = await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-review",
      messageId: "selected",
      checksum: "a".repeat(64),
      orderMailId: original!.id,
      classification: "related",
      status: "pending",
      executionPolicy: "classification_only",
    });
    const blocks = await emailReviewReport(
      ctx.db,
      email.shortcode,
      null,
      ctx.actor,
    );
    // Every command, including input templates, must survive the wire schema.
    expect(() => entityReportOut.parse({ blocks })).not.toThrow();
    const commandsOf = (report: typeof blocks) =>
      report.flatMap((block) =>
        block.kind === "records"
          ? [
              ...(block.commands ?? []),
              ...block.rows.flatMap((row) => row.commands ?? []),
            ]
          : [],
      );
    expect(commandsOf(blocks).map((command) => command.request)).toContainEqual(
      {
        kind: "operation",
        operation: "purchaseImport.emailImport",
        body: {
          items: [{ id: email.shortcode, expectedChecksum: "a".repeat(64) }],
        },
      },
    );
    // An absent estimate never reads as free.
    expect(
      blocks
        .flatMap((block) => (block.kind === "records" ? block.rows : []))
        .find((row) => row.title === "Import Run")
        ?.lines?.map((entry) => entry.text)
        .join("\n"),
    ).toContain("Cost unknown");
    await getDb(ctx.db)
      .update(orderMail)
      .set({
        contentObjectKey: null,
        hasRetainedText: false,
        hasRetainedBody: false,
      })
      .where((await import("drizzle-orm")).eq(orderMail.id, original!.id));
    const unavailable = await emailReviewReport(
      ctx.db,
      email.shortcode,
      null,
      ctx.actor,
    );
    const unavailableCommands = commandsOf(unavailable);
    expect(
      unavailableCommands.some(
        (command) =>
          command.request.kind === "operation" &&
          command.request.operation === "purchaseImport.emailImport",
      ),
    ).toBe(false);
    // Reclassify refetches the original, so it stays offered without content.
    expect(
      unavailableCommands.some(
        (command) =>
          command.request.kind === "operation" &&
          command.request.operation === "purchaseImport.emailReclassify",
      ),
    ).toBe(true);
  });
  // Failures: another member cannot start an import the server allows; an import
  // the launcher would refuse is offered; the owner's content or review leaks.
  it("offers another member only the import of an eligible Email, never its content or review", async () => {
    const ownerUserId = testUserId("synthetic-report-owner");
    await getDb(ctx.db).insert(user).values({
      id: ownerUserId,
      name: "Synthetic report owner",
      email: "report-owner@example.test",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const owner = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic report owner",
      kind: "member",
      userId: ownerUserId,
    });
    const checksum = "b".repeat(64);
    const original = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: owner.id,
      mailboxId: "synthetic-household",
      messageId: "household",
      rawChecksum: checksum,
      sender: "platform@example.test",
      subject: "Shipment update",
      receivedAt: new Date(),
      content: {
        bodyText: "PRIVATE-BODY",
        bodyHtml: null,
        snippet: "PRIVATE-SNIPPET",
      },
    });
    const [email] = await getDb(ctx.db)
      .update(emailTable)
      .set({
        classification: "related",
        classificationReason: "PRIVATE-REASON",
        status: "pending",
      })
      .where(eq(emailTable.orderMailId, original.id))
      .returning();
    if (!email) throw new Error("Synthetic Email missing");
    const reports = async (actor = ctx.actor) => {
      const views = [
        await emailReviewReport(ctx.db, email.shortcode, null, actor),
        (
          await emailOperatorReport(
            ctx.db,
            email.shortcode,
            async () => null,
            actor,
          )
        ).blocks,
      ];
      return views.map((blocks) => {
        expect(() => entityReportOut.parse({ blocks })).not.toThrow();
        const text = JSON.stringify(blocks);
        expect(text).not.toContain("PRIVATE-");
        return {
          text,
          commands: blocks.flatMap((block) =>
            block.kind === "records"
              ? [
                  ...(block.commands ?? []),
                  ...block.rows.flatMap((row) => row.commands ?? []),
                ]
              : [],
          ),
        };
      });
    };
    const labels = async (actor = ctx.actor) =>
      (await reports(actor)).map(({ commands }) =>
        commands.map((command) => command.label),
      );
    const update = (values: Partial<typeof emailTable.$inferInsert>) =>
      getDb(ctx.db)
        .update(emailTable)
        .set(values)
        .where(eq(emailTable.id, email.id));

    // A login without a member party is not a household member.
    expect(await labels()).toEqual([[], []]);
    expect((await reports())[0]!.text).toContain("Relevance review and import");

    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic report viewer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const offered = await reports();
    for (const { commands } of offered)
      expect(commands).toEqual([
        expect.objectContaining({
          label: "Import this Email",
          request: {
            kind: "operation",
            operation: "purchaseImport.emailImport",
            body: {
              items: [{ id: email.shortcode, expectedChecksum: checksum }],
            },
          },
        }),
      ]);
    expect(offered[0]!.text).toContain(
      "Its content and Relevance review belong to Synthetic report owner",
    );
    expect(await labels({ ...ctx.actor, agentId: "pi:synthetic" })).toEqual([
      [],
      [],
    ]);

    for (const blocked of [
      { classification: "uncertain" as const },
      { status: "excluded" as const },
    ]) {
      await update(blocked);
      expect(await labels()).toEqual([[], []]);
      await update({ classification: "related", status: "pending" });
    }
    const retained = (values: Partial<typeof orderMail.$inferInsert>) =>
      getDb(ctx.db)
        .update(orderMail)
        .set(values)
        .where(eq(orderMail.id, original.id));
    await retained({ rawChecksum: "c".repeat(64) });
    expect(await labels()).toEqual([[], []]);
    await retained({ rawChecksum: checksum });

    const holder = await insertWithShortcode(ctx.db, "run", {
      purpose: "mail_import",
      coordinatorModel: coordinatorModelFor("mail_import"),
      ledgerPartyId: owner.id,
      actorLedgerPartyShortcode: owner.shortcode,
      actorUserId: ownerUserId,
      actorName: "Synthetic report owner",
      actorEmail: "report-owner@example.test",
      status: "running",
      trigger: "manual",
    });
    await update({ runId: holder.id, status: "researching" });
    expect(await labels()).toEqual([[], []]);
    await getDb(ctx.db)
      .update(run)
      .set({ status: "failed", endedAt: new Date() })
      .where(eq(run.id, holder.id));
    await update({ status: "unsettled" });
    expect(await labels()).toEqual([["Reprocess email"], ["Reprocess email"]]);

    // What the report offers is what the launcher starts. An ended holder that
    // recorded nothing keeps a pending Email, whoever started it.
    const start = () =>
      startMailImport(ctx.db, {
        ledgerPartyId: owner.id,
        userId: ownerUserId,
        messageIds: [original.id],
        expectedChecksums: [{ orderMailId: original.id, checksum }],
      });
    await update({ status: "pending" });
    const setHolder = (values: Partial<typeof run.$inferInsert>) =>
      getDb(ctx.db).update(run).set(values).where(eq(run.id, holder.id));
    await setHolder({ trigger: "discovery", cause: "source_discovered" });
    expect(await labels()).toEqual([[], []]);
    await expect(start()).rejects.toMatchObject({
      reason: "MAIL_SOURCE_HELD_BY_RUN",
    });
    await setHolder({ trigger: "foreground", cause: "member_request" });
    expect(await labels()).toEqual([[], []]);
    expect(await start()).toMatchObject([{ runId: holder.id }]);

    // Its unresolved outcome leaves the Email for a member to import again.
    await update({ status: "researching" });
    await setHolder({ status: "running", endedAt: null });
    await settleMail(ctx.db, {
      mail: original,
      importRunId: holder.id,
      status: "unsettled",
      detail: "Synthetic gap.",
      judgment: {
        kind: "unresolved",
        reason: "Synthetic gap.",
        category: "identity_ambiguity",
      },
    });
    await setHolder({ status: "completed", endedAt: new Date() });
    await update({ status: "pending" });
    expect(await labels()).toEqual([["Reprocess email"], ["Reprocess email"]]);
    // So does a completed import that booked nothing.
    await update({ status: "completed" });
    expect(await labels()).toEqual([["Reprocess email"], ["Reprocess email"]]);
    const [fresh] = await start();
    expect(fresh?.runId).not.toBe(holder.id);
    expect(await labels()).toEqual([[], []]);
    await getDb(ctx.db)
      .update(run)
      .set({ status: "failed", endedAt: new Date() })
      .where(eq(run.id, fresh!.runId));
    await update({ status: "unsettled" });
    expect(await labels()).toEqual([["Reprocess email"], ["Reprocess email"]]);

    // An Email no Run holds starts once; the same bytes then replay that Run.
    await update({ runId: null, status: "pending" });
    expect(await labels()).toEqual([
      ["Import this Email"],
      ["Import this Email"],
    ]);
    const [once] = await start();
    await getDb(ctx.db)
      .update(run)
      .set({ status: "failed", endedAt: new Date() })
      .where(eq(run.id, once!.runId));
    await update({ runId: null, status: "pending" });
    expect(await labels()).toEqual([[], []]);
    expect(await start()).toMatchObject([{ runId: once!.runId }]);

    await retained({ hasRetainedText: false, hasRetainedBody: false });
    expect(await labels()).toEqual([[], []]);
  });

  // Failure: a recent estimate window must not hide older actual costs or admit a foreign/checksum-mismatched Run.
  it("shows older actual frozen-source Run usage beyond fifty newer imports, including failed calls and unknown billing", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic usage owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const originalId = crypto.randomUUID();
    const [original] = await getDb(ctx.db)
      .insert(orderMail)
      .values({
        id: originalId,
        ledgerPartyId: party.id,
        rawChecksum: "c".repeat(64),
      })
      .returning();
    if (!original) throw new Error("Synthetic original missing");
    const email = await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-cost",
      messageId: "selected",
      checksum: "c".repeat(64),
      orderMailId: original.id,
      classification: "related",
      status: "completed",
    });
    const selectedRun = await startAgentRunFixture(ctx.db, {
      ledgerPartyId: party.id,
    });
    await getDb(ctx.db)
      .update(run)
      .set({
        status: "completed",
        endedAt: new Date("2026-01-01T12:00:00Z"),
        input: {
          kind: "mail_research",
          sources: [{ orderMailId: original.id, checksum: email.checksum }],
        },
      })
      .where(eq(run.id, selectedRun.id));
    await getDb(ctx.db)
      .update(emailTable)
      .set({ runId: selectedRun.id })
      .where(eq(emailTable.id, email.id));
    await getDb(ctx.db)
      .insert(aiUsage)
      .values([
        {
          runId: selectedRun.id,
          feature: "mail-import",
          provider: "synthetic",
          model: "synthetic-model",
          operation: "import",
          durationMs: 1,
          transport: "chatgpt",
          standardCost: 0.00123,
          chargedCost: 0,
        },
        {
          runId: selectedRun.id,
          feature: "mail-import",
          provider: "synthetic",
          model: "synthetic-model",
          operation: "import",
          durationMs: 1,
          transport: "gateway",
          chargedCost: 0.25,
          status: "failed",
        },
        {
          runId: selectedRun.id,
          feature: "mail-import",
          provider: "synthetic",
          model: "synthetic-model",
          operation: "import",
          durationMs: 1,
          transport: "unknown",
          chargedCost: null,
        },
      ]);
    for (let index = 0; index < 50; index += 1) {
      const unrelated = await startAgentRunFixture(ctx.db, {
        ledgerPartyId: party.id,
      });
      await getDb(ctx.db)
        .update(run)
        .set({
          status: "completed",
          endedAt: new Date("2026-10-10T12:00:00Z"),
          input: {
            kind: "mail_research",
            sources: [
              { orderMailId: crypto.randomUUID(), checksum: "d".repeat(64) },
            ],
          },
        })
        .where(eq(run.id, unrelated.id));
    }
    const otherUserId = testUserId("synthetic-other-cost-member");
    await getDb(ctx.db).insert(user).values({
      id: otherUserId,
      name: "Synthetic other cost member",
      email: "other-cost@example.test",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const otherParty = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic other cost owner",
      kind: "member",
      userId: otherUserId,
    });
    for (const mismatch of ["owner", "checksum"] as const) {
      const unrelated = await startAgentRunFixture(ctx.db, {
        ledgerPartyId: mismatch === "owner" ? otherParty.id : party.id,
      });
      await getDb(ctx.db)
        .update(run)
        .set({
          status: "completed",
          endedAt: new Date("2026-10-11T12:00:00Z"),
          input: {
            kind: "mail_research",
            sources: [
              {
                orderMailId: original.id,
                checksum:
                  mismatch === "checksum" ? "d".repeat(64) : email.checksum,
              },
            ],
          },
        })
        .where(eq(run.id, unrelated.id));
      await getDb(ctx.db).insert(aiUsage).values({
        runId: unrelated.id,
        feature: "mail-import",
        provider: "synthetic",
        model: "synthetic-unrelated",
        operation: "import",
        durationMs: 1,
        transport: "gateway",
        chargedCost: 99,
      });
    }
    const blocks = await emailReviewReport(
      ctx.db,
      email.shortcode,
      null,
      ctx.actor,
    );
    const pipeline = blocks.find(
      (block) => block.kind === "records" && block.title === "Email pipeline",
    );
    if (pipeline?.kind !== "records") throw new Error("Email pipeline missing");
    const importRow = pipeline.rows.find((row) => row.title === "Import Run");
    expect(importRow).toMatchObject({
      entity: "run",
      id: selectedRun.publicId,
    });
    const usage = importRow?.lines?.map((entry) => entry.text) ?? [];
    expect(usage).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          / · chatgpt · .* · Charged \$0\.0000 · Standard \$0\.00123 · Savings \$0\.00123 \(1\/1 calls compared\)$/u,
        ),
        expect.stringMatching(
          / · gateway · .*1 failed · Charged \$0\.2500 · Standard 1 unpriced · Savings unavailable/u,
        ),
        expect.stringMatching(
          / · unknown · .* · Charged 1 unpriced · Standard 1 unpriced · Savings unavailable/u,
        ),
      ]),
    );
    expect(usage.join("\n")).not.toContain("synthetic-unrelated");
    expect(usage.join("\n")).toMatch(/Est\. \$99 per Email/u);
  });

  it("names the email owner instead of addressing a foreign viewer when a member hold is open", async () => {
    const ownerUserId = testUserId("synthetic-foreign-hold-owner");
    await getDb(ctx.db)
      .insert(user)
      .values({
        id: ownerUserId,
        name: "Synthetic Hold Owner",
        email: "foreign-hold-owner@example.test",
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoNothing();
    const ownerParty = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Hold Owner",
      kind: "member",
      userId: ownerUserId,
    });
    const email = await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: ownerParty.id,
      mailboxId: "synthetic-foreign-hold-mailbox",
      messageId: "synthetic-foreign-hold-msg",
      checksum: "e".repeat(64),
      classification: "related",
      status: "completed",
    });
    await getDb(ctx.db)
      .update(emailTable)
      .set({
        latestOutcome: "needs_member",
        latestOutcomeDetail: {
          outcome: "needs_member",
          category: "member_decision",
          executor: "human",
          reason: "Synthetic settlement conflict",
          waitingOn: null,
          runId: null,
        },
        projectionComputedAt: new Date("2026-10-15T12:00:00Z"),
      })
      .where(eq(emailTable.id, email.id));

    const foreignBlocks = await emailReviewReport(
      ctx.db,
      email.shortcode,
      null,
      ctx.actor,
    );
    const foreignImport = foreignBlocks.find(
      (block) => block.kind === "records" && block.title === "Import status",
    );
    if (foreignImport?.kind !== "records")
      throw new Error("Foreign import block missing");
    const foreignOutcome = foreignImport.rows.find(
      (row) => row.title === "Import outcome",
    );
    const foreignText =
      foreignOutcome?.lines?.map((entry) => entry.text).join("\n") ?? "";
    expect(foreignText).toContain("Needs Synthetic Hold Owner");
    expect(foreignText).toContain("Synthetic Hold Owner's call");
    expect(foreignText).toContain("settled by Synthetic Hold Owner");
    expect(foreignText).not.toContain("Needs you");
    expect(foreignText).not.toContain("Your call");

    const ownerBlocks = await emailReviewReport(ctx.db, email.shortcode, null, {
      ...ctx.actor,
      userId: ownerUserId,
    });
    const ownerPipeline = ownerBlocks.find(
      (block) => block.kind === "records" && block.title === "Email pipeline",
    );
    if (ownerPipeline?.kind !== "records")
      throw new Error("Owner pipeline block missing");
    const ownerOutcome = ownerPipeline.rows.find(
      (row) => row.title === "Import outcome",
    );
    const ownerText =
      ownerOutcome?.lines?.map((entry) => entry.text).join("\n") ?? "";
    expect(ownerText).toContain("Needs you");
    expect(ownerText).toContain("Your call");
    expect(ownerText).toContain("settled by a member");
  });
});
