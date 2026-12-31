import type { ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  type VendorId,
  type VendorShortcode,
} from "@cubby/schemas/identifiers";
import type { SenderAttribution } from "@cubby/schemas/mail-coverage";
import type { setVendorSenderInput } from "@cubby/schemas/vendor";
import {
  vendorEmailSender,
  vendorEmailSenderPolicies,
} from "@cubby/schemas/vendor-import-fields";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";

import {
  isMoreSpecificSiblingVendor,
  siblingRetailerDomains,
} from "~/domains/purchase-money/server/policy/sibling-retailers";
import { readSenderAttributions } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import {
  broadcastSender,
  distinctSenderDomain,
  senderAddress,
  senderDomain,
  SHARED_PLATFORM_DOMAINS,
} from "~/lib/vendor/domains";
import type { Database, DrizzleTransaction } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { vendor } from "~/server/db/retained-tables";
import { auditLog } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import {
  decodeAuditCursor,
  encodeAuditCursor,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
type Db = Database | DrizzleTransaction;

/** Acquire in address order before Vendor locks; late receipt learning must never wait on a merger. */
export async function lockSenderAttributionAddress(
  db: Db,
  address: string,
  tryOnly = false,
): Promise<boolean> {
  // Receipt learning and member reassignment can claim the same previously unmapped address.
  const key = `vendor-sender:${address}`;
  const client = unwrapDb(db);
  if (tryOnly) {
    const result = z
      .object({ rows: z.array(z.object({ acquired: z.boolean() })) })
      .parse(
        await client.execute(
          sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS acquired`,
        ),
      ).rows[0];
    if (!result?.acquired) return false;
  } else
    await client.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`,
    );
  return true;
}

/** On a domain that serves many senders, only a platform's tagged address
 * (`store+<id>@`) names one seller; a member adds any other. */
const namesOneSeller = (address: string): boolean =>
  distinctSenderDomain(address) !== null ||
  (/\+[^@]+@/u.test(address) &&
    SHARED_PLATFORM_DOMAINS.has(senderDomain(address) ?? ""));

export function isLessSpecificSiblingSender(
  seller: { website: string | null; browserDomains: readonly string[] },
  address: string,
): boolean {
  const domain = distinctSenderDomain(address);
  return (
    domain !== null &&
    siblingRetailerDomains(seller).includes(domain) &&
    isMoreSpecificSiblingVendor(seller, {
      website: `https://${domain}`,
      browserDomains: [],
    })
  );
}

async function isLessSpecificSiblingSenderForVendor(
  db: Db,
  address: string,
  vendorId: VendorId,
): Promise<boolean> {
  if (!distinctSenderDomain(address)) return false;
  const [row] = await unwrapDb(db)
    .select({
      website: vendor.website,
      browserDomains: vendor.browserDomains,
    })
    .from(vendor)
    .where(and(eq(vendor.id, vendorId), notDeleted(vendor)))
    .limit(1);
  return Boolean(row && isLessSpecificSiblingSender(row, address));
}

/** Accepted receipt evidence can add an address that names one seller. A member's
 * exclusion is never automatically reversed. */
export async function learnAcceptedSender(
  db: Db,
  sender: string | null,
  vendorId: VendorId,
  actor: ActorContext,
): Promise<boolean> {
  const address = senderAddress(sender);
  if (!address || !namesOneSeller(address)) return false;
  if (await isLessSpecificSiblingSenderForVendor(db, address, vendorId))
    return false;
  const [proof] = await readSenderAttributions(db, [address]);
  return proof ? learnFromProof(db, proof, vendorId, actor) : false;
}

async function learnFromProof(
  db: Db,
  proof: SenderAttribution,
  vendorId: VendorId,
  actor: ActorContext,
): Promise<boolean> {
  const address = proof.sender;
  if (
    proof.state !== "unmapped" ||
    proof.evidenceCount === 0 ||
    new Set(proof.evidence.map((item) => item.vendorId)).size !== 1
  )
    return false;
  const client = unwrapDb(db);
  if (!(await lockSenderAttributionAddress(db, address, true))) return false;
  const [row] = await client
    .select()
    .from(vendor)
    .where(and(eq(vendor.id, vendorId), notDeleted(vendor)))
    .for("no key update");
  if (
    !row ||
    proof.evidence[0]?.vendorId !== row.shortcode ||
    row.orderEmailSenders.length >= 50
  )
    return false;
  const policies = vendorEmailSenderPolicies.parse(
    row.orderEmailSenderPolicies,
  );
  if (
    policies[address] === "excluded" ||
    row.orderEmailSenders.some((value) => senderAddress(value) === address)
  )
    return false;
  // Recheck both ownership and the positive evidence after acquiring the lock.
  const [current] = await readSenderAttributions(db, [address]);
  if (
    !current ||
    current.state !== "unmapped" ||
    current.evidenceCount === 0 ||
    current.evidence[0]?.vendorId !== row.shortcode ||
    current.evidence.some((item) => item.vendorId !== row.shortcode)
  )
    return false;
  const senders = [...new Set([...row.orderEmailSenders, address])];
  const nextPolicies = { ...policies, [address]: "learned" as const };
  await client
    .update(vendor)
    .set({
      orderEmailSenders: senders,
      orderEmailSenderPolicies: nextPolicies,
    })
    .where(eq(vendor.id, vendorId));
  await logAuditEntry(db, actor, {
    entityKind: "vendor",
    entityId: vendorId,
    action: "update",
    changes: {
      orderEmailSenders: { from: row.orderEmailSenders, to: senders },
      orderEmailSenderPolicies: { from: policies, to: nextPolicies },
    },
  });
  await recordChange(db, { kind: "source", categories: ["vendor", "email"] });
  return true;
}

type SenderAttributionAuditEntry = {
  vendorId: VendorId;
  vendorShortcode: VendorShortcode;
  auditEntryKey: string;
};

export type SenderAttributionReceipt = {
  operationId: string;
  sender: string;
  affectedVendorIds: VendorId[];
  fromVendorId: VendorId | null;
  toVendorId: VendorId | null;
  entries: SenderAttributionAuditEntry[];
};

const senderAttributionMetaSchema = z.strictObject({
  kind: z.literal("sender_attribution"),
  operationId: z.uuid(),
  sequence: z.number().int().positive().optional(),
  senderAddress: vendorEmailSender,
  affectedVendorIds: z.array(z.uuid()).min(1),
  fromVendorId: z.uuid().nullable(),
  toVendorId: z.uuid().nullable(),
});

const senderAttributionChangeSchema = z.object({
  orderEmailSenders: z.object({
    from: z.array(z.string()),
    to: z.array(z.string()),
  }),
  orderEmailSenderPolicies: z.object({
    from: vendorEmailSenderPolicies,
    to: vendorEmailSenderPolicies,
  }),
  senderAttribution: z.object({
    from: z.null(),
    to: senderAttributionMetaSchema,
  }),
});

function canonicalPolicyEntries(
  policies: Record<string, "learned" | "confirmed" | "excluded">,
): string {
  return JSON.stringify(
    Object.entries(policies).sort(([a], [b]) => a.localeCompare(b)),
  );
}

function policiesWithoutSender(
  policies: Record<string, "learned" | "confirmed" | "excluded">,
  normalizedSender: string,
): Record<string, "learned" | "confirmed" | "excluded"> {
  const rest: Record<string, "learned" | "confirmed" | "excluded"> = {};
  for (const [key, value] of Object.entries(policies)) {
    if (senderAddress(key) !== normalizedSender) rest[key] = value;
  }
  return rest;
}

function matchesExactSenderDelta(input: {
  sender: string;
  isTarget: boolean;
  sendersFrom: readonly string[];
  sendersTo: readonly string[];
  policiesFrom: Record<string, "learned" | "confirmed" | "excluded">;
  policiesTo: Record<string, "learned" | "confirmed" | "excluded">;
}): boolean {
  const fromOthers = input.sendersFrom.filter(
    (address) => senderAddress(address) !== input.sender,
  );
  const toOthers = input.sendersTo.filter(
    (address) => senderAddress(address) !== input.sender,
  );
  if (JSON.stringify(fromOthers) !== JSON.stringify(toOthers)) return false;
  if (
    canonicalPolicyEntries(
      policiesWithoutSender(input.policiesFrom, input.sender),
    ) !==
    canonicalPolicyEntries(
      policiesWithoutSender(input.policiesTo, input.sender),
    )
  ) {
    return false;
  }
  const hasInFrom = input.sendersFrom.some(
    (address) => senderAddress(address) === input.sender,
  );
  const hasInTo = input.sendersTo.some(
    (address) => senderAddress(address) === input.sender,
  );
  if (input.isTarget) {
    return hasInTo && input.policiesTo[input.sender] === "confirmed";
  }
  return hasInFrom && !hasInTo && input.policiesTo[input.sender] === "excluded";
}

/**
 * Rejects undo if any newer `sender_attribution` operation for the same
 * normalized sender has not been explicitly undone, preventing ABA reversals.
 */
async function assertNoNewerActiveSenderAttributionOperations(
  client: ReturnType<typeof unwrapDb>,
  params: {
    normalizedSender: string;
    operationId: string;
    targetSequence: number | null;
    targetMaxCreatedAt: number;
  },
): Promise<void> {
  const otherSenderAuditRows = await client
    .select({
      createdAt: auditLog.createdAt,
      changes: auditLog.changes,
    })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityKind, "vendor"),
        eq(auditLog.action, "update"),
        sql`${auditLog.changes}->'senderAttribution'->'to'->>'kind' = 'sender_attribution'`,
        sql`${auditLog.changes}->'senderAttribution'->'to'->>'senderAddress' = ${params.normalizedSender}`,
        sql`${auditLog.changes}->'senderAttribution'->'to'->>'operationId' <> ${params.operationId}`,
      ),
    );
  const otherOps = new Map<
    string,
    {
      operationId: string;
      sequence: number | null;
      maxCreatedAt: number;
      affectedVendorIds: Set<string>;
    }
  >();
  for (const row of otherSenderAuditRows) {
    const parsed = senderAttributionChangeSchema.safeParse(row.changes);
    if (!parsed.success) continue;
    const meta = parsed.data.senderAttribution.to;
    const createdMs = row.createdAt.getTime();
    const existing = otherOps.get(meta.operationId);
    if (!existing) {
      otherOps.set(meta.operationId, {
        operationId: meta.operationId,
        sequence: meta.sequence ?? null,
        maxCreatedAt: createdMs,
        affectedVendorIds: new Set(meta.affectedVendorIds),
      });
    } else {
      if (createdMs > existing.maxCreatedAt) existing.maxCreatedAt = createdMs;
      if (meta.sequence !== undefined) existing.sequence = meta.sequence;
      for (const id of meta.affectedVendorIds)
        existing.affectedVendorIds.add(id);
    }
  }
  const newerOps = [...otherOps.values()].filter((other) => {
    if (params.targetSequence !== null && other.sequence !== null) {
      return other.sequence > params.targetSequence;
    }
    if (params.targetSequence === null && other.sequence !== null) {
      return other.maxCreatedAt >= params.targetMaxCreatedAt;
    }
    return other.maxCreatedAt > params.targetMaxCreatedAt;
  });
  if (newerOps.length === 0) return;

  const newerOpIds = newerOps.map((op) => op.operationId);
  const newerUndoRows = await client
    .select({
      entityId: auditLog.entityId,
      undoneOpId: sql<string | null>`COALESCE(
        ${auditLog.changes}->'senderAttribution'->'to'->>'undoneOperationId',
        ${auditLog.changes}->'undoSenderAttribution'->>'to'
      )`,
    })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityKind, "vendor"),
        eq(auditLog.action, "update"),
        or(
          and(
            sql`${auditLog.changes}->'senderAttribution'->'to'->>'kind' = 'sender_attribution_undo'`,
            sql`${auditLog.changes}->'senderAttribution'->'to'->>'senderAddress' = ${params.normalizedSender}`,
            inArray(
              sql`${auditLog.changes}->'senderAttribution'->'to'->>'undoneOperationId'`,
              newerOpIds,
            ),
          ),
          inArray(
            sql`${auditLog.changes}->'undoSenderAttribution'->>'to'`,
            newerOpIds,
          ),
        ),
      ),
    );
  const undoneVendorsByOp = new Map<string, Set<string>>();
  for (const row of newerUndoRows) {
    if (!row.undoneOpId) continue;
    let set = undoneVendorsByOp.get(row.undoneOpId);
    if (!set) {
      set = new Set();
      undoneVendorsByOp.set(row.undoneOpId, set);
    }
    set.add(row.entityId);
  }
  const hasActiveNewerOp = newerOps.some((op) => {
    const undone = undoneVendorsByOp.get(op.operationId);
    if (!undone) return true;
    for (const vendorId of op.affectedVendorIds) {
      if (!undone.has(vendorId)) return true;
    }
    return false;
  });
  if (hasActiveNewerOp) {
    throw staleSenderAttributionUndo();
  }
}

function staleSenderAttributionUndo(
  message = "This sender attribution changed afterward and cannot be undone.",
) {
  return createAppError("RECORD_WORK_STALE", message);
}

/** Optimistic ownership check prevents a stale inspector from silently moving a newer decision. */
export async function setSenderAttribution(
  db: Db,
  input: z.infer<typeof setVendorSenderInput>,
  actor: ActorContext,
): Promise<SenderAttributionReceipt> {
  if (broadcastSender(input.sender) && input.vendorId)
    throw new Error(
      "This provider-wide address serves multiple sellers; use receipt-level attribution.",
    );
  const client = unwrapDb(db);
  await lockSenderAttributionAddress(db, input.sender);
  const rows = await client
    .select()
    .from(vendor)
    .where(
      and(
        notDeleted(vendor),
        or(
          sql`EXISTS (SELECT 1 FROM unnest(${vendor.orderEmailSenders}) AS known(address) WHERE lower(trim(known.address)) = ${input.sender})`,
          input.vendorId ? eq(vendor.shortcode, input.vendorId) : undefined,
        ),
      ),
    )
    .orderBy(vendor.id)
    .for("no key update");
  const owners = rows.filter((row) =>
    row.orderEmailSenders.some(
      (value) => senderAddress(value) === input.sender,
    ),
  );
  if (
    JSON.stringify(owners.map((row) => row.shortcode).sort()) !==
    JSON.stringify([...input.expectedVendorIds].sort())
  )
    throw new Error(
      "Sender attribution changed. Refresh coverage before saving.",
    );
  const target = input.vendorId
    ? rows.find((row) => row.shortcode === input.vendorId)
    : null;
  if (input.vendorId && !target) throw new Error("Vendor not found.");
  const affectedRows = rows.filter(
    (row) =>
      row.id === target?.id || owners.some((owner) => owner.id === row.id),
  );
  const operationId = crypto.randomUUID();
  const [seqRow] = await client
    .select({
      maxSeq: sql<number>`COALESCE(MAX(CASE WHEN (${auditLog.changes}->'senderAttribution'->'to'->>'sequence') ~ '^[0-9]+$' THEN (${auditLog.changes}->'senderAttribution'->'to'->>'sequence')::int ELSE 0 END), 0)`,
      opCount: sql<number>`COUNT(DISTINCT (${auditLog.changes}->'senderAttribution'->'to'->>'operationId'))::int`,
    })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityKind, "vendor"),
        eq(auditLog.action, "update"),
        sql`${auditLog.changes}->'senderAttribution'->'to'->>'kind' = 'sender_attribution'`,
        sql`${auditLog.changes}->'senderAttribution'->'to'->>'senderAddress' = ${input.sender}`,
      ),
    );
  const sequence = Math.max(seqRow?.maxSeq ?? 0, seqRow?.opCount ?? 0) + 1;
  const affectedVendorIds = affectedRows
    .map((row) => row.id)
    .sort((a, b) => a.localeCompare(b));
  const fromVendorIds = owners
    .map((owner) => owner.id)
    .sort((a, b) => a.localeCompare(b));
  const fromVendorId = fromVendorIds.length === 1 ? fromVendorIds[0]! : null;
  const toVendorId = target?.id ?? null;
  const senderAttributionMeta = {
    kind: "sender_attribution" as const,
    operationId,
    sequence,
    senderAddress: input.sender,
    affectedVendorIds,
    fromVendorId,
    toVendorId,
  };
  const entries: SenderAttributionAuditEntry[] = [];
  for (const row of affectedRows) {
    const previousPolicies = vendorEmailSenderPolicies.parse(
      row.orderEmailSenderPolicies,
    );
    const senders =
      row.id === target?.id
        ? [...new Set([...row.orderEmailSenders, input.sender])]
        : row.orderEmailSenders.filter(
            (address) => senderAddress(address) !== input.sender,
          );
    if (senders.length > 50)
      throw new Error("This Vendor already has fifty sender addresses.");
    const nextPolicies = {
      ...previousPolicies,
      [input.sender]:
        row.id === target?.id ? ("confirmed" as const) : ("excluded" as const),
    };
    await client
      .update(vendor)
      .set({
        orderEmailSenders: senders,
        orderEmailSenderPolicies: nextPolicies,
      })
      .where(eq(vendor.id, row.id));
    const auditEntryKey = await logAuditEntry(db, actor, {
      entityKind: "vendor",
      entityId: row.id,
      action: "update",
      changes: {
        orderEmailSenders: { from: row.orderEmailSenders, to: senders },
        orderEmailSenderPolicies: {
          from: previousPolicies,
          to: nextPolicies,
        },
        senderAttribution: {
          from: null,
          to: senderAttributionMeta,
        },
      },
    });
    if (auditEntryKey) {
      entries.push({
        vendorId: row.id,
        vendorShortcode: parseShortcodeFor("vendor", row.shortcode),
        auditEntryKey,
      });
    }
  }
  await recordChange(db, { kind: "source", categories: ["vendor", "email"] });
  return {
    operationId,
    sender: input.sender,
    affectedVendorIds,
    fromVendorId,
    toVendorId,
    entries,
  };
}

export type UndoSenderAttributionInput =
  | {
      sender: string;
      auditEntryKeys: readonly string[];
      operationId?: string;
    }
  | {
      operationId: string;
      sender?: string;
      auditEntryKeys?: readonly string[];
    };

export type UndoSenderAttributionResult = {
  operationId: string;
  sender: string;
  restoredVendorIds: VendorId[];
  restoredVendorShortcodes: VendorShortcode[];
  replayed: boolean;
};

/**
 * Dependency-checked undo for `setSenderAttribution`. Requires the complete
 * set of audit entries belonging to one `operationId` and exact `senderAddress`
 * delta match, acquires locks in the established order (address lock, then
 * affected + currently owning Vendors sorted by `Vendor.id`), and restores
 * both `orderEmailSenders` and `orderEmailSenderPolicies` atomically only if
 * no subsequent edit changed any affected Vendor.
 */
export async function undoSenderAttribution(
  db: Db,
  input: UndoSenderAttributionInput,
  actor: ActorContext,
): Promise<UndoSenderAttributionResult> {
  const client = unwrapDb(db);
  const requestedOperationId = input.operationId
    ? (() => {
        const parsed = z.uuid().safeParse(input.operationId);
        if (!parsed.success) throw staleSenderAttributionUndo();
        return parsed.data;
      })()
    : null;
  const requestedSender =
    input.sender !== undefined ? vendorEmailSender.parse(input.sender) : null;
  const requestedKeys = input.auditEntryKeys
    ? [...new Set(input.auditEntryKeys)]
    : null;

  if (requestedKeys !== null && requestedKeys.length === 0) {
    throw staleSenderAttributionUndo(
      "No sender attribution audit entries were provided to undo.",
    );
  }
  if (!requestedOperationId && !requestedKeys) {
    throw staleSenderAttributionUndo(
      "No sender attribution audit entries were provided to undo.",
    );
  }

  let auditRows: Array<{
    id: string;
    createdAt: Date;
    entityId: string;
    changes: unknown;
  }>;
  if (requestedKeys) {
    const decodedIds: string[] = [];
    for (const key of requestedKeys) {
      try {
        decodedIds.push(z.uuid().parse(decodeAuditCursor(key).id));
      } catch {
        throw staleSenderAttributionUndo();
      }
    }
    auditRows = await client
      .select({
        id: auditLog.id,
        createdAt: auditLog.createdAt,
        entityId: auditLog.entityId,
        changes: auditLog.changes,
      })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "vendor"),
          eq(auditLog.action, "update"),
          inArray(auditLog.id, decodedIds),
        ),
      );
    const rowByKey = new Map(
      auditRows.map((row) => [encodeAuditCursor(row), row]),
    );
    if (rowByKey.size !== requestedKeys.length) {
      throw staleSenderAttributionUndo();
    }
    auditRows = requestedKeys.map((key) => rowByKey.get(key)!);
  } else {
    auditRows = await client
      .select({
        id: auditLog.id,
        createdAt: auditLog.createdAt,
        entityId: auditLog.entityId,
        changes: auditLog.changes,
      })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "vendor"),
          eq(auditLog.action, "update"),
          sql`${auditLog.changes}->'senderAttribution'->'to'->>'kind' = 'sender_attribution'`,
          sql`${auditLog.changes}->'senderAttribution'->'to'->>'operationId' = ${requestedOperationId}`,
        ),
      );
    if (auditRows.length === 0) {
      throw staleSenderAttributionUndo();
    }
  }

  const parsedEntries: Array<{
    id: string;
    key: string;
    vendorId: VendorId;
    sendersFrom: string[];
    sendersTo: string[];
    policiesFrom: Record<string, "learned" | "confirmed" | "excluded">;
    policiesTo: Record<string, "learned" | "confirmed" | "excluded">;
  }> = [];
  const seenVendorIds = new Set<string>();
  let groupMeta: z.infer<typeof senderAttributionMetaSchema> | null = null;
  let expectedVendorIdsKey: string | null = null;

  for (const row of auditRows) {
    const parsed = senderAttributionChangeSchema.safeParse(row.changes);
    if (!parsed.success) throw staleSenderAttributionUndo();
    const meta = parsed.data.senderAttribution.to;
    if (requestedOperationId && meta.operationId !== requestedOperationId) {
      throw staleSenderAttributionUndo();
    }
    if (requestedSender && meta.senderAddress !== requestedSender) {
      throw staleSenderAttributionUndo();
    }
    const sortedAffected = [...new Set(meta.affectedVendorIds)].sort((a, b) =>
      a.localeCompare(b),
    );
    const affectedKey = JSON.stringify(sortedAffected);
    if (!groupMeta) {
      groupMeta = meta;
      expectedVendorIdsKey = affectedKey;
    } else if (
      meta.operationId !== groupMeta.operationId ||
      meta.sequence !== groupMeta.sequence ||
      meta.senderAddress !== groupMeta.senderAddress ||
      meta.fromVendorId !== groupMeta.fromVendorId ||
      meta.toVendorId !== groupMeta.toVendorId ||
      affectedKey !== expectedVendorIdsKey
    ) {
      throw staleSenderAttributionUndo();
    }
    if (
      seenVendorIds.has(row.entityId) ||
      !sortedAffected.includes(row.entityId)
    ) {
      throw staleSenderAttributionUndo();
    }
    const isTarget = row.entityId === meta.toVendorId;
    if (
      !matchesExactSenderDelta({
        sender: meta.senderAddress,
        isTarget,
        sendersFrom: parsed.data.orderEmailSenders.from,
        sendersTo: parsed.data.orderEmailSenders.to,
        policiesFrom: parsed.data.orderEmailSenderPolicies.from,
        policiesTo: parsed.data.orderEmailSenderPolicies.to,
      })
    ) {
      throw staleSenderAttributionUndo();
    }
    seenVendorIds.add(row.entityId);
    parsedEntries.push({
      id: row.id,
      key: encodeAuditCursor(row),
      vendorId: parseEntityId("vendor", row.entityId),
      sendersFrom: parsed.data.orderEmailSenders.from,
      sendersTo: parsed.data.orderEmailSenders.to,
      policiesFrom: parsed.data.orderEmailSenderPolicies.from,
      policiesTo: parsed.data.orderEmailSenderPolicies.to,
    });
  }

  if (!groupMeta) throw staleSenderAttributionUndo();

  const expectedVendorIds = [...new Set(groupMeta.affectedVendorIds)]
    .map((id) => parseEntityId("vendor", id))
    .sort((a, b) => a.localeCompare(b));
  if (
    seenVendorIds.size !== expectedVendorIds.length ||
    expectedVendorIds.some((id) => !seenVendorIds.has(id))
  ) {
    throw staleSenderAttributionUndo(
      "Incomplete sender attribution receipt: every affected Vendor must be undone together.",
    );
  }

  const normalizedSender = groupMeta.senderAddress;
  const operationId = groupMeta.operationId;
  await lockSenderAttributionAddress(db, normalizedSender);

  // Verify the provided receipt matches the exact complete set of audit rows for this operationId.
  const allGroupAuditRows = await client
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityKind, "vendor"),
        eq(auditLog.action, "update"),
        sql`${auditLog.changes}->'senderAttribution'->'to'->>'kind' = 'sender_attribution'`,
        sql`${auditLog.changes}->'senderAttribution'->'to'->>'operationId' = ${operationId}`,
      ),
    );
  const entryIdSet = new Set(parsedEntries.map((entry) => entry.id));
  if (
    allGroupAuditRows.length !== parsedEntries.length ||
    allGroupAuditRows.some((row) => !entryIdSet.has(row.id))
  ) {
    throw staleSenderAttributionUndo(
      "Incomplete sender attribution receipt: every affected Vendor must be undone together.",
    );
  }

  const targetVendorIds = expectedVendorIds;
  const priorUndos = await client
    .select({
      entityId: auditLog.entityId,
    })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityKind, "vendor"),
        eq(auditLog.action, "update"),
        inArray(auditLog.entityId, targetVendorIds),
        sql`${auditLog.changes}->'undoSenderAttribution'->>'to' = ${operationId}`,
      ),
    );
  const undoneVendorIds = new Set(priorUndos.map((row) => row.entityId));
  if (undoneVendorIds.size === targetVendorIds.length) {
    const shortcodeRows = await client
      .select({ id: vendor.id, shortcode: vendor.shortcode })
      .from(vendor)
      .where(inArray(vendor.id, targetVendorIds))
      .orderBy(vendor.id);
    return {
      operationId,
      sender: normalizedSender,
      restoredVendorIds: targetVendorIds,
      restoredVendorShortcodes: shortcodeRows.map((row) =>
        parseShortcodeFor("vendor", row.shortcode),
      ),
      replayed: true,
    };
  }
  if (undoneVendorIds.size > 0) {
    throw staleSenderAttributionUndo();
  }

  const lockedVendors = await client
    .select()
    .from(vendor)
    .where(
      and(
        notDeleted(vendor),
        or(
          inArray(vendor.id, targetVendorIds),
          sql`EXISTS (SELECT 1 FROM unnest(${vendor.orderEmailSenders}) AS known(address) WHERE lower(trim(known.address)) = ${normalizedSender})`,
        ),
      ),
    )
    .orderBy(vendor.id)
    .for("no key update");
  const vendorById = new Map(lockedVendors.map((row) => [row.id, row]));

  const targetMaxCreatedAt = auditRows.reduce(
    (max, row) =>
      row.createdAt.getTime() > max ? row.createdAt.getTime() : max,
    0,
  );
  await assertNoNewerActiveSenderAttributionOperations(client, {
    normalizedSender,
    operationId,
    targetSequence: groupMeta.sequence ?? null,
    targetMaxCreatedAt,
  });

  const restoredOwnerCount = parsedEntries.filter((entry) =>
    entry.sendersFrom.some(
      (address) => senderAddress(address) === normalizedSender,
    ),
  ).length;
  if (restoredOwnerCount > 0) {
    const unrelatedOwner = lockedVendors.find(
      (row) =>
        !seenVendorIds.has(row.id) &&
        row.orderEmailSenders.some(
          (address) => senderAddress(address) === normalizedSender,
        ),
    );
    if (unrelatedOwner) {
      throw staleSenderAttributionUndo();
    }
  }

  const entriesInLockOrder = [...parsedEntries].sort((a, b) =>
    a.vendorId.localeCompare(b.vendorId),
  );
  for (const entry of entriesInLockOrder) {
    const row = vendorById.get(entry.vendorId);
    if (!row) throw staleSenderAttributionUndo();
    const currentPolicies = vendorEmailSenderPolicies.parse(
      row.orderEmailSenderPolicies,
    );
    if (
      JSON.stringify(row.orderEmailSenders) !==
        JSON.stringify(entry.sendersTo) ||
      canonicalPolicyEntries(currentPolicies) !==
        canonicalPolicyEntries(entry.policiesTo) ||
      entry.sendersFrom.length > 50
    ) {
      throw staleSenderAttributionUndo();
    }
  }

  for (const entry of entriesInLockOrder) {
    const row = vendorById.get(entry.vendorId)!;
    const currentPolicies = vendorEmailSenderPolicies.parse(
      row.orderEmailSenderPolicies,
    );
    await client
      .update(vendor)
      .set({
        orderEmailSenders: entry.sendersFrom,
        orderEmailSenderPolicies: entry.policiesFrom,
      })
      .where(eq(vendor.id, row.id));
    await logAuditEntry(db, actor, {
      entityKind: "vendor",
      entityId: row.id,
      action: "update",
      changes: {
        orderEmailSenders: {
          from: row.orderEmailSenders,
          to: entry.sendersFrom,
        },
        orderEmailSenderPolicies: {
          from: currentPolicies,
          to: entry.policiesFrom,
        },
        undoSenderAttribution: { from: null, to: operationId },
        senderAttribution: {
          from: null,
          to: {
            kind: "sender_attribution_undo" as const,
            undoneOperationId: operationId,
            senderAddress: normalizedSender,
            affectedVendorIds: targetVendorIds,
          },
        },
      },
    });
  }

  await recordChange(db, { kind: "source", categories: ["vendor", "email"] });
  return {
    operationId,
    sender: normalizedSender,
    restoredVendorIds: entriesInLockOrder.map((entry) => entry.vendorId),
    restoredVendorShortcodes: entriesInLockOrder.map((entry) =>
      parseShortcodeFor("vendor", vendorById.get(entry.vendorId)!.shortcode),
    ),
    replayed: false,
  };
}

/** Senders one bootstrap page can learn. */
const LEARN_PAGE = 50;

/**
 * Bootstrap existing accepted receipts without a parallel mapping registry or
 * source rewrite, one page at a time. Return only addresses learned in this pass.
 */
export async function learnAcceptedSenders(
  db: Db,
  actor: ActorContext,
  knownAttributions?: Awaited<ReturnType<typeof readSenderAttributions>>,
): Promise<string[]> {
  const proofs = knownAttributions ?? (await readSenderAttributions(db));
  const candidates = proofs.flatMap((proof) => {
    const code = proof.evidence[0]?.vendorId;
    return proof.state === "unmapped" && code && namesOneSeller(proof.sender)
      ? [{ proof, code }]
      : [];
  });
  if (!candidates.length) return [];

  const client = unwrapDb(db);
  const vendors = await client
    .select({
      id: vendor.id,
      code: vendor.shortcode,
      website: vendor.website,
      browserDomains: vendor.browserDomains,
      senderCount: sql<number>`cardinality(${vendor.orderEmailSenders})`,
    })
    .from(vendor)
    .where(
      and(
        notDeleted(vendor),
        sql`${vendor.shortcode} = ANY(${textArrayParam(candidates.map(({ code }) => code))})`,
      ),
    );
  const vendorByCode = new Map(vendors.map((row) => [row.code, row]));
  const eligibleCandidates = candidates.filter(({ proof, code }) => {
    const row = vendorByCode.get(code);
    return Boolean(row && !isLessSpecificSiblingSender(row, proof.sender));
  });
  if (!eligibleCandidates.length) return [];
  const capacity = new Map(
    vendors.map(({ code, id, senderCount }) => [
      code,
      { id, remaining: 50 - senderCount },
    ]),
  );
  // Allocate Vendor slots in proof order, then acquire address locks in order.
  const eligible = eligibleCandidates
    .flatMap(({ proof, code }) => {
      const seller = capacity.get(code);
      if (!seller || seller.remaining <= 0) return [];
      seller.remaining--;
      return [{ proof, vendorId: seller.id }];
    })
    .sort((a, b) => a.proof.sender.localeCompare(b.proof.sender))
    .slice(0, LEARN_PAGE);
  for (const { proof } of eligible)
    await lockSenderAttributionAddress(db, proof.sender);
  const learned: string[] = [];
  for (const { proof, vendorId } of eligible) {
    if (await learnFromProof(db, proof, vendorId, actor))
      learned.push(proof.sender);
  }
  return learned;
}
