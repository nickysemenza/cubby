import type { ReportBlock } from "@cubby/schemas/entity-report";
import type { ProjectId, PurchaseId } from "@cubby/schemas/identifiers";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import {
  moneyToMinor,
  nullableWholeCentToMinor,
} from "@cubby/schemas/values/money";
import { eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { updatePurchaseEventWhere } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  sourceObservationColumns,
  sourceObservationFrom,
} from "~/domains/transaction-import/server/repo/source-observation-state";
import { updateSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-transaction-record";
import { recordSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-transaction-record";
import { resolveOccurrenceAccountForManualAcceptance } from "~/domains/transaction-import/server/repo/source-transaction-record.fixtures";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  entityLink,
  purchase as purchaseTable,
  sourceTransactionRecord,
  transactionImport,
  transactionImportRecord,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { linkValues } from "~/server/generic/entity-links/repo/entity-links";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { buildEntityReport, buildEntityReports } from ".";

const records = (blocks: ReportBlock[]) =>
  blocks.find(
    (block): block is Extract<ReportBlock, { kind: "records" }> =>
      block.kind === "records",
  );
/** The sentence a finance section opens with. */
const verdict = (blocks: ReportBlock[]) =>
  blocks.find(
    (block): block is Extract<ReportBlock, { kind: "note" }> =>
      block.kind === "note",
  )?.text;
/** "$1,234.50" or "$48.50 of $91.00" as the cents of its first figure. */
const centsOf = (text: string) =>
  Math.round(Number.parseFloat(text.replace(/[$,]/g, "")) * 100);
const paidFrom = (blocks: ReportBlock[]) =>
  blocks.find(
    (block): block is Extract<ReportBlock, { kind: "records" }> =>
      block.kind === "records" && block.key === "paid-from",
  );
const stats = (blocks: ReportBlock[]) =>
  blocks.find(
    (block): block is Extract<ReportBlock, { kind: "stats" }> =>
      block.kind === "stats",
  );

/**
 * The finance detail slots against real rows. What a fake cannot show: the project groups
 * really add up to `SUM(Expense.cost)` to the cent, a charge split across two purchases shows
 * each purchase only its slice, and a verdict carries the shared label.
 */
describe("finance entity reports", () => {
  const ctx = withTestDb("mcp");

  const makePurchase = async (label: string, statedTotal: number | null) => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: `Report fixture ${label}`,
    });
    return insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-01",
      statedTotal: statedTotal === null ? null : moneyToMinor(statedTotal),
    });
  };
  const addLine = (
    purchaseId: PurchaseId,
    name: string,
    cost: number,
    extra: {
      projectId?: ProjectId;
      lineKind?: "tax";
      costType?: "services";
    } = {},
  ) =>
    insertWithShortcode(ctx.db, "expense", {
      purchaseId,
      name,
      cost: nullableWholeCentToMinor(cost),
      date: "2026-09-01",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      future: false,
      ...extra,
    });
  const report = (
    slot: Parameters<typeof buildEntityReport>[1]["slot"],
    id: string,
  ) =>
    buildEntityReport(
      ctx.db,
      { slot, scope: { kind: "record", id: id } },
      async () => null,
      ctx.actor,
    ).then((result) => result.blocks);

  it("separates retained observations from accepted-owner transaction booking", async () => {
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic report cash",
      identity: { kind: "cash" },
      // No source alias: intake would book every row on import (ADR 0036),
      // and this report needs rows left unbooked.
    });
    const input = recordSourceTransactionRecordsInput.parse({
      import: {
        source: "monarch",
        label: "synthetic-report.csv",
        fingerprint: "synthetic-report-first",
        observedAt: "2026-09-02T00:00:00Z",
        rowCountDeclared: 5,
      },
      rows: [25, 40, 12, 5, 9].map((amount, index) => ({
        rowPosition: index + 1,
        providerTransactionId: `synthetic-record-${index}`,
        providerAccountId: "synthetic-account",
        providerData: {
          id: `synthetic-record-${index}`,
          account_id: "synthetic-account",
        },
        accountDescriptor: "Synthetic report cash",
        statementDate: "2026-09-01",
        providerAmount: -amount,
        rawDescription: `SYNTHETIC REPORT ${index}`,
      })),
    });
    const first = await recordSourceTransactionRecords(
      ctx.db,
      input,
      ctx.actor,
    );
    if (!first.batchId) throw new Error("Expected a retained synthetic import");
    const originals = await getDb(ctx.db)
      .select(sourceObservationColumns)
      .from(sourceObservationFrom)
      .where(eq(sourceTransactionRecord.batchId, first.batchId));
    const original = originals.find(
      (row) => row.providerTransactionId === "synthetic-record-0",
    );
    if (!original)
      throw new Error("Expected the original synthetic observation");
    const revised = await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          ...input.import,
          fingerprint: "synthetic-report-revision",
          observedAt: "2026-09-03T00:00:00Z",
          rowCountDeclared: 1,
        },
        rows: [
          {
            ...input.rows[0],
            providerNotes: "Synthetic revision",
            providerData: {
              id: "synthetic-record-0",
              account_id: "synthetic-account",
              revision: 2,
            },
          },
        ],
      }),
      ctx.actor,
    );
    if (!revised.batchId)
      throw new Error("Expected a retained synthetic revision");
    const [revision] = await getDb(ctx.db)
      .select(sourceObservationColumns)
      .from(sourceObservationFrom)
      .where(eq(sourceTransactionRecord.batchId, revised.batchId));
    const firstBatchId = first.batchId;
    const [collection] = await getDb(ctx.db)
      .select()
      .from(transactionImport)
      .where(eq(transactionImport.id, firstBatchId))
      .limit(1);
    if (!revision || !collection)
      throw new Error("Expected retained synthetic evidence");
    await updateSourceTransactionRecords(
      ctx.db,
      {
        selector: {
          source: original.source,
          externalIds: [original.externalId],
        },
        data: { supersededByExternalId: revision.externalId },
      },
      ctx.actor,
    );
    const vendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic report shop",
    });
    const purchase = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-09-01",
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: purchase.output.id,
      name: "Synthetic booked service",
      cost: 12,
      date: "2026-09-01",
      costType: "services",
      trade: "other",
      lineKind: "principal",
      lineBasis: "allocation",
    });
    for (const row of originals.filter(
      (row) => row.providerTransactionId !== "synthetic-record-4",
    )) {
      const retained = row.id === original.id ? revision : row;
      await resolveOccurrenceAccountForManualAcceptance(
        ctx.db,
        retained.id,
        account.output.id,
      );
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: account.output.id,
        amount: row.amount,
        kind:
          row.providerTransactionId === "synthetic-record-1"
            ? "account_transfer"
            : row.providerTransactionId === "synthetic-record-3"
              ? "other"
              : "purchase",
        status: "observed",
        transactionDate: "2026-09-01",
        purchaseId:
          row.providerTransactionId === "synthetic-record-2"
            ? purchase.output.id
            : null,
        sourceRefs: [
          { source: retained.source, externalId: retained.chargeKey },
        ],
      });
    }
    const before = await report(
      "transactionImport.reconciliation-summary",
      collection.shortcode,
    );
    expect(stats(before)?.figures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "Matched", value: 3 }),
        expect.objectContaining({ label: "Unmatched", value: 1 }),
      ]),
    );
    // Historical membership can retain several revisions of one charge; intake
    // refuses that shape for new collections, so model the preserved roster here.
    await getDb(ctx.db)
      .insert(transactionImportRecord)
      .values({ importId: first.batchId, statementRowId: revision.id });
    const blocks = await report(
      "transactionImport.reconciliation-summary",
      collection.shortcode,
    );
    expect(stats(blocks)?.figures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "Matched", value: 4 }),
        expect.objectContaining({ label: "Unmatched", value: 1 }),
      ]),
    );
    expect(
      blocks.find(
        (block) =>
          block.kind === "stats" && block.title === "Matched transactions",
      ),
    ).toMatchObject({
      figures: expect.arrayContaining([
        { label: "Unbooked", icon: "account", value: 1, format: "count" },
        { label: "Booked", icon: "account", value: 1, format: "count" },
        {
          label: "No expense needed",
          icon: "account",
          value: 1,
          format: "count",
        },
        { label: "Not sorted yet", icon: "account", value: 1, format: "count" },
      ]),
    });
    expect(blocks.filter((block) => block.kind === "stats").at(1)).toEqual(
      before.filter((block) => block.kind === "stats").at(1),
    );
  });

  it("allocates a purchase's whole expense total across its project groups", async () => {
    const [kitchen, garden] = await Promise.all([
      insertWithShortcode(ctx.db, "project", { name: "Kitchen report" }),
      insertWithShortcode(ctx.db, "project", { name: "Garden report" }),
    ]);
    const purchase = await makePurchase("allocation", 70.07);
    await Promise.all([
      addLine(purchase.id, "Faucet", 30.01, { projectId: kitchen.id }),
      addLine(purchase.id, "Hose", 20.02, { projectId: garden.id }),
      addLine(purchase.id, "Loose parts", 10.03),
      addLine(purchase.id, "Tax", 10.01, {
        lineKind: "tax",
        costType: "services",
      }),
    ]);

    const blocks = await report(
      "purchase.project-allocation",
      purchase.shortcode,
    );

    expect(stats(blocks)?.figures[0]).toMatchObject({
      label: "Items + shared charges",
      value: 70.07,
      format: "money",
    });
    const items = records(blocks)?.rows ?? [];
    const cents = items.reduce(
      (sum, item) => sum + centsOf(item.trailing ?? "$0"),
      0,
    );
    // Conservation: spend is SUM(Expense.cost); the groups only attribute it.
    expect(cents).toBe(7007);
    expect(items.map((item) => item.title).sort()).toEqual([
      "Garden report",
      "Kitchen report",
      "Unassigned",
    ]);
    expect(items.find((item) => item.title === "Unassigned")?.id).toBeNull();
  });

  it("says once how far the expenses are from the paperwork", async () => {
    const purchase = await makePurchase("reconciliation", 100);
    await addLine(purchase.id, "Half of it", 50);

    const blocks = await report("purchase.reconciliation", purchase.shortcode);

    expect(verdict(blocks)).toBe(
      "The expenses come to $50 less than the stated total. Check the expenses, the stated total and any refunds.",
    );
    expect(stats(blocks)?.figures).toMatchObject([
      { label: "Expenses", value: 50 },
      { label: "Stated total", value: 100 },
      { label: "Short by", value: 50 },
    ]);
    expect(records(blocks)?.verbs?.map((verb) => verb.id)).toEqual([
      "assignLinePerson",
      "linkExpenses",
      "linkProducts",
    ]);
  });

  // Vendor reconciliation, displayed spend and incurred settlement deliberately
  // use different ledgers. A narrow reader must not substitute one for another.
  it("keeps refund verdicts and signed spend fresh across duplicate finance slots", async () => {
    const purchase = await makePurchase("signed refunds", 100);
    await addLine(purchase.id, "Vendor net", 80);
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: purchase.id,
      name: "Household contribution",
      cost: -10000n,
      economicRole: "reimbursement",
      date: "2026-09-01",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      future: false,
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: purchase.id,
      name: "Future unpriced contribution",
      cost: null,
      economicRole: "reimbursement",
      date: "2026-09-01",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      future: true,
    });
    const account = await createRepoEntity(ctx, "financialAccount");
    const transaction = async (status: "pending" | "posted") =>
      createRepoEntity(ctx, "financialTransaction", {
        accountId: account.output.id,
        kind: "refund",
        status,
        postedDate: status === "posted" ? "2026-09-02" : null,
        transactionDate: "2026-09-01",
        amount: -20,
        allocations: [{ purchaseId: purchase.shortcode, amount: -20 }],
      });
    await transaction("pending");
    expect(
      verdict(await report("purchase.reconciliation", purchase.shortcode)),
    ).toContain("$20 less than the stated total");
    // Posted evidence, not merely a pending refund, explains the vendor gap.
    await transaction("posted");
    const slots = [
      "purchase.financial-settlement",
      "purchase.reconciliation",
      "purchase.project-allocation",
    ] as const;
    const repeated = await buildEntityReports(
      ctx.db,
      { id: purchase.shortcode, slots: [...slots, ...slots].reverse() },
      async () => null,
      ctx.actor,
    );
    expect(repeated.reports.map(({ slot }) => slot)).toEqual(
      [...slots, ...slots].reverse(),
    );
    for (const { slot, report: result } of repeated.reports)
      expect(result.blocks).toEqual(await report(slot, purchase.shortcode));
    expect(
      verdict(await report("purchase.reconciliation", purchase.shortcode)),
    ).toBe(
      "The vendor expenses come to $20 less than the stated total. Refunds explain the difference. With reimbursements, the expense lines come to −$20.",
    );
    expect(
      stats(await report("purchase.project-allocation", purchase.shortcode))
        ?.figures[0]?.value,
    ).toBe(-20);
    const settlement = await report(
      "purchase.financial-settlement",
      purchase.shortcode,
    );
    // The sentence gives the verdict and the amount; the figures are only the working.
    expect(verdict(settlement)).toContain("$20 less than the expenses");
    expect(stats(settlement)?.figures).toMatchObject([
      { label: "Posted", value: -20 },
      { label: "Including pending", value: -40 },
    ]);
    await addLine(purchase.id, "New vendor expense", 20);
    expect(
      verdict(await report("purchase.reconciliation", purchase.shortcode)),
    ).toBe(
      "The vendor expenses add up to the stated total. With reimbursements, the expense lines come to $0.",
    );
    expect(
      stats(await report("purchase.reconciliation", purchase.shortcode)),
    ).toBeUndefined();
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: purchase.id,
      name: "Incurred unpriced",
      cost: null,
      date: "2026-09-01",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      future: false,
    });
    expect(
      verdict(
        await report("purchase.financial-settlement", purchase.shortcode),
      ),
    ).not.toContain("than the expenses");
  });

  it("rejects missing and deleted purchase identities for every finance slot", async () => {
    const purchase = await makePurchase("deleted identity", null);
    await updatePurchaseEventWhere(
      ctx.db,
      "purchase",
      { deletedAt: new Date() },
      eq(purchaseTable.id, purchase.id),
    );
    for (const slot of [
      "purchase.reconciliation",
      "purchase.project-allocation",
      "purchase.financial-settlement",
    ] as const) {
      await expect(report(slot, purchase.shortcode)).rejects.toThrow(
        /not found/i,
      );
      await expect(report(slot, "PUR-0000")).rejects.toThrow(/not found/i);
    }
  });

  it("keeps the other reports of a batch when one fails", async () => {
    const purchase = await makePurchase("one report fails", 10);
    await addLine(purchase.id, "Only line", 10);
    const read = (
      slots: Parameters<typeof buildEntityReports>[1]["slots"],
      id: string = purchase.shortcode,
    ) =>
      buildEntityReports(
        ctx.db,
        { id, slots },
        // Only the runs report asks who is looking.
        () => Promise.reject(new Error("Synthetic member read failure")),
        ctx.actor,
      );
    const out = await read(["purchase.runs", "purchase.project-allocation"]);
    expect(out.reports.map(({ slot }) => slot)).toEqual([
      "purchase.project-allocation",
    ]);
    expect(out.failures).toMatchObject([
      { slot: "purchase.runs", message: "Synthetic member read failure" },
    ]);
    await expect(read(["purchase.runs"])).rejects.toThrow(
      "Synthetic member read failure",
    );
    await expect(
      read(["purchase.project-allocation"], "PUR-0000"),
    ).rejects.toThrow(/not found/i);
  });

  it("fails the whole batch when the caller is refused, whatever else happened", async () => {
    const purchase = await makePurchase("refused caller", 10);
    const read = (id: string) =>
      buildEntityReports(
        ctx.db,
        { id, slots: ["purchase.project-allocation", "purchase.runs"] },
        () =>
          Promise.reject(
            createAppError(
              "HOUSEHOLD_MEMBER_REQUIRED",
              "Synthetic membership refusal",
            ),
          ),
        ctx.actor,
      );
    // Beside a report that was built, and behind an earlier ordinary failure.
    for (const id of [purchase.shortcode, "PUR-0000"])
      await expect(read(id)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("shows each purchase only its slice of a charge that settled two orders", async () => {
    const first = await makePurchase("settle-first", 42.5);
    const second = await makePurchase("settle-second", 48.5);
    const account = await createRepoEntity(ctx, "financialAccount");
    await createRepoEntity(ctx, "financialTransaction", {
      accountId: account.output.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-09-02",
      transactionDate: "2026-09-01",
      merchant: "Report Hardware",
      amount: 91,
      allocations: [
        { purchaseId: first.shortcode, amount: 42.5 },
        { purchaseId: second.shortcode, amount: 48.5 },
      ],
    });

    const blocks = await report(
      "purchase.financial-settlement",
      second.shortcode,
    );
    const items = records(blocks)?.rows ?? [];
    expect(items).toHaveLength(1);
    expect(items[0]?.trailing).toBe("$48.50 of $91");
    // The account is already on the transaction, so it is not listed again.
    expect(paidFrom(blocks)).toBeUndefined();
  });

  it("names the paying account of an order with no transactions yet", async () => {
    const purchase = await makePurchase("paid from", 30);
    await addLine(purchase.id, "Only line", 30);
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic paying card",
    });
    expect(
      paidFrom(
        await report("purchase.financial-settlement", purchase.shortcode),
      ),
    ).toBeUndefined();
    await getDb(ctx.db)
      .insert(entityLink)
      .values(
        linkValues(
          "purchasePaymentAccount",
          purchase.id,
          await resolveOrThrow(ctx.db, "financialAccount", account.output.id),
        ),
      );
    expect(
      paidFrom(
        await report("purchase.financial-settlement", purchase.shortcode),
      )?.rows,
    ).toMatchObject([
      {
        entity: "financialAccount",
        id: account.output.id,
        title: "Synthetic paying card",
      },
    ]);
  });

  it("says one gap once when the bank agrees with the paperwork", async () => {
    const purchase = await makePurchase("bank agrees", 100);
    await addLine(purchase.id, "Known line", 90);
    const account = await createRepoEntity(ctx, "financialAccount");
    await createRepoEntity(ctx, "financialTransaction", {
      accountId: account.output.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-09-02",
      transactionDate: "2026-09-01",
      merchant: "Report Hardware",
      amount: 100,
      allocations: [{ purchaseId: purchase.shortcode, amount: 100 }],
    });
    expect(
      verdict(await report("purchase.reconciliation", purchase.shortcode)),
    ).toBe(
      "The expenses come to $10 less than the stated total. The linked bank transactions match the stated total, so check the expenses.",
    );
    // Both on one page: the settlement leaves the gap to the reconciliation.
    const together = await buildEntityReports(
      ctx.db,
      {
        id: purchase.shortcode,
        slots: ["purchase.reconciliation", "purchase.financial-settlement"],
      },
      async () => null,
      ctx.actor,
    );
    expect(
      together.reports.map(({ report: { blocks } }) =>
        blocks.some(
          (block) => block.kind === "note" && block.tone === "warning",
        ),
      ),
    ).toEqual([true, false]);
    // Alone, nothing else has said it.
    expect(
      verdict(
        await report("purchase.financial-settlement", purchase.shortcode),
      ),
    ).toContain("$10 more than the expenses");

    const lookedUpBy = (viewer: Parameters<typeof buildEntityReports>[2]) =>
      buildEntityReports(
        ctx.db,
        {
          id: purchase.shortcode,
          slots: ["purchase.financial-settlement", "purchase.reconciliation"],
        },
        viewer,
        ctx.actor,
      );
    // The held-page lookup fails after the comparison: the gap is still said, once.
    const unchecked = await lookedUpBy(() =>
      Promise.reject(new Error("Synthetic member read failure")),
    );
    expect(unchecked.failures).toBeUndefined();
    const notes = unchecked.reports.flatMap(({ report: { blocks } }) =>
      blocks.flatMap((block) => (block.kind === "note" ? [block] : [])),
    );
    expect(notes.filter(({ tone }) => tone === "warning")).toMatchObject([
      { text: expect.stringContaining("$10 less than the stated total") },
    ]);
    expect(notes).toContainEqual({
      kind: "note",
      text: "Couldn't check whether a page of this order is waiting for you.",
    });
    await expect(
      lookedUpBy(() =>
        Promise.reject(
          createAppError(
            "HOUSEHOLD_MEMBER_REQUIRED",
            "Synthetic membership refusal",
          ),
        ),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  const reimburse = (purchaseId: PurchaseId, cost: bigint) =>
    insertWithShortcode(ctx.db, "expense", {
      purchaseId,
      name: "Invented repayment",
      cost,
      economicRole: "reimbursement",
      date: "2026-09-01",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      future: false,
    });

  it("leaves a reimbursement out of the gap, as the verdict does", async () => {
    const matched = await makePurchase("matched, repaid", 100);
    await addLine(matched.id, "All of it", 100);
    await reimburse(matched.id, -3000n);
    const matchedBlocks = await report(
      "purchase.reconciliation",
      matched.shortcode,
    );
    expect(verdict(matchedBlocks)).toBe(
      "The vendor expenses add up to the stated total. With reimbursements, the expense lines come to $70.",
    );
    expect(stats(matchedBlocks)).toBeUndefined();

    const short = await makePurchase("short, repaid", 100);
    await addLine(short.id, "Known line", 90);
    await reimburse(short.id, -3000n);
    const shortBlocks = await report(
      "purchase.reconciliation",
      short.shortcode,
    );
    expect(verdict(shortBlocks)).toBe(
      "The vendor expenses come to $10 less than the stated total. Check the expenses, the stated total and any refunds. With reimbursements, the expense lines come to $60.",
    );
    expect(stats(shortBlocks)?.figures).toMatchObject([
      { label: "Vendor expenses", value: 90 },
      { label: "Stated total", value: 100 },
      { label: "Short by", value: 10 },
    ]);
  });

  it("gives a foreign purchase's gap in the currency it was stated in", async () => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Report fixture foreign",
    });
    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-01",
      statedTotal: moneyToMinor(110),
      sourceCurrency: "EUR",
      sourceStatedTotalMinor: 10000,
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: purchase.id,
      name: "Known line",
      cost: 8800n,
      sourceCurrency: "EUR",
      sourceCostMinor: 8000,
      date: "2026-09-01",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      future: false,
    });
    const blocks = await report("purchase.reconciliation", purchase.shortcode);
    expect(verdict(blocks)).toContain("€20 less than the stated total");
    expect(stats(blocks)?.figures.slice(0, 3)).toMatchObject([
      { label: "Expenses", text: "€80" },
      { label: "Stated total", text: "€100" },
      { label: "Short by", text: "€20" },
    ]);
  });
});
