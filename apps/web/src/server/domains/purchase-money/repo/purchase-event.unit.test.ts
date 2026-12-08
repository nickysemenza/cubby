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
  const terminalId = strId("00000000-0000-4000-8000-0000000000f6");
  const terminalObservationId = strId("00000000-0000-4000-8000-0000000000f7");
  const siblingId = strId("00000000-0000-4000-8000-0000000000f8");
  const siblingObservationId = strId("00000000-0000-4000-8000-0000000000fd");
  const statement = (id: string, basis: Binding["basis"] = "decision") => ({
    fact: { kind: "statementObservation", id },
    eventKey: purchaseId,
    basis,
    scope,
  });
  type StatementRecord = Parameters<typeof retained>[1][number];
  const occurrence = (
    id: StatementRecord["id"],
    currentObservationId: StatementRecord["currentObservationId"],
    overrides: Partial<StatementRecord> = {},
  ): StatementRecord => ({
    id,
    eventId: id,
    currentObservationId,
    deletedAt: null,
    retiredAt: null,
    withdrawnAt: null,
    disposition: "open",
    supersededByEventId: null,
    replacementObservationId: null,
    ...overrides,
  });
  const observation = (
    id: StatementRecord["id"],
    owner: StatementRecord["id"],
  ): StatementRecord => ({ ...occurrence(id, null), eventId: owner });
  const original = (overrides: Partial<StatementRecord> = {}) => [
    occurrence(occurrenceId, observationId, overrides),
    observation(observationId, occurrenceId),
  ];
  const successor = (overrides: Partial<StatementRecord> = {}) => [
    occurrence(successorId, successorObservationId, overrides),
    observation(successorObservationId, successorId),
  ];
  const run = (stored: Binding[], records: Parameters<typeof retained>[1]) => {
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
      records,
    );
    return { binds, kept };
  };
  const bound = [statement(occurrenceId), statement(observationId)];

  it("keeps a waiting booking's decision bindings to its current evidence", () => {
    const baseline = statement("00000000-0000-4000-8000-0000000000f9");
    expect(
      run([...bound, { ...baseline, basis: "baseline" }], original()),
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
      run(bound, [
        ...original({ currentObservationId: revisionId }),
        observation(revisionId, occurrenceId),
      ]).binds,
    ).toEqual([
      [occurrenceId, purchaseId, "decision"],
      [revisionId, purchaseId, "decision"],
    ]);
  });

  it("moves a superseded occurrence's binding to its successor", () => {
    expect(
      run(bound, [
        ...original({
          supersededByEventId: successorId,
          replacementObservationId: successorObservationId,
        }),
        ...successor(),
      ]).binds,
    ).toEqual([
      [successorId, purchaseId, "decision"],
      [successorObservationId, purchaseId, "decision"],
    ]);
  });

  it("binds a successor's current observation when supersession names no replacement", () => {
    expect(
      run(bound, [
        ...original({ supersededByEventId: successorId }),
        ...successor(),
      ]).binds,
    ).toEqual([
      [successorId, purchaseId, "decision"],
      [successorObservationId, purchaseId, "decision"],
    ]);
  });

  it("treats a replacement observation without a successor event as superseded", () => {
    expect(
      run(bound, [
        ...original({ replacementObservationId: successorObservationId }),
        ...successor(),
      ]).binds,
    ).toEqual([
      [successorId, purchaseId, "decision"],
      [successorObservationId, purchaseId, "decision"],
    ]);
  });

  it("follows a supersession chain to its live terminal occurrence", () => {
    const chain = (terminal: Partial<StatementRecord> = {}) => [
      ...original({ supersededByEventId: successorId }),
      ...successor({ supersededByEventId: terminalId }),
      occurrence(terminalId, terminalObservationId, terminal),
      observation(terminalObservationId, terminalId),
    ];
    expect(run(bound, chain()).binds).toEqual([
      [terminalId, purchaseId, "decision"],
      [terminalObservationId, purchaseId, "decision"],
    ]);
    expect(
      run(bound, chain({ withdrawnAt: new Date("2026-12-01T00:00:00Z") }))
        .binds,
    ).toEqual([]);
    expect(
      run(bound, chain({ supersededByEventId: occurrenceId })).binds,
    ).toEqual([]);
  });

  it("does not double-bind a live successor's proven evidence with a superseded decision", () => {
    expect(
      run(
        [
          ...bound,
          statement(successorId, "proven"),
          statement(successorObservationId, "proven"),
        ],
        [
          ...original({
            supersededByEventId: successorId,
            replacementObservationId: successorObservationId,
          }),
          ...successor(),
        ],
      ).binds,
    ).toEqual([
      [successorId, purchaseId, "proven"],
      [successorObservationId, purchaseId, "proven"],
    ]);
  });

  it("keeps a sibling occurrence's bindings on the same Purchase", () => {
    expect(
      run(
        [
          ...bound,
          statement(siblingId),
          statement(siblingObservationId),
          statement(revisionId),
        ],
        [
          ...original({ currentObservationId: revisionId }),
          observation(revisionId, occurrenceId),
          occurrence(siblingId, siblingObservationId),
          observation(siblingObservationId, siblingId),
        ],
      ).binds,
    ).toEqual([
      [occurrenceId, purchaseId, "decision"],
      [revisionId, purchaseId, "decision"],
      [siblingId, purchaseId, "decision"],
      [siblingObservationId, purchaseId, "decision"],
    ]);
  });

  it("drops withdrawn evidence and keeps evidence it did not load", () => {
    const unloaded = {
      ...statement("00000000-0000-4000-8000-0000000000fa"),
      eventKey: "00000000-0000-4000-8000-0000000000e3",
    };
    const unloadedSibling = statement(siblingObservationId);
    expect(
      run(
        [...bound, unloaded, unloadedSibling],
        original({ withdrawnAt: new Date("2026-12-01T00:00:00Z") }),
      ).binds,
    ).toEqual([
      [unloaded.fact.id, unloaded.eventKey, "decision"],
      [siblingObservationId, purchaseId, "decision"],
    ]);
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
