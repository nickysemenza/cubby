import type { PurchaseId } from "@cubby/schemas/identifiers";
import type {
  ExtractedOrderCandidate,
  ImportWriterInput,
} from "@cubby/schemas/purchase-import";
import { and, eq, sql } from "drizzle-orm";

import { orderIdentityTokens } from "~/domains/purchase-money/server/policy/payment-keys";
import { orderObservationsNaming } from "~/domains/purchase-money/server/repo/order-observation-keys";
import type { Database } from "~/server/db";
import { entityExternalId } from "~/server/db/external-identifier-tables";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { requestedRows } from "~/server/db/helpers/requested";
import { createAppError } from "~/server/errors/app-error";
import {
  ensureExternalSources,
  lockExternalIdentifierParents,
} from "~/server/generic/entity-links/repo/entity-external-ids";

function matchingAliases(
  aliases: NonNullable<ExtractedOrderCandidate["orderAliases"]>,
) {
  const wanted = requestedRows(
    aliases,
    { source: "text", kind: "text", value: "text" },
    "wanted_alias",
  );
  return sql`EXISTS (SELECT 1 FROM ${wanted.from} WHERE ${entityExternalId.source} = ${wanted.col("source")}
    AND ${entityExternalId.kind} = ${wanted.col("kind")} AND ${entityExternalId.externalId} = ${wanted.col("value")})`;
}

export async function purchaseForOrderAliases(
  db: Database,
  aliases: ExtractedOrderCandidate["orderAliases"],
) {
  const identities = aliases?.filter(
    (alias) => alias.kind !== "invoice_number",
  );
  if (!identities?.length) return null;
  const owners = await getDb(db)
    .selectDistinct({ id: entityExternalId.entityId })
    .from(entityExternalId)
    .where(
      and(
        notDeleted(entityExternalId),
        eq(entityExternalId.entityKind, "purchase"),
        matchingAliases(identities),
      ),
    );
  if (owners.length > 1)
    throw createAppError(
      "EXTERNAL_ID_CONFLICT",
      "Order identifiers name multiple existing Purchases.",
    );
  return owners[0]?.id ?? null;
}

export async function retainOrderAliases(
  db: Database,
  purchaseId: PurchaseId,
  aliases: ExtractedOrderCandidate["orderAliases"],
) {
  if (!aliases?.length) return;
  await withTransaction(db, async (tx) => {
    await lockExternalIdentifierParents(tx, [
      { entityId: purchaseId, entityKind: "purchase" },
    ]);
    await ensureExternalSources(
      tx,
      aliases.map((alias) => alias.source),
    );
    const held = await tx
      .select()
      .from(entityExternalId)
      .where(and(notDeleted(entityExternalId), matchingAliases(aliases)));
    if (held.some((row) => row.entityId !== purchaseId))
      throw createAppError(
        "EXTERNAL_ID_CONFLICT",
        "Order identifier already belongs to another record.",
      );
    const key = (source: string, kind: string, value: string) =>
      JSON.stringify([source, kind, value]);
    const seen = new Set(
      held.map((row) => key(row.source, row.kind, row.externalId)),
    );
    const missing = aliases.flatMap((alias) => {
      const identity = key(alias.source, alias.kind, alias.value);
      if (seen.has(identity)) return [];
      seen.add(identity);
      return [
        {
          entityKind: "purchase" as const,
          entityId: purchaseId,
          source: alias.source,
          kind: alias.kind,
          externalId: alias.value,
        },
      ];
    });
    if (missing.length) await tx.insert(entityExternalId).values(missing);
  });
}

/**
 * Bridge order identities onto a Purchase without contesting ownership: an
 * alias another record already holds stays where it is, the rest are added.
 */
export async function retainUnclaimedOrderAliases(
  db: Database,
  purchaseId: PurchaseId,
  aliases: ExtractedOrderCandidate["orderAliases"],
) {
  if (!aliases?.length) return;
  const held = await getDb(db)
    .select({
      entityId: entityExternalId.entityId,
      source: entityExternalId.source,
      kind: entityExternalId.kind,
      externalId: entityExternalId.externalId,
    })
    .from(entityExternalId)
    .where(and(notDeleted(entityExternalId), matchingAliases(aliases)));
  const free = aliases.filter(
    (alias) =>
      !held.some(
        (row) =>
          row.entityId !== purchaseId &&
          row.source === alias.source &&
          row.kind === alias.kind &&
          row.externalId === alias.value,
      ),
  );
  if (free.length) await retainOrderAliases(db, purchaseId, free);
}

// Every strong identifier on an observation points to its first booking scope.
// The caller holds the household money gate across the lookup and append.
export async function resolveOrderScopeKeys(
  db: Database,
  orders: readonly {
    vendorId: string;
    ledgerPartyId: string | null;
    extraction: ImportWriterInput["extraction"];
  }[],
) {
  const groups = new Map<string, Set<string>>();
  const tokensByOrder = orders.map(({ vendorId, extraction }) => {
    const tokens = orderIdentityTokens(extraction.candidate);
    const keys = tokens.map((token) => `${vendorId}:${token}`);
    const joined = new Set(
      keys.flatMap((key) => [...(groups.get(key) ?? [key])]),
    );
    for (const key of joined) groups.set(key, joined);
    return keys;
  });
  const keys = [...groups.keys()].sort();
  if (!keys.length) return orders.map(() => null);
  const existing = await orderObservationsNaming(
    db,
    keys.flatMap((key) => [`order:vendor:${key}`, `order-identity:${key}`]),
    orders.map((order) => order.ledgerPartyId),
  );
  const scopes = new Map<Set<string>, string>();
  for (const {
    key,
    observation: { orderScopeKey: stored, extraction },
  } of existing) {
    const group = groups.get(
      key.replace(/^(?:order:vendor:|order-identity:)/u, ""),
    )!;
    const token = stored ?? orderIdentityTokens(extraction.candidate)[0];
    if (!token) continue;
    const previous = scopes.get(group);
    if (previous && previous !== token)
      throw new Error(
        "Order identifiers name multiple existing purchase events.",
      );
    scopes.set(group, token);
  }
  return tokensByOrder.map((keys) => {
    const first = keys[0];
    if (!first) return null;
    const group = groups.get(first)!;
    const scope = scopes.get(group) ?? first.slice(first.indexOf(":") + 1);
    scopes.set(group, scope);
    return scope;
  });
}
