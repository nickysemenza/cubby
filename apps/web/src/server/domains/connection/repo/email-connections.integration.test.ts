import { systemActor } from "@cubby/schemas/context";
import type { ConnectionCandidate } from "@cubby/schemas/entity-connections";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { importExtractionOutcome } from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/shared";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it, vi } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { kernelPass, scopeState } from "~/server/db/kernel-schema";
import { evidenceBinding, recordKey } from "~/server/db/schema";
import { purchase as purchaseTable, vendorAccount } from "~/server/db/schema";
import { email, orderMail, orderMailEvent } from "~/server/db/schema";
import { emailPurchaseDiscoveryPass } from "~/server/domains/connection/service/email-purchase-discovery";
import { publishEmailLinkDecision } from "~/server/domains/email/repo/email-link-write";
import { emailPurchaseChoiceBasis } from "~/server/domains/email/repo/email-purchase-links";
import { updatePurchaseEventWhere } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { withEmailEvidenceWrite } from "~/server/domains/purchase-import/repo/email-evidence-write-scope";
import { decideEmailPurchase } from "~/server/domains/purchase-import/repo/email-purchase-decision";
import { orderEvidence } from "~/server/domains/purchase-import/repo/order-evidence";
import { syntheticRetainedMail } from "~/server/domains/purchase-import/service/gmail/retained-mail.fixtures";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { kernelCtx } from "~/server/domains/run/service/suggestion-sweep.fixtures";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { reviewSuggestion } from "~/server/generic/suggestions/repo/review";
import {
  append,
  createKernel,
  defineModule,
  enterHouseholdGate,
  evidenceRow,
  type Claim,
} from "~/server/kernel/api";
import { runOnePass } from "~/server/kernel/pass";
import { readPasses } from "~/server/kernel/pass.fixtures";
import { activeEmailPurchaseDecision } from "~/server/testing/email-link.fixtures";

import * as emailConnections from "./email-connections";
import { retrieveEmailConnectionCandidates as readConnectionCandidates } from "./email-connections";
// Failure modes: discovery grants operational link authority; inverse discovery
// misses retained events; subject similarity invents identity; a changed checksum
// or superseded event applies; foreign members/agents bypass purchase_import.mail_resolve;
// a failed outer transaction leaks a link and a retry applies twice.
import {
  prepareCurrentEmailPurchaseLinkClosures,
  publishCurrentEmailLinkClosures,
} from "./email-link-closure";
import { readEmailPurchaseDiscoveryPage } from "./email-purchase-cursor";
import {
  prepareEntityConnectionEvidence,
  publishPreparedEntityConnections,
  readEntityConnections as readPublishedConnections,
} from "./entity-connections";

// Fixture events are inserted directly; drain their owner before reading the
// snapshot, as the background consumer does after a real source publication.
async function settleEmailFixtures(db: Database) {
  const { reconcileNow } = await import("~/server/kernel/api");
  const rows = await getDb(db).select({ id: email.id }).from(email);
  await reconcileNow(
    db,
    rows.map((row) => ({ kind: "emailState", key: row.id })),
  );
}
async function retrieveConnectionCandidates(
  db: Database,
  source: Parameters<typeof readConnectionCandidates>[1],
) {
  await settleEmailFixtures(db);
  return readConnectionCandidates(db, source);
}
async function readEntityConnections(
  db: Database,
  source: Parameters<typeof readPublishedConnections>[1],
) {
  await settleEmailFixtures(db);
  return readPublishedConnections(db, source);
}

/** Capture and publish one candidate, as the production discovery path does. */
const publishEntityConnection = async (
  db: Database,
  candidate: ConnectionCandidate,
) =>
  (
    await publishPreparedEntityConnections(
      db,
      await prepareEntityConnectionEvidence(db, [candidate]),
    )
  )[0]!;

describe("fresh retained Email connection recommendations", () => {
  const ctx = withTestDb();
  async function discoverySubjects() {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic connection member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic connection merchant",
    });
    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      orderId: "SYNTHETIC-CONNECTION",
      date: "2026-10-01",
      statedTotal: moneyToMinor(24),
    });
    return { party, vendor, purchase };
  }

  async function fixture() {
    const { party, vendor, purchase } = await discoverySubjects();
    const original = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-connection-mailbox",
      messageId: "synthetic-connection-message",
      vendorId: vendor.id,
      sender: "orders@example.test",
      subject: "Synthetic connection receipt",
      receivedAt: new Date("2026-10-01T12:00:00Z"),
      rawChecksum: "a".repeat(64),
      content: { bodyText: "Synthetic receipt", bodyHtml: null, snippet: null },
    });
    const [event] = await getDb(ctx.db)
      .insert(orderMailEvent)
      .values({
        orderMailId: original.id,
        event: "placed",
        orderId: null,
        amount: 24,
        sourceKey: "synthetic-connection-event",
      })
      .returning();
    const [message] = await getDb(ctx.db)
      .select()
      .from(email)
      .where(eq(email.orderMailId, original.id));
    if (!event || !message) throw new Error("Synthetic retained Email missing");
    const source = {
      entityKind: "email" as const,
      entityId: message.shortcode,
    };
    const target = {
      entityKind: "purchase" as const,
      entityId: purchase.shortcode,
    };
    return { original, event, message, source, target, purchase, vendor };
  }

  it("retrieves both endpoints, publishes pending only, and keeps UUID dependencies private", async () => {
    const f = await fixture();
    expect(await readEmailPurchaseDiscoveryPage(ctx.db, null)).toMatchObject({
      emails: [{ id: f.message.id }],
      after: null,
    });
    const candidates = await retrieveConnectionCandidates(ctx.db, f.source);
    expect(candidates).toHaveLength(1);
    expect(await retrieveConnectionCandidates(ctx.db, f.target)).toEqual(
      candidates,
    );
    const kernel = createKernel([
      defineModule({ name: "discovery", passes: [emailPurchaseDiscoveryPass] }),
    ]);
    const slowEmail = vi
      .spyOn(emailConnections, "retrieveEmailConnectionCandidates")
      .mockImplementationOnce(async (tx) => {
        await getDb(tx).execute(sql`
          DO $$ BEGIN RAISE SQLSTATE '57014' USING MESSAGE = 'Synthetic Email statement timeout'; END $$
        `);
        return [];
      });
    const cursor = { after: "00000000-0000-0000-0000-000000000000" };
    try {
      await kernel.startPass(ctx.db, emailPurchaseDiscoveryPass, { cursor });
      expect(await runOnePass(ctx.db, kernel.registry)).toBe(true);
      expect(
        (
          await readPasses(ctx.db, { name: emailPurchaseDiscoveryPass.name })
        )[0],
      ).toMatchObject({
        attempts: 0,
        cursor,
        transientFailures: 1,
        lastError: null,
      });
      expect(slowEmail).toHaveBeenCalledOnce();
      expect(await runOnePass(ctx.db, kernel.registry)).toBe(false);
    } finally {
      slowEmail.mockRestore();
    }
    await getDb(ctx.db)
      .update(kernelPass)
      .set({ availableAt: new Date(0) })
      .where(eq(kernelPass.name, emailPurchaseDiscoveryPass.name));
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(true);
    const [proposal] = await readEntityConnections(ctx.db, f.source);
    if (!proposal) throw new Error("Synthetic Email proposal missing");
    expect(proposal).toMatchObject({
      relation: "email-purchase",
      source: f.source,
      target: f.target,
      integration: { kind: "connection-review" },
    });
    expect(JSON.stringify(proposal)).not.toContain(f.original.id);
    expect(JSON.stringify(proposal)).not.toContain(f.event.id);
    expect(
      await getDb(ctx.db).select().from(activeEmailPurchaseDecision),
    ).toEqual([]);
    expect(await getDb(ctx.db).select().from(orderMailEvent)).toHaveLength(1);
    expect(await getDb(ctx.db).select().from(orderMail)).toHaveLength(1);
    expect(
      (await readEntityConnections(ctx.db, f.target)).map(
        (p) => p.review.suggestionId,
      ),
    ).toContain(proposal.review.suggestionId);
  });

  it("closes an old proposal only for the current automatic link and keeps new Email evidence", async () => {
    const f = await fixture();
    const [candidate] = await retrieveConnectionCandidates(ctx.db, f.source);
    if (!candidate) throw new Error("Missing synthetic candidate");
    await publishEntityConnection(ctx.db, candidate);
    expect(await readEntityConnections(ctx.db, f.source)).toHaveLength(1);

    await publishEmailLinkDecision(
      ctx.db,
      {
        eventId: f.event.id,
        purchaseId: parseEntityId("purchase", f.purchase.id),
        decision: "linked",
        evidenceChecksum: f.message.checksum,
        decidedByUserId: systemActor().userId,
        proposedBy: "heuristic",
      },
      "automatic",
    );
    expect(await readEmailPurchaseDiscoveryPage(ctx.db, null)).toMatchObject({
      emails: [{ id: f.message.id }],
    });
    const closures = await prepareCurrentEmailPurchaseLinkClosures(
      ctx.db,
      f.source,
    );
    expect(closures).toHaveLength(1);
    await publishCurrentEmailLinkClosures(ctx.db, closures);
    expect(await readEntityConnections(ctx.db, f.source)).toEqual([]);

    const sourceId = await resolveOrThrow(ctx.db, "email", f.source.entityId);
    const targetId = await resolveOrThrow(
      ctx.db,
      "purchase",
      f.target.entityId,
    );
    const [state] = await getDb(ctx.db)
      .select({ gaps: scopeState.gaps })
      .from(scopeState)
      .where(eq(scopeState.scopeKey, `email-purchase:${sourceId}:${targetId}`));
    expect(state?.gaps).toEqual([]);

    const nextOriginal = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: f.original.ledgerPartyId,
      mailboxId: "synthetic-connection-mailbox",
      messageId: "synthetic-independent-connection-message",
      vendorId: f.vendor.id,
      sender: "orders@example.test",
      subject: "Synthetic independent connection receipt",
      receivedAt: new Date("2026-10-02T12:00:00Z"),
      rawChecksum: "c".repeat(64),
      content: {
        bodyText: "Independent receipt",
        bodyHtml: null,
        snippet: null,
      },
    });
    await getDb(ctx.db).insert(orderMailEvent).values({
      orderMailId: nextOriginal.id,
      event: "placed",
      orderId: f.purchase.orderId,
      amount: 24,
      sourceKey: "synthetic-independent-connection-event",
    });
    const nextEmail = await getDb(ctx.db)
      .select({ shortcode: email.shortcode })
      .from(email)
      .where(eq(email.orderMailId, nextOriginal.id));
    const [newCandidate] = await retrieveConnectionCandidates(ctx.db, {
      entityKind: "email",
      entityId: nextEmail[0]!.shortcode,
    });
    expect(newCandidate?.target).toEqual(f.target);
  });

  it("advances empty Email ranges and resumes dense ranges without dropping deferred candidates", async () => {
    const { party, vendor } = await discoverySubjects();
    const emailId = (index: number) =>
      `00000000-1111-4444-8aaa-${index.toString(16).padStart(12, "0")}`;
    await getDb(ctx.db).execute(sql`
      WITH seed AS (
        SELECT n,
          ('00000000-1111-4444-8aaa-' || lpad(to_hex(n),12,'0'))::uuid AS id,
          ('00000000-1111-4444-9aaa-' || lpad(to_hex(n),12,'0'))::uuid AS original,
          'EML-' || lpad(upper(to_hex(n)),6,'0') AS code
        FROM generate_series(1,401) n
      ), identities AS (
        INSERT INTO "Entity" (id, kind, shortcode, "deletedAt")
        SELECT id, ${"email"}, code, CASE WHEN n=225 THEN now() END FROM seed
        RETURNING id
      ), originals AS (
        INSERT INTO "OrderMail" (id, "ledgerPartyId", "vendorId", "rawChecksum")
        SELECT original, ${party.id}::uuid, ${vendor.id}::uuid, repeat('a',64)
        FROM seed WHERE n BETWEEN 201 AND 252
        RETURNING id
      ), events AS (
        INSERT INTO "OrderMailEvent" ("orderMailId", event, amount, "sourceKey")
        SELECT id, ${"placed"}, 24, 'synthetic-census' FROM originals
      )
      INSERT INTO "Email" (id, shortcode, "ledgerPartyId", "mailboxId", "messageId", checksum,
        status, "orderMailId", "receivedAt", "deletedAt")
      SELECT seed.id, code, ${party.id}::uuid, 'synthetic-census', code, repeat('a',64),
        ${"pending"}, originals.id, timestamp '2026-10-01 12:00:00',
        CASE WHEN n=225 THEN now() END
      FROM seed JOIN identities USING (id)
      LEFT JOIN originals ON originals.id=seed.original
    `);

    const kernel = createKernel([
      defineModule({ name: "discovery", passes: [emailPurchaseDiscoveryPass] }),
    ]);
    await kernel.startPass(ctx.db, emailPurchaseDiscoveryPass, {
      cursor: { after: emailId(0) },
    });
    await withTransactionDatabase(ctx.db, async (tx) => {
      await enterHouseholdGate(tx);
      expect(await runOnePass(ctx.db, kernel.registry)).toBe(true);
      expect(
        (
          await readPasses(ctx.db, { name: emailPurchaseDiscoveryPass.name })
        )[0],
      ).toMatchObject({ cursor: { after: emailId(200) }, attempts: 0 });
    });

    const dense = await readEmailPurchaseDiscoveryPage(ctx.db, emailId(200));
    expect(dense.emails.map(({ id }) => id)).toEqual(
      Array.from({ length: 51 }, (_, index) => index + 201)
        .filter((index) => index !== 225)
        .map(emailId),
    );
    expect(dense.after).toBe(emailId(251));
    const tail = await readEmailPurchaseDiscoveryPage(ctx.db, dense.after);
    expect(tail).toMatchObject({ emails: [{ id: emailId(252) }], after: null });
    expect(await readEmailPurchaseDiscoveryPage(ctx.db, emailId(401))).toEqual({
      emails: [],
      after: null,
    });

    const deadline = new Date(Date.now() + 90_000);
    const prepare = vi
      .spyOn(emailConnections, "retrieveEmailConnectionCandidates")
      .mockImplementationOnce(async () => {
        deadline.setTime(Date.now() + 40_000);
        return [];
      });
    try {
      const stopped = await emailPurchaseDiscoveryPass.run(
        ctx.db,
        { after: emailId(200) },
        fromPartial<Claim>({ deadline }),
      );
      expect(prepare).toHaveBeenCalledOnce();
      expect(stopped.cursor).toEqual({ after: emailId(201) });
      expect(stopped.publish).toBeUndefined();
      const resumed = await readEmailPurchaseDiscoveryPage(
        ctx.db,
        emailId(201),
      );
      expect(resumed.after).toBe(emailId(401));
      expect(resumed.emails.map(({ id }) => id)).toEqual([
        ...dense.emails.slice(1).map(({ id }) => id),
        emailId(252),
      ]);
    } finally {
      prepare.mockRestore();
    }
  });

  it("hides retained recommendations when event or checksum evidence changes", async () => {
    const f = await fixture();
    const [candidate] = await retrieveConnectionCandidates(ctx.db, f.source);
    if (!candidate) throw new Error("Synthetic Email candidate missing");
    const proposal = await publishEntityConnection(ctx.db, candidate);
    expect(await readEntityConnections(ctx.db, f.source)).toHaveLength(1);
    if (!proposal) throw new Error("Synthetic Email proposal missing");
    await getDb(ctx.db)
      .update(orderMailEvent)
      .set({ sourceKey: "synthetic-connection-edited-key" })
      .where(eq(orderMailEvent.id, f.event.id));
    expect(await readEntityConnections(ctx.db, f.source)).toEqual([]);
    await getDb(ctx.db)
      .update(orderMailEvent)
      .set({ sourceKey: f.event.sourceKey })
      .where(eq(orderMailEvent.id, f.event.id));
    expect(await readEntityConnections(ctx.db, f.source)).toHaveLength(1);
    await getDb(ctx.db)
      .update(orderMailEvent)
      .set({ orderId: "SYNTHETIC-CORRECTED" })
      .where(eq(orderMailEvent.id, f.event.id));
    expect(await retrieveConnectionCandidates(ctx.db, f.source)).toEqual([]);
    expect(await readEntityConnections(ctx.db, f.source)).toEqual([]);
    await getDb(ctx.db)
      .update(orderMailEvent)
      .set({ orderId: f.event.orderId })
      .where(eq(orderMailEvent.id, f.event.id));
    expect(await readEntityConnections(ctx.db, f.source)).toHaveLength(1);
    await getDb(ctx.db)
      .update(orderMail)
      .set({ rawChecksum: "b".repeat(64) })
      .where(eq(orderMail.id, f.original.id));
    expect(await readEntityConnections(ctx.db, f.source)).toEqual([]);
  });

  it("accepts the reviewed link when unrelated event context changes", async () => {
    const f = await fixture();
    const [candidate] = await retrieveConnectionCandidates(ctx.db, f.source);
    if (!candidate) throw new Error("Missing synthetic candidate");
    const proposal = await publishEntityConnection(ctx.db, candidate);
    await getDb(ctx.db)
      .update(orderMailEvent)
      .set({ sourceKey: "synthetic-revised-context" })
      .where(eq(orderMailEvent.id, f.event.id));
    const receipt = await reviewSuggestion(ctx.db, kernelCtx(ctx), {
      suggestionId: proposal.review.suggestionId,
      operationId: "synthetic-context-review",
      intent: "apply",
      verdict: "correct",
      expectedFingerprint: proposal.fingerprint,
    });
    expect(receipt.applied).toBe(true);
  });

  it("keeps a Purchase eligible for another Email after a link", async () => {
    const f = await fixture();
    const original = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: f.message.ledgerPartyId,
      mailboxId: "synthetic-second-mailbox",
      messageId: "synthetic-second-message",
      vendorId: f.purchase.vendorId,
      sender: "orders@example.test",
      subject: "Synthetic delivery",
      receivedAt: new Date("2026-10-02T12:00:00Z"),
      rawChecksum: "d".repeat(64),
      content: {
        bodyText: "Synthetic delivery",
        bodyHtml: null,
        snippet: null,
      },
    });
    await getDb(ctx.db).insert(orderMailEvent).values({
      orderMailId: original.id,
      event: "placed",
      orderId: null,
      amount: 24,
      sourceKey: "synthetic-second-event",
    });
    const [second] = await getDb(ctx.db)
      .select()
      .from(email)
      .where(eq(email.orderMailId, original.id));
    if (!second) throw new Error("Missing synthetic delivery Email");
    const [candidate] = await retrieveConnectionCandidates(ctx.db, f.source);
    if (!candidate) throw new Error("Missing synthetic candidate");
    const proposal = await publishEntityConnection(ctx.db, candidate);
    await reviewSuggestion(ctx.db, kernelCtx(ctx), {
      suggestionId: proposal.review.suggestionId,
      operationId: "synthetic-first-link",
      intent: "apply",
      verdict: "correct",
      expectedFingerprint: proposal.fingerprint,
    });
    expect(
      await retrieveConnectionCandidates(ctx.db, {
        entityKind: "email",
        entityId: second.shortcode,
      }),
    ).toHaveLength(1);
  });

  it("ignores another vendor's purchases and retained mail", async () => {
    const f = await fixture();
    // The derived pass links an exact order id automatically; an amount match
    // stays a recommendation, and another Vendor's equal total never joins it.
    await getDb(ctx.db)
      .update(orderMailEvent)
      .set({ orderId: null, amount: 24 })
      .where(eq(orderMailEvent.id, f.event.id));
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic unrelated vendor",
    });
    await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      orderId: "SYNTHETIC-UNRELATED",
      date: "2026-10-01",
      statedTotal: moneyToMinor(24),
    });
    const original = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: f.message.ledgerPartyId,
      mailboxId: "synthetic-other-mailbox",
      messageId: "synthetic-other-message",
      vendorId: vendor.id,
      sender: "orders@other.example.test",
      subject: "Synthetic unrelated receipt",
      receivedAt: new Date("2026-10-01T12:00:00Z"),
      rawChecksum: "c".repeat(64),
      content: {
        bodyText: "Synthetic other receipt",
        bodyHtml: null,
        snippet: null,
      },
    });
    await getDb(ctx.db).insert(orderMailEvent).values({
      orderMailId: original.id,
      event: "placed",
      orderId: "SYNTHETIC-UNRELATED",
      sourceKey: "synthetic-other-event",
    });
    expect(await retrieveConnectionCandidates(ctx.db, f.source)).toHaveLength(
      1,
    );
  });

  it("rechecks account ownership before retrieving or serving retained evidence", async () => {
    const f = await fixture();
    const foreign = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic other account member",
      kind: "member",
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: f.purchase.vendorId,
      ledgerPartyId: foreign.id,
    });
    await updatePurchaseEventWhere(
      ctx.db,
      "purchase",
      { vendorAccountId: account.id },
      eq(purchaseTable.id, f.purchase.id),
    );
    expect(await retrieveConnectionCandidates(ctx.db, f.source)).toEqual([]);
    await getDb(ctx.db)
      .update(vendorAccount)
      .set({ ledgerPartyId: f.message.ledgerPartyId })
      .where(eq(vendorAccount.id, account.id));
    const [candidate] = await retrieveConnectionCandidates(ctx.db, f.source);
    if (!candidate) throw new Error("Synthetic owned Email candidate missing");
    await publishEntityConnection(ctx.db, candidate);
    expect(await readEntityConnections(ctx.db, f.source)).toHaveLength(1);
    await getDb(ctx.db)
      .update(vendorAccount)
      .set({ ledgerPartyId: foreign.id })
      .where(eq(vendorAccount.id, account.id));
    expect(await retrieveConnectionCandidates(ctx.db, f.source)).toEqual([]);
    expect(await readEntityConnections(ctx.db, f.source)).toEqual([]);
    await updatePurchaseEventWhere(
      ctx.db,
      "purchase",
      { vendorAccountId: null },
      eq(purchaseTable.id, f.purchase.id),
    );
    expect(await retrieveConnectionCandidates(ctx.db, f.source)).toHaveLength(
      1,
    );
  });

  it("rejects subject-only retrieval and superseded events", async () => {
    const f = await fixture();
    await getDb(ctx.db)
      .update(orderMailEvent)
      .set({ orderId: "SYNTHETIC-OTHER", amount: null })
      .where(eq(orderMailEvent.id, f.event.id));
    expect(await retrieveConnectionCandidates(ctx.db, f.source)).toEqual([]);
    await getDb(ctx.db)
      .update(orderMailEvent)
      .set({ orderId: "SYNTHETIC-CONNECTION", supersededAt: new Date() })
      .where(eq(orderMailEvent.id, f.event.id));
    expect(await retrieveConnectionCandidates(ctx.db, f.target)).toEqual([]);
  });

  it("retains the Vendor, amount and date fallback when an order ID is absent", async () => {
    const f = await fixture();
    await getDb(ctx.db)
      .update(orderMailEvent)
      .set({ orderId: null, amount: 24 })
      .where(eq(orderMailEvent.id, f.event.id));
    expect(await retrieveConnectionCandidates(ctx.db, f.source)).toHaveLength(
      1,
    );
    await getDb(ctx.db)
      .update(orderMailEvent)
      .set({ amount: 25 })
      .where(eq(orderMailEvent.id, f.event.id));
    expect(await retrieveConnectionCandidates(ctx.db, f.source)).toEqual([]);
  });

  it.each(["checksum", "event"] as const)(
    "refuses changed %s evidence and omits stale proposals",
    async (change) => {
      const f = await fixture();
      const [candidate] = await retrieveConnectionCandidates(ctx.db, f.source);
      if (!candidate) throw new Error("Missing synthetic candidate");
      const proposal = await publishEntityConnection(ctx.db, candidate);
      if (change === "checksum")
        await getDb(ctx.db)
          .update(orderMail)
          .set({ rawChecksum: "b".repeat(64) })
          .where(eq(orderMail.id, f.original.id));
      else
        await getDb(ctx.db)
          .update(orderMailEvent)
          .set({ supersededAt: new Date() })
          .where(eq(orderMailEvent.id, f.event.id));
      expect(await readEntityConnections(ctx.db, f.source)).toEqual([]);
      await expect(
        reviewSuggestion(ctx.db, kernelCtx(ctx), {
          suggestionId: proposal.review.suggestionId,
          operationId: "synthetic-stale-email",
          intent: "apply",
          verdict: "correct",
          expectedFingerprint: proposal.fingerprint,
        }),
      ).rejects.toThrow(/changed|stale|retained/i);
      expect(
        await getDb(ctx.db).select().from(activeEmailPurchaseDecision),
      ).toEqual([]);
    },
  );

  it("rolls back authority with its caller and replays the generic application receipt", async () => {
    const f = await fixture();
    const [candidate] = await retrieveConnectionCandidates(ctx.db, f.target);
    if (!candidate) throw new Error("Missing synthetic candidate");
    const proposal = await publishEntityConnection(ctx.db, candidate);
    const command = {
      suggestionId: proposal.review.suggestionId,
      operationId: "synthetic-email-accept",
      intent: "apply" as const,
      verdict: "correct" as const,
      expectedFingerprint: proposal.fingerprint,
    };
    await expect(
      withEmailEvidenceWrite(ctx.db, async (db, scope) => {
        await reviewSuggestion(db, { ...kernelCtx(ctx), db }, command, scope);
        throw new Error("synthetic rollback");
      }),
    ).rejects.toThrow("synthetic rollback");
    expect(
      await getDb(ctx.db).select().from(activeEmailPurchaseDecision),
    ).toEqual([]);
    const receipt = await reviewSuggestion(ctx.db, kernelCtx(ctx), command);
    expect(receipt.applied).toBe(true);
    expect(await reviewSuggestion(ctx.db, kernelCtx(ctx), command)).toEqual(
      receipt,
    );
    expect(
      await getDb(ctx.db).select().from(activeEmailPurchaseDecision),
    ).toMatchObject([{ eventId: f.event.id, decision: "linked" }]);
    expect(await retrieveConnectionCandidates(ctx.db, f.source)).toEqual([]);
  });

  it("preserves the domain member and agent guards", async () => {
    const f = await fixture();
    const [candidate] = await retrieveConnectionCandidates(ctx.db, f.source);
    if (!candidate) throw new Error("Missing synthetic candidate");
    const proposal = await publishEntityConnection(ctx.db, candidate);
    const run = {
      id: await ensureRun(ctx.db, ctx.actor, {
        purpose: "ai_suggest",
        trigger: "manual",
        status: "running",
      }),
    };
    const command = {
      suggestionId: proposal.review.suggestionId,
      operationId: "synthetic-agent-email",
      intent: "apply" as const,
      verdict: "correct" as const,
      expectedFingerprint: proposal.fingerprint,
    };
    const context = kernelCtx(ctx);
    await expect(
      reviewSuggestion(
        ctx.db,
        {
          ...context,
          actorContext: {
            ...ctx.actor,
            agentId: "pi:synthetic",
            runId: run.id,
          },
        },
        command,
      ),
    ).rejects.toThrow(/purchase_import.mail_resolve|member/i);
    const foreign = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic other member",
      kind: "member",
    });
    await getDb(ctx.db)
      .update(email)
      .set({ ledgerPartyId: foreign.id })
      .where(eq(email.id, f.message.id));
    await getDb(ctx.db)
      .update(orderMail)
      .set({ ledgerPartyId: foreign.id })
      .where(eq(orderMail.id, f.original.id));
    const foreignProposal = await publishEntityConnection(ctx.db, candidate);
    await expect(
      reviewSuggestion(ctx.db, context, {
        ...command,
        suggestionId: foreignProposal.review.suggestionId,
        expectedFingerprint: foreignProposal.fingerprint,
        operationId: "synthetic-foreign-email",
      }),
    ).rejects.toThrow(/owner/i);
    expect(
      await getDb(ctx.db).select().from(activeEmailPurchaseDecision),
    ).toEqual([]);
  });

  it("omits accepted import sources and invalidates a recommendation accepted since publication", async () => {
    const f = await fixture();
    const [candidate] = await retrieveConnectionCandidates(ctx.db, f.source);
    if (!candidate) throw new Error("Missing synthetic candidate");
    const proposal = await publishEntityConnection(ctx.db, candidate);
    const run = {
      id: await ensureRun(ctx.db, ctx.actor, {
        purpose: "mail_import",
        trigger: "manual",
        status: "running",
      }),
    };
    const [acceptedFact] = await append(ctx.db, [
      evidenceRow(orderEvidence, {
        ledgerPartyId: f.message.ledgerPartyId,
        vendorId: f.vendor.id,
        emailId: f.message.id,
        sourceKind: "mail_message",
        sourceExternalKey: `${f.message.provider}:${f.message.mailboxId}:${f.message.messageId}`,
        runId: run.id,
        orderKey: "synthetic-accepted-connection",
        purchaseId: f.purchase.id,
        checksum: f.message.checksum,
        extraction: importExtractionOutcome.parse({
          status: "ready",
          candidate: {
            orderId: f.purchase.orderId,
            orderedAt: "2026-10-01",
            merchant: "Synthetic connection merchant",
            currency: "USD",
            printedGrandTotal: 24,
            lines: [],
            payments: [],
          },
        }),
        productBindings: [],
        contentFingerprint: "synthetic-accepted-output",
      }),
    ]);
    if (!acceptedFact) throw new Error("Synthetic accepted source missing");
    const [owner] = await getDb(ctx.db)
      .select()
      .from(recordKey)
      .where(eq(recordKey.entityId, f.purchase.id));
    if (!owner) throw new Error("Synthetic Purchase owner missing");
    await getDb(ctx.db).insert(evidenceBinding).values({
      factKind: acceptedFact.kind,
      factId: acceptedFact.id,
      basis: "baseline",
      eventKey: owner.scopeKey,
      scopeKind: owner.scopeKind,
      scopeKey: owner.scopeKey,
    });
    expect(await retrieveConnectionCandidates(ctx.db, f.source)).toEqual([]);
    expect(await readEntityConnections(ctx.db, f.target)).toEqual([]);
    await expect(
      reviewSuggestion(ctx.db, kernelCtx(ctx), {
        suggestionId: proposal.review.suggestionId,
        operationId: "synthetic-accepted-stale",
        intent: "apply",
        verdict: "correct",
        expectedFingerprint: proposal.fingerprint,
      }),
    ).rejects.toThrow(/changed|stale/i);
    expect(
      await getDb(ctx.db).select().from(activeEmailPurchaseDecision),
    ).toEqual([]);
  });

  it("replaces only the selected event's prior reviewed link through the domain writer", async () => {
    const f = await fixture();
    const merchant = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic previous merchant",
    });
    const previous = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: merchant.id,
      orderId: "SYNTHETIC-PREVIOUS",
    });
    const previousId = await resolveOrThrow(
      ctx.db,
      "purchase",
      previous.shortcode,
    );
    const emailId = await resolveOrThrow(ctx.db, "email", f.source.entityId);
    const [untouchedEvent] = await getDb(ctx.db)
      .insert(orderMailEvent)
      .values({
        orderMailId: f.original.id,
        event: "shipped",
        orderId: "SYNTHETIC-PREVIOUS",
        sourceKey: "synthetic-second-event",
      })
      .returning();
    if (!untouchedEvent) throw new Error("Missing synthetic second event");
    await decideEmailPurchase(
      ctx.db,
      {
        id: parseShortcodeFor("email", f.source.entityId),
        purchaseId: parseShortcodeFor("purchase", previous.shortcode),
        expectedChecksum: f.message.checksum,
        choiceBasis: emailPurchaseChoiceBasis({
          emailId,
          purchaseId: previousId,
          eventId: f.event.id,
        }),
        decision: "linked",
      },
      ctx.actor,
      { eventId: f.event.id, originalId: f.original.id },
    );
    await decideEmailPurchase(
      ctx.db,
      {
        id: parseShortcodeFor("email", f.source.entityId),
        purchaseId: parseShortcodeFor("purchase", previous.shortcode),
        expectedChecksum: f.message.checksum,
        choiceBasis: emailPurchaseChoiceBasis({
          emailId,
          purchaseId: previousId,
          eventId: untouchedEvent.id,
        }),
        decision: "linked",
      },
      ctx.actor,
      { eventId: untouchedEvent.id, originalId: f.original.id },
    );
    const [candidate] = await retrieveConnectionCandidates(ctx.db, f.source);
    if (!candidate) throw new Error("Missing synthetic replacement candidate");
    expect(candidate.label).toBe("Replace reviewed Email purchase link");
    expect(candidate.evidence.contradictions).toEqual([]);
    expect(candidate.evidence.reasons).toContain(
      `Acceptance replaces this event's reviewed link to ${previous.shortcode}`,
    );
    const proposal = await publishEntityConnection(ctx.db, candidate);
    await reviewSuggestion(ctx.db, kernelCtx(ctx), {
      suggestionId: proposal.review.suggestionId,
      operationId: "synthetic-replace-email",
      intent: "apply",
      verdict: "correct",
      expectedFingerprint: proposal.fingerprint,
    });
    const active = await getDb(ctx.db)
      .select()
      .from(activeEmailPurchaseDecision);
    expect(active).toHaveLength(2);
    expect(active.find((row) => row.eventId === f.event.id)).toMatchObject({
      purchaseId: expect.any(String),
      decision: "linked",
    });
    expect(
      active.find((row) => row.eventId === f.event.id)?.purchaseId,
    ).not.toBe(previous.id);
    expect(
      active.find((row) => row.eventId === untouchedEvent.id),
    ).toMatchObject({ purchaseId: previous.id, decision: "linked" });
  });
});
