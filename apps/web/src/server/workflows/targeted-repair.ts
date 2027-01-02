import { systemActor } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity-core";
import {
  parseEntityId,
  type EmailId,
  type ProductId,
  type PurchaseId,
  type ShipmentId,
} from "@cubby/schemas/identifiers";
import { shipmentTrackingComparisonKey } from "@cubby/schemas/shipment-fields";
import { and, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { z } from "zod";

import { normalizeOrderKey } from "~/domains/purchase-money/server/repo/order-identity";
import { householdLocalDate } from "~/lib/household-date";
import { senderAddress } from "~/lib/vendor/domains";
import { getBackgroundQueue } from "~/server/cf-env";
import type { Database } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { boundTransaction, isTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { observabilitySnapshot } from "~/server/db/observability-schema";
import {
  repositoryAfterCommit,
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { purchase } from "~/server/db/schema";
import { needsYouQuestionStatus } from "~/server/db/tables/needs-you";
import type { DerivedWrite } from "~/server/generic/derived/repo/write-targets";
import { createLogger } from "~/server/observability/log";
import {
  DISCOVERY_REPAIR_DELAY_SECONDS,
  enqueuePurchaseDiscovery,
} from "~/server/worker/background-jobs";
import { observeDatabasePhase } from "~/server/worker/db-operation-metric";
import type { DirectPageClaim } from "~/server/workflows/background-tasks/direct-page";

const log = createLogger("targeted-repair");

export const TARGETED_REPAIR_PENDING_KEY = "targeted-repair:pending";
export const TARGETED_REPAIR_MORNING_MISSES_KEY =
  "targeted-repair:morning-misses";

const MAX_TARGETED_HINTS_PER_BUCKET = 250;
const MAX_MORNING_MISS_DAYS = 45;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const targetedHintsBucketSchema = z.object({
  purchaseIds: z.array(z.string()).default([]),
  vendorIds: z.array(z.string()).default([]),
  senders: z.array(z.string()).default([]),
  orderKeys: z.array(z.string()).default([]),
  trackingNumbers: z.array(z.string()).default([]),
  shipmentIds: z.array(z.string()).default([]),
  emailIds: z.array(z.string()).default([]),
  shopOrderIds: z.array(z.string()).default([]),
  transactionIds: z.array(z.string()).default([]),
  productIds: z.array(z.string()).default([]),
  fullFallback: z.boolean().default(false),
  enqueuedAt: z.string().nullable().default(null),
});

type TargetedRepairHintsBucket = z.infer<typeof targetedHintsBucketSchema>;

const targetedRepairStoreSchema = z.object({
  active: targetedHintsBucketSchema.nullable().default(null),
  queued: targetedHintsBucketSchema.default(() => emptyHintsBucket()),
});

type TargetedRepairHintDelta = {
  purchaseIds?: readonly string[];
  vendorIds?: readonly string[];
  senders?: readonly string[];
  orderKeys?: readonly string[];
  trackingNumbers?: readonly string[];
  shipmentIds?: readonly string[];
  emailIds?: readonly string[];
  shopOrderIds?: readonly string[];
  transactionIds?: readonly string[];
  productIds?: readonly string[];
  fullFallback?: boolean;
};

function emptyHintsBucket(): TargetedRepairHintsBucket {
  return {
    purchaseIds: [],
    vendorIds: [],
    senders: [],
    orderKeys: [],
    trackingNumbers: [],
    shipmentIds: [],
    emailIds: [],
    shopOrderIds: [],
    transactionIds: [],
    productIds: [],
    fullFallback: false,
    enqueuedAt: null,
  };
}

function isTargetedHintsEmpty(
  bucket: TargetedRepairHintsBucket | null | undefined,
): boolean {
  if (!bucket) return true;
  return (
    !bucket.fullFallback &&
    bucket.purchaseIds.length === 0 &&
    bucket.vendorIds.length === 0 &&
    bucket.senders.length === 0 &&
    bucket.orderKeys.length === 0 &&
    bucket.trackingNumbers.length === 0 &&
    bucket.shipmentIds.length === 0 &&
    bucket.emailIds.length === 0 &&
    bucket.shopOrderIds.length === 0 &&
    bucket.transactionIds.length === 0 &&
    bucket.productIds.length === 0
  );
}

const uniqueUuids = (values: readonly string[] | undefined): string[] => [
  ...new Set((values ?? []).filter((v) => UUID_RE.test(v))),
];

function mergeHintsBucket(
  base: TargetedRepairHintsBucket,
  delta: TargetedRepairHintDelta,
  nowIso: string,
): TargetedRepairHintsBucket {
  const mergeUuids = (a: readonly string[], b: readonly string[] | undefined) =>
    uniqueUuids([...a, ...(b ?? [])]);
  const mergeStrings = (
    a: readonly string[],
    b: readonly string[] | undefined,
    normalize: (value: string) => string | null,
  ) => [
    ...new Set([
      ...a,
      ...(b ?? [])
        .map(normalize)
        .filter((value): value is string => Boolean(value)),
    ]),
  ];

  const purchaseIds = mergeUuids(base.purchaseIds, delta.purchaseIds);
  const vendorIds = mergeUuids(base.vendorIds, delta.vendorIds);
  const shipmentIds = mergeUuids(base.shipmentIds, delta.shipmentIds);
  const emailIds = mergeUuids(base.emailIds, delta.emailIds);
  const shopOrderIds = mergeUuids(base.shopOrderIds, delta.shopOrderIds);
  const transactionIds = mergeUuids(base.transactionIds, delta.transactionIds);
  const productIds = mergeUuids(base.productIds, delta.productIds);
  const senders = mergeStrings(base.senders, delta.senders, (v) =>
    senderAddress(v),
  );
  const orderKeys = mergeStrings(base.orderKeys, delta.orderKeys, (v) => {
    const key = normalizeOrderKey(v);
    return key.length > 0 ? key : null;
  });
  const trackingNumbers = mergeStrings(
    base.trackingNumbers,
    delta.trackingNumbers,
    (v) => shipmentTrackingComparisonKey(v),
  );

  const overflowed =
    purchaseIds.length > MAX_TARGETED_HINTS_PER_BUCKET ||
    vendorIds.length > MAX_TARGETED_HINTS_PER_BUCKET ||
    shipmentIds.length > MAX_TARGETED_HINTS_PER_BUCKET ||
    emailIds.length > MAX_TARGETED_HINTS_PER_BUCKET ||
    shopOrderIds.length > MAX_TARGETED_HINTS_PER_BUCKET ||
    transactionIds.length > MAX_TARGETED_HINTS_PER_BUCKET ||
    productIds.length > MAX_TARGETED_HINTS_PER_BUCKET ||
    senders.length > MAX_TARGETED_HINTS_PER_BUCKET ||
    orderKeys.length > MAX_TARGETED_HINTS_PER_BUCKET ||
    trackingNumbers.length > MAX_TARGETED_HINTS_PER_BUCKET;

  const fullFallback =
    base.fullFallback || Boolean(delta.fullFallback) || overflowed;

  const next: TargetedRepairHintsBucket = fullFallback
    ? {
        ...emptyHintsBucket(),
        fullFallback: true,
        enqueuedAt: nowIso,
      }
    : {
        purchaseIds,
        vendorIds,
        senders,
        orderKeys,
        trackingNumbers,
        shipmentIds,
        emailIds,
        shopOrderIds,
        transactionIds,
        productIds,
        fullFallback: false,
        enqueuedAt: nowIso,
      };
  return isTargetedHintsEmpty(next) ? { ...next, enqueuedAt: null } : next;
}

async function readStore(tx: Database) {
  const [row] = await repositoryQueries(tx)
    .select({ payload: observabilitySnapshot.payload })
    .from(observabilitySnapshot)
    .where(eq(observabilitySnapshot.key, TARGETED_REPAIR_PENDING_KEY))
    .limit(1);
  return targetedRepairStoreSchema.parse(row?.payload ?? {});
}

async function writeStore(
  tx: Database,
  store: z.infer<typeof targetedRepairStoreSchema>,
) {
  await repositoryQueries(tx)
    .insert(observabilitySnapshot)
    .values({
      key: TARGETED_REPAIR_PENDING_KEY,
      payload: store,
      computedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: observabilitySnapshot.key,
      set: {
        payload: store,
        computedAt: new Date(),
      },
    });
}

/**
 * Durably record changed-record hints into the pending targeted-repair bucket
 * (surviving crashes halfway and coalescing bursts) and schedule a coalesced
 * `targeted` (or `repair` fallback if hints overflowed) discovery wake.
 */
export async function recordTargetedRepairHints(
  db: Database,
  delta: TargetedRepairHintDelta,
  options: {
    wake?: boolean;
    delaySeconds?: number;
    now?: Date;
  } = {},
): Promise<{ queued: boolean; fullFallback: boolean }> {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  let queued = false;
  let fullFallback = false;

  const persist = async (tx: Database) => {
    await advisoryXactLock(
      repositoryQueries(tx),
      "targeted-repair",
      "household",
    );
    const store = await readStore(tx);
    const merged = mergeHintsBucket(store.queued, delta, nowIso);
    if (isTargetedHintsEmpty(merged)) return;
    queued = true;
    fullFallback = merged.fullFallback;
    await writeStore(tx, { ...store, queued: merged });
    if (options.wake !== false) {
      const wakeKind = fullFallback ? "repair" : "targeted";
      const delaySeconds =
        options.delaySeconds ?? DISCOVERY_REPAIR_DELAY_SECONDS;
      await repositoryAfterCommit(
        tx,
        async () => {
          const enqueued = await enqueuePurchaseDiscovery(wakeKind, {
            delaySeconds,
            at: now.getTime(),
          });
          if (
            !enqueued &&
            (options.wake === true || Boolean(getBackgroundQueue()))
          ) {
            throw new Error(
              `Could not enqueue ${wakeKind} purchase-discovery wake.`,
            );
          }
        },
        `targeted-repair:${wakeKind}`,
      );
    }
  };
  if (isTransaction(db) || boundTransaction(db) !== undefined) {
    await persist(db);
  } else {
    await repositoryTransactionDatabase(db, persist);
  }

  return { queued, fullFallback };
}

const STALE_TARGETED_WAKE_MS = (DISCOVERY_REPAIR_DELAY_SECONDS + 60) * 1000;

/**
 * Independent hourly retry path: if a pending targeted-repair bucket outlived
 * its delayed wake window (for example after a transient queue outage), re-send
 * its purchase-discovery wake so hints never stay stranded until morning.
 */
export async function retryPendingTargetedRepairWake(
  db: Database,
  now = new Date(),
): Promise<boolean> {
  const store = await readStore(db);
  const pending = [store.active, store.queued].filter(
    (bucket): bucket is TargetedRepairHintsBucket =>
      bucket !== null && !isTargetedHintsEmpty(bucket),
  );
  if (!pending.length) return false;
  const oldestMs = pending.reduce((oldest, bucket) => {
    const ms = bucket.enqueuedAt ? Date.parse(bucket.enqueuedAt) : Number.NaN;
    return Number.isFinite(ms) ? Math.min(oldest, ms) : oldest;
  }, Number.POSITIVE_INFINITY);
  if (
    Number.isFinite(oldestMs) &&
    now.getTime() - oldestMs < STALE_TARGETED_WAKE_MS
  ) {
    return false;
  }
  const fullFallback = pending.some((bucket) => bucket.fullFallback);
  return enqueuePurchaseDiscovery(fullFallback ? "repair" : "targeted", {
    delaySeconds: 0,
    at: Number.isFinite(oldestMs) ? oldestMs : now.getTime(),
  });
}

/**
 * Called when a full morning sweep finishes: drops any pending hints that were
 * already enqueued before `sweepStartedAtIso` so they are not re-checked right
 * after a full walk, while keeping hints that arrived during the walk.
 */
export async function clearTargetedRepairHintsBefore(
  db: Database,
  sweepStartedAtIso: string | null,
): Promise<void> {
  if (!sweepStartedAtIso) return;
  const startedMs = Date.parse(sweepStartedAtIso);
  if (!Number.isFinite(startedMs)) return;

  await repositoryTransactionDatabase(db, async (tx) => {
    await advisoryXactLock(
      repositoryQueries(tx),
      "targeted-repair",
      "household",
    );
    const store = await readStore(tx);
    const activeStale =
      store.active !== null &&
      (!store.active.enqueuedAt ||
        Date.parse(store.active.enqueuedAt) <= startedMs);
    const queuedStale =
      !isTargetedHintsEmpty(store.queued) &&
      (!store.queued.enqueuedAt ||
        Date.parse(store.queued.enqueuedAt) <= startedMs);
    if (!activeStale && !queuedStale) return;
    await writeStore(tx, {
      active: activeStale ? null : store.active,
      queued: queuedStale ? emptyHintsBucket() : store.queued,
    });
  });
}

const BROAD_REPAIR_TABLES = new Set([
  "Purchase",
  "Shipment",
  "ShopOrder",
  "FinancialTransaction",
  "FinancialTransactionAllocation",
  "Email",
  "EmailTrackingRef",
  "Vendor",
]);

type CollectedDerivedHints = {
  purchaseIds: Set<string>;
  vendorIds: Set<string>;
  senders: Set<string>;
  orderKeys: Set<string>;
  trackingNumbers: Set<string>;
  shipmentIds: Set<string>;
  emailIds: Set<string>;
  shopOrderIds: Set<string>;
  transactionIds: Set<string>;
  productIds: Set<string>;
  related: {
    expenseIds: string[];
    allocationIds: string[];
    emailLinkIds: string[];
    observationIds: string[];
    paymentEvidenceIds: string[];
    externalIdIds: string[];
    questionIds: string[];
  };
  fullFallback: boolean;
};

function addAll(target: Set<string>, values: readonly string[] | undefined) {
  if (!values) return;
  for (const value of values) target.add(value);
}

function collectDerivedWriteTableHints(
  write: DerivedWrite,
  acc: CollectedDerivedHints,
): void {
  const prev = write.previous ?? {};
  switch (write.table) {
    case "Purchase":
      addAll(acc.purchaseIds, write.ids);
      addAll(acc.vendorIds, prev.vendorId);
      addAll(acc.orderKeys, prev.orderId);
      return;
    case "Expense":
      acc.related.expenseIds.push(...write.ids);
      addAll(acc.purchaseIds, prev.purchaseId);
      addAll(acc.productIds, prev.productId);
      return;
    case "Shipment":
      addAll(acc.shipmentIds, write.ids);
      addAll(acc.purchaseIds, prev.purchaseId);
      addAll(acc.trackingNumbers, prev.trackingNumber);
      return;
    case "Email":
      addAll(acc.emailIds, write.ids);
      addAll(acc.senders, prev.sender);
      addAll(acc.orderKeys, prev["orderKeys[*]"] ?? prev.orderKeys);
      addAll(acc.trackingNumbers, prev["trackingKeys[*]"] ?? prev.trackingKeys);
      return;
    case "EmailPurchaseLink":
      acc.related.emailLinkIds.push(...write.ids);
      addAll(acc.purchaseIds, prev.purchaseId);
      addAll(acc.emailIds, prev.emailId);
      return;
    case "SourceOrderObservation":
      acc.related.observationIds.push(...write.ids);
      addAll(acc.purchaseIds, prev.purchaseId);
      addAll(acc.emailIds, prev.emailId);
      return;
    case "EmailTrackingRef":
      // Composite PK (emailId, normalizedNumber), no `id` column.
      addAll(acc.emailIds, prev.emailId);
      addAll(acc.trackingNumbers, prev.normalizedNumber);
      if (write.broad) acc.fullFallback = true;
      return;
    case "ShopOrder":
      addAll(acc.shopOrderIds, write.ids);
      addAll(acc.purchaseIds, prev.linkedPurchaseId);
      addAll(acc.vendorIds, prev.vendorId);
      return;
    case "FinancialTransaction":
      addAll(acc.transactionIds, write.ids);
      return;
    case "FinancialTransactionAllocation":
      acc.related.allocationIds.push(...write.ids);
      addAll(acc.purchaseIds, prev.purchaseId);
      addAll(acc.transactionIds, prev.transactionId);
      return;
    case "PurchasePaymentEvidence":
      acc.related.paymentEvidenceIds.push(...write.ids);
      addAll(acc.purchaseIds, prev.purchaseId);
      return;
    case "Product":
      addAll(acc.productIds, write.ids);
      return;
    case "EntityExternalId":
      acc.related.externalIdIds.push(...write.ids);
      addAll(acc.productIds, prev.entityId);
      return;
    case "Vendor":
      addAll(acc.vendorIds, write.ids);
      addAll(
        acc.senders,
        prev["orderEmailSenders[*]"] ?? prev.orderEmailSenders,
      );
      return;
    case "NeedsYouQuestion":
      acc.related.questionIds.push(...write.ids);
      return;
    default:
      return;
  }
}

function collectDerivedWriteHints(
  writes: readonly DerivedWrite[],
  broadTables: ReadonlySet<string>,
): CollectedDerivedHints {
  const acc: CollectedDerivedHints = {
    purchaseIds: new Set<string>(),
    vendorIds: new Set<string>(),
    senders: new Set<string>(),
    orderKeys: new Set<string>(),
    trackingNumbers: new Set<string>(),
    shipmentIds: new Set<string>(),
    emailIds: new Set<string>(),
    shopOrderIds: new Set<string>(),
    transactionIds: new Set<string>(),
    productIds: new Set<string>(),
    related: {
      expenseIds: [],
      allocationIds: [],
      emailLinkIds: [],
      observationIds: [],
      paymentEvidenceIds: [],
      externalIdIds: [],
      questionIds: [],
    },
    fullFallback: [...broadTables].some((table) =>
      BROAD_REPAIR_TABLES.has(table),
    ),
  };
  for (const write of writes) {
    if (write.broad && BROAD_REPAIR_TABLES.has(write.table)) {
      acc.fullFallback = true;
      break;
    }
    collectDerivedWriteTableHints(write, acc);
  }
  return acc;
}

async function resolveRelatedDerivedWriteHints(
  db: Database,
  dedupedRelated: {
    expenseIds: string[];
    allocationIds: string[];
    emailLinkIds: string[];
    observationIds: string[];
    paymentEvidenceIds: string[];
    externalIdIds: string[];
    questionIds: string[];
  },
  acc: CollectedDerivedHints,
): Promise<void> {
  const q = repositoryQueries(db);

  if (dedupedRelated.expenseIds.length) {
    const { rows } = await q.execute<{
      purchase_id: string | null;
      product_id: string | null;
    }>(sql`
      SELECT e."purchaseId"::text AS purchase_id, e."productId"::text AS product_id
      FROM "Expense" e
      WHERE e.id = ANY(${uuidArrayParam(dedupedRelated.expenseIds)})
    `);
    for (const row of rows) {
      if (row.purchase_id) acc.purchaseIds.add(row.purchase_id);
      if (row.product_id) acc.productIds.add(row.product_id);
    }
  }

  if (dedupedRelated.allocationIds.length) {
    const { rows } = await q.execute<{
      purchase_id: string | null;
      transaction_id: string | null;
    }>(sql`
      SELECT fa."purchaseId"::text AS purchase_id, fa."transactionId"::text AS transaction_id
      FROM "FinancialTransactionAllocation" fa
      WHERE fa.id = ANY(${uuidArrayParam(dedupedRelated.allocationIds)})
    `);
    for (const row of rows) {
      if (row.purchase_id) acc.purchaseIds.add(row.purchase_id);
      if (row.transaction_id) acc.transactionIds.add(row.transaction_id);
    }
  }

  const resolvePurchaseAndEmailTable = async (
    table: "EmailPurchaseLink" | "SourceOrderObservation",
    ids: readonly string[],
  ) => {
    if (!ids.length) return;
    const { rows } = await q.execute<{
      purchase_id: string | null;
      email_id: string | null;
    }>(sql`
      SELECT row."purchaseId"::text AS purchase_id, row."emailId"::text AS email_id
      FROM ${sql.identifier(table)} row
      WHERE row.id = ANY(${uuidArrayParam(ids)})
    `);
    for (const row of rows) {
      if (row.purchase_id) acc.purchaseIds.add(row.purchase_id);
      if (row.email_id) acc.emailIds.add(row.email_id);
    }
  };
  await resolvePurchaseAndEmailTable(
    "EmailPurchaseLink",
    dedupedRelated.emailLinkIds,
  );
  await resolvePurchaseAndEmailTable(
    "SourceOrderObservation",
    dedupedRelated.observationIds,
  );

  // Expand tracking numbers from changed Emails via EmailTrackingRef's emailId FK.
  const directEmailUuids = uniqueUuids([...acc.emailIds]);
  if (
    directEmailUuids.length &&
    directEmailUuids.length <= MAX_TARGETED_HINTS_PER_BUCKET
  ) {
    const { rows } = await q.execute<{ normalized_number: string }>(sql`
      SELECT DISTINCT etr."normalizedNumber" AS normalized_number
      FROM "EmailTrackingRef" etr
      WHERE etr."emailId" = ANY(${uuidArrayParam(directEmailUuids)})
    `);
    for (const row of rows) {
      if (row.normalized_number) acc.trackingNumbers.add(row.normalized_number);
    }
  }

  if (dedupedRelated.paymentEvidenceIds.length) {
    const { rows } = await q.execute<{ purchase_id: string | null }>(sql`
      SELECT ppe."purchaseId"::text AS purchase_id
      FROM "PurchasePaymentEvidence" ppe
      WHERE ppe.id = ANY(${uuidArrayParam(dedupedRelated.paymentEvidenceIds)})
    `);
    for (const row of rows) {
      if (row.purchase_id) acc.purchaseIds.add(row.purchase_id);
    }
  }

  if (dedupedRelated.externalIdIds.length) {
    const { rows } = await q.execute<{ entity_id: string | null }>(sql`
      SELECT ee."entityId"::text AS entity_id
      FROM "EntityExternalId" ee
      WHERE ee.id = ANY(${uuidArrayParam(dedupedRelated.externalIdIds)})
        AND ee."entityKind" = ${entitySchema.enum.product}
    `);
    for (const row of rows) {
      if (row.entity_id) acc.productIds.add(row.entity_id);
    }
  }

  if (dedupedRelated.questionIds.length) {
    const { rows } = await q.execute<{ primary_entity_id: string | null }>(
      sql`
        SELECT nq."primaryEntityId"::text AS primary_entity_id
        FROM "NeedsYouQuestion" nq
        WHERE nq.id = ANY(${uuidArrayParam(dedupedRelated.questionIds)})
          AND nq."primaryEntity" = ${entitySchema.enum.email}
          AND nq.status = ${needsYouQuestionStatus.enum.answered}
      `,
    );
    for (const row of rows) {
      if (row.primary_entity_id) acc.emailIds.add(row.primary_entity_id);
    }
  }
}

/**
 * Translate captured derived writes (including pre-write `previous` values for
 * moved, edited, or deleted records) into targeted repair hints and enqueue a
 * coalesced targeted check. Propagates errors so `derived_drain` retains
 * captured writes on failure.
 */
export async function recordTargetedHintsFromDerivedWrites(
  db: Database,
  writes: readonly DerivedWrite[],
  broadTables: ReadonlySet<string> = new Set(),
): Promise<void> {
  const acc = collectDerivedWriteHints(writes, broadTables);

  // Detect bucket overflow BEFORE any related-table lookup so bursts above the
  // per-bucket cap escalate cleanly to the full walk instead of truncating.
  const dedupedRelated = {
    expenseIds: uniqueUuids(acc.related.expenseIds),
    allocationIds: uniqueUuids(acc.related.allocationIds),
    emailLinkIds: uniqueUuids(acc.related.emailLinkIds),
    observationIds: uniqueUuids(acc.related.observationIds),
    paymentEvidenceIds: uniqueUuids(acc.related.paymentEvidenceIds),
    externalIdIds: uniqueUuids(acc.related.externalIdIds),
    questionIds: uniqueUuids(acc.related.questionIds),
  };
  const hasOverflow =
    acc.fullFallback ||
    Object.values(dedupedRelated).some(
      (list) => list.length > MAX_TARGETED_HINTS_PER_BUCKET,
    ) ||
    [
      acc.purchaseIds,
      acc.vendorIds,
      acc.shipmentIds,
      acc.emailIds,
      acc.shopOrderIds,
      acc.transactionIds,
      acc.productIds,
    ].some((set) => set.size > MAX_TARGETED_HINTS_PER_BUCKET);
  if (hasOverflow) {
    await recordTargetedRepairHints(db, { fullFallback: true });
    return;
  }

  await resolveRelatedDerivedWriteHints(db, dedupedRelated, acc);

  const delta: TargetedRepairHintDelta = {
    purchaseIds: [...acc.purchaseIds],
    vendorIds: [...acc.vendorIds],
    senders: [...acc.senders],
    orderKeys: [...acc.orderKeys],
    trackingNumbers: [...acc.trackingNumbers],
    shipmentIds: [...acc.shipmentIds],
    emailIds: [...acc.emailIds],
    shopOrderIds: [...acc.shopOrderIds],
    transactionIds: [...acc.transactionIds],
    productIds: [...acc.productIds],
  };

  if (
    Object.values(delta).every(
      (value) => !Array.isArray(value) || value.length === 0,
    )
  ) {
    return;
  }

  await recordTargetedRepairHints(db, delta);
}

type TargetedRepairRunResult = {
  ran: boolean;
  fallbackToFull: boolean;
  more: boolean;
  phases: {
    unsettledEmailsChecked: number;
    fxSnapped: number;
    shipmentsLinked: number;
    shopOrdersLinked: number;
    shipmentEmailsReconciled: number;
    financeMerged: number;
    financeBooked: number;
    financeQuestionsOpened: number;
    duplicatesChanged: number;
  };
};

/**
 * Promote `queued` hints to `active` (or resume `active` after a crash halfway),
 * run every targeted check for those hints, and atomically clear `active` only
 * after all phases succeed.
 */
export async function runTargetedRepair(
  db: Database,
  claim?: DirectPageClaim,
): Promise<TargetedRepairRunResult> {
  const emptyPhases = {
    unsettledEmailsChecked: 0,
    fxSnapped: 0,
    shipmentsLinked: 0,
    shopOrdersLinked: 0,
    shipmentEmailsReconciled: 0,
    financeMerged: 0,
    financeBooked: 0,
    financeQuestionsOpened: 0,
    duplicatesChanged: 0,
  };

  const active = await repositoryTransactionDatabase(db, async (tx) => {
    await advisoryXactLock(
      repositoryQueries(tx),
      "targeted-repair",
      "household",
    );
    const store = await readStore(tx);
    if (store.active && !isTargetedHintsEmpty(store.active)) {
      return store.active;
    }
    if (isTargetedHintsEmpty(store.queued)) {
      if (store.active !== null) {
        await writeStore(tx, { active: null, queued: emptyHintsBucket() });
      }
      return null;
    }
    const promoted = store.queued;
    await writeStore(tx, { active: promoted, queued: emptyHintsBucket() });
    return promoted;
  });

  if (!active) {
    return {
      ran: false,
      fallbackToFull: false,
      more: false,
      phases: emptyPhases,
    };
  }

  if (active.fullFallback) {
    // Keep the full-walk obligation persisted until the full sweep itself
    // clears it via `clearTargetedRepairHintsBefore`, so a crash before the
    // full sweep starts never erases the fallback obligation.
    return {
      ran: false,
      fallbackToFull: true,
      more: false,
      phases: emptyPhases,
    };
  }

  let incomplete = false;

  const purchaseIds = active.purchaseIds.map((id) =>
    parseEntityId("purchase", id),
  );
  const vendorIds = active.vendorIds.map((id) => parseEntityId("vendor", id));
  const shipmentIds = active.shipmentIds.map((id) =>
    parseEntityId("shipment", id),
  );
  const emailIds = active.emailIds.map((id) => parseEntityId("email", id));
  const shopOrderIds = active.shopOrderIds.map((id) =>
    parseEntityId("shopOrder", id),
  );
  const transactionIds = active.transactionIds.map((id) =>
    parseEntityId("financialTransaction", id),
  );
  const productIds = new Set<ProductId>(
    active.productIds.map((id) => parseEntityId("product", id)),
  );

  // Expand Product IDs from touched Purchases so photo proposals converge too.
  if (purchaseIds.length) {
    const { rows: expenseProducts } = await repositoryQueries(db).execute<{
      product_id: string;
    }>(sql`
      SELECT DISTINCT e."productId"::text AS product_id
      FROM "Expense" e
      WHERE e."purchaseId" = ANY(${uuidArrayParam(purchaseIds)})
        AND e."productId" IS NOT NULL
        AND ${notDeleted("e")}
    `);
    for (const row of expenseProducts) {
      productIds.add(parseEntityId("product", row.product_id));
    }
  }

  const phases = { ...emptyPhases };

  // 1. Targeted unsettled emails (changed orders, senders, vendors, emails,
  // tracking numbers, ShopOrders, transactions).
  if (
    emailIds.length ||
    active.senders.length ||
    active.orderKeys.length ||
    active.trackingNumbers.length ||
    vendorIds.length ||
    purchaseIds.length ||
    shopOrderIds.length ||
    transactionIds.length
  ) {
    const { gmailOAuthConfigured } =
      // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- keep targeted-repair lightweight for write-path hint recording (#5075).
      await import("~/domains/purchase-import/server/repo/gmail/provider");
    if (gmailOAuthConfigured()) {
      const { recheckTargetedUnsettledEmails } =
        // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- load mail recheck only when running targeted mail phase (#5075).
        await import("~/domains/purchase-import/server/repo/mail-import-run");
      await observeDatabasePhase(
        "purchase_discovery",
        "unsettled_emails",
        async (report) => {
          const res = await recheckTargetedUnsettledEmails(
            db,
            {
              emailIds,
              senders: active.senders,
              orderKeys: active.orderKeys,
              trackingNumbers: active.trackingNumbers,
              vendorIds,
              purchaseIds,
              shopOrderIds,
              transactionIds,
            },
            claim,
          );
          phases.unsettledEmailsChecked = res.emailsChecked;
          if (res.incomplete) incomplete = true;
          report({ counts: { candidates: res.emailsChecked } });
          if (res.errors.length) report({ outcome: "error" });
          else if (res.capacityReached) report({ outcome: "waiting" });
        },
      );
    }
  }

  // 2. Targeted FX snap for unsettled foreign-currency Purchases.
  if (purchaseIds.length) {
    await observeDatabasePhase(
      "purchase_discovery",
      "fx_snap",
      async (report) => {
        const foreignRows = await repositoryQueries(db)
          .select({ id: purchase.id })
          .from(purchase)
          .where(
            and(
              inArray(purchase.id, purchaseIds),
              notDeleted(purchase),
              isNotNull(purchase.sourceCurrency),
              ne(purchase.lifecycleDisposition, "cancelled"),
            ),
          );
        if (foreignRows.length) {
          const { snapForeignPurchasesFx } =
            // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- load FX snap only for unsettled foreign purchases (#5075).
            await import("~/domains/fx/server/repo/fx-snap");
          phases.fxSnapped = await snapForeignPurchasesFx(
            db,
            foreignRows.map((row) => row.id),
            systemActor(),
          );
          report({ counts: { changed: phases.fxSnapped } });
        } else {
          report({ outcome: "skipped" });
        }
      },
    );
  }

  // 3. Targeted receipt admission (indexed PK lookup by purchaseIds).
  if (purchaseIds.length) {
    await observeDatabasePhase("purchase_discovery", "receipts", async () => {
      const { admitReceipts } =
        // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- keep browser repair graph off write-path callers (#5075).
        await import("~/domains/retailer-capture/server/operations/admit-purchase-gap");
      await admitReceipts(db, false, { purchaseIds });
    });
  }

  // 4. Targeted shipments + shipment deliveries.
  const touchedPurchaseIds = new Set<PurchaseId>(purchaseIds);
  let linkedShipmentIds: ShipmentId[] = [];
  if (
    shipmentIds.length ||
    purchaseIds.length ||
    active.trackingNumbers.length ||
    active.orderKeys.length ||
    emailIds.length
  ) {
    await observeDatabasePhase(
      "purchase_discovery",
      "shipments",
      async (report) => {
        const { convergeTargetedShipments } =
          // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- load shipment convergence only when hints touch shipments (#5075).
          await import("~/domains/shipment/server/repo/evidence");
        const res = await convergeTargetedShipments(db, {
          shipmentIds,
          purchaseIds,
          trackingNumbers: active.trackingNumbers,
          orderKeys: active.orderKeys,
          emailIds,
        });
        linkedShipmentIds = res.linkedShipmentIds;
        for (const id of res.touchedPurchaseIds) touchedPurchaseIds.add(id);
        phases.shipmentsLinked = res.linked ? res.linkedShipmentIds.length : 0;
        if (res.incomplete) incomplete = true;
        report({ counts: { changed: phases.shipmentsLinked } });
      },
    );
  }

  const allPurchaseIds = [...touchedPurchaseIds];

  // 5. Targeted shop orders relink.
  if (
    shopOrderIds.length ||
    allPurchaseIds.length ||
    vendorIds.length ||
    active.orderKeys.length ||
    active.trackingNumbers.length
  ) {
    await observeDatabasePhase(
      "purchase_discovery",
      "shop_orders",
      async (report) => {
        const { relinkTargetedShopOrders } =
          // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- load shop relink only when hints touch shop orders (#5075).
          await import("~/domains/shop/server/operations/order-relink");
        const res = await relinkTargetedShopOrders(
          db,
          {
            shopOrderIds,
            purchaseIds: allPurchaseIds,
            vendorIds,
            orderKeys: active.orderKeys,
            trackingNumbers: active.trackingNumbers,
          },
          claim,
        );
        phases.shopOrdersLinked = res.linked;
        if (res.incomplete) incomplete = true;
        report({
          counts: { candidates: res.checked, changed: res.linked },
        });
      },
    );
  }

  // 6. Targeted shipment emails.
  if (linkedShipmentIds.length) {
    await observeDatabasePhase(
      "purchase_discovery",
      "shipment_emails",
      async (report) => {
        const [
          { dirtyUnsettledEmailsForLinkedShipmentsPage },
          { reconcileEmails },
        ] = await Promise.all([
          // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- load fulfillment graph only when shipments linked (#5075).
          import("~/domains/purchase-money/server/repo/fulfillment-graph"),
          // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- load email reconciler only when shipments linked (#5075).
          import("~/domains/email/server/repo/reconcile-email"),
        ]);
        let after: EmailId | null = null;
        let total = 0;
        for (let i = 0; i < 10; i += 1) {
          const page = await dirtyUnsettledEmailsForLinkedShipmentsPage(
            db,
            after,
            { shipmentIds: linkedShipmentIds },
          );
          if (page.emailIds.length) {
            await reconcileEmails(db, page.emailIds);
            total += page.emailIds.length;
          }
          if (!page.nextAfter) {
            after = null;
            break;
          }
          after = page.nextAfter;
        }
        if (after !== null) incomplete = true;
        phases.shipmentEmailsReconciled = total;
        report({ counts: { candidates: total, changed: total } });
      },
    );
  }

  // 7. Targeted open photo proposals.
  if (productIds.size) {
    await observeDatabasePhase(
      "purchase_discovery",
      "photo_proposals",
      async () => {
        const { convergeOpenPhotoProposalsForProducts } =
          // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- load photo proposal convergence only when products changed (#5075).
          await import("~/domains/photo-import/server/repo/run/converge-open-proposals");
        await convergeOpenPhotoProposalsForProducts(db, {
          productIds: [...productIds],
          batchSize: null,
        });
      },
    );
  }

  // 8. Targeted finance duplicates, P2P reimbursements, and refunds.
  if (allPurchaseIds.length || transactionIds.length || vendorIds.length) {
    await observeDatabasePhase(
      "purchase_discovery",
      "finance_duplicates",
      async (report) => {
        const { convergeTargetedFinance } =
          // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- load finance convergence only when finance records changed (#5075).
          await import("~/domains/financial-transaction/server/operations/converge-finance-duplicates");
        const res = await convergeTargetedFinance(
          db,
          {
            purchaseIds: allPurchaseIds,
            transactionIds,
            vendorIds,
          },
          claim,
        );
        phases.financeMerged = res.merged;
        phases.financeBooked = res.booked;
        phases.financeQuestionsOpened = res.questionsOpened;
        if (res.incomplete) incomplete = true;
        report({
          counts: {
            changed: res.merged + res.booked + res.questionsOpened,
          },
        });
      },
    );
  }

  // 9. Targeted likely duplicates for touched entities.
  if (
    allPurchaseIds.length ||
    productIds.size ||
    vendorIds.length ||
    transactionIds.length
  ) {
    await observeDatabasePhase(
      "purchase_discovery",
      "likely_duplicates",
      async (report) => {
        const [{ loadDuplicateTypeRegistry }, { evaluateDuplicateIds }] =
          await Promise.all([
            // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- load duplicate registry only when evaluating duplicates (#5075).
            import("~/server/entity-kernel/plugins"),
            // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- load duplicate runner only when evaluating duplicates (#5075).
            import("~/server/generic/duplicates/runner"),
          ]);
        const registry = await loadDuplicateTypeRegistry();
        let candidates = 0;
        let changed = 0;
        let unchanged = 0;
        const evaluate = async (
          entity: "purchase" | "product" | "vendor" | "financialTransaction",
          ids: readonly string[],
        ) => {
          if (!ids.length) return;
          const res = await evaluateDuplicateIds(db, registry, entity, ids);
          candidates += res.scannedCandidates;
          changed += res.opened + res.reopened + res.updated + res.closed;
          unchanged += res.unchanged;
        };
        await evaluate("purchase", allPurchaseIds);
        await evaluate("product", [...productIds]);
        await evaluate("vendor", vendorIds);
        await evaluate("financialTransaction", transactionIds);
        phases.duplicatesChanged = changed;
        report({ counts: { candidates, changed, unchanged } });
      },
    );
  }

  if (incomplete) {
    // Persist the full-walk obligation before returning so a crash cannot lose
    // unfinished work from capped or deadline-interrupted targeted phases.
    await persistActiveFullFallback(db, active.enqueuedAt);
    return { ran: true, fallbackToFull: true, more: false, phases };
  }

  const more = await clearActiveHints(db);
  return { ran: true, fallbackToFull: false, more, phases };
}

async function persistActiveFullFallback(
  db: Database,
  enqueuedAt: string | null,
): Promise<void> {
  await repositoryTransactionDatabase(db, async (tx) => {
    await advisoryXactLock(
      repositoryQueries(tx),
      "targeted-repair",
      "household",
    );
    const store = await readStore(tx);
    await writeStore(tx, {
      active: {
        ...emptyHintsBucket(),
        fullFallback: true,
        enqueuedAt: enqueuedAt ?? new Date().toISOString(),
      },
      queued: store.queued,
    });
  });
}

async function clearActiveHints(db: Database): Promise<boolean> {
  return repositoryTransactionDatabase(db, async (tx) => {
    await advisoryXactLock(
      repositoryQueries(tx),
      "targeted-repair",
      "household",
    );
    const store = await readStore(tx);
    await writeStore(tx, { active: null, queued: store.queued });
    return !isTargetedHintsEmpty(store.queued);
  });
}

const morningMissesSchema = z.object({
  days: z
    .record(z.string(), z.record(z.string(), z.number().int().nonnegative()))
    .default({}),
});

/**
 * Record actionable changes found by the daily morning full pass in phases that
 * targeted checks cover, so a month of zero misses can justify proposing weekly.
 */
export async function recordMorningSweepCatches(
  db: Database,
  catches: Record<string, number>,
  now = new Date(),
): Promise<void> {
  const nonZero = Object.fromEntries(
    Object.entries(catches).filter(([, count]) => count > 0),
  );
  const day = householdLocalDate(now);
  if (Object.keys(nonZero).length > 0) {
    log.info("morning_sweep_targeted_misses", { day, catches: nonZero });
  }
  await repositoryTransactionDatabase(db, async (tx) => {
    await advisoryXactLock(
      repositoryQueries(tx),
      "targeted-repair",
      "household",
    );
    const [row] = await repositoryQueries(tx)
      .select({ payload: observabilitySnapshot.payload })
      .from(observabilitySnapshot)
      .where(eq(observabilitySnapshot.key, TARGETED_REPAIR_MORNING_MISSES_KEY))
      .limit(1);
    const parsed = morningMissesSchema.parse(row?.payload ?? {});
    const existingDay = parsed.days[day] ?? {};
    const mergedDay: Record<string, number> = { ...existingDay };
    for (const [phase, count] of Object.entries(nonZero)) {
      mergedDay[phase] = (mergedDay[phase] ?? 0) + count;
    }
    const days: Record<string, Record<string, number>> = {
      ...parsed.days,
      [day]: mergedDay,
    };
    const sortedKeys = Object.keys(days).sort();
    while (sortedKeys.length > MAX_MORNING_MISS_DAYS) {
      const oldest = sortedKeys.shift()!;
      delete days[oldest];
    }
    await repositoryQueries(tx)
      .insert(observabilitySnapshot)
      .values({
        key: TARGETED_REPAIR_MORNING_MISSES_KEY,
        payload: { days },
        computedAt: now,
      })
      .onConflictDoUpdate({
        target: observabilitySnapshot.key,
        set: { payload: { days }, computedAt: now },
      });
  });
}
