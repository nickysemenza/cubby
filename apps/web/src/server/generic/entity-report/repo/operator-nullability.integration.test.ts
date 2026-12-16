import type { Entity } from "@cubby/schemas/entity";
import {
  entityReportInput,
  entityReportOut,
  type EntityReportOut,
} from "@cubby/schemas/entity-report";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { unwrapDb } from "~/server/db/helpers/core";
import { externalSource } from "~/server/db/schema";
import { createImageFixture } from "~/server/testing/repo.fixtures";

import { buildEntityReport } from "./index";

/**
 * Every domain `<entity>.operator` inspector over a record whose optional columns are all
 * NULL, parsed through the public `entityReportOut`. A raw-SQL row schema that declares a
 * nullable column non-null, or a report that emits a shape the contract refuses, fails here
 * instead of as a production 500. Synthetic only: invented names, ids and amounts.
 */
describe("operator reports over maximally-null records", () => {
  const ctx = withTestDb();

  const operatorReport = async (
    entity: Entity,
    code: string,
  ): Promise<EntityReportOut> =>
    entityReportOut.parse(
      await buildEntityReport(
        ctx.db,
        entityReportInput.parse({
          slot: `${entity}.operator`,
          scope: { kind: "record", id: code },
        }),
        async () => null,
        ctx.actor,
      ),
    );

  async function seedSparseRecords() {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic sparse member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const [product, vendor, recipe, shipment, image, account, batch] =
      await Promise.all([
        insertWithShortcode(ctx.db, "product", {
          name: "Synthetic sparse product",
        }),
        insertWithShortcode(ctx.db, "vendor", {
          name: "Synthetic sparse vendor",
        }),
        insertWithShortcode(ctx.db, "recipe", {
          name: "Synthetic sparse recipe",
        }),
        insertWithShortcode(ctx.db, "shipment", {
          name: "Synthetic sparse box",
        }),
        createImageFixture(ctx.db, "synthetic-sparse-image", {
          status: "PENDING",
        }),
        insertWithShortcode(ctx.db, "financialAccount", {
          name: "Synthetic sparse account",
          identity: { kind: "cash" },
          ledgerPartyId: null,
        }),
        unwrapDb(ctx.db)
          .insert(externalSource)
          .values({ slug: "synthetic-sparse", label: "Synthetic sparse" })
          .onConflictDoNothing()
          .then(() =>
            insertWithShortcode(ctx.db, "transactionImport", {
              source: "synthetic-sparse",
              label: "Synthetic sparse import",
              fingerprint: "synthetic-sparse-import",
            }),
          ),
      ]);
    // A provider record's first revision is its own event.
    const recordId = parseEntityId(
      "sourceTransactionRecord",
      crypto.randomUUID(),
    );
    const [purchase, transaction, sourceRecord, shopOrder, email] =
      await Promise.all([
        insertWithShortcode(ctx.db, "purchase", { vendorId: vendor.id }),
        seedBankTransaction(ctx.db, {
          accountId: account.id,
          kind: "other",
          status: "observed",
          amount: 1200n,
        }),
        insertWithShortcode(ctx.db, "sourceTransactionRecord", {
          id: recordId,
          eventId: recordId,
          // The weakest identity a head record may carry: no provider id or position.
          identityKind: "reviewed",
          identityScope: "synthetic-sparse",
          source: "synthetic-sparse",
          batchId: batch.id,
          accountDescriptor: "Synthetic sparse descriptor",
          statementDate: "2026-01-01",
          amount: 1200n,
          providerAmount: 1200n,
          rawDescription: "Synthetic sparse line",
          factFingerprint: "synthetic-sparse-fact",
        }),
        insertWithShortcode(ctx.db, "shopOrder", {
          ledgerPartyId: member.id,
          shopOrderId: "synthetic-sparse-order",
          source: "shopify",
          displayName: "#SPARSE",
          rawPayload: {},
        }),
        insertWithShortcode(ctx.db, "email", {
          ledgerPartyId: member.id,
          mailboxId: "synthetic-sparse-mailbox",
          messageId: "synthetic-sparse-message",
          checksum: "e".repeat(64),
          status: "pending",
        }),
      ]);
    const codes: ReadonlyArray<readonly [Entity, string]> = [
      ["product", product.shortcode],
      ["vendor", vendor.shortcode],
      ["recipe", recipe.shortcode],
      ["shipment", shipment.shortcode],
      ["image", image.shortcode],
      ["purchase", purchase.shortcode],
      ["financialTransaction", transaction.shortcode],
      ["sourceTransactionRecord", sourceRecord.shortcode],
      ["shopOrder", shopOrder.shortcode],
      ["email", email.shortcode],
    ];
    return codes;
  }

  it("parses every domain inspector against the public report contract", async () => {
    const codes = await seedSparseRecords();
    for (const [entity, code] of codes) {
      const report = await operatorReport(entity, code);
      // The deep inspector ran past its live-row read rather than short-circuiting.
      const notes = report.blocks.flatMap((block) =>
        block.kind === "note" ? [block.text] : [],
      );
      expect(notes, `${entity}.operator`).not.toContainEqual(
        expect.stringMatching(/is deleted/iu),
      );
      expect(report.operator, `${entity}.operator`).toBeDefined();
    }
  });

  it("reads a Product whose kind is unset", async () => {
    const product = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic kindless product",
      kind: null,
    });
    const report = await operatorReport("product", product.shortcode);
    expect(report.operator?.summary).toContain("No images");
    expect(
      report.blocks.some(
        (block) => block.kind === "records" && block.key === "operator:food",
      ),
    ).toBe(false);
  });
});
