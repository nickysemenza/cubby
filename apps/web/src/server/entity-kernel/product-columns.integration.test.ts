import { expectStatementBudget } from "tooling/test/statement-budget";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import * as photos from "~/domains/photo-import/server/repo/run/converge-open-proposals";
import * as retained from "~/domains/purchase-import/server/repo/retained-product-reconsideration-runner";
import { assignmentsInForceByRecord } from "~/server/ai/fields/repo/field-decisions";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { productCatalogLookup } from "~/server/db/schema";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { entityKernelContextSchema } from "./adapter";
import { executeEntity, executeEntityUpdates } from "./execute";

describe("Product column follow-ups", () => {
  const ctx = withTestDb();
  let queue: ReturnType<typeof captureBackgroundQueue>;
  beforeEach(() => {
    queue = captureBackgroundQueue();
  });
  afterEach(() => {
    queue.restore();
    vi.restoreAllMocks();
  });
  const context = (db = ctx.db) =>
    entityKernelContextSchema.parse(
      createTestRequestContext(db, { auth: { userId: ctx.actor.userId } }),
    );
  const setup = async (count: number) => {
    const rows = [];
    for (let i = 0; i < count; i++)
      rows.push(
        await createProductIdentityFixture(
          ctx.db,
          makeProductInput({ name: "Synthetic variant " + i, model: null }),
          ctx.actor,
        ),
      );
    queue.messages.length = 0;
    return {
      rows,
      photo: vi.spyOn(
        photos,
        "convergeOpenPhotoProposalsForProductsAfterCommit",
      ),
      imports: vi.spyOn(
        retained,
        "reconsiderRetainedImportProductsForProductsAfterCommit",
      ),
    };
  };
  const lookups = () =>
    repositoryQueries(ctx.db).select().from(productCatalogLookup);
  const wakes = () =>
    queue.messages.filter(
      (message) => "kind" in message && message.kind === "product_cover_lookup",
    );
  it.each(["single", "bulk", "commands"])(
    "schedules identity changes once for %s",
    async (mode) => {
      const { rows, photo, imports } = await setup(mode === "single" ? 1 : 3);
      const commands = rows.map(({ id }, i) => ({
        action: "update" as const,
        entity: "product" as const,
        id,
        data: { model: mode === "commands" ? "Variant " + i : "Variant" },
      }));
      if (mode === "single") await executeEntity(context(), commands[0]!);
      else if (mode === "commands")
        await executeEntityUpdates(context(), commands, "reference");
      else
        await executeEntity(context(), {
          action: "bulkUpdate",
          entity: "product",
          ids: rows.map((r) => r.id),
          data: { model: "Variant" },
        });
      const ids = rows.map((r) => r.entityId).sort();
      expect(
        (await lookups())
          .filter((row) => row.evidence.startsWith("identity:"))
          .map((row) => row.productId)
          .sort(),
      ).toEqual(ids);
      expect(wakes()).toHaveLength(1);
      expect(photo.mock.calls.map((call) => [...call[1]].sort())).toEqual([
        ids,
      ]);
      expect(imports.mock.calls.map((call) => [...call[2]].sort())).toEqual([
        ids,
      ]);
    },
  );
  it("distinguishes unrelated edits, photo fields and unchanged identity", async () => {
    const { rows, photo, imports } = await setup(2);
    const bulk = (data: Record<string, unknown>) =>
      executeEntity(context(), {
        action: "bulkUpdate",
        entity: "product",
        ids: rows.map((r) => r.id),
        data,
      });
    await bulk({ notes: "Synthetic note" });
    expect(photo).not.toHaveBeenCalled();
    await bulk({ materialComposition: "Cotton" });
    expect(photo).toHaveBeenCalledTimes(1);
    expect(imports).not.toHaveBeenCalled();
    await bulk({ model: null, usdaUnavailable: true });
    expect(photo).toHaveBeenCalledTimes(2);
    expect(imports).toHaveBeenCalledTimes(1);
    expect(wakes()).toHaveLength(0);
  });
  it("rolls back requests and discards the wake on failure", async () => {
    const { rows } = await setup(2);
    const before = await lookups();
    await expect(
      withTransactionDatabase(ctx.db, async (db) => {
        await executeEntity(context(db), {
          action: "bulkUpdate",
          entity: "product",
          ids: rows.map((r) => r.id),
          data: { model: "Rollback" },
        });
        expect(
          (
            await repositoryQueries(db).select().from(productCatalogLookup)
          ).filter((row) => row.evidence.startsWith("identity:")),
        ).toHaveLength(rows.length);
        throw new Error("Abort synthetic write");
      }),
    ).rejects.toThrow("Abort synthetic write");
    expect(await lookups()).toEqual(before);
    expect(wakes()).toHaveLength(0);
  });
  it.each([2, 12])(
    "bounds the work for %i identical patches",
    async (count) => {
      const { rows } = await setup(count);
      await expectStatementBudget(
        () =>
          executeEntity(context(), {
            action: "bulkUpdate",
            entity: "product",
            ids: rows.map((r) => r.id),
            data: { model: "Shared" },
          }),
        // One post-commit lookup finds affected spending records for the
        // entire batch, and one read finds the earlier clears these values
        // supersede, regardless of how many products changed.
        { statements: 17, parameters: 256 },
      );
      expect(wakes()).toHaveLength(1);
    },
  );
  it.each([1, 6])(
    "settles clears and re-entries together for %i products each",
    async (count) => {
      const { rows } = await setup(count * 3);
      const reentered = rows.slice(0, count);
      const cleared = rows.slice(count, count * 2);
      const entered = rows.slice(count * 2);
      const bulk = (ids: string[], model: string | null) =>
        executeEntity(context(), {
          action: "bulkUpdate",
          entity: "product",
          ids,
          data: { model },
        });
      const codes = (group: typeof rows) => group.map((row) => row.id);
      await bulk(codes([...reentered, ...cleared]), "First");
      await bulk(codes(reentered), null);

      const patches: [typeof rows, string | null][] = [
        [reentered, "Second"],
        [cleared, null],
        [entered, "Second"],
      ];
      const outcomes = await expectStatementBudget(
        () =>
          executeEntityUpdates(
            context(),
            patches.flatMap(([group, model]) =>
              group.map(({ id }) => ({
                action: "update" as const,
                entity: "product" as const,
                id,
                data: { model },
              })),
            ),
            "reference",
          ),
        { statements: 26, parameters: 256 },
      );
      expect(outcomes?.every((outcome) => outcome.ok)).toBe(true);

      const held = await assignmentsInForceByRecord(
        ctx.db,
        "product",
        rows.map((row) => row.entityId),
        ["model"],
      );
      const modelHeld = (group: typeof rows) =>
        group.map((row) => held.get(row.entityId)?.get("model"));
      expect(modelHeld(reentered)).toEqual(
        reentered.map(() => ({ kind: "set", value: "Second" })),
      );
      expect(modelHeld(cleared)).toEqual(
        cleared.map(() => ({ kind: "none", value: null })),
      );
      expect(modelHeld(entered)).toEqual(entered.map(() => undefined));
    },
  );
  it("keeps a value entered after a clear in the same batch", async () => {
    const { rows } = await setup(1);
    const { id, entityId } = rows[0]!;
    await executeEntity(context(), {
      action: "update",
      entity: "product",
      id,
      data: { model: "First" },
    });
    const outcomes = await executeEntityUpdates(
      context(),
      [null, "Second"].map((model) => ({
        action: "update" as const,
        entity: "product" as const,
        id,
        data: { model },
      })),
      "reference",
    );
    expect(outcomes?.every((outcome) => outcome.ok)).toBe(true);
    const held = await assignmentsInForceByRecord(
      ctx.db,
      "product",
      [entityId],
      ["model"],
    );
    expect(held.get(entityId)?.get("model")).toEqual({
      kind: "set",
      value: "Second",
    });
  });
});
