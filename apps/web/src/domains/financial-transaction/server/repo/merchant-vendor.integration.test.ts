import type { PurchaseShortcode } from "@cubby/schemas/identifiers";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createUploadedImageRecord } from "~/domains/image/server/repo/image";
import { executeEntity } from "~/server/entity-kernel/execute";
import { listAuditLog } from "~/server/generic/audit-log/operations/audit-log.server";
import {
  createTestKernelContext,
  deleteThroughKernel,
} from "~/server/testing/entity-kernel";
import { insertEntityAttachments } from "~/server/testing/repo.fixtures";

import { updateFinancialTransaction } from "./financial-transaction";

describe("merchant vendor on a transaction", () => {
  const ctx = withTestDb();

  const mkVendor = (name: string) => createRepoEntity(ctx, "vendor", { name });
  const mkPurchase = async (vendorId: string) =>
    (
      await createRepoEntity(ctx, "purchase", {
        vendorId,
        date: "2026-08-10",
      })
    ).output;
  const mkAccount = async () =>
    (
      await createRepoEntity(ctx, "financialAccount", {
        name: "Synthetic Checking",
        identity: { kind: "cash" },
      })
    ).output;
  const mkCharge = async (
    accountId: string,
    purchases: readonly PurchaseShortcode[],
  ) =>
    (
      await createRepoEntity(ctx, "financialTransaction", {
        accountId,
        kind: "purchase",
        status: "posted",
        postedDate: "2026-08-10",
        amount: 20 * purchases.length,
        merchant: "SYNTHETIC ATM",
        allocations: purchases.map((purchaseId) => ({
          purchaseId,
          amount: 20,
          confirmsMerchant: true,
        })),
      })
    ).output;

  it("keeps the one confirmed vendor when a charge stops being spending", async () => {
    const account = await mkAccount();
    const bank = (await mkVendor("Synthetic ATM Bank")).output;
    const shop = (await mkVendor("Synthetic Shop")).output;
    const release = async (
      vendorIds: readonly string[],
      data: { merchantVendorId?: null } = {},
    ) => {
      const purchases = [];
      for (const id of vendorIds) purchases.push((await mkPurchase(id)).id);
      const charge = await mkCharge(account.id, purchases);
      return updateFinancialTransaction(
        ctx.db,
        charge.id,
        { kind: "account_transfer", allocations: [], ...data },
        ctx.actor,
      );
    };

    const kept = (await release([bank.id])).output;
    expect(kept).toMatchObject({
      merchantVendorId: bank.id,
      purchaseId: null,
    });
    const { entries } = await listAuditLog(ctx.db, {
      entityId: kept.id,
      limit: 20,
    });
    expect(
      entries.filter(
        ({ changes }) => changes?.merchantVendorId?.to === bank.id,
      ),
    ).toHaveLength(1);
    // Silence keeps it; an explicit null, or two vendors, leaves none.
    expect(
      (await release([bank.id], { merchantVendorId: null })).output
        .merchantVendorId,
    ).toBeNull();
    expect(
      (await release([bank.id, shop.id])).output.merchantVendorId,
    ).toBeNull();
  });

  it("holds a named vendor against deletion and follows its merge", async () => {
    const account = await mkAccount();
    const bank = (await mkVendor("Synthetic ATM Bank")).output;
    const survivor = (await mkVendor("Synthetic Bank")).output;
    const withdrawal = (
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: account.id,
        kind: "account_transfer",
        status: "posted",
        postedDate: "2026-08-10",
        amount: 20,
        merchantVendorId: bank.id,
      })
    ).output;
    expect(withdrawal.merchantVendorId).toBe(bank.id);

    await expect(
      deleteThroughKernel(ctx.db, ctx.actor, "vendor", [bank.id]),
    ).rejects.toMatchObject({ reason: "ENTITY_DELETE_BLOCKED" });
    await executeEntity(createTestKernelContext(ctx.db, ctx.actor), {
      action: "merge",
      entity: "vendor",
      data: { keepId: survivor.id, mergeIds: [bank.id] },
    });
    const read = await updateFinancialTransaction(
      ctx.db,
      withdrawal.id,
      { notes: "after the merge" },
      ctx.actor,
    );
    expect(read.output.merchantVendorId).toBe(survivor.id);
  });

  it("shows a deleted purchase's vendor logo in the change history", async () => {
    const bank = await mkVendor("Synthetic ATM Bank");
    const logo = await createUploadedImageRecord(ctx.db, {
      key: `images/${crypto.randomUUID()}.jpg`,
      filename: "logo.jpg",
      contentType: "image/jpeg",
      size: 100,
    });
    await insertEntityAttachments(ctx.db, {
      entityId: bank.entityId,
      role: "logo",
      imageId: logo.id,
    });
    const purchase = await mkPurchase(bank.output.id);
    await deleteThroughKernel(ctx.db, ctx.actor, "purchase", [purchase.id]);

    const { entries } = await listAuditLog(ctx.db, {
      entityId: purchase.id,
      limit: 10,
    });
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries)
      expect(entry.displayImage?.url).toContain(logo.key);
  });
});
