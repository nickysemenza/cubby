import type { PurchaseId } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, desc, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import * as senderAttributionRead from "~/domains/purchase-money/server/repo/sender-attribution-read";
import { createSenderProofCache } from "~/domains/purchase-money/server/repo/sender-vendors";
import { setCfEnv } from "~/server/cf-env";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, run, vendor } from "~/server/db/schema";

import { admitReceipts } from "../operations/admit-purchase-gap";
import {
  type Household,
  itemizePurchaseFixture,
  type MailShape,
  ORDER,
  receiptMailFixture,
} from "../operations/itemize-purchase.fixtures";
import * as writesSwitch from "./itemization-switch";
import { offeredMails } from "./order-mail";

// Every member, store, sender, order and amount here is synthetic.
describe("pass-scoped sender lookup sharing in order-mail and receipt admission", () => {
  const ctx = withTestDb();
  const fixture = itemizePurchaseFixture(ctx);
  const { q, bankPurchase } = fixture;
  const { receive } = receiptMailFixture(ctx);

  beforeEach(() =>
    setCfEnv(
      fromPartial<Env>({
        BACKGROUND_QUEUE: {
          send: async () => undefined,
          sendBatch: async () => undefined,
        },
      }),
    ),
  );
  afterEach(() => {
    vi.restoreAllMocks();
    setCfEnv(undefined);
  });

  async function household() {
    const home = await fixture.household();
    await writesSwitch.setRepairWritesSwitch(
      ctx.db,
      { enabled: true, unattended: true },
      home.party.id,
    );
    return home;
  }

  const requireItems = ({ id }: { id: PurchaseId }) =>
    q()
      .update(purchase)
      .set({ itemizationExpectation: "required" })
      .where(eq(purchase.id, id));

  const unlinked = (
    mark: string,
    overrides: Partial<MailShape> = {},
  ): MailShape => ({
    mark,
    linked: false,
    stored: { orderKeys: [ORDER], mailKeysChecksum: mark.repeat(64) },
    ...overrides,
  });

  const startedRuns = () =>
    q()
      .select()
      .from(run)
      .where(
        and(eq(run.purpose, "purchase_repair"), eq(run.trigger, "scheduled")),
      )
      .orderBy(desc(run.createdAt));

  it("shares positive, negative and overlapping sender lookups across offeredMails with identical results", async () => {
    const home = await household();
    const member = { userId: ctx.actor.userId, ledgerPartyId: home.party.id };

    await q()
      .update(vendor)
      .set({
        orderEmailSenders: ["orders@store.example", "billing@store.example"],
        orderEmailSenderPolicies: {
          "excluded@store.example": "excluded",
        },
      })
      .where(eq(vendor.id, home.vendor.id));

    const firstPurchase = await bankPurchase(home, { date: "2026-02-03" });
    const secondPurchase = await bankPurchase(home, { date: "2026-02-03" });
    const thirdPurchase = await bankPurchase(home, { date: "2026-04-10" });

    // Near first & second purchase: one proven sender and one excluded (negative) sender.
    await receive(
      home,
      firstPurchase,
      unlinked("a", {
        sender: "Store <Orders@Store.Example>",
        receivedAt: new Date("2026-02-03T20:00:00Z"),
      }),
    );
    await receive(
      home,
      firstPurchase,
      unlinked("b", {
        sender: "excluded@store.example",
        receivedAt: new Date("2026-02-03T21:00:00Z"),
      }),
    );

    // Near third purchase: overlaps on excluded@store.example + introduces billing@store.example.
    await receive(
      home,
      thirdPurchase,
      unlinked("c", {
        sender: "excluded@store.example",
        receivedAt: new Date("2026-04-10T18:00:00Z"),
      }),
    );
    await receive(
      home,
      thirdPurchase,
      unlinked("d", {
        sender: "billing@store.example",
        receivedAt: new Date("2026-04-10T19:00:00Z"),
      }),
    );

    const readSpy = vi.spyOn(senderAttributionRead, "readSenderAttributions");
    const cache = createSenderProofCache();

    const firstShared = await offeredMails(
      ctx.db,
      { member },
      firstPurchase.id,
      cache,
    );
    const secondShared = await offeredMails(
      ctx.db,
      { member },
      secondPurchase.id,
      cache,
    );
    const thirdShared = await offeredMails(
      ctx.db,
      { member },
      thirdPurchase.id,
      cache,
    );

    // Purchase 1 looked up both senders; purchase 2 reused both (including the
    // negative excluded sender); purchase 3 looked up only the unseen sender.
    expect(readSpy).toHaveBeenCalledTimes(2);
    expect([...(readSpy.mock.calls[0]?.[1] ?? [])].toSorted()).toEqual([
      "excluded@store.example",
      "orders@store.example",
    ]);
    expect(readSpy.mock.calls[1]?.[1]).toEqual(["billing@store.example"]);

    // Shared results equal the unshared form for every purchase.
    const [firstFresh, secondFresh, thirdFresh] = await Promise.all([
      offeredMails(ctx.db, { member }, firstPurchase.id),
      offeredMails(ctx.db, { member }, secondPurchase.id),
      offeredMails(ctx.db, { member }, thirdPurchase.id),
    ]);
    expect(firstShared).toEqual(firstFresh);
    expect(secondShared).toEqual(secondFresh);
    expect(thirdShared).toEqual(thirdFresh);
    expect(firstShared).toHaveLength(1);
    expect(thirdShared).toHaveLength(1);
    expect(cache.get("excluded@store.example")).toBeNull();
  });

  it("shares sender lookups across purchases in one nextReceipt pass and reads fresh in the only recheck", async () => {
    const home = await household();
    const older = await bankPurchase(home, { date: "2026-02-03" });
    await requireItems(older);
    await receive(
      home,
      older,
      unlinked("a", {
        sender: "Store <ORDERS@STORE.EXAMPLE>",
        receivedAt: new Date("2026-02-03T20:00:00Z"),
      }),
    );

    // Newer purchase is scanned first: its nearby mail from the same sender has
    // unreadable orderKeys, so offeredMails returns [] after looking up the sender.
    const newer = await bankPurchase(home, { date: "2026-05-04" });
    await requireItems(newer);
    await receive(home, newer, {
      mark: "b",
      linked: false,
      sender: "orders@store.example",
      receivedAt: new Date("2026-05-04T20:00:00Z"),
      stored: { orderKeys: null, mailKeysChecksum: "b".repeat(64) },
    });

    const readSpy = vi.spyOn(senderAttributionRead, "readSenderAttributions");
    await admitReceipts(ctx.db);

    const runs = await startedRuns();
    expect(runs).toHaveLength(1);
    expect((runs[0]!.input as { purchaseId: string }).purchaseId).toBe(
      older.id,
    );
    // 1 lookup shared across newer + older in the read-only pass, plus 1 fresh
    // lookup for the transactional `only` recheck.
    expect(readSpy).toHaveBeenCalledTimes(2);
    expect(readSpy.mock.calls.map(([, addrs]) => addrs)).toEqual([
      ["orders@store.example"],
      ["orders@store.example"],
    ]);
  });

  it("re-reads fresh in the transactional only recheck after a sender's attribution changes", async () => {
    const home: Household = await household();
    const target = await bankPurchase(home, { date: "2026-02-03" });
    await requireItems(target);
    await receive(
      home,
      target,
      unlinked("a", {
        sender: "orders@store.example",
        receivedAt: new Date("2026-02-03T20:00:00Z"),
      }),
    );

    const readSpy = vi.spyOn(senderAttributionRead, "readSenderAttributions");
    const originalUnattended = writesSwitch.unattendedEnabled;
    vi.spyOn(writesSwitch, "unattendedEnabled").mockImplementation(
      async (tx, partyId) => {
        // Flip the sender policy right before `nextReceipt(tx, member, { only })` runs.
        await repositoryQueries(tx)
          .update(vendor)
          .set({
            orderEmailSenderPolicies: { "orders@store.example": "excluded" },
          })
          .where(eq(vendor.id, home.vendor.id));
        return originalUnattended(tx, partyId);
      },
    );

    await admitReceipts(ctx.db);

    expect(await startedRuns()).toHaveLength(0);
    // Outer read-only pass saw the sender as proven; inner `only` recheck read
    // fresh and saw it excluded.
    expect(readSpy).toHaveBeenCalledTimes(2);
  });

  it("retries a failed sender lookup on the next purchase in the same nextReceipt pass", async () => {
    const home = await household();
    const older = await bankPurchase(home, { date: "2026-02-03" });
    await requireItems(older);
    await receive(
      home,
      older,
      unlinked("a", {
        sender: "orders@store.example",
        receivedAt: new Date("2026-02-03T20:00:00Z"),
      }),
    );

    const newer = await bankPurchase(home, { date: "2026-05-04" });
    await requireItems(newer);
    await receive(
      home,
      newer,
      unlinked("b", {
        sender: "orders@store.example",
        receivedAt: new Date("2026-05-04T20:00:00Z"),
      }),
    );

    const readSpy = vi
      .spyOn(senderAttributionRead, "readSenderAttributions")
      .mockRejectedValueOnce(new Error("synthetic lookup failure"));

    await admitReceipts(ctx.db);

    const runs = await startedRuns();
    expect(runs).toHaveLength(1);
    expect((runs[0]!.input as { purchaseId: string }).purchaseId).toBe(
      older.id,
    );
    // 1 failed lookup on newer, 1 retried lookup on older in the pass, plus 1
    // fresh lookup in the transactional `only` recheck.
    expect(readSpy).toHaveBeenCalledTimes(3);
  });
});
