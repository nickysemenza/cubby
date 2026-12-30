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
 * A set of domain `<entity>.operator` inspectors over records whose optional columns are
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
    const codes: ReadonlyArray<readonly [Entity, string, string]> = [
      ["product", product.shortcode, "operator:images"],
      ["vendor", vendor.shortcode, "operator:logo"],
      ["recipe", recipe.shortcode, "operator:source"],
      ["shipment", shipment.shortcode, "operator:carrier"],
      ["image", image.shortcode, "operator:integrity"],
      ["purchase", purchase.shortcode, "operator:settlement"],
      ["financialTransaction", transaction.shortcode, "operator:account"],
      ["sourceTransactionRecord", sourceRecord.shortcode, "operator:claim"],
      ["shopOrder", shopOrder.shortcode, "operator:parcels"],
      ["email", email.shortcode, "operator:pipeline"],
    ];
    return codes;
  }

  it("parses sparse records through their domain inspectors", async () => {
    const codes = await seedSparseRecords();
    for (const [entity, code, domainBlock] of codes) {
      const report = await operatorReport(entity, code);
      const notes = report.blocks.flatMap((block) =>
        block.kind === "note" ? [block.text] : [],
      );
      expect(notes, `${entity}.operator`).not.toContainEqual(
        expect.stringMatching(/is deleted/iu),
      );
      expect(report.operator, `${entity}.operator`).toBeDefined();
      expect(report.blocks, `${entity}.operator`).toContainEqual(
        expect.objectContaining({ key: domainBlock }),
      );
    }
  });

  it("parses the sparse Meal operator report without a message intake receipt", async () => {
    const meal = await insertWithShortcode(ctx.db, "meal", {
      date: "2026-09-13",
    });
    const report = await operatorReport("meal", meal.shortcode);
    expect(report.operator).toBeDefined();
    expect(report.blocks).toContainEqual(
      expect.objectContaining({ key: "operator:audit" }),
    );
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
