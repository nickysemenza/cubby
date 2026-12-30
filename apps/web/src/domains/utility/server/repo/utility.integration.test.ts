import { recordUtilityInput } from "@cubby/schemas/utility";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";

import { readUtilityBills, recordUtility } from "./utility";

const ctx = withTestDb();

it("reloads a period without duplicates and checks bills against complete readings", async () => {
  const vendor = await insertWithShortcode(ctx.db, "vendor", {
    name: "Synthetic Utility",
  });
  const party = await createRepoEntity(ctx, "ledgerParty", {
    name: "Synthetic payer",
    kind: "member",
  });
  const { output: account } = await createRepoEntity(ctx, "vendorAccount", {
    vendorId: vendor.shortcode,
    ledgerPartyId: party.output.id,
  });
  const input = (overrides: object = {}) =>
    recordUtilityInput.parse({
      days: [
        { stream: "electricity", date: "2026-01-01", value: 4 },
        { stream: "electricity", date: "2026-01-02", value: 6 },
        { stream: "gas", date: "2026-01-01", value: 1 },
      ],
      bills: [
        {
          vendorAccountId: account.id,
          statementDate: "2026-01-05",
          dueDate: null,
          amount: 30,
          purchaseId: null,
          lines: [
            { service: "electricity", quantity: 10, amount: 35.5 },
            { service: "gas", quantity: 2, amount: -5.5 },
          ].map((line) => ({
            ...line,
            periodStart: "2026-01-01",
            periodEnd: "2026-01-02",
          })),
        },
      ],
      ...overrides,
    });
  const first = { inserted: 3, changed: 0, unchanged: 0 };
  expect((await recordUtility(ctx.db, input({ dryRun: true }))).days).toEqual(
    first,
  );
  expect((await recordUtility(ctx.db, input())).days).toEqual(first);
  expect(await recordUtility(ctx.db, input())).toMatchObject({
    days: { inserted: 0, changed: 0, unchanged: 3 },
    bills: { inserted: 0, changed: 0, unchanged: 1 },
  });
  const read = await readUtilityBills(ctx.db, {});
  expect(read.bills).toHaveLength(1);
  expect(read.bills[0]!.lines.map((line) => line.check.status)).toEqual([
    "match",
    "no_readings",
  ]);
  expect(read.bills[0]!.lines[1]?.check.note).toContain(
    "Missing readings for 2026-01-02.",
  );

  await recordUtility(
    ctx.db,
    input({
      days: [{ stream: "electricity", date: "2026-01-02", value: 7 }],
      bills: [],
    }),
  );
  expect(
    (await readUtilityBills(ctx.db, {})).bills[0]!.lines[0]!.check,
  ).toMatchObject({ status: "differs", measured: 11 });

  await expect(
    recordUtility(
      ctx.db,
      input({
        days: [{ stream: "electricity_peak", date: "2026-01-02", value: 8 }],
        bills: [],
        dryRun: true,
      }),
    ),
  ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });

  const elsewhere = await createRepoEntity(ctx, "purchase", {
    vendorId: (
      await insertWithShortcode(ctx.db, "vendor", { name: "Synthetic Shop" })
    ).shortcode,
    date: "2026-01-06",
  });
  const [bill] = input().bills;
  await expect(
    recordUtility(
      ctx.db,
      input({ bills: [{ ...bill, purchaseId: elsewhere.output.id }] }),
    ),
  ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });
});
