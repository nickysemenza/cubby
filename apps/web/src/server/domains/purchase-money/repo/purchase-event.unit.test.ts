/** Synthetic Purchases: a charge's inherited purchaser is always loadable. */
import { ENTITY_ID_SCHEMA } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vitest";

import { paymentAmountKey } from "~/server/domains/financial-transaction/policy/payment-amount-key";
import { retainedPaymentEvidence } from "~/server/domains/purchase-money/repo/order-evidence";
import {
  paymentMatching,
  type PaymentMatchInput,
} from "~/server/domains/purchase-money/repo/payment-match";
import {
  orderPurchaser,
  recordedPurchaserIds,
  retained,
} from "~/server/domains/purchase-money/repo/purchase-event";
import type { Binding, Pure } from "~/server/kernel/declare";

const vendorId = "00000000-0000-4000-8000-0000000000a1";
const member = "00000000-0000-4000-8000-0000000000b1";
const guest = "00000000-0000-4000-8000-0000000000b2";
const account = fromPartial<Parameters<typeof recordedPurchaserIds>[1][number]>(
  {
    id: "00000000-0000-4000-8000-0000000000c1",
    vendorId,
    ledgerPartyId: member,
    deletedAt: null,
  },
);

describe("recordedPurchaserIds", () => {
  it("names every purchaser orderPurchaser can choose", () => {
    const purchases = [
      fromPartial<Parameters<typeof orderPurchaser>[1]>({
        vendorId,
        vendorAccountId: account.id,
        purchaserOverrideId: null,
      }),
      fromPartial<Parameters<typeof orderPurchaser>[1]>({
        vendorId,
        vendorAccountId: null,
        purchaserOverrideId: guest,
      }),
    ];
    const loaded = recordedPurchaserIds(purchases, [account]);
    for (const row of purchases)
      expect(loaded).toContain(
        orderPurchaser(fromPartial({ vendorAccounts: [account] }), row),
      );
  });
});

describe("retained", () => {
  const purchaseId = "00000000-0000-4000-8000-0000000000e1";
  const scope = {
    kind: "purchaseEvent",
    key: "00000000-0000-4000-8000-0000000000e2",
  };
  const strId = (value: string) =>
    ENTITY_ID_SCHEMA.sourceTransactionRecord.parse(value);
  const occurrenceId = strId("00000000-0000-4000-8000-0000000000f1");
  const observationId = strId("00000000-0000-4000-8000-0000000000f2");
  const revisionId = strId("00000000-0000-4000-8000-0000000000f3");
  const successorId = strId("00000000-0000-4000-8000-0000000000f4");
  const successorObservationId = strId("00000000-0000-4000-8000-0000000000f5");
  const statement = (id: string, basis: Binding["basis"] = "decision") => ({
    fact: { kind: "statementObservation", id },
    eventKey: purchaseId,
    basis,
    scope,
  });
  type RetainedOccurrence = Parameters<typeof retained>[1][number];
  const occurrence = (
    overrides: Partial<RetainedOccurrence> = {},
  ): RetainedOccurrence => ({
    id: occurrenceId,
    currentObservationId: observationId,
    deletedAt: null,
    retiredAt: null,
    withdrawnAt: null,
    disposition: "open",
    supersededByEventId: null,
    replacementObservationId: null,
    ...overrides,
  });
  const run = (
    stored: Binding[],
    occurrences: Parameters<typeof retained>[1],
  ) => {
    const binds: unknown[] = [];
    const kept: unknown[] = [];
    const bind: Pure["bind"] = (fact, eventKey, basis) => {
      binds.push([fact.id, eventKey, basis]);
    };
    const keepBaselineBinding: Pure["keepBaselineBinding"] = (
      fact,
      eventKey,
    ) => {
      kept.push([fact.id, eventKey]);
    };
    retained(
      fromPartial<Pure>({
        existingBindings: () => stored,
        bind,
        keepBaselineBinding,
        existing: () => [],
      }),
      occurrences,
    );
    return { binds, kept };
  };

  it("keeps a waiting booking's decision bindings to its current evidence", () => {
    const baseline = statement("00000000-0000-4000-8000-0000000000f9");
    expect(
      run(
        [
          statement(occurrenceId),
          statement(observationId),
          { ...baseline, basis: "baseline" },
        ],
        [occurrence()],
      ),
    ).toEqual({
      binds: [
        [occurrenceId, purchaseId, "decision"],
        [observationId, purchaseId, "decision"],
      ],
      kept: [[baseline.fact.id, purchaseId]],
    });
  });

  it("moves a revised observation's binding to the occurrence's current observation", () => {
    expect(
      run(
        [statement(occurrenceId), statement(observationId)],
        [occurrence({ currentObservationId: revisionId })],
      ).binds,
    ).toEqual([
      [occurrenceId, purchaseId, "decision"],
      [revisionId, purchaseId, "decision"],
    ]);
  });

  it("moves a superseded occurrence's binding to its successor", () => {
    expect(
      run(
        [statement(occurrenceId), statement(observationId)],
        [
          occurrence({
            supersededByEventId: successorId,
            replacementObservationId: successorObservationId,
          }),
        ],
      ).binds,
    ).toEqual([
      [successorId, purchaseId, "decision"],
      [successorObservationId, purchaseId, "decision"],
    ]);
  });

  it("drops withdrawn evidence and keeps evidence it did not load", () => {
    const unloaded = {
      ...statement("00000000-0000-4000-8000-0000000000fa"),
      eventKey: "00000000-0000-4000-8000-0000000000e3",
    };
    expect(
      run(
        [statement(occurrenceId), statement(observationId), unloaded],
        [occurrence({ withdrawnAt: new Date("2026-12-01T00:00:00Z") })],
      ).binds,
    ).toEqual([[unloaded.fact.id, unloaded.eventKey, "decision"]]);
  });

  it("leaves a shared payment-amount scope's replaced payment fact unbound", () => {
    const replaced = {
      fact: {
        kind: retainedPaymentEvidence.kind,
        id: "00000000-0000-4000-8000-0000000000fb",
      },
      eventKey: "bank:00000000-0000-4000-8000-0000000000fc",
      basis: "decision" as const,
      scope: { kind: "purchaseEvent", key: paymentAmountKey(2700n) },
    };
    const binds: unknown[] = [];
    const existingBindings = () => [replaced];
    paymentMatching.reconcile(
      fromPartial<PaymentMatchInput>({
        key: replaced.scope.key,
        orders: [],
        payments: [],
        transactions: [],
        records: [],
        accounts: [],
        parties: [],
        vendors: [],
        manuals: [],
        recordDecisions: [],
        recordedAllocations: [],
        bindings: [replaced],
        emailPurchaseChoices: new Map(),
        totals: new Map(),
        effectiveBindings: new Map(),
        paymentsByOrder: new Map(),
        vendorsByMerchant: new Map(),
        purchasers: new Map(),
      }),
      fromPartial<Pure>({
        existingBindings,
        bind: (...args: unknown[]) => binds.push(args),
        emit: () => {},
        done: () => fromPartial({}),
      }),
    );
    expect(binds).toEqual([]);
  });
});
