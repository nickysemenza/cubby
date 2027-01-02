import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { fieldResolutionSchema } from "@cubby/schemas/field-resolution";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { itemizationExpectation } from "@cubby/schemas/purchase-evidence-policy";
import { runTargetOutcomeReceipt } from "@cubby/schemas/run-fields";
import type { VendorSpendingProfile } from "@cubby/schemas/spending-classification";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { sql, eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { taxonomyId } from "tooling/test/product-category-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import { expenseSpendingCategoryResolutionSql } from "~/domains/expense/server/repo/expense-category-resolution";
import { updateBankTransactionsWhere } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { updatePurchaseEventWhere } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { insertPurchaseEventRows } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { setFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { runFieldFillJob } from "~/server/ai/fields/fill-job";
import { unwrapDb, getDb } from "~/server/db/helpers/core";
import {
  expense,
  purchase,
  qualitySnapshot,
  run,
  runOperation,
} from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { explainField } from "~/server/generic/field-explanation/operations/field-explanation.server";
import {
  evidenceBlock,
  type Step,
} from "~/server/generic/field-explanation/repo/evidence-presentation";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

describe("derived field explanations against canonical records", () => {
  const ctx = withTestDb();

  const context = () =>
    entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );

  async function explainExpenseCategory(line: {
    id: string;
    shortcode: string;
  }) {
    const result = await unwrapDb(ctx.db).execute(
      sql`
      SELECT ${expenseSpendingCategoryResolutionSql("e")} AS resolution
      FROM "Expense" e WHERE e.id=${line.id} AND e."deletedAt" IS NULL`,
      "objects",
    );
    const canonical = fieldResolutionSchema.parse(result[0]?.resolution);
    const explanation = await explainField(context(), {
      entityKind: "expense",
      entityId: parseShortcodeFor("expense", line.shortcode),
      field: "spendingCategoryId",
      surface: "list",
    });
    expect(fieldValueOf(explanation.envelope)).toEqual(canonical.value);
    expect(explanation).not.toHaveProperty("resolution");
    expect(explanation).not.toHaveProperty("derived");
    return explanation;
  }

  async function categoryContextFixture(profile: VendorSpendingProfile) {
    const mapped = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic grocery mapping",
    });
    const contextual = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic dining context",
    });
    const deliberate = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic deliberate purpose",
    });
    const category = await insertWithShortcode(ctx.db, "productCategory", {
      name: "Synthetic prepared food",
      parentId: taxonomyId("food"),
      spendingCategoryMode: "mapped",
      spendingCategoryId: mapped.id,
    });
    const productRecord = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic food item",
        categoryId: parseShortcodeFor("productCategory", category.shortcode),
      }),
      ctx.actor,
    );
    const product = { id: productRecord.entityId, shortcode: productRecord.id };
    const vendorRecord = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic category context vendor",
      spendingProfile: profile,
      defaultSpendingCategoryId: parseShortcodeFor(
        "spendingCategory",
        contextual.shortcode,
      ),
    });
    const vendor = {
      id: vendorRecord.entityId,
      shortcode: vendorRecord.output.id,
    };
    const purchaseRecord = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorRecord.output.id,
      spendingCategoryId: parseShortcodeFor(
        "spendingCategory",
        deliberate.shortcode,
      ),
    });
    const purchase = {
      id: purchaseRecord.entityId,
      shortcode: purchaseRecord.output.id,
    };
    const lineRecord = await createRepoEntity(ctx, "expense", {
      name: "Synthetic category context line",
      trade: "other",
      lineKind: "principal",
      date: "2026-09-01",
      cost: 8,
      costType: "materials",
      productId: productRecord.id,
      purchaseId: purchaseRecord.output.id,
    });
    const line = { id: lineRecord.entityId, shortcode: lineRecord.output.id };
    return {
      mapped,
      contextual,
      deliberate,
      category,
      product,
      vendor,
      purchase,
      line,
    };
  }

  // Category explanation must follow the SQL owner's eligibility even for
  // assigned alternatives that lose to context, a block, or a stored reference.
  it.each([
    { profile: "restaurant", contextWins: true },
    { profile: "mixed_retail", contextWins: false },
  ] satisfies { profile: VendorSpendingProfile; contextWins: boolean }[])(
    "explains $profile food context versus retail category mapping",
    async ({ profile, contextWins }) => {
      const f = await categoryContextFixture(profile);
      const explanation = await explainExpenseCategory(f.line);
      expect(explanation.resolutionEvidence?.chain.rows.at(-1)).toMatchObject({
        title: "Matching expense overrides",
        state: { kind: "skipped", label: "No eligible match" },
      });
      const evidence = explanation.resolutionEvidence;
      const excluded = evidence?.chain.rows.findIndex(
        (row) =>
          row.id === (contextWins ? f.category.shortcode : f.vendor.shortcode),
      );
      expect(
        evidence?.steps?.find((step) => step.rowIndex === excluded)?.effect,
      ).toBe("fallback");
      expect(fieldValueOf(explanation.envelope)).toBe(
        contextWins ? f.contextual.shortcode : f.mapped.shortcode,
      );
      expect(explanation.resolutionEvidence?.fallbackSource?.entityId).toBe(
        contextWins ? f.vendor.shortcode : f.category.shortcode,
      );
      expect(
        explanation.resolutionEvidence?.chain.rows.find(
          (row) => row.title === "Vendor food context",
        )?.state,
      ).toEqual(
        contextWins
          ? { kind: "done", label: "Used" }
          : { kind: "skipped", label: "Not applicable to this line" },
      );
      expect(
        explanation.resolutionEvidence?.chain.rows.find(
          (row) => row.id === f.category.shortcode,
        )?.state,
      ).toEqual(
        contextWins
          ? { kind: "skipped", label: "Not applicable to this line" }
          : { kind: "done", label: "Used" },
      );
      expect(
        explanation.resolutionEvidence?.chain.rows.find(
          (row) => row.id === f.purchase.shortcode,
        )?.state,
      ).toEqual({ kind: "skipped", label: "Evaluated · overridden" });
    },
  );

  it("retains the deciding priority and every observation beyond the old display limit", async () => {
    const observed = Array.from({ length: 51 }, (_, i) => ({
      label: `Fact ${i}`,
      entity: null,
      value: i,
    }));
    const steps: Step[] = Array.from({ length: 52 }, (_, i) => ({
      title: `Source ${i}`,
      ref: null,
      assigned: i === 51,
      value: i === 51 ? "materials" : null,
      decision: {
        source: "fixture",
        reason: i === 51 ? "assigned" : "not_set",
        effect: i === 51 ? "used" : "fallback",
        observed: i === 51 ? observed : [],
      },
    }));
    const result = await evidenceBlock(
      ctx.db,
      "expense",
      "costType",
      steps,
      51,
      null,
    );
    expect(result.chain.rows).toHaveLength(52);
    expect(result.chain.rows.at(-1)?.state?.label).toBe("Used");
    expect(result.steps?.at(-1)).toMatchObject({
      rowIndex: 51,
      effect: "used",
      observed,
    });
    expect(result.coverage?.omitted).toBe(0);
  });

  it("keeps vendor predictions separate from the saved profile and default on both surfaces", async () => {
    const vendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic hardware store",
    });
    const category = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic hardware",
    });
    const fields = ["spendingProfile", "defaultSpendingCategoryId"];
    await runFieldFillJob(
      ctx.db,
      { entity: "vendor", recordId: vendor.entityId, fields },
      {
        produce: async ({ field }) => ({
          proposal: {
            value:
              field === "spendingProfile" ? "single_category" : category.id,
            label: null,
            confidence: 0.96,
            runnerUp: null,
          },
          outcome: "synthetic",
        }),
      },
    );
    for (const surface of ["list", "detail"] as const)
      for (const field of fields) {
        const result = await explainField(context(), {
          entityKind: "vendor",
          entityId: parseShortcodeFor("vendor", vendor.output.id),
          field,
          surface,
        });
        expect(result.origin).toMatchObject({
          apply: "review",
          guess: {
            value:
              field === "spendingProfile"
                ? "single_category"
                : category.shortcode,
          },
        });
        expect(fieldValueOf(result.envelope)).toBe(
          field === "spendingProfile" ? "unspecified" : null,
        );
      }
  });

  it("refuses a field with no declared explanation as a bad request", async () => {
    const vendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic unexplained vendor",
    });
    await expect(
      explainField(context(), {
        entityKind: "vendor",
        entityId: parseShortcodeFor("vendor", vendor.output.id),
        field: "name",
        surface: "list",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      reason: "EXPLAIN_TARGET_UNSUPPORTED",
      message: "vendor.name has no declared explanation",
    });
  });

  it("explains a blocked mapping without suppressing a deliberate Purchase fallback", async () => {
    const f = await categoryContextFixture("restaurant");
    const blocked = await insertWithShortcode(ctx.db, "productCategory", {
      name: "Synthetic blocked food mapping",
      parentId: f.category.id,
      spendingCategoryMode: "blocked",
    });
    await setFieldsFixture(ctx.db, "product", f.product.id, {
      categoryId: blocked.id,
    });
    const explanation = await explainExpenseCategory(f.line);
    expect(fieldValueOf(explanation.envelope)).toBe(f.deliberate.shortcode);
    expect(explanation.resolutionEvidence?.fallbackSource?.entityId).toBe(
      f.purchase.shortcode,
    );
    expect(
      explanation.resolutionEvidence?.chain.rows.find(
        (row) => row.id === blocked.shortcode,
      ),
    ).toMatchObject({ trailing: "Blocked", state: { kind: "skipped" } });
    expect(
      explanation.resolutionEvidence?.chain.rows.find(
        (row) => row.id === f.category.shortcode,
      ),
    ).toMatchObject({
      trailing: "Synthetic grocery mapping",
      state: { kind: "skipped" },
    });
    const vendorRows =
      explanation.resolutionEvidence?.chain.rows.filter(
        (row) => row.entity === "vendor",
      ) ?? [];
    expect(vendorRows.length).toBeGreaterThan(0);
    expect(
      vendorRows.every(
        (row) => row.state?.label === "Not applicable to this line",
      ),
    ).toBe(true);
    expect(
      explanation.resolutionEvidence?.chain.rows.find(
        (row) => row.id === f.purchase.shortcode,
      )?.state?.kind,
    ).toBe("done");
  });

  it("keeps a retained Product reference ineligible for merchant fallback after soft deletion", async () => {
    const f = await categoryContextFixture("food_retail");
    await updatePurchaseEventWhere(
      ctx.db,
      "purchase",
      { spendingCategoryId: null },
      sql`id=${f.purchase.id}`,
    );
    const live = await explainExpenseCategory(f.line);
    expect(fieldValueOf(live.envelope)).toBe(f.mapped.shortcode);
    expect(
      live.resolutionEvidence?.chain.rows.find(
        (row) => row.title === "Vendor default without a Product",
      )?.state,
    ).toEqual({ kind: "skipped", label: "Not applicable to this line" });
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "Product" SET "deletedAt"=CURRENT_TIMESTAMP WHERE id=${f.product.id}`,
    );
    const deleted = await explainExpenseCategory(f.line);
    expect(fieldValueOf(deleted.envelope)).toBeNull();
    expect(deleted.resolutionEvidence?.fallbackSource).toBeNull();
    expect(
      deleted.resolutionEvidence?.chain.rows.find(
        (row) => row.title === "Vendor default without a Product",
      )?.state,
    ).toEqual({ kind: "skipped", label: "Not applicable to this line" });
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { productId: null },
      sql`id=${f.line.id}`,
    );
    const absent = await explainExpenseCategory(f.line);
    expect(fieldValueOf(absent.envelope)).toBe(f.contextual.shortcode);
    expect(absent.resolutionEvidence?.fallbackSource?.entityId).toBe(
      f.vendor.shortcode,
    );
    expect(
      absent.resolutionEvidence?.chain.rows.find(
        (row) => row.title === "Vendor default without a Product",
      )?.state?.kind,
    ).toBe("done");
  });

  it("explains unresolved receipt roles without inheriting assigned category alternatives", async () => {
    const f = await categoryContextFixture("restaurant");
    const unresolved = await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic unresolved receipt role",
      lineKind: "unclassified",
      date: "2026-09-01",
      cost: 100n,
      costType: "materials",
      purchaseId: f.purchase.id,
    });
    const explanation = await explainExpenseCategory(unresolved);
    expect(explanation.envelope.result).toMatchObject({
      kind: "live",
      decision: { outcome: { kind: "empty", reason: "not_applicable" } },
    });
    expect(explanation.resolutionEvidence?.fallbackSource).toBeNull();
    expect(
      explanation.resolutionEvidence?.chain.rows.find(
        (row) => row.id === f.purchase.shortcode,
      ),
    ).toMatchObject({
      trailing: "Synthetic deliberate purpose",
      state: { kind: "skipped", label: "Not applicable to this line" },
    });
    expect(
      explanation.resolutionEvidence?.chain.rows.some(
        (row) => row.state?.kind === "done",
      ),
    ).toBe(false);
  });

  it("explains mixed adjustment shares through each contributing principal", async () => {
    const project = await insertWithShortcode(ctx.db, "project", {
      name: "Synthetic shared project",
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic share supplier",
    });
    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      orderId: "SYNTHETIC-SHARES",
      vendorId: vendor.id,
      defaultProjectId: project.id,
      defaultTrade: "plumbing",
    });
    const first = await insertWithShortcode(ctx.db, "expense", {
      name: "Fixture first principal",
      purchaseId: purchase.id,
      lineKind: "principal",
      date: "2026-09-01",
      cost: 3000n,
      trade: "building",
      costType: "materials",
    });
    const second = await insertWithShortcode(ctx.db, "expense", {
      name: "Fixture second principal",
      purchaseId: purchase.id,
      lineKind: "principal",
      date: "2026-09-01",
      cost: 1000n,
      trade: "plumbing",
      costType: "services",
    });
    const adjustment = await insertWithShortcode(ctx.db, "expense", {
      name: "Fixture shared shipping",
      purchaseId: purchase.id,
      lineKind: "shipping",
      date: "2026-09-01",
      cost: 800n,
      costType: "materials",
    });
    const explanation = await explainField(context(), {
      entityKind: "expense",
      entityId: parseShortcodeFor("expense", adjustment.shortcode),
      field: "trade",
      surface: "list",
    });
    expect(explanation.envelope.result).toMatchObject({
      kind: "live",
      decision: { provenance: { kind: "allocated" } },
    });
    expect(explanation.resolutionEvidence?.outcome).toBe("mixed");
    for (const block of explanation.resolutionEvidence?.contributors ?? []) {
      const used = block.steps?.find((step) => step.effect === "used");
      expect(used?.rowIndex).toBeGreaterThan(0);
      expect(block.chain.rows[used!.rowIndex]?.state?.kind).toBe("done");
    }
    expect(
      explanation.resolutionEvidence?.contributors
        ?.map((block) => block.chain.rows[0]?.id)
        .sort(),
    ).toEqual([first.shortcode, second.shortcode].sort());
    expect(
      explanation.resolutionEvidence?.contributors
        ?.flatMap((block) => block.chain.rows[0]?.lines ?? [])
        .map((line) => line.text)
        .sort(),
    ).toEqual([
      "$2 share · $10 item cost · Incomplete",
      "$6 share · $30 item cost · Incomplete",
    ]);
    const projects = await explainField(context(), {
      entityKind: "expense",
      entityId: parseShortcodeFor("expense", adjustment.shortcode),
      field: "projectId",
      surface: "list",
    });
    expect(fieldValueOf(projects.envelope)).toBeNull();
    expect(projects.resolutionEvidence?.outcome).toBe("resolved");
    expect(
      projects.resolutionEvidence?.contributors?.map(
        (block) => block.chain.rows[0]?.trailing,
      ),
    ).toEqual(["Synthetic shared project", "Synthetic shared project"]);

    await updateExpense(ctx.db, first.shortcode, { trade: null }, ctx.actor);
    const refreshed = await explainField(context(), {
      entityKind: "expense",
      entityId: parseShortcodeFor("expense", adjustment.shortcode),
      field: "trade",
      surface: "list",
    });
    expect(fieldValueOf(refreshed.envelope)).toBe("plumbing");
    expect(refreshed.resolutionEvidence?.outcome).toBe("resolved");
    expect(
      (
        await getDb(ctx.db)
          .select({ trade: expense.trade })
          .from(expense)
          .where(eq(expense.id, first.id))
          .limit(1)
      )[0],
    ).toEqual({ trade: null });
  });

  it("shows a reimbursement's stored policy as overridden rather than unset", async () => {
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic reimbursement account",
      identity: { kind: "cash" },
    });
    const transaction = await insertWithShortcode(
      ctx.db,
      "financialTransaction",
      {
        accountId: account.id,
        amount: moneyToMinor(-10),
        kind: "income",
        status: "posted",
        postedDate: "2026-09-01",
        itemizationExpectation: "required",
      },
    );
    await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic reimbursed booking",
      lineKind: "principal",
      cost: -1000n,
      date: "2026-09-01",
      costType: "materials",
      trade: "other",
      economicRole: "reimbursement",
      lineBasis: "allocation",
      bookingTransactionCode: transaction.shortcode,
    });
    const explanation = await explainField(context(), {
      entityKind: "financialTransaction",
      entityId: parseShortcodeFor(
        "financialTransaction",
        transaction.shortcode,
      ),
      field: "itemizationExpectation",
      surface: "list",
    });
    expect(explanation.envelope).toMatchObject({
      current: {
        assignment: { kind: "value", value: "required" },
        controls: { kind: "readonly", reason: "allocated" },
      },
      result: {
        kind: "live",
        decision: {
          outcome: { kind: "value", value: "not_expected" },
          provenance: { kind: "allocated" },
        },
      },
    });
    expect(explanation.resolutionEvidence?.chain.rows[1]).toMatchObject({
      trailing: "Expected",
      state: { kind: "skipped", label: "Evaluated · overridden" },
    });
  });

  it("explains full linked policies behind transaction overrides and reviewed reimbursement", async () => {
    const category = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic transaction policy category",
      itemizationExpectation: "not_expected",
    });
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic linked policy account",
      identity: { kind: "cash" },
    });
    const transaction = await insertWithShortcode(
      ctx.db,
      "financialTransaction",
      {
        accountId: account.id,
        amount: moneyToMinor(2),
        kind: "purchase",
        status: "posted",
        postedDate: "2026-09-01",
        spendingCategoryId: category.id,
      },
    );
    const explain = () =>
      explainField(context(), {
        entityKind: "financialTransaction",
        entityId: parseShortcodeFor(
          "financialTransaction",
          transaction.shortcode,
        ),
        field: "itemizationExpectation",
        surface: "list",
      });
    const unlinked = await explain();
    expect(fieldValueOf(unlinked.envelope)).toBe("not_expected");
    expect(
      unlinked.resolutionEvidence?.chain.rows.find(
        (row) => row.title === "Linked Purchase policies",
      ),
    ).toMatchObject({ id: null, state: { kind: "skipped", label: "Not set" } });
    const supplier = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic linked policy vendor",
    });
    const purchaseRecord = await createRepoEntity(ctx, "purchase", {
      vendorId: supplier.output.id,
      orderId: "SYNTHETIC-LINKED-REQUIRED",
      itemizationExpectation: "required",
    });
    const purchase = {
      id: purchaseRecord.entityId,
      shortcode: purchaseRecord.output.id,
    };
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: transaction.id,
      purchaseId: purchase.id,
      amountMinor: moneyToMinor(1),
    });
    const single = await explain();
    expect(single.envelope.result).toMatchObject({
      kind: "live",
      decision: {
        outcome: { kind: "value", value: "required" },
        provenance: {
          kind: "inherited",
          source: { entityId: purchase.shortcode },
        },
      },
    });
    expect(
      single.resolutionEvidence?.chain.rows.find(
        (row) => row.title === "Linked Purchase policies",
      ),
    ).toMatchObject({
      id: purchase.shortcode,
      trailing: "Expected",
      state: { kind: "done" },
    });
    const secondRecord = await createRepoEntity(ctx, "purchase", {
      vendorId: supplier.output.id,
      orderId: "SYNTHETIC-LINKED-UNKNOWN",
      itemizationExpectation: "unknown",
    });
    const second = {
      id: secondRecord.entityId,
      shortcode: secondRecord.output.id,
    };
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: transaction.id,
      purchaseId: second.id,
      amountMinor: moneyToMinor(1),
    });
    const multiple = await explain();
    expect(multiple.envelope.result).toMatchObject({
      kind: "live",
      decision: {
        outcome: { kind: "value", value: "required" },
        provenance: { kind: "default", source: null },
      },
    });
    expect(
      multiple.resolutionEvidence?.chain.rows.find(
        (row) => row.title === "Linked Purchase policies",
      ),
    ).toMatchObject({
      id: null,
      trailing: "Expected",
      state: { kind: "done" },
    });
    await updateBankTransactionsWhere(
      ctx.db,
      { itemizationExpectation: itemizationExpectation.enum.unknown },
      sql`id=${transaction.id}`,
    );
    const overridden = await explain();
    expect(overridden.envelope).toMatchObject({
      current: { assignment: { kind: "value", value: "unknown" } },
      result: {
        kind: "live",
        decision: {
          outcome: { kind: "value", value: "unknown" },
          provenance: { kind: "own" },
        },
      },
    });
    expect(
      overridden.resolutionEvidence?.chain.rows.find(
        (row) => row.title === "Linked Purchase policies",
      ),
    ).toMatchObject({
      id: null,
      trailing: "Expected",
      state: { kind: "skipped", label: "Evaluated · overridden" },
    });
    await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic linked policy reimbursement",
      lineKind: "principal",
      cost: -200n,
      date: "2026-09-01",
      costType: "materials",
      economicRole: "reimbursement",
      lineBasis: "allocation",
      bookingTransactionCode: transaction.shortcode,
    });
    const reimbursed = await explain();
    expect(reimbursed.envelope).toMatchObject({
      current: { controls: { kind: "readonly", reason: "allocated" } },
      result: {
        kind: "live",
        decision: {
          outcome: { kind: "value", value: "not_expected" },
          provenance: { kind: "allocated" },
        },
      },
    });
    expect(
      reimbursed.resolutionEvidence?.chain.rows.find(
        (row) => row.title === "Linked Purchase policies",
      ),
    ).toMatchObject({
      id: null,
      trailing: "Expected",
      state: { kind: "skipped", label: "Evaluated · overridden" },
    });
  });

  it("ignores retired check keys left in stored QualitySnapshot rows when explaining dataQuality", async () => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic retired-key vendor",
    });
    const order = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-01",
      statedTotal: moneyToMinor(25),
    });
    await publishQualityFixtures(ctx.db, "purchase");
    await unwrapDb(ctx.db).execute(sql`
      UPDATE "QualitySnapshot"
      SET checks = checks || '{"retired_legacy_check": "gap"}'::jsonb
      WHERE "entityId" = ${order.id} AND kind = ${"purchase"}`);

    const explained = await explainField(context(), {
      entityKind: "purchase",
      entityId: order.shortcode,
      field: "dataQuality",
      surface: "detail",
    });
    expect(explained.qualityBreakdown).toBeDefined();
    expect(
      explained.qualityBreakdown?.checks.map((c) => c.check),
    ).not.toContain("retired_legacy_check");
  });

  it("never returns a stale 100 from dataQuality explanation for outdated rulesVersion snapshots or mutated Run targets", async () => {
    const db = unwrapDb(ctx.db);
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Explain Member",
      kind: "member",
      userId: ctx.actor.userId,
    });

    // 1. Queued ImageJob with an older rulesVersion snapshot containing old passes.
    const hash = "4".repeat(64);
    const img = await insertWithShortcode(ctx.db, "image", {
      key: "syn/explain-old-job.jpg",
      filename: "syn-explain-old-job.jpg",
      status: "UPLOADED",
      sha256: hash,
      contentType: "image/jpeg",
      size: 512,
    });
    const pendingJob = await insertWithShortcode(ctx.db, "imageJob", {
      imageId: img.id,
      kind: "describe_image",
      lane: "cloud",
      state: "pending",
      sourceContentHash: hash,
      processorRevision: 1,
    });
    await db
      .insert(qualitySnapshot)
      .values({
        entityId: pendingJob.id,
        kind: "imageJob",
        rulesVersion: storedEntryFor("imageJob").rulesVersion - 1,
        checks: {
          image_job_failed: "pass",
          image_job_unexplained_skip: "pass",
        },
        computedAt: new Date("2026-12-01T00:00:00Z"),
      })
      .onConflictDoNothing();

    const explainedJob = await explainField(context(), {
      entityKind: "imageJob",
      entityId: pendingJob.shortcode,
      field: "dataQuality",
      surface: "detail",
    });
    expect(explainedJob.qualityBreakdown).toMatchObject({
      score: null,
      status: "not_assessed",
      blankReason: "waiting",
    });
    expect(fieldValueOf(explainedJob.envelope)).toMatchObject({
      score: null,
      status: "not_assessed",
    });

    // 2. Old Run with an older rulesVersion snapshot containing old passes.
    const oldRunId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_import",
      trigger: "manual",
      status: "completed",
      ledgerPartyId: member.id,
      clientKey: `syn-explain-old-run:${crypto.randomUUID()}`,
    });
    const oldRunRow = (
      await db
        .select({ shortcode: run.shortcode })
        .from(run)
        .where(eq(run.id, oldRunId))
    )[0]!;
    await db
      .insert(qualitySnapshot)
      .values({
        entityId: oldRunId,
        kind: "run",
        rulesVersion: storedEntryFor("run").rulesVersion - 1,
        checks: {
          run_attribution: "pass",
          run_timeline: "pass",
          run_target_outcomes: "pass",
        },
        computedAt: new Date("2026-12-01T00:00:00Z"),
      })
      .onConflictDoNothing();

    const explainedOldRun = await explainField(context(), {
      entityKind: "run",
      entityId: oldRunRow.shortcode,
      field: "dataQuality",
      surface: "detail",
    });
    expect(explainedOldRun.qualityBreakdown).toMatchObject({
      score: null,
      status: "not_assessed",
      blankReason: "not_checked",
    });
    expect(fieldValueOf(explainedOldRun.envelope)).toMatchObject({
      score: null,
      status: "not_assessed",
    });

    // 3. Verified Run at current rulesVersion whose target Purchase mutates before
    // the cached QualitySnapshot refreshes: explanation must evaluate live and never return 100.
    const started = new Date("2026-12-10T11:55:00Z");
    const ended = new Date("2026-12-10T12:00:00Z");
    const vendorRecord = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Explain Run Vendor",
    });
    const purchaseRecord = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorRecord.output.id,
      date: "2026-12-01",
      orderId: "SYN-EXPLAIN-ORIG",
      statedTotal: 25,
    });
    const purchaseId = parseEntityId("purchase", purchaseRecord.entityId);
    const verifiedRunId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "purchase_validation",
      trigger: "manual",
      status: "completed",
      ledgerPartyId: member.id,
      clientKey: `syn-explain-verified-run:${crypto.randomUUID()}`,
    });
    await db
      .update(run)
      .set({ startedAt: started, endedAt: ended, status: "completed" })
      .where(eq(run.id, verifiedRunId));
    await db.insert(runOperation).values({
      runId: verifiedRunId,
      operationId: `validate:${purchaseId}`,
      kind: "target_outcome",
      state: "completed",
      inputFingerprint: "3".repeat(64),
      startedAt: started,
      completedAt: ended,
      result: runTargetOutcomeReceipt.parse({
        target: {
          entityKind: "purchase",
          entityId: purchaseId,
          workKey: "validate-explain",
          state: "completed",
          outcome: "updated",
          warning: null,
          diff: { orderId: { to: "SYN-EXPLAIN-ORIG" } },
          completedAt: ended.toISOString(),
          targetFingerprint: "3".repeat(64),
        },
      }),
    });
    await publishQualityFixtures(ctx.db, "run");
    const verifiedRunRow = (
      await db
        .select({ shortcode: run.shortcode })
        .from(run)
        .where(eq(run.id, verifiedRunId))
    )[0]!;

    // While the cached 100 snapshot still agrees with live verification, passing
    // its cached displayedResult must stay current (not get stuck on refresh).
    const explainedFreshRun = await explainField(context(), {
      entityKind: "run",
      entityId: verifiedRunRow.shortcode,
      field: "dataQuality",
      surface: "detail",
    });
    expect(explainedFreshRun.envelope.result.kind).toBe("cached");
    expect(explainedFreshRun.qualityBreakdown).toMatchObject({
      score: 100,
      status: "complete",
    });
    const freshCachedResult =
      explainedFreshRun.envelope.result.kind === "cached"
        ? {
            kind: "cached" as const,
            computedAt: explainedFreshRun.envelope.result.computedAt,
            decision: explainedFreshRun.envelope.result.decision,
          }
        : undefined;
    const explainedFreshWithDisplay = await explainField(context(), {
      entityKind: "run",
      entityId: verifiedRunRow.shortcode,
      field: "dataQuality",
      surface: "detail",
      displayedResult: freshCachedResult,
    });
    expect(explainedFreshWithDisplay.publication?.kind).toBe("current");
    expect(explainedFreshWithDisplay.qualityBreakdown).toMatchObject({
      score: 100,
      status: "complete",
    });

    // Mutate the target Purchase WITHOUT republishing QualitySnapshot.
    await db
      .update(purchase)
      .set({ orderId: "SYN-EXPLAIN-DRIFTED" })
      .where(eq(purchase.id, purchaseId));

    const explainedMutatedRun = await explainField(context(), {
      entityKind: "run",
      entityId: verifiedRunRow.shortcode,
      field: "dataQuality",
      surface: "detail",
    });
    expect(explainedMutatedRun.qualityBreakdown).toMatchObject({
      score: null,
      status: "defect",
      blankReason: "failed",
    });
    expect(fieldValueOf(explainedMutatedRun.envelope)).toMatchObject({
      score: null,
      status: "defect",
    });

    // Even when the caller passes displayedResult carrying the stale cached 100,
    // explainField must replace the envelope with live Run quality and report superseded.
    const explainedWithStaleDisplay = await explainField(context(), {
      entityKind: "run",
      entityId: verifiedRunRow.shortcode,
      field: "dataQuality",
      surface: "detail",
      displayedResult: freshCachedResult,
    });
    expect(explainedWithStaleDisplay.publication?.kind).toBe("superseded");
    expect(fieldValueOf(explainedWithStaleDisplay.envelope)).toMatchObject({
      score: null,
      status: "defect",
    });
    expect(explainedWithStaleDisplay.qualityBreakdown).toBeUndefined();
  });
});
