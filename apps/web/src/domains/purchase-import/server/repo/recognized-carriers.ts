/**
 * Set-based carrier fill for Shipments whose tracking number or observations
 * prove a carrier: one money-locked transaction for the page.
 */
import { systemActor, type ActorContext } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, isNull, sql } from "drizzle-orm";

import { lockShipmentWrites } from "~/domains/shipment/server/repo/shipment-identity-writer";
import {
  shipmentRulings,
  updateShipmentRows,
} from "~/domains/shipment/server/repo/shipment-mutations";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { shipment } from "~/server/db/schema";

export type RecognizedCarrier = { id: string; carrierId: string };

/** Fill recognized carriers for one page; returns how many Shipments took one. */
export async function applyRecognizedCarriers(
  db: Database,
  recognized: readonly RecognizedCarrier[],
  actor: ActorContext = systemActor(),
): Promise<number> {
  if (!recognized.length) return 0;
  const carriers = new Map(recognized.map((row) => [row.id, row.carrierId]));
  return withMoneyLock(db, async (tx) => {
    await lockShipmentWrites(tx);
    const open = await repositoryQueries(tx)
      .select()
      .from(shipment)
      .where(
        and(
          sql`${shipment.id} = ANY(${uuidArrayParam([...carriers.keys()])})`,
          isNull(shipment.carrierId),
          notDeleted(shipment),
        ),
      );
    return updateShipmentRows(
      tx,
      open.map((row) => ({
        row,
        values: { carrierId: parseEntityId("vendor", carriers.get(row.id)!) },
      })),
      actor,
      await shipmentRulings(
        tx,
        open.map((row) => row.id),
      ),
    );
  });
}
