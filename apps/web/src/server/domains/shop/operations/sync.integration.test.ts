import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { shopOrder, shipmentSourceCapture, run } from "~/server/db/schema";
import { memberImportWorld } from "~/server/domains/purchase-import/operations/order-import.fixtures";
import { recordShipmentEvidence } from "~/server/domains/shipment/repo/evidence";

import { mapShopOrder } from "../policy/order";
import { shopShipmentCaptures } from "../policy/shipments";
import { intakeShopOrder } from "./order-intake";
import { startShopSync } from "./sync";

const ctx = withTestDb();
afterEach(() => setCfEnv(undefined));

const syntheticEvent = {
  type: "in_transit",
  tracking_number: "SYNTHETIC-TRACK-42",
  carrier: "Synthetic Parcel",
  occurred_at: "2026-09-03T10:00:00Z",
  description: "Scan /details?key=synthetic-secret",
};

it("refuses foreign Shop orders, other Run purposes and inactive Shop Runs", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const foreign = await insertFieldsFixture(ctx.db, "ledgerParty", {
    name: "Synthetic other",
    kind: "member",
  });
  const id = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const submit = async (owner: typeof party.id) =>
    intakeShopOrder(
      ctx.db,
      ctx.actor,
      owner,
      id,
      await mapShopOrder({ id: "synthetic-package", ...syntheticEvent }, true),
    );
  await expect(submit(foreign.id)).rejects.toThrow(/does not own/);
  const q = getDb(ctx.db);
  await q.update(run).set({ purpose: "mail_discovery" }).where(eq(run.id, id));
  await expect(submit(party.id)).rejects.toThrow(/does not own/);
  await q
    .update(run)
    .set({ purpose: "shop_sync", status: "completed" })
    .where(eq(run.id, id));
  await expect(submit(party.id)).rejects.toThrow(/no longer running/);
  expect(await q.select().from(shipmentSourceCapture)).toEqual([]);
  expect(await q.select().from(shopOrder)).toEqual([]);
});

it("requires retained Shop evidence even for a running sync owned by the member", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const id = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const mapped = await mapShopOrder(
    { id: "synthetic-standalone", ...syntheticEvent },
    true,
  );
  await intakeShopOrder(ctx.db, ctx.actor, party.id, id, mapped);
  const q = getDb(ctx.db);
  const [row] = await q.select().from(shopOrder);
  const [packet] = shopShipmentCaptures(
    mapped.row.rawPayload,
    row!.lastSyncedAt,
    parseShortcodeFor("shopOrder", row!.shortcode),
  );
  const input = { ...packet!, purchaseId: null };
  await expect(
    recordShipmentEvidence(ctx.db, input, ctx.actor),
  ).rejects.toThrow(/active Shop sync/);
  const actor = { ...ctx.actor, runId: id };
  expect(await recordShipmentEvidence(ctx.db, input, actor)).toMatchObject({
    repeatedObservations: 1,
  });
  const injected = {
    ...input,
    source: {
      ...input.source,
      content: "/orders/example?key=synthetic-secret",
    },
  };
  await expect(recordShipmentEvidence(ctx.db, injected, actor)).rejects.toThrow(
    /must match/,
  );
  expect(await q.select().from(shipmentSourceCapture)).toHaveLength(1);
});
