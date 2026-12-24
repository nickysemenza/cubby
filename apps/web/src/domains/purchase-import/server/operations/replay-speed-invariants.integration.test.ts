import { buildActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  commitPurchaseImportInput,
  preparePurchaseImportInput,
} from "@cubby/schemas/purchase-import";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { productionOrderMailContentStorage } from "~/domains/mail/server/repo/order-mail-content-storage";
import { resolveVendorProductIdentifierSource } from "~/domains/product/server/repo/product-identifier-source";
import type { DecisionPort } from "~/server/ai/decision-model";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { withPiWriteScope } from "~/server/db/pi-write-context";
import { email as emailTable, entityExternalId } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

import { startMailImport } from "../repo/mail-import-run";
import {
  commitPurchaseImport,
  prepareProductCandidates,
  preparePurchaseImport,
} from "./import-orders";
import { claimMailImportWork } from "./mail-import-claim";
import { resolveMail } from "./mail-tool";
import { retainedMailFixture } from "./order-import.fixtures";

const mailboxId = "synthetic-speed-mailbox";
const sender = "Synthetic Speed Shop <orders@speed-shop.example.test>";

const recipientDecision = vi.fn<DecisionPort>(async () => ({
  answers: {
    selection: {
      type: "choice",
      choice: "c0",
      confidence: 0.97,
      probabilities: { c0: 0.97, c1: 0.01, c2: 0.01 },
    },
  },
}));

describe("Wave P3-Speed replay invariants", () => {
  const ctx = withTestDb();

  async function seedWorld() {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Speed Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Speed Shop",
      orderEmailSenders: ["orders@speed-shop.example.test"],
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: seller.id,
      ledgerPartyId: party.id,
    });
    return { party, seller, account };
  }

  it("claims an Email with a single R2 body read and settles unresolved without R2 reads", async () => {
    const { party } = await seedWorld();
    const bodyText =
      "Please clarify which of your two identical orders this message concerns.";
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "synthetic-speed-claim-1",
      sender,
      subject: "Synthetic order inquiry",
      checksum: await sha256Hex(`Synthetic order inquiry\n${bodyText}`),
      content: { snippet: null, bodyText, bodyHtml: null },
    });
    const [started] = await startMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      messageIds: [mail.id],
      expectedChecksums: [{ orderMailId: mail.id, checksum: mail.rawChecksum }],
    });
    expect(started?.runId).toBeTruthy();
    if (!started) return;

    const r2Get = vi.spyOn(productionOrderMailContentStorage, "get");
    const claimed = await claimMailImportWork(ctx.db, started.runId);
    expect(claimed.kind).toBe("email");
    expect(claimed.kind === "email" ? claimed.read?.checksum : null).toBe(
      mail.rawChecksum,
    );
    // One R2 read in settleByRule reused across claimedRead without a second fetch.
    expect(r2Get).toHaveBeenCalledTimes(1);

    r2Get.mockClear();
    const runActor = buildActorContext(ctx.actor.userId, "system", {
      runId: started.runId,
    });
    const resolveInput = {
      mailboxId,
      messageId: "synthetic-speed-claim-1",
      checksum: mail.rawChecksum,
      disposition: {
        kind: "unresolved" as const,
        category: "identity_ambiguity" as const,
        reason: "No order identifier is printed.",
      },
      _runExecution: {
        runId: started.runId,
        operationId: "speed-unresolved-1",
      },
    };
    const resolved = await resolveMail(ctx.db, resolveInput, runActor);
    expect(resolved.status).toBe("unsettled");
    expect(resolved.disposition).toBe("unresolved");
    expect(resolved.financialAssociations).toEqual([]);
    // Unresolved disposition needs no R2 content hydration under the money lock.
    expect(r2Get).toHaveBeenCalledTimes(0);

    // Exact replay parity for financialAssociations and response shape.
    const replayed = await resolveMail(ctx.db, resolveInput, runActor);
    expect(replayed).toEqual(resolved);
    r2Get.mockRestore();
  });

  it("commits a mail order without duplicate R2 reads and preserves Pi write-scope + fence invariants", async () => {
    const { party, seller } = await seedWorld();
    const bodyText = [
      "Order SYN-9001 placed September 20, 2026.",
      "1 x Synthetic Ceramic Cup: $15.00",
      "Order total: $15.00",
    ].join("\n");
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "synthetic-speed-commit-1",
      sender,
      subject: "Order SYN-9001 confirmed",
      checksum: await sha256Hex(`Order SYN-9001 confirmed\n${bodyText}`),
      content: { snippet: null, bodyText, bodyHtml: null },
    });
    const [started] = await startMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      messageIds: [mail.id],
      expectedChecksums: [{ orderMailId: mail.id, checksum: mail.rawChecksum }],
    });
    expect(started?.runId).toBeTruthy();
    if (!started) return;
    const runActor = buildActorContext(ctx.actor.userId, "system", {
      runId: started.runId,
    });
    const prepared = await preparePurchaseImport(
      ctx.db,
      preparePurchaseImportInput.parse({
        _runExecution: {
          runId: started.runId,
          operationId: "speed-prepare-1",
        },
        orders: [
          {
            vendorId: parseShortcodeFor("vendor", seller.shortcode),
            stableOrderId: "speed-order-1",
            itemOperationId: "speed-item-1",
            source: {
              kind: "mail_message",
              externalKey: `gmail:${mailboxId}:synthetic-speed-commit-1`,
              checksum: mail.rawChecksum,
            },
            evidenceChecksum: mail.rawChecksum,
            extractionRevision: "mail-extraction@2",
            extraction: {
              status: "ready",
              candidate: {
                orderId: "SYN-9001",
                orderedAt: "2026-09-20",
                merchant: "Synthetic Speed Shop",
                currency: "USD",
                printedGrandTotal: 15,
                lines: [
                  {
                    title: "Synthetic Ceramic Cup",
                    amount: 15,
                    quantity: 1,
                    lineKind: "principal",
                    costType: "materials",
                  },
                ],
                payments: [],
              },
            },
            lineIds: ["line-1"],
            primaryDocumentImageId: null,
            screenshotImageId: null,
          },
        ],
      }),
      runActor,
      recipientDecision,
    );

    const r2Get = vi.spyOn(productionOrderMailContentStorage, "get");
    const piScopeChecks = vi.fn(async () => undefined);
    const committed = await withPiWriteScope(piScopeChecks, () =>
      commitPurchaseImport(
        ctx.db,
        commitPurchaseImportInput.parse({
          _runExecution: {
            runId: started.runId,
            operationId: "speed-commit-1",
          },
          prepareOperationId: prepared.operationId,
          resolutions: [
            {
              stableOrderId: "speed-order-1",
              stableLineId: "line-1",
              resolution: { kind: "new" },
            },
          ],
        }),
        runActor,
        recipientDecision,
      ),
    );
    expect(committed.items).toEqual([
      expect.objectContaining({
        stableOrderId: "speed-order-1",
        outcome: "created",
      }),
    ]);
    // One R2 read pre-TX, reused under the TX fence without a second R2 fetch.
    expect(r2Get).toHaveBeenCalledTimes(1);
    // Pre-TX check runs before mail/Gmail reads; in-TX check re-verifies under the write lock.
    expect(piScopeChecks).toHaveBeenCalledTimes(2);

    // Mutate Email.status to excluded *between* pre-TX preloading and in-TX verification
    // so pre-TX preload succeeds (caching the mail) and the in-TX fence must reject it.
    r2Get.mockClear();
    let midCommitCalls = 0;
    await expect(
      withPiWriteScope(
        async (scopeDb) => {
          midCommitCalls += 1;
          if (midCommitCalls === 2) {
            await getDb(scopeDb)
              .update(emailTable)
              .set({ status: "excluded" })
              .where(eq(emailTable.id, mail.emailId));
          }
        },
        () =>
          commitPurchaseImport(
            ctx.db,
            commitPurchaseImportInput.parse({
              _runExecution: {
                runId: started.runId,
                operationId: "speed-commit-mid-exclude",
              },
              prepareOperationId: prepared.operationId,
              resolutions: [
                {
                  stableOrderId: "speed-order-1",
                  stableLineId: "line-1",
                  resolution: { kind: "new" },
                },
              ],
            }),
            runActor,
            recipientDecision,
          ),
      ),
    ).rejects.toThrow(
      "Purchase import must use the member's retained Email unchanged.",
    );
    expect(midCommitCalls).toBe(2);
    expect(r2Get).toHaveBeenCalledTimes(1);

    // Pre-TX checkPiWriteScope preserves RUN_CONTROL_REFUSED precedence before any
    // mail-source, R2, or Gmail profile read even when the Email is excluded.
    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "excluded" })
      .where(eq(emailTable.id, mail.emailId));
    r2Get.mockClear();
    await expect(
      withPiWriteScope(
        async () => {
          throw createAppError(
            "RUN_CONTROL_REFUSED",
            "Refused before mail-source or Gmail reads.",
          );
        },
        () =>
          commitPurchaseImport(
            ctx.db,
            commitPurchaseImportInput.parse({
              _runExecution: {
                runId: started.runId,
                operationId: "speed-commit-refused-precedence",
              },
              prepareOperationId: prepared.operationId,
              resolutions: [
                {
                  stableOrderId: "speed-order-1",
                  stableLineId: "line-1",
                  resolution: { kind: "new" },
                },
              ],
            }),
            runActor,
            recipientDecision,
          ),
      ),
    ).rejects.toThrow("Refused before mail-source or Gmail reads.");
    expect(r2Get).toHaveBeenCalledTimes(0);
    r2Get.mockRestore();
  });

  it("ranks parallel prepareProductCandidates deterministically and short-circuits empty principal lines", async () => {
    const { seller } = await seedWorld();
    const empty = await prepareProductCandidates(ctx.db, seller.id, [
      {
        title: "Sales tax",
        amount: 1.5,
        quantity: 1,
        lineKind: "tax",
        costType: "services",
      },
    ]);
    expect(empty.size).toBe(0);

    const mug = await insertWithShortcode(ctx.db, "product", {
      name: "Northwind MUG742 ceramic mug 350 ml cobalt",
      brandId: seller.id,
      model: "MUG742",
      size: "350 ml",
      color: "cobalt",
    });
    await insertWithShortcode(ctx.db, "product", {
      name: "Northwind MUG742 ceramic mug 500 ml cobalt",
      brandId: seller.id,
      model: "MUG742",
      size: "500 ml",
      color: "cobalt",
    });
    const towel = await insertWithShortcode(ctx.db, "product", {
      name: "Northwind LIN936 cotton tea towel 40x60 cm sage",
      brandId: seller.id,
      model: "LIN936",
      size: "40x60 cm",
      color: "sage",
    });

    const lines = [
      {
        title: "Northwind MUG742 ceramic mug 350 ml cobalt",
        amount: 12,
        quantity: 1,
        lineKind: "principal" as const,
        costType: "materials" as const,
      },
      {
        title: "Northwind LIN936 cotton tea towel 40x60 cm sage",
        amount: 9,
        quantity: 2,
        lineKind: "principal" as const,
        costType: "materials" as const,
      },
    ];
    const first = await prepareProductCandidates(ctx.db, seller.id, lines);
    const second = await prepareProductCandidates(ctx.db, seller.id, lines);
    expect(first.get(lines[0]!)?.[0]?.productId).toBe(mug.shortcode);
    expect(first.get(lines[1]!)?.[0]?.productId).toBe(towel.shortcode);
    expect([...first.values()]).toEqual([...second.values()]);
  });

  it("marks the Products a delegated Mail commit accepts", async () => {
    const { seller } = await seedWorld();
    const brand = await insertWithShortcode(ctx.db, "vendor", {
      name: "Northwind",
    });
    const mug = await insertWithShortcode(ctx.db, "product", {
      name: "Northwind MUG742 ceramic mug 350 ml cobalt",
      brandId: brand.id,
      model: "MUG742",
      size: "350 ml",
      color: "cobalt",
    });
    const plain = {
      amount: 12,
      quantity: 1,
      lineKind: "principal" as const,
      costType: "materials" as const,
    };
    const productUrl = "https://northwind.example/mug";
    const proven = {
      ...plain,
      title: "Northwind MUG742 ceramic mug 350 ml cobalt",
      brand: "Northwind",
      model: "MUG742",
      size: "350 ml",
      color: "cobalt",
      productUrl,
    };
    const similar = {
      ...plain,
      title: "Northwind ceramic mug cobalt",
      productUrl,
    };
    const { productUrl: _url, ...unkeyed } = similar;
    // Its own number may belong to a Product this preparation did not look up.
    const numbered = { ...proven, itemNumber: "NW-7" };
    const marks = await prepareProductCandidates(ctx.db, seller.id, [
      proven,
      similar,
      unkeyed,
      numbered,
    ]);
    const accepts = [proven, similar, unkeyed, numbered].map(
      (line) =>
        marks.get(line)?.find(({ productId }) => productId === mug.shortcode)
          ?.mailCommitAccepts,
    );
    expect(accepts).toEqual([true, false, true, false]);
  });

  it("marks only the Product that owns a line's SKU", async () => {
    const { seller } = await seedWorld();
    const brand = await insertWithShortcode(ctx.db, "vendor", {
      name: "Northwind",
    });
    const name = "Northwind LIN936 cotton tea towel 40x60 cm sage";
    const identity = {
      brandId: brand.id,
      model: "LIN936",
      size: "40x60 cm",
      color: "sage",
    };
    const owner = await insertWithShortcode(ctx.db, "product", {
      name: "Northwind tea towel",
      brandId: brand.id,
    });
    const rival = await insertWithShortcode(ctx.db, "product", {
      name,
      ...identity,
    });
    const line = {
      title: name,
      amount: 9,
      quantity: 1,
      sku: "NWTOWEL936",
      lineKind: "principal" as const,
      costType: "materials" as const,
    };
    const source = await resolveVendorProductIdentifierSource(ctx.db, {
      vendorId: seller.id,
      urls: [],
    });
    await getDb(ctx.db).transaction((tx) =>
      tx.insert(entityExternalId).values({
        entityId: owner.id,
        entityKind: "product",
        source,
        kind: "retailer_sku",
        externalId: line.sku,
        isPrimary: true,
      }),
    );
    const candidates = (
      await prepareProductCandidates(ctx.db, seller.id, [line])
    ).get(line);
    const mark = (code: string) =>
      candidates?.find(({ productId }) => productId === code)
        ?.mailCommitAccepts;
    expect(mark(owner.shortcode)).toBe(true);
    expect(mark(rival.shortcode)).toBe(false);
  });
});
