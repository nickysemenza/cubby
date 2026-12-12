import { emailId } from "@cubby/schemas/identifiers";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { testEntityId } from "@cubby/schemas/testing";
import { and, eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { withConnection } from "~/server/db";
import {
  getDb,
  runAfterCommit,
  runBeforeCommitDatabase,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  auditLog,
  entityExternalId,
  expense,
  ledgerParty,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { emailReviewsRead as emailReview } from "~/server/domains/email/repo/email-decision-sql";
import { appendEmailReview } from "~/server/domains/email/repo/email-review-write";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { reviewEmailEvidence } from "~/server/domains/purchase-import/repo/mail-decision-review";
import { startImportRunFixture } from "~/server/domains/purchase-import/service/import-run.fixtures";
import {
  listRuns,
  resolvePurchaseImportTarget,
} from "~/server/domains/run/repo/run-target";
import { kernelCtx } from "~/server/domains/run/service/suggestion-sweep.fixtures";

import {
  mailSource,
  memberImport,
  memberImportWorld,
  retainedMailFixture,
} from "../operations/order-import.fixtures";
import { redistributeReplacementAttributions } from "./aggregate-replacement";
import {
  assertEmailEvidenceScope,
  withEmailEvidenceWrite,
} from "./email-evidence-write-scope";
import { readEmailProtectingIntent } from "./email-review-intent";
import { recordEmailClassificationObservation } from "./gmail/observations";

describe("Email review transaction and retained intent", () => {
  const ctx = withTestDb();
  async function fixture() {
    const owner = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic intent member",
      kind: "member",
    });
    await getDb(ctx.db)
      .update(ledgerParty)
      .set({ userId: ctx.actor.userId })
      .where(eq(ledgerParty.id, owner.entityId));
    const mail = await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: owner.entityId,
      provider: "gmail",
      mailboxId: "synthetic-intent-mailbox",
      messageId: crypto.randomUUID(),
      checksum: "synthetic-current",
      status: "pending",
    });
    const publish = (checksum: string) =>
      recordEmailClassificationObservation(ctx.db, {
        emailId: mail.id,
        checksum,
        classification: "uncertain",
        stage: "decision",
        reason: `Synthetic prediction ${checksum}`,
        classificationVersion: "synthetic-v1",
      });
    const prediction = await publish(mail.checksum ?? "synthetic-current");
    const input = {
      kind: "email_relevance",
      id: prediction.id,
      checksum: prediction.checksum,
      operationId: crypto.randomUUID(),
      verdict: "wrong",
      intent: "history",
    } as const;
    return { mail, prediction, publish, input };
  }
  const reviewsOf = (subjectId: string) =>
    getDb(ctx.db)
      .select()
      .from(emailReview)
      .where(eq(emailReview.subjectId, subjectId));
  const retained = (
    mail: { id: string },
    subjectId: string,
    input: {
      operationId: string;
      authority: "member" | "automatic";
      actorUserId: string | null;
      metadata?: unknown;
      family?: "email_relevance" | "email_link";
      subject?: unknown;
    },
  ) =>
    appendEmailReview(ctx.db, {
      family: input.family ?? "email_relevance",
      subjectId,
      emailId: mail.id,
      originalId: null,
      checksum: null,
      operationId: input.operationId,
      verdict: "wrong",
      intent: "history",
      authority: input.authority,
      actorUserId: input.actorUserId,
      subject: z.json().parse(
        input.subject ?? {
          kind: "email_relevance",
          entity: "email",
          recordId: mail.id,
          checksum: "synthetic-old-checksum",
          observationId: subjectId,
        },
      ),
      metadata: input.metadata,
    });

  it("refuses member Email review inside an unscoped transaction before retaining intent", async () => {
    const f = await fixture();
    await withTransactionDatabase(ctx.db, async (db) => {
      await expect(
        reviewEmailEvidence(db, kernelCtx(ctx), f.input),
      ).rejects.toThrow("root Database");
    });
    expect(await getDb(ctx.db).select().from(emailReview)).toEqual([]);
  });

  it("retains link decisions and validates Email/Purchase connection endpoints", async () => {
    const f = await fixture();
    const decision = await retained(f.mail, crypto.randomUUID(), {
      operationId: "decision",
      family: "email_link",
      authority: "member",
      actorUserId: ctx.actor.userId,
      metadata: { kind: "email_link" },
      subject: {
        kind: "email_link",
        entity: "email",
        recordId: f.mail.id,
        originalId: crypto.randomUUID(),
        eventId: crypto.randomUUID(),
        purchaseId: crypto.randomUUID(),
        checksum: "synthetic-old-checksum",
      },
    });
    expect(
      await readEmailProtectingIntent(ctx.db, emailId.parse(f.mail.id)),
    ).toMatchObject({ status: "captured", feedbackIds: [decision.id] });
  });

  it("rolls back an aborted review atomically", async () => {
    const f = await fixture();
    await reviewEmailEvidence(ctx.db, kernelCtx(ctx), f.input);
    const before = await reviewsOf(f.prediction.id);
    await expect(
      withEmailEvidenceWrite(ctx.db, async (db, scope) => {
        await reviewEmailEvidence(
          db,
          kernelCtx(ctx),
          {
            ...f.input,
            operationId: "synthetic-aborted-command",
          },
          scope,
        );
        throw new Error("Synthetic abort after review");
      }),
    ).rejects.toThrow("Synthetic abort after review");
    expect(await reviewsOf(f.prediction.id)).toEqual(before);
  });
});

describe("purchase import run target resolution", () => {
  const ctx = withTestDb();

  it("resolves a Purchase shortcode to the mutation run target", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Import target test member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: `Import target vendor ${crypto.randomUUID()}`,
      website: "https://shop.example.test",
      browserDomains: ["shop.example.test"],
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: party.id,
    });
    const run = await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: account.id,
    });
    const purchaseRecord = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-20",
      displayLabel: "Imported target purchase",
    });
    await getDb(ctx.db)
      .insert(auditLog)
      .values({
        runId: run.id,
        entityKind: "purchase",
        entityId: purchaseRecord.id,
        action: "create",
        changes: { displayLabel: { from: null, to: null } },
        userId: ctx.actor.userId,
        channel: "mcp",
      });
    const untouchedVendor = await insertWithShortcode(ctx.db, "vendor", {
      name: `Untouched target vendor ${crypto.randomUUID()}`,
      website: "https://other.example.test",
      browserDomains: ["other.example.test"],
    });
    const untouchedAccount = await insertWithShortcode(
      ctx.db,
      "vendorAccount",
      {
        vendorId: untouchedVendor.id,
        ledgerPartyId: party.id,
      },
    );
    await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: untouchedAccount.id,
    });

    const targetId = await resolvePurchaseImportTarget(
      ctx.db,
      purchaseRecord.shortcode,
    );
    const [mutation] = await getDb(ctx.db)
      .select({ runId: auditLog.runId })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "purchase"),
          eq(auditLog.entityId, targetId!),
        ),
      );

    expect(targetId).toBe(purchaseRecord.id);
    expect(mutation?.runId).toBe(run.id);

    const runs = await listRuns(ctx.db, party.id, targetId!);
    expect(runs.map((row) => row.id)).toEqual([run.id]);
  });
});

// Independent per-line rounding can silently move a cent between people.
// Mixed signed receipt rows must preserve both every line and every party total.
describe("reviewed receipt attribution transport", () => {
  const ctx = withTestDb();
  it("preserves each party's exact cents across positive lines and a discount", async () => {
    const parties = [
      testEntityId("ledgerParty", "receipt-first"),
      testEntityId("ledgerParty", "receipt-second"),
    ];
    const result = await withTransaction(ctx.db, () =>
      redistributeReplacementAttributions(
        [
          {
            role: "beneficiary",
            ledgerPartyId: parties[0]!,
            allocationKey: "LPY-AAAA",
            cents: 1n,
          },
          {
            role: "beneficiary",
            ledgerPartyId: parties[1]!,
            allocationKey: "LPY-BBBB",
            cents: 1n,
          },
        ],
        [
          { title: "First item", amount: 0.01, lineKind: "principal" },
          { title: "Second item", amount: 0.02, lineKind: "principal" },
          { title: "Discount", amount: -0.01, lineKind: "discount" },
        ],
      ),
    );
    for (const partyId of parties)
      expect(
        result
          .filter((row) => row.partyId === partyId)
          .reduce((sum, row) => sum + Math.round(row.amount * 100), 0),
      ).toBe(1);
    for (const [index, amount] of [1, 2, -1].entries())
      expect(
        result
          .filter((row) => row.lineIndex === index)
          .reduce((sum, row) => sum + Math.round(row.amount * 100), 0),
      ).toBe(amount);
  });
});

describe("Email evidence outer scope", () => {
  const ctx = withTestDb();
  const marker = async () => {
    const created = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic scope original",
      kind: "member",
    });
    return { id: created.entityId };
  };

  it("rejects a late root entry", async () => {
    await withTransactionDatabase(ctx.db, async (db) => {
      await expect(
        withEmailEvidenceWrite(db, async () => undefined),
      ).rejects.toThrow("root Database");
    });
  });

  it("binds authority to the live transaction and its savepoints", async () => {
    const party = await marker();
    await withConnection(ctx.db, async (connection) => {
      const old = await withEmailEvidenceWrite(
        connection,
        async (db, scope) => {
          assertEmailEvidenceScope(db, scope);
          const forged: unknown = Reflect.construct(scope.constructor, []);
          expect(() => assertEmailEvidenceScope(db, forged)).toThrow(
            "not active",
          );
          for (const copied of [
            Object.assign({}, scope),
            Object.create(Object.getPrototypeOf(scope)),
          ]) {
            expect(() => assertEmailEvidenceScope(db, copied)).toThrow(
              "not active",
            );
          }
          await runBeforeCommitDatabase(
            db,
            async (committing) => {
              assertEmailEvidenceScope(committing, scope);
              await expect(
                withEmailEvidenceWrite(connection, async () => undefined),
              ).rejects.toThrow("Reuse");
            },
            "validation",
          );
          expect(() => assertEmailEvidenceScope(ctx.db, scope)).toThrow(
            "not active",
          );
          await expect(
            withEmailEvidenceWrite(connection, async () => undefined),
          ).rejects.toThrow("Reuse");
          const child = await withTransactionDatabase(db, async (nested) => {
            assertEmailEvidenceScope(nested, scope);
            return nested;
          });
          expect(() => assertEmailEvidenceScope(child, scope)).toThrow(
            "not active",
          );
          await expect(
            withTransactionDatabase(db, async (nested) => {
              assertEmailEvidenceScope(nested, scope);
              await getDb(nested)
                .update(ledgerParty)
                .set({ name: "Synthetic abandoned savepoint" })
                .where(eq(ledgerParty.id, party.id));
              throw new Error("Synthetic savepoint rollback");
            }),
          ).rejects.toThrow("Synthetic savepoint rollback");
          expect(
            (
              await getDb(db)
                .select()
                .from(ledgerParty)
                .where(eq(ledgerParty.id, party.id))
            )[0]?.name,
          ).toBe("Synthetic scope original");
          await withTransactionDatabase(ctx.db, async (unrelated) => {
            expect(() => assertEmailEvidenceScope(unrelated, scope)).toThrow(
              "not active",
            );
          });
          return { db, scope };
        },
      );
      expect(() => assertEmailEvidenceScope(old.db, old.scope)).toThrow(
        "not active",
      );
      await withEmailEvidenceWrite(connection, async (db) => {
        expect(() => assertEmailEvidenceScope(db, old.scope)).toThrow(
          "not active",
        );
      });
    });
  });

  it("does not replay a committed write when an after-commit effect fails", async () => {
    const party = await marker();
    let calls = 0;
    const notificationError = Object.assign(
      new Error("Synthetic notification failure"),
      { code: "40001" },
    );
    await expect(
      withEmailEvidenceWrite(ctx.db, async (db, scope) => {
        calls += 1;
        await getDb(db)
          .update(ledgerParty)
          .set({ name: "Synthetic committed despite notification" })
          .where(eq(ledgerParty.id, party.id));
        await runAfterCommit(db, async () => {
          expect(() => assertEmailEvidenceScope(db, scope)).toThrow(
            "not active",
          );
          throw notificationError;
        });
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof Error && error.cause === notificationError,
    );
    expect(calls).toBe(1);
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(ledgerParty)
          .where(eq(ledgerParty.id, party.id))
      )[0]?.name,
    ).toBe("Synthetic committed despite notification");
  });
});

describe("multi-source order import", () => {
  const ctx = withTestDb();
  it.each([true, false])(
    "books the precise breakdown and one Purchase through a shared status token (detailed first: %s)",
    async (detailedFirst) => {
      const { vendor, party } = await memberImportWorld(ctx.db, ctx.actor);
      const mail = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        messageId: "synthetic-details",
        checksum: "d".repeat(64),
      });
      for (const detailed of [detailedFirst, !detailedFirst]) {
        const key = detailed ? "synthetic-details" : "synthetic-summary";
        const candidate: ExtractedOrderCandidate = {
          orderId: detailed ? "SYNTHETIC-42" : null,
          orderAliases: [
            {
              source: "synthetic-store",
              kind: "order_status_token",
              value: detailed
                ? "sample-token"
                : "https://shop.example/123456/orders/sample-token/authenticate?key=synthetic-secret",
            },
          ],
          orderedAt: "2026-09-01",
          merchant: vendor.name,
          currency: "USD",
          printedGrandTotal: 15,
          lines: [
            {
              title: "Synthetic service",
              amount: 12,
              lineKind: "principal",
              costType: "services",
            },
            ...(detailed
              ? [
                  {
                    title: "Delivery",
                    amount: 2,
                    lineKind: "shipping" as const,
                  },
                  { title: "Tax", amount: 1, lineKind: "tax" as const },
                ]
              : [
                  {
                    title: "Other adjustment",
                    amount: 3,
                    lineKind: "other_adjustment" as const,
                  },
                ]),
          ],
          payments: detailed
            ? [
                { amount: 10, tender: "card" },
                { amount: 5, tender: "stored_value" },
              ]
            : [{ amount: 15, tender: "unknown" }],
        };
        const { committed } = await memberImport(ctx.db, ctx.actor, {
          key,
          orders: [
            {
              stableOrderId: key,
              vendorId: vendor.shortcode,
              source: detailed
                ? mailSource(mail)
                : {
                    kind: "vendor_export",
                    externalKey: key,
                    checksum: "b".repeat(64),
                  },
              extraction: { status: "ready", candidate },
            },
          ],
        });
        expect(committed.items).toMatchObject([
          { outcome: expect.stringMatching(/^(created|updated|replayed)$/u) },
        ]);
      }
      const db = getDb(ctx.db);
      const orders = await db
        .select()
        .from(purchase)
        .where(notDeleted(purchase));
      expect(orders).toMatchObject([
        { orderId: "SYNTHETIC-42", statedTotal: 1500n },
      ]);
      expect(
        await db
          .select({
            kind: entityExternalId.kind,
            value: entityExternalId.externalId,
            owner: entityExternalId.entityId,
          })
          .from(entityExternalId),
      ).toEqual([
        {
          kind: "order_status_token",
          value: "sample-token",
          owner: orders[0]!.id,
        },
      ]);
      const lines = await db
        .select({ kind: expense.lineKind, cost: expense.cost })
        .from(expense)
        .where(notDeleted(expense));
      expect(lines.sort((a, b) => a.kind.localeCompare(b.kind))).toEqual([
        { kind: "principal", cost: 1200n },
        { kind: "shipping", cost: 200n },
        { kind: "tax", cost: 100n },
      ]);
      const observations = await db.select().from(sourceOrderObservation);
      expect(observations).toHaveLength(2);
      expect(new Set(observations.map((row) => row.orderScopeKey)).size).toBe(
        1,
      );
      expect(JSON.stringify(observations)).not.toContain("synthetic-secret");
    },
  );
});
