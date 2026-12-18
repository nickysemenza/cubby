import { buildActorContext } from "@cubby/schemas/context";
import {
  entityIdSchema,
  parseShortcodeFor,
  userId,
} from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import {
  type AllocationSnapshot,
  allocationChangeAudits,
  allocationConfirmsMerchant,
} from "./financial-transaction-allocations";

const transactionId = entityIdSchema("financialTransaction").parse(
  "00000000-0000-4000-8000-000000000001",
);
const slice = (suffix: string, amount: number, confirmsMerchant = false) => ({
  purchaseId: entityIdSchema("purchase").parse(
    `00000000-0000-4000-8000-0000000000${suffix}`,
  ),
  purchaseShortcode: parseShortcodeFor("purchase", `PUR-TST${suffix}`),
  amount,
  confirmsMerchant,
});
const snapshot = (rows: ReturnType<typeof slice>[]): AllocationSnapshot =>
  new Map([[transactionId, rows]]);

describe("allocationChangeAudits", () => {
  it("names only the members an edit moved, not the untouched split", () => {
    const digits = "23456789";
    const untouched = Array.from({ length: 40 }, (_, index) =>
      slice(`${digits[Math.floor(index / 8)]}${digits[index % 8]}`, -1, true),
    );
    const { changedTransactionIds, audits } = allocationChangeAudits(
      [transactionId],
      snapshot([...untouched, slice("AA", -5), slice("AB", -3, true)]),
      snapshot([...untouched, slice("AA", -4), slice("AC", -4, true)]),
    );
    expect(changedTransactionIds).toEqual([transactionId]);
    expect(audits).toEqual([
      expect.objectContaining({
        changes: {
          allocations: {
            from: ["PUR-TSTAA:-5.00", "PUR-TSTAB:-3.00"],
            to: ["PUR-TSTAA:-4.00", "PUR-TSTAC:-4.00"],
          },
          merchantConfirmations: { from: ["PUR-TSTAB"], to: ["PUR-TSTAC"] },
        },
      }),
    ]);
  });

  it("records a confirmation flip without an allocation change", () => {
    const { audits } = allocationChangeAudits(
      [transactionId],
      snapshot([slice("AA", -5), slice("AB", -5)]),
      snapshot([slice("AA", -5, true), slice("AB", -5)]),
    );
    expect(audits.map((audit) => audit.changes)).toEqual([
      { merchantConfirmations: { from: [], to: ["PUR-TSTAA"] } },
    ]);
  });

  it("skips a transaction whose allocations did not move", () => {
    const rows = [slice("AA", -5, true), slice("AB", -5)];
    expect(
      allocationChangeAudits([transactionId], snapshot(rows), snapshot(rows)),
    ).toEqual({ changedTransactionIds: [], audits: [] });
  });
});

describe("allocationConfirmsMerchant", () => {
  const actorUserId = userId.parse("user-1");
  const member = buildActorContext(actorUserId, "web");
  const system = buildActorContext(actorUserId, "system");

  it("honors explicit confirmsMerchant: false even when prior allocation was true", () => {
    expect(
      allocationConfirmsMerchant(
        { confirmsMerchant: true },
        { confirmsMerchant: false },
        member,
      ),
    ).toBe(false);
    expect(
      allocationConfirmsMerchant(
        { confirmsMerchant: true },
        { confirmsMerchant: false },
        system,
      ),
    ).toBe(false);
  });

  it("preserves prior true only when confirmsMerchant is omitted (undefined)", () => {
    expect(
      allocationConfirmsMerchant({ confirmsMerchant: true }, {}, system),
    ).toBe(true);
    expect(
      allocationConfirmsMerchant({ confirmsMerchant: false }, {}, system),
    ).toBe(false);
    expect(allocationConfirmsMerchant(undefined, {}, system)).toBe(false);
    expect(allocationConfirmsMerchant(undefined, {}, member)).toBe(true);
  });
});
