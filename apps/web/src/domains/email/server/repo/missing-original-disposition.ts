import { parseEntityId, type VendorId } from "@cubby/schemas/identifiers";
import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { unwithdrawnMailEventSql } from "~/server/db/helpers/mail-event";
import {
  dataExceptionRecord,
  email,
  orderMail,
  orderMailEvent,
} from "~/server/db/schema";
import { recordChange } from "~/server/generic/changes/repo/change";

/**
 * A new retained order event can make a previously exhausted deleted-original
 * search productive. Reopen only deleted Email gaps for the same member,
 * vendor, and exact vendor order id; repeated source sweeps do not touch them.
 */
export async function reopenMissingOriginalResearch(
  db: Database,
  input: { ledgerPartyId: string; eventIds: readonly string[] },
) {
  if (!input.eventIds.length) return 0;
  const q = getDb(db);
  const currentOrders = await q
    .selectDistinct({
      orderId: orderMailEvent.orderId,
      vendorId: orderMail.vendorId,
    })
    .from(orderMailEvent)
    .innerJoin(orderMail, eq(orderMail.id, orderMailEvent.orderMailId))
    .where(
      and(
        inArray(orderMailEvent.id, [...input.eventIds]),
        isNotNull(orderMailEvent.orderId),
        isNull(orderMailEvent.supersededAt),
        unwithdrawnMailEventSql(sql`${orderMailEvent.id}`),
      ),
    );
  if (!currentOrders.length) return 0;
  return reopenMissingOriginalResearchForOrders(db, {
    ledgerPartyId: input.ledgerPartyId,
    orders: currentOrders.flatMap((row) =>
      row.orderId === null
        ? []
        : [{ orderId: row.orderId, vendorId: row.vendorId }],
    ),
  });
}

export async function reopenMissingOriginalResearchForOrders(
  db: Database,
  input: {
    ledgerPartyId: string;
    orders: readonly { orderId: string; vendorId: VendorId | null }[];
  },
) {
  if (!input.orders.length) return 0;
  const matchingTerms = input.orders.map((row) =>
    and(
      eq(orderMailEvent.orderId, row.orderId),
      row.vendorId === null
        ? isNull(orderMail.vendorId)
        : eq(orderMail.vendorId, row.vendorId),
    ),
  );
  if (!matchingTerms.length) return 0;
  const matchingOrders = or(...matchingTerms);
  const q = getDb(db);
  const emailIds = await q
    .selectDistinct({ id: email.id })
    .from(email)
    .innerJoin(
      orderMailEvent,
      eq(orderMailEvent.orderMailId, email.orderMailId),
    )
    .innerJoin(orderMail, eq(orderMail.id, orderMailEvent.orderMailId))
    .where(
      and(
        eq(
          email.ledgerPartyId,
          parseEntityId("ledgerParty", input.ledgerPartyId),
        ),
        eq(email.status, "deleted"),
        matchingOrders,
        isNull(orderMailEvent.supersededAt),
        unwithdrawnMailEventSql(sql`${orderMailEvent.id}`),
        isNull(email.deletedAt),
      ),
    );
  if (!emailIds.length) return 0;
  const cleared = await q
    .delete(dataExceptionRecord)
    .where(
      and(
        eq(dataExceptionRecord.entityKind, "email"),
        eq(dataExceptionRecord.check, "email_original_missing"),
        inArray(
          dataExceptionRecord.entityId,
          emailIds.map((row) => row.id),
        ),
      ),
    )
    .returning({ id: dataExceptionRecord.id });
  if (cleared.length)
    await recordChange(db, { kind: "source", categories: ["email"] });
  return cleared.length;
}

export async function clearMissingOriginalResearchForEmail(
  db: Database,
  emailId: string,
) {
  const cleared = await getDb(db)
    .delete(dataExceptionRecord)
    .where(
      and(
        eq(dataExceptionRecord.entityKind, "email"),
        eq(dataExceptionRecord.entityId, emailId),
        eq(dataExceptionRecord.check, "email_original_missing"),
      ),
    )
    .returning({ id: dataExceptionRecord.id });
  if (cleared.length)
    await recordChange(db, { kind: "source", categories: ["email"] });
  return cleared.length;
}
