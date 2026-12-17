/**
 * A bulk update and a homogeneous MCP `commands` batch write their records as
 * one set: one transaction and set of locks, with per-record writer work only
 * where the entity's writer requires it. Failure modes pinned here:
 *
 * - the set publishes a different result than the same single updates;
 * - a refused or failing record is not attributed to itself;
 * - the statement count grows with per-record kernel reads again.
 */
import {
  parseShortcodeFor,
  type PurchaseShortcode,
} from "@cubby/schemas/values/shortcode";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import {
  executeEntity,
  executeEntityAs,
  executeEntityUpdates,
} from "~/server/entity-kernel/execute";
import { createTestRequestContext } from "~/server/testing/request-context";

import { entityBulkUpdateResultSchema } from "./contracts";

const statements = async <T>(run: () => Promise<T>) =>
  withDatabaseOperationMetrics(async (metrics) => {
    const value = await run();
    return { value, count: metrics.queryCount };
  });

describe("set-based entity updates", () => {
  const ctx = withTestDb();
  const context = () =>
    entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );

  const purchases = async (count: number) => {
    const vendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic set vendor",
    });
    const created = [];
    for (let index = 0; index < count; index++)
      created.push(
        await createRepoEntity(ctx, "purchase", {
          vendorId: vendor.output.id,
          date: "2026-04-01",
          orderId: `synthetic-set-${index}`,
        }),
      );
    return created.map((purchase) =>
      parseShortcodeFor("purchase", purchase.output.id),
    );
  };

  const transactions = async (count: number) => {
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic set account",
      identity: { kind: "credit_card", network: "visa" },
      cardNumbers: [],
    });
    const created = [];
    for (let index = 0; index < count; index++)
      created.push(
        await createRepoEntity(ctx, "financialTransaction", {
          accountId: account.output.id,
          kind: "purchase",
          status: "posted",
          postedDate: "2026-04-01",
          amount: 4 + index,
        }),
      );
    return created.map((transaction) => transaction.output.id);
  };

  it("publishes each update's single-command result from one set", async () => {
    const [first, second, third, fourth] = await purchases(4);
    const update = (id: PurchaseShortcode, index: number) => ({
      action: "update" as const,
      entity: "purchase" as const,
      id,
      data: { notes: `Synthetic set note ${index}`, displayLabel: " Label " },
    });
    const single = await executeEntity(context(), update(first!, 0));
    const set = await executeEntityUpdates(
      context(),
      [update(second!, 0), update(third!, 0)],
      "full",
    );
    expect(set).toHaveLength(2);
    for (const [index, id] of [second!, third!].entries()) {
      expect(set![index]).toEqual({
        ok: true,
        result: { ...single, item: { ...single.item, id } },
      });
    }
    const references = await executeEntityUpdates(
      context(),
      [update(fourth!, 1), update(first!, 1)],
      "reference",
    );
    expect(references).toEqual([
      {
        ok: true,
        result: expect.objectContaining({ item: { id: fourth } }),
      },
      { ok: true, result: expect.objectContaining({ item: { id: first } }) },
    ]);
    expect(
      (
        await executeEntityAs(context(), "get", {
          entity: "purchase",
          id: first!,
          missing: "error",
        })
      ).item,
    ).toMatchObject({ notes: "Synthetic set note 1", displayLabel: "Label" });
  });

  it("declines a money set with a failing record, so each update runs alone", async () => {
    const [first] = await purchases(1);
    const missing = parseShortcodeFor("purchase", "PUR-ZZZZ");
    expect(
      await executeEntityUpdates(
        context(),
        [first!, missing].map((id) => ({
          action: "update" as const,
          entity: "purchase" as const,
          id,
          data: { notes: "Synthetic declined" },
        })),
        "reference",
      ),
    ).toBeNull();
    expect(
      (
        await executeEntityAs(context(), "get", {
          entity: "purchase",
          id: first!,
          missing: "error",
        })
      ).item,
    ).not.toMatchObject({ notes: "Synthetic declined" });
  });

  it("names the failing bulk record when the set write refuses", async () => {
    const ids = await transactions(2);
    const missing = "FTX-ZZZZ";
    await expect(
      executeEntityAs(context(), "bulkUpdate", {
        entity: "financialTransaction",
        ids: [ids[0]!, missing, ids[1]!],
        data: { notes: "Synthetic bulk note" },
      }),
    ).rejects.toThrow(new RegExp(`3 selected rows.*${missing}`));
    for (const id of ids)
      expect(
        (
          await executeEntityAs(context(), "get", {
            entity: "financialTransaction",
            id,
            missing: "error",
          })
        ).item,
      ).not.toMatchObject({ notes: "Synthetic bulk note" });
  });

  it("names the bulk record a per-record check refuses", async () => {
    const [dated, undated] = await transactions(2);
    await executeEntityAs(context(), "update", {
      entity: "financialTransaction",
      id: dated!,
      data: { transactionDate: "2026-04-01" },
    });
    await expect(
      executeEntityAs(context(), "bulkUpdate", {
        entity: "financialTransaction",
        ids: [dated!, undated!],
        data: { postedDate: null },
      }),
    ).rejects.toThrow(`${undated}: Posted financial transactions require`);
  });

  it("writes a record once when a bulk names it in two spellings", async () => {
    const [id] = await transactions(1);
    const ids = [id!, id!.toLowerCase()];
    const result = await executeEntityAs(context(), "bulkUpdate", {
      entity: "financialTransaction",
      ids,
      data: { notes: "Synthetic respelled note" },
    });
    expect(result.updatedReferences.map((reference) => reference.id)).toEqual(
      ids,
    );
  });

  it("keeps a financial-transaction bulk update's statements per set", async () => {
    const ids = await transactions(12);
    const small = await statements(() =>
      executeEntityAs(context(), "bulkUpdate", {
        entity: "financialTransaction",
        ids: ids.slice(0, 2),
        data: { itemizationExpectation: "not_expected" },
      }),
    );
    const large = await statements(() =>
      executeEntityAs(context(), "bulkUpdate", {
        entity: "financialTransaction",
        ids,
        data: { itemizationExpectation: "not_expected" },
      }),
    );
    expect(entityBulkUpdateResultSchema.parse(large.value)).toMatchObject({
      updatedReferences: ids.map((id) => ({
        entity: "financialTransaction",
        id,
      })),
      skipped: [],
    });
    // Only the bank writer's own per-row Decision, UPDATE and AuditLog
    // statements grow with the set; locks, reads and checks run once.
    expect(large.count - small.count).toBeLessThanOrEqual(10 * 4);
  });

  it("writes twelve purchase updates in fewer statements than twelve commands", async () => {
    const ids = await purchases(24);
    const commands = (selected: typeof ids) =>
      selected.map((id, index) => ({
        action: "update" as const,
        entity: "purchase" as const,
        id,
        data: { notes: `Synthetic count ${index}` },
      }));
    const singles = await statements(async () => {
      for (const command of commands(ids.slice(0, 12)))
        await executeEntity(context(), command);
    });
    const set = await statements(() =>
      executeEntityUpdates(context(), commands(ids.slice(12)), "full"),
    );
    expect(set.value?.every((outcome) => outcome.ok)).toBe(true);
    // Each single command pays its own transaction, lock and receipt reads.
    expect(set.count).toBeLessThan(singles.count * 0.75);
  });
});
