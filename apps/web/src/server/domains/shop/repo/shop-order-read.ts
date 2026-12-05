import { sql } from "drizzle-orm";
import { z } from "zod";

import {
  shopOrderRepositoryReadSchema,
  shopOrderSchemaBindings,
} from "~/entity/generated/entity-schema-bindings.shopOrder.gen";
import { shopOrder } from "~/server/db/schema";
import { defineRepository } from "~/server/entity-kernel/repo/repository";
import { listScaffold } from "~/server/generic/list/repo/list";

import { shopAmount } from "../policy/amount";

const storedAmount = z.tuple([z.string().nullable(), z.string().nullable()]);
const amountColumn = (
  column:
    | typeof shopOrder.total
    | typeof shopOrder.lineSum
    | typeof shopOrder.unitemizedDelta,
) =>
  sql`ARRAY[${column}::text, ${shopOrder.currency}]`.mapWith((value) => {
    const [minor, currency] = storedAmount.parse(value);
    return minor === null ? null : shopAmount(BigInt(minor), currency);
  });

export const shopOrderRepository = defineRepository("shopOrder", {
  schemas: shopOrderSchemaBindings,
  scaffold: listScaffold("shopOrder", shopOrder, {
    readSchema: shopOrderRepositoryReadSchema,
    read: {
      columns: {
        total: amountColumn(shopOrder.total),
        lineSum: amountColumn(shopOrder.lineSum),
        unitemizedDelta: amountColumn(shopOrder.unitemizedDelta),
      },
      references: {
        ledgerPartyId: {
          kind: "lookup",
          missing: "error",
          includeDeleted: true,
        },
        linkedPurchaseId: {
          kind: "lookup",
          missing: "null",
          includeDeleted: true,
        },
        vendorId: { kind: "lookup", missing: "null", includeDeleted: true },
      },
    },
  }),
});
