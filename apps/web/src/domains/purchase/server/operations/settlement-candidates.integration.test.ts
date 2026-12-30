import { financialTransactionRawOut } from "@cubby/schemas/entity-contracts/financialTransaction";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { createRepoIdentity } from "tooling/factories/repo";
import { buildKernelContext } from "tooling/scenarios/context";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { purchaseHandlers } from "~/domains/purchase/server/operations/purchase.server";
import { readPurchase } from "~/domains/purchase/server/repo/purchase";
import { listPurchaseSettlementCandidates } from "~/domains/purchase/server/repo/purchase-settlement-candidates";
import { composeSettlementReview } from "~/domains/purchase/server/repo/purchase-settlement-review";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { loadEntityBinding } from "~/server/entity-kernel/plugins";
import { readPublicEntityRows } from "~/server/generic/derived/service/public-read";
import { systemPrincipal } from "~/server/http/authenticate";

// A review reads its candidates as one set: the statements stay flat as the
// candidate count grows, and the review equals the per-candidate read it
// replaced.
describe("purchase.settlementCandidates", () => {
  const ctx = withTestDb();

  it("reads every candidate in one set with the per-candidate review's output", async () => {
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "cash" },
    });
    const vendor = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic market",
    });
    const target = await createRepoIdentity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-09-01",
      statedTotal: 100,
    });
    const addCandidates = async (count: number, offset: number) => {
      for (let index = offset; index < offset + count; index++)
        await createRepoIdentity(ctx, "financialTransaction", {
          accountId: account.output.id,
          amount: 20 + index,
          kind: "purchase",
          status: "posted",
          postedDate: `2026-09-${String(2 + (index % 20)).padStart(2, "0")}`,
          merchant: index % 2 ? "Synthetic market" : "Synthetic processor",
          rawDescription: `SYNTHETIC ${index}`,
        });
    };
    const context = buildKernelContext(ctx.db, ctx.actor.userId);
    const review = () =>
      withDatabaseOperationMetrics(async (metrics) => {
        const result = await purchaseHandlers.operations.settlementCandidates({
          data: { purchaseId: target.output.id },
          request: {
            principal: systemPrincipal(context),
            headers: new Headers(),
            signal: new AbortController().signal,
          },
        });
        if (!result.ok) throw new Error(result.error.message);
        return { data: result.data, statements: metrics.queryCount };
      });
    // The per-candidate read this replaced, as the reference output.
    const legacy = () =>
      withDatabaseOperationMetrics(async (metrics) => {
        const purchase = (await readPurchase(ctx.db, target.output.id))!;
        const candidates = await listPurchaseSettlementCandidates(
          ctx.db,
          target.output.id,
        );
        const txBinding = await loadEntityBinding("financialTransaction");
        const ranked = await Promise.all(
          candidates.map(async ({ transactionId, ...rank }) => ({
            ...rank,
            transaction: financialTransactionRawOut.parse(
              await txBinding.repository.get(
                context,
                parseShortcodeFor("financialTransaction", transactionId),
              ),
            ),
          })),
        );
        const composed = composeSettlementReview(
          {
            id: target.output.id,
            date: purchase.date,
            statedTotal: purchase.statedTotal,
            sourceCurrency: purchase.sourceCurrency,
            fxStatus: purchase.fxStatus,
          },
          ranked,
        );
        const transactions = await readPublicEntityRows({
          db: ctx.db,
          entity: "financialTransaction",
          projection: "detail",
          rows: composed.candidates.map((candidate) => candidate.transaction),
        });
        return {
          data: {
            advisory: true,
            ...composed,
            candidates: composed.candidates.map((candidate, index) => ({
              ...candidate,
              transaction: transactions[index]!,
            })),
          },
          statements: metrics.queryCount,
        };
      });

    await addCandidates(2, 0);
    const small = await review();
    expect(small.data.candidates).toHaveLength(2);
    await addCandidates(10, 2);
    const large = await review();
    const reference = await legacy();
    expect(large.data.candidates).toHaveLength(12);
    expect(large.data).toEqual(reference.data);
    // Six times the candidates, the same statements; the reference grew.
    expect(large.statements).toBe(small.statements);
    expect(large.statements).toBeLessThan(reference.statements);
  });

  it("words the $1 floor for a small FX estimate", async () => {
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic FX vendor",
    });
    const target = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-01",
      statedTotal: 500n,
      sourceCurrency: "EUR",
      sourceStatedTotalMinor: 450,
      fxStatus: "estimated",
      fxRate: 1.111,
      fxRateDate: "2026-09-01",
    });
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic FX card",
      identity: { kind: "cash" },
    });
    const transaction = await createRepoIdentity(ctx, "financialTransaction", {
      accountId: account.output.id,
      amount: 6,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-09-01",
    });
    const result = await purchaseHandlers.operations.settlementCandidates({
      data: { purchaseId: target.shortcode },
      request: {
        principal: systemPrincipal(
          buildKernelContext(ctx.db, ctx.actor.userId),
        ),
        headers: new Headers(),
        signal: new AbortController().signal,
      },
    });
    if (!result.ok) throw new Error(result.error.message);

    const candidate = result.data.candidates.find(
      (item) => item.transaction.id === transaction.output.id,
    );
    expect(candidate).toMatchObject({
      fxBandMatch: true,
      exactAmount: false,
      nearAmount: false,
    });
    expect(candidate?.lines).toContain(
      "Full or remaining amount within FX tolerance (6%, rounded up to a cent, with a $1 minimum)",
    );
  });
});
