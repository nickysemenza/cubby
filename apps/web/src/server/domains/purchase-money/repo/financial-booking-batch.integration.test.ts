import {
  financialBookingBatchInput,
  financialBookingBatchPreviewInput,
  type FinancialBookingPreview,
} from "@cubby/schemas/financial-booking";
import { and, eq, isNull } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  financialTransaction,
  financialTransactionAllocation,
} from "~/server/db/schema";
import { updateSeedBankTransaction } from "~/server/domains/financial-transaction/repo/bank.fixtures";
import { createAppError } from "~/server/errors/app-error";

import {
  commitFinancialBookingBatch,
  previewFinancialBookingBatch,
} from "./financial-booking-batch";

/** A transaction code whose commit fails after validation passed, to prove rollback. */
const failure = vi.hoisted(() => ({ transactionId: null as string | null }));
vi.mock(
  "~/server/domains/purchase-money/repo/financial-booking",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("~/server/domains/purchase-money/repo/financial-booking")
      >();
    return {
      ...actual,
      commitFinancialBooking: (
        ...args: Parameters<typeof actual.commitFinancialBooking>
      ) => {
        if (args[1].transactionId === failure.transactionId)
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            "Synthetic write failure",
          );
        return actual.commitFinancialBooking(...args);
      },
    };
  },
);

describe("atomic booking batch", () => {
  const ctx = withTestDb();

  async function fixture() {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic batch vendor",
    });
    const owner = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic batch member",
      kind: "member",
    });
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic batch cash",
      identity: { kind: "cash" },
      ledgerPartyId: owner.output.id,
    });
    const charge = async (amount: number) =>
      (
        await createRepoEntity(ctx, "financialTransaction", {
          accountId: account.output.id,
          kind: "purchase",
          status: "posted",
          amount,
          postedDate: "2026-09-01",
          merchant: "Synthetic batch vendor",
        })
      ).output.id;
    const allocations = async (code: string) =>
      getDb(ctx.db)
        .select({ amountMinor: financialTransactionAllocation.amountMinor })
        .from(financialTransactionAllocation)
        .innerJoin(
          financialTransaction,
          eq(
            financialTransaction.id,
            financialTransactionAllocation.transactionId,
          ),
        )
        .where(
          and(
            eq(financialTransaction.shortcode, code),
            isNull(financialTransactionAllocation.deletedAt),
          ),
        );
    const preview = async (codes: string[]) => {
      const previewed = await previewFinancialBookingBatch(
        ctx.db,
        financialBookingBatchPreviewInput.parse({
          items: codes.map((transactionId) => ({
            transactionId,
            vendorId: vendor.shortcode,
          })),
        }),
      );
      return previewed;
    };
    const ready = (previewed: Awaited<ReturnType<typeof preview>>) =>
      financialBookingBatchInput.parse({
        items: previewed.items.map((item) => {
          if (item.status !== "ready") throw new Error(item.reason);
          return item.preview;
        }),
      });
    return { vendor, charge, allocations, preview, ready };
  }

  it("books every reviewed item under one lock, reports timings and replays", async () => {
    const { charge, allocations, preview, ready } = await fixture();
    const codes = [await charge(12.34), await charge(56.78)];
    const previewed = await preview(codes);
    expect(previewed.ready).toBe(true);

    const result = await commitFinancialBookingBatch(
      ctx.db,
      ready(previewed),
      ctx.actor,
    );
    expect(result.status).toBe("committed");
    expect(result.items.map((item) => item.outcome)).toEqual([
      "booked",
      "booked",
    ]);
    expect(result.lock).toMatchObject({
      waitMs: expect.any(Number),
      holdMs: expect.any(Number),
    });
    expect(result.lock!.holdMs).toBeGreaterThan(0);
    expect(await allocations(codes[0]!)).toEqual([{ amountMinor: 1234n }]);
    expect(await allocations(codes[1]!)).toEqual([{ amountMinor: 5678n }]);

    const again = await commitFinancialBookingBatch(
      ctx.db,
      ready(previewed),
      ctx.actor,
    );
    expect(again.status).toBe("committed");
    expect(again.items.map((item) => item.outcome)).toEqual([
      "replayed",
      "replayed",
    ]);
    expect(await allocations(codes[0]!)).toEqual([{ amountMinor: 1234n }]);
  });

  it("refuses the whole batch before any write when one item went stale", async () => {
    const { charge, allocations, preview, ready } = await fixture();
    const codes = [await charge(10), await charge(20)];
    const reviewed = ready(await preview(codes));
    // An out-of-band edit after review.
    await updateSeedBankTransaction(ctx.db, codes[1]!, {
      merchant: "Synthetic edited merchant",
    });

    const result = await commitFinancialBookingBatch(
      ctx.db,
      reviewed,
      ctx.actor,
    );
    expect(result.status).toBe("refused");
    expect(result.items).toMatchObject([
      { outcome: "not_attempted", reason: null },
      { outcome: "refused", reason: expect.stringMatching(/preview it again/) },
    ]);
    expect(await allocations(codes[0]!)).toEqual([]);
    expect(await allocations(codes[1]!)).toEqual([]);
  });

  it("rolls back earlier writes when a later item fails mid-batch", async () => {
    const { charge, allocations, preview, ready } = await fixture();
    const codes = [await charge(11), await charge(22), await charge(33)];
    const reviewed = ready(await preview(codes));
    failure.transactionId = codes[1]!;
    try {
      const result = await commitFinancialBookingBatch(
        ctx.db,
        reviewed,
        ctx.actor,
      );
      expect(result.status).toBe("rolled_back");
      expect(result.items).toMatchObject([
        { outcome: "rolled_back", purchaseId: null },
        { outcome: "refused", reason: "Synthetic write failure" },
        { outcome: "not_attempted" },
      ]);
      expect(result.lock).not.toBeNull();
    } finally {
      failure.transactionId = null;
    }
    for (const code of codes) expect(await allocations(code)).toEqual([]);

    // The same reviewed batch still commits once the failure clears.
    const retried = await commitFinancialBookingBatch(
      ctx.db,
      reviewed,
      ctx.actor,
    );
    expect(retried.status).toBe("committed");
  });

  it("refuses shared state and oversized batches without taking the lock", async () => {
    const { charge, preview, ready } = await fixture();
    const code = await charge(5);
    const previewed = await preview([code, code]);
    expect(previewed.ready).toBe(false);
    expect(previewed.items.every((item) => item.status === "refused")).toBe(
      true,
    );
    const single = ready(await preview([code]));
    const result = await commitFinancialBookingBatch(
      ctx.db,
      { items: [single.items[0]!, single.items[0]!] },
      ctx.actor,
    );
    expect(result).toMatchObject({ status: "refused", lock: null });

    const item: FinancialBookingPreview = single.items[0]!;
    expect(
      financialBookingBatchInput.safeParse({
        items: Array.from({ length: 26 }, () => item),
      }).success,
    ).toBe(false);
  });
});
