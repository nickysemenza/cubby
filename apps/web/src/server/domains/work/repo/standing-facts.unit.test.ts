import { buildActorContext, type ActorContext } from "@cubby/schemas/context";
import { STATEMENT_SELLER_RESEARCH } from "@cubby/schemas/statement-answers";
import {
  testEntityId,
  testShortcode,
  testUserId,
} from "@cubby/schemas/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Database } from "~/server/db/database";
import {
  createDatabase,
  type DatabaseClient,
} from "~/server/db/database-runtime";
import type { KernelChange } from "~/server/kernel/define";

import {
  offerStandingFact,
  recordStandingFact,
  standingFactKey,
  type StandingFactPorts,
} from "./standing-facts";

/** Rows each awaited query returns, in the order the module reads them. */
const results: unknown[][] = [];
const query = (): unknown =>
  new Proxy(() => undefined, {
    get: (_, prop) =>
      prop === "then"
        ? (resolve: (rows: unknown) => void) => resolve(results.shift() ?? [])
        : () => query(),
  });

// SAFETY: the scripted client answers every builder call with itself and
// resolves each awaited query to the next scripted rows.
const db = createDatabase(() => {
  const client = query() as DatabaseClient;
  return { client, withConnection: (fn) => fn(client) };
});
const actor: ActorContext = buildActorContext(
  testUserId("synthetic-member"),
  "web",
);

function fakePorts() {
  return {
    householdWrite: <T>(tx: Database, work: (tx: Database) => Promise<T>) =>
      work(tx),
    changed: vi.fn(async (_tx: Database, change: KernelChange) =>
      "values" in change ? change.values.length * 2 : 0,
    ),
    decide: vi.fn(async () => []),
    updateFinancialAccount: vi.fn(async () => undefined),
    updateVendor: vi.fn(async () => undefined),
    vendorIdentityMatches: vi.fn(async () => []),
    updateVendorAccount: vi.fn(async () => undefined),
    readStandingPurchaserBasis: vi.fn<
      StandingFactPorts["readStandingPurchaserBasis"]
    >(async () => null),
    ensureMailVendorAccount: vi.fn<
      StandingFactPorts["ensureMailVendorAccount"]
    >(async () => ({ shortcode: "", standingMailPurchaser: false })),
  } satisfies StandingFactPorts;
}
let ports = fakePorts();

const occurrenceId = testEntityId("financialTransaction", "occurrence");
const observationId = testEntityId("financialTransaction", "observation");
const transactionId = testEntityId("financialTransaction", "charge");
const account = {
  id: testEntityId("financialAccount", "checking"),
  shortcode: testShortcode("financialAccount", "checking"),
  sourceAliases: [],
  cardNumbers: [],
};
const coffee = {
  id: testEntityId("vendor", "coffee"),
  shortcode: testShortcode("vendor", "coffee"),
  aliases: [],
};
const bakery = testShortcode("vendor", "bakery");

beforeEach(() => {
  ports = fakePorts();
  results.length = 0;
});

describe("recordStandingFact", () => {
  it("saves a statement account alias on the account and wakes its readers", async () => {
    const identity = {
      source: "monarch",
      providerAccountId: "synthetic-provider-account",
      descriptor: "SYNTHETIC CHECKING",
    };
    const key = standingFactKey("statementAccountAlias", identity)!;
    const offer = offerStandingFact(
      "statementAccountAlias",
      key,
      account.shortcode,
      { observationId },
      { subject: `bank:${occurrenceId}`, label: "Always this account" },
    );
    results.push(
      [
        {
          id: observationId,
          ...identity,
          providerData: null,
          date: "2026-12-01",
        },
      ],
      [account],
    );

    const recorded = await recordStandingFact(db, actor, offer, { ports });

    expect(ports.updateFinancialAccount).toHaveBeenCalledWith(
      db,
      account.shortcode,
      {
        sourceAliases: [
          {
            source: "monarch",
            alias: "SYNTHETIC CHECKING",
            externalAccountId: "synthetic-provider-account",
          },
        ],
      },
      actor,
    );
    expect(recorded).toEqual({
      key,
      kept: "record",
      kind: "statementAccountAlias",
      raised: [`index:financialAccount.statementAlias:${key}`],
      woke: 2,
    });
    expect(ports.changed).toHaveBeenCalledWith(db, {
      index: expect.objectContaining({
        name: "financialAccount.statementAlias",
      }),
      values: [key],
      reason: "standing-fact:statementAccountAlias",
    });
  });

  it("saves a vendor merchant alias on the one chosen vendor", async () => {
    const description = "SYNTHETIC COFFEE 0042";
    const key = standingFactKey("vendorMerchant", { description })!;
    const offer = offerStandingFact(
      "vendorMerchant",
      key,
      coffee.shortcode,
      { transactionId, rawDescription: description, merchant: null },
      {
        subject: `purchaseEvent:${transactionId}`,
        label: "Always this vendor",
      },
    );
    results.push(
      [{ id: transactionId, rawDescription: description, merchant: null }],
      [coffee],
    );

    const recorded = await recordStandingFact(db, actor, offer, { ports });

    expect(ports.updateVendor).toHaveBeenCalledWith(
      db,
      coffee.shortcode,
      { aliases: [key] },
      actor,
    );
    expect(recorded).toMatchObject({
      kept: "record",
      kind: "vendorMerchant",
      raised: [`index:vendor.merchant:${key}`],
      woke: 2,
    });
    expect(ports.decide).not.toHaveBeenCalled();
  });

  it("records researched vendor candidates as a Decision without raising the index", async () => {
    const description = "SYNTHETIC MARKET 7";
    const key = standingFactKey("vendorMerchant", { description })!;
    const offer = offerStandingFact(
      "vendorMerchant",
      key,
      STATEMENT_SELLER_RESEARCH,
      { transactionId, rawDescription: description, merchant: null },
      { subject: `purchaseEvent:${transactionId}`, label: "Research" },
    );
    results.push(
      [{ id: transactionId, rawDescription: description, merchant: null }],
      [coffee, { ...coffee, shortcode: bakery }],
    );

    const recorded = await recordStandingFact(
      db,
      actor,
      {
        subject: offer.subject,
        value: {
          ...(offer.value as Record<string, unknown>),
          candidates: [coffee.shortcode, bakery],
        },
      },
      { ports },
    );

    expect(ports.decide).toHaveBeenCalledWith(db, actor, [
      expect.objectContaining({
        field: "candidates",
        value: [coffee.shortcode, bakery],
      }),
    ]);
    expect(recorded).toMatchObject({ kept: "decision", raised: [], woke: 0 });
    expect(ports.changed).not.toHaveBeenCalled();
    expect(ports.updateVendor).not.toHaveBeenCalled();
  });

  it("records a cash purchaser as the account's Decision", async () => {
    const cashAccountId = testEntityId("financialAccount", "cash");
    const member = testShortcode("ledgerParty", "member");
    const key = standingFactKey("cashPurchaser", { accountId: cashAccountId });
    const offer = offerStandingFact(
      "cashPurchaser",
      key,
      member,
      { transactionId },
      {
        subject: `purchaseEvent:${transactionId}`,
        label: "Always this member",
      },
    );
    results.push(
      [{ id: cashAccountId }],
      [{ id: testEntityId("ledgerParty", "member") }],
    );

    const recorded = await recordStandingFact(db, actor, offer, { ports });

    expect(ports.decide).toHaveBeenCalledWith(db, actor, [
      {
        channel: "assignment",
        subject: key,
        field: "purchaserId",
        kind: "set",
        value: member,
      },
    ]);
    expect(recorded).toEqual({
      key,
      kept: "decision",
      kind: "cashPurchaser",
      raised: [],
      woke: 0,
    });
  });

  it("refuses a cash purchaser answered by a Run", async () => {
    const cashAccountId = testEntityId("financialAccount", "cash");
    const key = standingFactKey("cashPurchaser", { accountId: cashAccountId });
    const offer = offerStandingFact(
      "cashPurchaser",
      key,
      testShortcode("ledgerParty", "member"),
      { transactionId },
      {
        subject: `purchaseEvent:${transactionId}`,
        label: "Always this member",
      },
    );
    await expect(
      recordStandingFact(
        db,
        { ...actor, runId: testEntityId("run", "synthetic-run") },
        offer,
        {
          ports,
        },
      ),
    ).rejects.toThrow("Refresh the question");
    expect(ports.decide).not.toHaveBeenCalled();
  });

  it("marks a mail purchaser on the member's vendor account and wakes its readers", async () => {
    const basis = {
      partyId: testEntityId("ledgerParty", "member"),
      vendorId: coffee.id,
      partyShortcode: testShortcode("ledgerParty", "member"),
      questionId: "synthetic-question",
    };
    const vendorAccount = testShortcode("vendorAccount", "member-coffee");
    ports.readStandingPurchaserBasis.mockResolvedValue(basis);
    ports.ensureMailVendorAccount.mockResolvedValue({
      shortcode: vendorAccount,
      standingMailPurchaser: false,
    });
    const key = standingFactKey("mailPurchaser", basis);
    const emailId = testEntityId("email", "order");
    const offer = offerStandingFact(
      "mailPurchaser",
      key,
      basis.partyShortcode,
      { questionId: basis.questionId },
      { subject: `email:${emailId}`, label: "Always this member" },
    );

    const recorded = await recordStandingFact(db, actor, offer, { ports });

    expect(ports.readStandingPurchaserBasis).toHaveBeenCalledWith(db, emailId);
    expect(ports.updateVendorAccount).toHaveBeenCalledWith(
      db,
      vendorAccount,
      { standingMailPurchaser: true },
      actor,
    );
    expect(recorded).toEqual({
      key,
      kept: "record",
      kind: "mailPurchaser",
      raised: [`index:vendorAccount.standingPurchaser:${key}`],
      woke: 2,
    });
  });

  it("refuses an answer whose evidence changed since it was offered", async () => {
    const description = "SYNTHETIC COFFEE 0042";
    const key = standingFactKey("vendorMerchant", { description })!;
    const offer = offerStandingFact(
      "vendorMerchant",
      key,
      coffee.shortcode,
      { transactionId, rawDescription: description, merchant: null },
      {
        subject: `purchaseEvent:${transactionId}`,
        label: "Always this vendor",
      },
    );
    results.push([
      { id: transactionId, rawDescription: description, merchant: "Coffee" },
    ]);

    await expect(
      recordStandingFact(db, actor, offer, { ports }),
    ).rejects.toThrow("Refresh the question");
    expect(ports.updateVendor).not.toHaveBeenCalled();
    expect(ports.changed).not.toHaveBeenCalled();
  });
});
