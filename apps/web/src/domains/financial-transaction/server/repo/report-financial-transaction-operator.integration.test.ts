import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { getDb } from "~/server/db/helpers/core";
import { financialTransactionAllocation } from "~/server/db/schema";
import { insertWithShortcode as insert } from "~/server/generic/shortcode/repo/shortcode-utils";

import { financialTransactionOperatorReport } from "./report-financial-transaction-operator";

const ctx = withTestDb();

it("reports posted-date matches, missing transfer legs, and the full settlement count", async () => {
  const account = await createRepoIdentity(ctx, "financialAccount", {
    name: "Synthetic account",
    identity: { kind: "cash" },
  });
  const party = await createRepoIdentity(ctx, "ledgerParty");
  const counterparty = await createRepoIdentity(ctx, "ledgerParty");
  const vendor = await createRepoIdentity(ctx, "vendor");
  const date = "2026-01-01";
  const transfer = await insert(ctx.db, "ledgerTransfer", {
    fromPartyId: party.entityId,
    toPartyId: counterparty.entityId,
    amount: 21_000n,
    date,
  });
  const charge = await insert(ctx.db, "financialTransaction", {
    accountId: account.entityId,
    kind: "purchase",
    status: "posted",
    postedDate: date,
    amount: 21_000n,
  });
  const out = await insert(ctx.db, "financialTransaction", {
    accountId: account.entityId,
    kind: "account_transfer",
    status: "posted",
    postedDate: date,
    amount: 21_000n,
    ledgerTransferId: transfer.id,
  });
  const candidate = await insert(ctx.db, "purchase", {
    date,
    vendorId: vendor.entityId,
    statedTotal: 21_000n,
  });
  const report = (row: { shortcode: string }) =>
    financialTransactionOperatorReport(ctx.db, row.shortcode);
  const candidates = (await report(charge)).blocks.find(
    (block) => block.kind === "records" && block.key === "operator:candidates",
  );
  const missing = (await report(out)).blocks.find(
    (block) => block.kind === "records" && block.key === "operator:transfer",
  );

  const otherLeg = await insert(ctx.db, "financialTransaction", {
    accountId: account.entityId,
    kind: "account_transfer",
    status: "posted",
    postedDate: date,
    amount: -21_000n,
    ledgerTransferId: transfer.id,
  });
  const paired = (await report(out)).blocks.find(
    (block) => block.kind === "records" && block.key === "operator:transfer",
  );
  const purchases = [candidate];
  for (let index = 1; index < 21; index++) {
    purchases.push(
      await insert(ctx.db, "purchase", { date, vendorId: vendor.entityId }),
    );
  }
  await getDb(ctx.db)
    .insert(financialTransactionAllocation)
    .values(
      purchases.map((purchase) => ({
        transactionId: charge.id,
        purchaseId: purchase.id,
        amountMinor: 1_000n,
      })),
    );
  const settled = await report(charge);
  const allocations = settled.blocks.find(
    (block) => block.kind === "records" && block.key === "operator:settlement",
  );
  expect(candidates).toMatchObject({ rows: [{ id: candidate.shortcode }] });
  expect(missing).toMatchObject({
    footer: "The other leg is not imported yet.",
    rows: [{ entity: "ledgerTransfer", id: transfer.shortcode }],
  });
  expect(paired).toMatchObject({
    rows: [
      { entity: "ledgerTransfer", id: transfer.shortcode },
      { id: otherLeg.shortcode, lines: [{ text: date, tone: "muted" }] },
    ],
  });
  expect(settled.operator?.summary).toContain("settles 21 Purchases");
  expect(allocations?.kind === "records" && allocations.rows).toHaveLength(20);
});
