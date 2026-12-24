/**
 * Failures: a mail fills the charge of another order in its thread; an order
 * whose number Pi only cites is booked twice, or joined to another's Purchase.
 */
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { corroboratesOrderId } from "~/domains/purchase-import/server/policy/mail-order-proof";
import { mergePurchases } from "~/domains/purchase/server/repo/purchase";
import { getDb } from "~/server/db/helpers/core";
import {
  email as emailTable,
  financialTransaction,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { AppError } from "~/server/errors/app-error";

import {
  bookedChargeWorldFixture,
  ORDER,
  asks,
  type World,
} from "./fill-booked-charge.fixtures";

describe("an order mail whose charge is already booked", () => {
  const ctx = withTestDb();
  const { world, removePurchase, decide } = bookedChargeWorldFixture(ctx);

  describe("beside another order of its thread", () => {
    type World = Awaited<ReturnType<typeof world>>;
    const threadId = "synthetic-thread";
    /** An order without a number, imported from an earlier mail of the thread. */
    const imported = async (w: World) => {
      const mail = await w.mail("neighbour", {
        threadId,
        order: {
          orderId: null,
          printedGrandTotal: 25,
          lines: [
            { title: "Workshop ride", amount: 25, lineKind: "principal" },
          ],
        },
        text: "Workshop ride $25.00\nOrder total $25.00",
      });
      return mail.send();
    };
    const neighbour = async (w: World) => {
      const target = await w.charge({}, 25);
      expect(await imported(w)).toMatchObject({ purchaseId: target.shortcode });
      return target;
    };

    it.each([ORDER, null])(
      "fills the charge of its own total, for order %s",
      async (orderId) => {
        const w = await world();
        const other = await neighbour(w);
        const target = await w.charge();
        const before = await w.books();
        const order = await w.mail("order", { threadId, order: { orderId } });
        expect(await order.send()).toMatchObject({
          outcome: "updated",
          purchaseId: target.shortcode,
        });
        const { purchases, charges, allocations } = await w.books();
        expect(charges).toEqual(before.charges);
        expect(allocations).toEqual(before.allocations);
        expect(purchases.find(({ id }) => id === other.id)).toEqual(
          before.purchases.find(({ id }) => id === other.id),
        );
        await w.undo(target);
        expect(await w.books()).toEqual(before);
      },
    );

    it.each([ORDER, null])(
      "asks when it can be an earlier receipt of the order, for order %s",
      async (orderId) => {
        const w = await world();
        expect(await imported(w)).toMatchObject({ outcome: "created" });
        await w.charge({}, 30);
        const before = await w.books();
        const later = await w.mail("later", {
          threadId,
          order: {
            orderId,
            printedGrandTotal: 30,
            lines: [
              { title: "Workshop ride", amount: 25, lineKind: "principal" },
              { title: "Tip", amount: 5, lineKind: "tip" },
            ],
          },
          text: "Workshop ride $25.00\nTip $5.00\nOrder total $30.00",
        });
        await expect(later.send()).rejects.toMatchObject(asks);
        expect(await w.books()).toEqual(before);
      },
    );

    it.each<[string, (w: World) => Promise<unknown>]>([
      [
        "when the charge of the other order is not posted yet",
        async (w) => {
          await neighbour(w);
          await getDb(ctx.db)
            .update(financialTransaction)
            .set({ status: "pending", postedDate: null });
          await w.charge();
        },
      ],
      [
        "when the total of the other order is not known",
        async (w) => {
          const other = await neighbour(w);
          await w.charge();
          await getDb(ctx.db)
            .update(purchase)
            .set({ statedTotal: null })
            .where(eq(purchase.id, other.id));
        },
      ],
      ["when no charge is booked for its own total", neighbour],
      [
        "when the other order and one more charge make its total",
        async (w) => {
          await neighbour(w);
          await w.charge({}, 15);
        },
      ],
      [
        "when two charges have its total",
        async (w) => {
          await neighbour(w);
          await w.charge();
          await w.charge();
        },
      ],
    ])("asks %s", async (_, given) => {
      const w = await world();
      await given(w);
      const before = await w.books();
      const order = await w.mail("order", { threadId });
      await expect(order.send()).rejects.toMatchObject(asks);
      expect(await w.books()).toEqual(before);
    });
  });

  describe("an order whose number Pi only cites", () => {
    const line = (title: string, amount: number) => ({
      title,
      amount,
      lineKind: "principal" as const,
    });
    const split = {
      lines: [line("Admission", 25), line("Kit", 10), line("Fee", 5)],
    };
    const later = (day: string) => ({ orderedAt: `${day}T18:00:00Z` });
    const as = (orderId: string) => ({ orderId });

    /** What a mail prints, and the part or other number Pi takes from it. */
    const wrong: [printed: string, cited: string][] = [
      ["Order number: WEB-\n12345678", "12345678"],
      ["Order 12345678 - 01", "12345678"],
      ["Order 12345678 -01", "12345678"],
      ["Order WEB- 12345678", "12345678"],
      ["Previous purchase: SYN-1002", "SYN-1002"],
      ["Replaces purchase SYN-1002", "SYN-1002"],
      ["Item SYN-1003", "SYN-1003"],
      ["Order 1234 5678 9012", "9012"],
      ["Order 1234\u00a05678", "1234"],
      ["Order 1234  5678  9012", "9012"],
      ["Order 1234\t5678\t9012", "9012"],
      ["Order 1234 - 5678 - 9012", "9012"],
      ["Order AB1234 5678.", "5678"],
      ["Order 1234 5678-9012", "1234"],
      ["Order 9012\nParcel 1234 5678 9012", "9012"],
    ];
    it.each(wrong)(
      "books one Purchase for %j cited as %s",
      async (text, id) => {
        const quotes = {
          orderId: text,
          orderedAt: null,
          printedGrandTotal: "Total $40.00",
          lines: [],
          payments: [],
        };
        expect(
          corroboratesOrderId(
            {
              ...as(id),
              currency: "USD",
              printedGrandTotal: 40,
              sourceReferences: quotes,
            },
            { bodyText: `${text}\nTotal $40.00` },
            [],
          ),
        ).toBe(true);
        const w = await world();
        await (await w.mail("proven")).send();
        const before = await w.books();
        const second = await w.mail("cited", {
          text,
          order: { ...as(id), ...split },
          cited: true,
        });

        await expect(second.send()).rejects.toMatchObject(asks);
        expect(await w.books()).toEqual(before);
      },
    );

    type Mail = NonNullable<Parameters<World["mail"]>[1]>;
    const orders: [string, Mail, Partial<ExtractedOrderCandidate>][] = [
      ["the same lines", {}, {}],
      ["other lines", {}, split],
      ["a date 14 days later", {}, later("2026-10-04")],
      ["a date 14 days earlier", {}, later("2026-09-06")],
      ["another cited number", { order: as("SYN-1003"), cited: true }, split],
    ];
    it.each([
      ...orders.map((row) => [...row, "last"] as const),
      ...orders.map((row) => [...row, "first"] as const),
      ["no number", { order: { orderId: null } }, split, "last"] as const,
    ])("asks about an equal total: %s, %#", async (_, other, change, at) => {
      const w = await world();
      const cited = { order: { ...as("SYN-1002"), ...change }, cited: true };
      const mails = at === "last" ? [other, cited] : [cited, other];
      await (await w.mail("first", mails[0])).send();
      const before = await w.books();
      const second = await w.mail("second", mails[1]);

      await expect(second.send()).rejects.toMatchObject(asks);
      expect(await w.books()).toEqual(before);
    });

    it("asks at commit when the other was imported since prepare", async () => {
      const w = await world();
      const second = await w.mail("second", {
        order: { ...as("SYN-1002"), ...split },
        cited: true,
      });
      await second.prepare();
      await (await w.mail("first")).send();
      const before = await w.books();

      await expect(second.commit()).rejects.toMatchObject(asks);
      expect(await w.books()).toEqual(before);
    });

    it.each<[string, Mail]>([
      ["two stored numbers", { order: { ...as("SYN-1002"), ...split } }],
      [
        "a date 15 days later",
        { order: { ...as("SYN-1002"), ...later("2026-10-05") }, cited: true },
      ],
      [
        "another total",
        {
          order: {
            ...as("SYN-1002"),
            printedGrandTotal: 45,
            lines: [...split.lines, line("Tip", 5)],
          },
          cited: true,
        },
      ],
    ])("books two Purchases for %s", async (_, second) => {
      const w = await world();
      await (await w.mail("first")).send();
      await (await w.mail("second", second)).send();

      expect((await w.books()).purchases).toHaveLength(2);
    });

    const stored = { order: { ...as("SYN-1002"), ...split } };
    const first = { order: as("SYN-1001"), cited: true };
    type Booked = Awaited<ReturnType<World["books"]>>["purchases"][number];
    const only = async (w: World): Promise<Booked> => {
      const { purchases } = await w.books();
      expect(purchases).toHaveLength(1);
      return purchases[0]!;
    };

    /** How a Purchase keeps the number that Pi gave it. */
    const moves: [string, (w: World, from: Booked) => Promise<unknown>][] = [
      ["on its own Purchase", async () => undefined],
      [
        "on a charge it was merged into",
        async (w, from) =>
          mergePurchases(
            ctx.db,
            {
              keepId: parseShortcodeFor(
                "purchase",
                (await w.charge()).shortcode,
              ),
              mergeIds: [parseShortcodeFor("purchase", from.shortcode)],
            },
            ctx.actor,
          ),
      ],
      [
        "on the Purchase a new import made after a deletion",
        async (w, from) => {
          const [observation] = await getDb(ctx.db)
            .select({ id: sourceOrderObservation.id })
            .from(sourceOrderObservation)
            .where(eq(sourceOrderObservation.purchaseId, from.id));
          await removePurchase(from.shortcode);
          const next = await w.charge(as("SYN-1001"));
          await getDb(ctx.db)
            .insert(decision)
            .values({
              channel: "assignment",
              kind: "set",
              subject: "purchaseEvent:synthetic-reimport",
              slot: `reimport-purchase:${from.id}`,
              field: "reimport-purchase",
              value: { observationId: observation!.id, purchaseId: next.id },
              actorKind: "member",
              actorId: ctx.actor.userId,
            });
        },
      ],
    ];
    it.each(moves)(
      "asks a stored number when Pi gave the other one: %s",
      async (_, move) => {
        const w = await world();
        await (await w.mail("first", first)).send();
        await move(w, await only(w));
        await only(w);
        const before = await w.books();

        await expect(
          (await w.mail("second", stored)).send(),
        ).rejects.toMatchObject(asks);
        expect(await w.books()).toEqual(before);
      },
    );

    /** The mail's text changed since its order numbers were read. */
    const outdate = (mail: Awaited<ReturnType<World["mail"]>>) =>
      getDb(ctx.db)
        .update(emailTable)
        .set({ mailKeysChecksum: "synthetic-older-text" })
        .where(eq(emailTable.orderMailId, mail.retained.id));
    it.each(["first", "second"])(
      "counts no order number read from older text: %s mail",
      async (which) => {
        const w = await world();
        const one = await w.mail("first");
        await one.send();
        const two = await w.mail("second", stored);
        await outdate(which === "first" ? one : two);
        const before = await w.books();

        await expect(two.send()).rejects.toMatchObject(asks);
        expect(await w.books()).toEqual(before);
      },
    );

    it.each<[string, Mail, Mail]>([
      ["stored first, cited second", {}, { ...stored, cited: true }],
      ["cited first, stored second", first, stored],
    ])("books a second one once a member says so: %s", async (_, a, b) => {
      const w = await world();
      await (await w.mail("first", a)).send();
      const booked = await only(w);
      const second = await w.mail("second", b);
      await expect(second.send()).rejects.toMatchObject(asks);
      await decide(second, booked, "distinct", "member");
      await second.again();

      expect((await w.books()).purchases).toHaveLength(2);
    });

    it("books apart from a booked charge that a member marked distinct", async () => {
      const w = await world();
      const target = await w.charge();
      const before = await only(w);
      const mail = await w.mail("cited", first);
      await decide(mail, target, "distinct", "member");
      await mail.send();

      const { purchases } = await w.books();
      expect(purchases).toHaveLength(2);
      expect(purchases.find(({ id }) => id === target.id)).toEqual(before);
    });

    it("asks when the member links the other one before commit", async () => {
      const w = await world();
      await (await w.mail("first")).send();
      const booked = await only(w);
      const second = await w.mail("second", { ...stored, cited: true });
      await decide(second, booked, "distinct", "member");
      await second.prepare();
      await decide(second, booked, "linked", "member");
      const before = await w.books();

      await expect(second.commit()).rejects.toBeInstanceOf(AppError);
      expect(await w.books()).toEqual(before);
    });

    it("takes the number out of the text only as a whole word", async () => {
      const w = await world();
      await w.charge();
      const before = await w.books();
      const mail = await w.mail("cited", {
        order: as("123"),
        cited: true,
        text: "Order 123\nOrder total $12340.00",
      });

      await expect(mail.send()).rejects.toMatchObject(asks);
      expect(await w.books()).toEqual(before);
    });

    it("fills the one booked charge, unless a numbered Purchase has its total", async () => {
      const w = await world();
      const target = await w.charge();
      const cited = { order: as("SYN-1002"), cited: true };
      await (await w.mail("first", cited)).send();
      const filled = await w.books();
      expect(filled.purchases.map(({ id }) => id)).toEqual([target.id]);

      await w.charge();
      const before = await w.books();
      const next = await w.mail("next", {
        order: as("SYN-1003"),
        cited: true,
      });
      await expect(next.send()).rejects.toMatchObject(asks);
      expect(await w.books()).toEqual(before);
    });

    const summary = { lines: [line("Trip", 40)] };
    it.each([
      ["the summary first", summary, split, true],
      ["the receipt first", split, summary, true],
      ["both with the same lines", split, split, false],
    ])(
      "keeps one trip on one Purchase, and reviews other lines: %s",
      async (_, first, second, reviewed) => {
        const w = await world();
        await (await w.mail("first", { order: first, cited: true })).send();
        const before = await w.books();
        const mail = await w.mail("second", { order: second, cited: true });
        const result = await mail.send();
        const after = await w.books();

        expect(result!.purchaseId).toBe(before.purchases[0]!.shortcode);
        expect(result!.outcome === "conflict").toBe(reviewed);
        expect(after.purchases).toEqual(before.purchases);
        expect(after.expenses).toEqual(before.expenses);
      },
    );
  });
});
