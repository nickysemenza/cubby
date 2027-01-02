import type { ActorContext } from "@cubby/schemas/context";
import type { AuditProvenance } from "@cubby/schemas/field-provenance";
import {
  parseEntityId,
  type EntityId,
  type ExpenseId,
  type LedgerPartyId,
  type PurchaseId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import type { PaymentTender } from "@cubby/schemas/purchase-import";
import { retailerIntakeKey } from "@cubby/schemas/retailer-intake";
import { tradeSchema } from "@cubby/schemas/task-fields";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";

import { readExactOrderLinkCandidates } from "~/domains/email/server/repo/email-purchase-links";
import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import {
  createdMoneyChanges,
  purchaseEventAuditDiff,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { dismissNeedsYouByDedupeKey } from "~/domains/needs-you/server/repo/needs-you";
import {
  loadSellerVendor,
  resolveProvenOrderLineProducts,
} from "~/domains/purchase-import/server/repo/order-line-proof";
import type { orderBookingInput } from "~/domains/purchase-money/server/policy/order-booking";
import {
  planPurchaseEnrichment,
  type PurchaseEnrichmentIncoming,
} from "~/domains/purchase-money/server/policy/order-enrichment";
import { receiptPhotoTargetField } from "~/domains/purchase-money/server/policy/order-identity";
import {
  orderEventKey,
  orderIdentityTokens,
  orderPaymentKeys,
  orderSourceHeadField,
  reviewedOrderHead,
} from "~/domains/purchase-money/server/policy/payment-keys";
import { resolveCanonicalEntityId } from "~/domains/purchase-money/server/repo/canonical-entity";
import { orderClaimPurchaseKey } from "~/domains/purchase-money/server/repo/order-evidence";
import { receiptProductQuantityUnit } from "~/domains/purchase-money/server/repo/writer-plan";
import { updatePurchaseRowWithOrderIdentity } from "~/domains/purchase/server/repo/purchase-order-identity";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withKernelApply } from "~/server/db/kernel-apply-context";
import {
  repositoryQueries,
  repositoryTransaction,
} from "~/server/db/repository-access.boundary";
import {
  expense,
  expenseAttribution,
  purchase,
  sourceOrderObservation,
  vendorAccount,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { loadReceiptProductAutoCreateHooks } from "~/server/entity-kernel/plugins";
import { insertPayloadWithIdentity } from "~/server/entity-kernel/repo/entity-identity-writer";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";

import { RECEIPT_DATE_NOTE, type OrderReconcileGap } from "./reconcile-core";
import type { loadKeptFields } from "./reconcile-decisions";

type OrderLineDecisionChoice = {
  decision: typeof decision.$inferSelect;
  kind: string;
  productId: string | null;
};

export type OrderScopeDecisions = {
  explicitPurchaseId: PurchaseId | null;
  explicitPurchaseNone: boolean;
  hasExplicitReceiptTarget: boolean;
  headerVendorAccountId: EntityId<"vendorAccount"> | null;
  headerDefaultTrade: (typeof purchase.$inferSelect)["defaultTrade"];
  headerDefaultProjectId: EntityId<"project"> | null;
  headerDefaultOutingId: EntityId<"outing"> | null;
  headerPurchaserId: LedgerPartyId | null;
  headerSpendingCategoryId: EntityId<"spendingCategory"> | null;
  lineChoices: Map<string, OrderLineDecisionChoice>;
  lineRecordChoices: Map<string, typeof decision.$inferSelect>;
  sourceHead: { observationId: string; supersedes: string[] } | null;
  supersededByObservationId: Map<string, string>;
  reimport: { priorPurchaseId: PurchaseId; observationId: string } | null;
  reimportPurchases: Array<{
    purchaseId: PurchaseId;
    observationId: string;
    priorPurchaseId: string;
  }>;
  allScopeDecisions: Map<string, typeof decision.$inferSelect>;
  identitySameTxIds: Set<string>;
  identityDistinctTxIds: Set<string>;
};

export function makeGap(
  kind: OrderReconcileGap["kind"],
  input: string,
  cause: string,
  options?: {
    actor?: string;
    workClass?: string;
    holdKind?: string | null;
    roster?: string;
    actions?: readonly unknown[];
  },
): OrderReconcileGap {
  return {
    kind,
    input,
    actor: options?.actor ?? "agent",
    workClass: options?.workClass ?? "agent_hold",
    holdKind: options?.holdKind ?? null,
    cause,
    roster: options?.roster ?? "none",
    since: new Date().toISOString(),
    until: null,
    actions: options?.actions ?? [],
    inputHash: null,
  };
}

export function buildOrderProvenance(
  eventKey: string,
  observationId: string,
  extraDecisions: readonly (typeof decision.$inferSelect)[] = [],
): AuditProvenance {
  const inputs: AuditProvenance["inputs"] = [
    { kind: "evidence", fact: { kind: "orderObservation", id: observationId } },
  ];
  const seen = new Set<string>();
  for (const d of extraDecisions) {
    if (seen.has(d.id)) continue;
    seen.add(d.id);
    inputs.push({ kind: "decision", id: d.id, subject: d.subject });
  }
  return {
    scope: { kind: "purchaseEvent", key: eventKey },
    version: 1,
    inputs,
  };
}

function buildObservationFactKeys(
  observation: typeof sourceOrderObservation.$inferSelect,
  options: {
    effectiveVendorId: VendorId;
    purchaseId: PurchaseId | null;
  },
): string[] {
  const { effectiveVendorId, purchaseId } = options;
  const effectiveRow = { ...observation, orderVendorId: effectiveVendorId };
  const hadFactKeys = observation.factKeys.length > 0;
  const keys = new Set<string>([
    ...observation.factKeys,
    `row:SourceOrderObservation:${observation.id}`,
    orderEventKey(effectiveRow),
  ]);
  for (const token of orderIdentityTokens(observation.extraction.candidate)) {
    if (token === observation.orderScopeKey) continue;
    keys.add(`order-identity:${effectiveVendorId}:${token}`);
  }
  if (!hadFactKeys && observation.sourceClaimId && purchaseId) {
    keys.add(orderClaimPurchaseKey(observation.sourceClaimId, purchaseId));
  }
  if (observation.emailId) {
    keys.add(`row:Email:${observation.emailId}`);
  }
  for (const paymentKey of orderPaymentKeys(effectiveRow)) {
    keys.add(paymentKey);
  }
  return [...keys];
}

export async function syncObservationFactKeys(
  tx: Database,
  observation: typeof sourceOrderObservation.$inferSelect,
  options: {
    effectiveVendorId: VendorId;
    purchaseId: PurchaseId | null;
  },
): Promise<string[]> {
  const nextKeys = buildObservationFactKeys(observation, options);
  if (nextKeys.length === observation.factKeys.length) {
    const existingSet = new Set(observation.factKeys);
    if (nextKeys.every((k) => existingSet.has(k))) return observation.factKeys;
  }
  await repositoryQueries(tx)
    .update(sourceOrderObservation)
    .set({ factKeys: nextKeys })
    .where(eq(sourceOrderObservation.id, observation.id));
  observation.factKeys = nextKeys;
  return nextKeys;
}

export async function writeLineRecordDecisions(
  tx: Database,
  input: {
    eventKey: string;
    entries: readonly { stableLine: string; expenseId: string }[];
    actor: ActorContext;
  },
): Promise<void> {
  const { eventKey, entries, actor } = input;
  if (entries.length === 0) return;
  const q = repositoryQueries(tx);
  const subject = `purchaseEvent:${eventKey}`;
  const slots = entries.map((e) => `line-record:${e.stableLine}`);
  const existing = await q
    .select()
    .from(decision)
    .where(
      and(
        eq(decision.subject, subject),
        eq(decision.channel, "assignment"),
        inArray(decision.slot, slots),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id));
  const latestBySlot = new Map<string, typeof decision.$inferSelect>();
  for (const row of existing) {
    if (!latestBySlot.has(row.slot)) latestBySlot.set(row.slot, row);
  }
  const toInsert: (typeof decision.$inferInsert)[] = [];
  const seenSlots = new Set<string>();
  for (const entry of entries) {
    const slot = `line-record:${entry.stableLine}`;
    if (seenSlots.has(slot)) continue;
    seenSlots.add(slot);
    const prev = latestBySlot.get(slot);
    if (prev?.kind === "set" && prev.value === entry.expenseId) continue;
    toInsert.push({
      channel: "assignment",
      subject,
      slot,
      field: slot,
      kind: "set",
      value: entry.expenseId,
      actorKind: "system",
      actorId: actor.userId ?? null,
    });
  }
  if (toInsert.length > 0) {
    await q.insert(decision).values(toInsert);
  }
}

export async function writeExactOrderEmailLinks(
  tx: Database,
  purchaseId: PurchaseId,
): Promise<void> {
  const candidates = await readExactOrderLinkCandidates(tx, {
    purchaseIds: [purchaseId],
  });
  if (candidates.length === 0) return;
  const q = repositoryQueries(tx);
  const subjects = [...new Set(candidates.map((c) => `email:${c.emailId}`))];
  const existing = await q
    .select({
      subject: decision.subject,
      slot: decision.slot,
    })
    .from(decision)
    .where(
      and(
        inArray(decision.subject, subjects),
        eq(decision.channel, "assignment"),
      ),
    );
  const existingPairs = new Set(existing.map((r) => `${r.subject}|${r.slot}`));
  const toInsert: (typeof decision.$inferInsert)[] = [];
  for (const cand of candidates) {
    const subject = `email:${cand.emailId}`;
    const slot = `link:${cand.purchaseId}:${cand.eventId}`;
    if (existingPairs.has(`${subject}|${slot}`)) continue;
    existingPairs.add(`${subject}|${slot}`);
    toInsert.push({
      channel: "assignment",
      subject,
      slot,
      field: slot,
      kind: "set",
      value: {
        decision: "linked",
        eventId: cand.eventId,
        purchaseId: cand.purchaseId,
        originalId: cand.originalId,
        evidenceChecksum: cand.checksum,
        proposedBy: "heuristic",
        authority: "automatic",
        status: "resolved",
        active: true,
      },
      actorKind: "system",
      actorId: null,
    });
  }
  if (toInsert.length > 0) {
    await q.insert(decision).values(toInsert);
    const touchedEmailIds = [...new Set(candidates.map((c) => c.emailId))];
    for (const emailId of touchedEmailIds) {
      await reconcileEmail(tx, emailId);
    }
  }
}

const reimportPurchaseSchema = z.object({
  purchaseId: z.string(),
  observationId: z.string(),
  priorPurchaseId: z.string(),
});

const reimportDecisionSchema = z.object({
  priorPurchaseId: z.string(),
  observationId: z.string(),
});

const lineDecisionValueSchema = z
  .object({
    kind: z.string().optional(),
    productId: z.string().optional(),
  })
  .loose();

function parseReimportPurchaseDecision(
  row: typeof decision.$inferSelect,
): OrderScopeDecisions["reimportPurchases"][number] | null {
  if (row.kind !== "set") return null;
  const parsed = reimportPurchaseSchema.safeParse(row.value);
  if (!parsed.success) return null;
  return {
    purchaseId: parseEntityId("purchase", parsed.data.purchaseId),
    observationId: parsed.data.observationId,
    priorPurchaseId: parsed.data.priorPurchaseId,
  };
}

function parseReimportDecision(
  row: typeof decision.$inferSelect | undefined,
): OrderScopeDecisions["reimport"] {
  if (row?.kind !== "set") return null;
  const parsed = reimportDecisionSchema.safeParse(row.value);
  if (!parsed.success) return null;
  return {
    priorPurchaseId: parseEntityId("purchase", parsed.data.priorPurchaseId),
    observationId: parsed.data.observationId,
  };
}

const TX_IDENTITY_PREFIX = "financialTransaction:";

function recordTxIdentityDecision(
  row: typeof decision.$inferSelect,
  seenTxIdentity: Set<string>,
  identitySameTxIds: Set<string>,
  identityDistinctTxIds: Set<string>,
) {
  const peer = row.other ?? row.field ?? "";
  if (!peer.startsWith(TX_IDENTITY_PREFIX)) return;
  const tid = peer.slice(TX_IDENTITY_PREFIX.length);
  if (seenTxIdentity.has(tid)) return;
  seenTxIdentity.add(tid);
  if (row.kind === "same") {
    identitySameTxIds.add(tid);
  } else if (row.kind === "distinct") {
    identityDistinctTxIds.add(tid);
  }
}

function partitionScopeDecisionRows(
  rows: readonly (typeof decision.$inferSelect)[],
) {
  const latestAssignment = new Map<string, typeof decision.$inferSelect>();
  const reimportPurchases: OrderScopeDecisions["reimportPurchases"] = [];
  const identitySameTxIds = new Set<string>();
  const identityDistinctTxIds = new Set<string>();
  const seenTxIdentity = new Set<string>();

  for (const row of rows) {
    if (row.channel === "assignment") {
      const field = row.field ?? row.slot;
      if (field === "reimport-purchase") {
        const parsedReimport = parseReimportPurchaseDecision(row);
        if (parsedReimport) reimportPurchases.push(parsedReimport);
      }
      if (!latestAssignment.has(field)) {
        latestAssignment.set(field, row);
      }
    } else if (row.channel === "identity") {
      recordTxIdentityDecision(
        row,
        seenTxIdentity,
        identitySameTxIds,
        identityDistinctTxIds,
      );
    }
  }

  return {
    latestAssignment,
    reimportPurchases,
    identitySameTxIds,
    identityDistinctTxIds,
  };
}

async function resolveScopePurchaseTarget(
  tx: Database,
  observation: typeof sourceOrderObservation.$inferSelect,
  rows: readonly (typeof decision.$inferSelect)[],
  latestAssignment: ReadonlyMap<string, typeof decision.$inferSelect>,
) {
  let explicitPurchaseId: PurchaseId | null = null;
  let explicitPurchaseNone = false;
  const receiptChoice =
    observation.sourceKind === "receipt_photo"
      ? latestAssignment.get(receiptPhotoTargetField(observation.id))
      : undefined;
  const eventPurchaseChoice = latestAssignment.get("purchaseId");
  const eventChoiceIsNewer =
    eventPurchaseChoice !== undefined &&
    receiptChoice !== undefined &&
    rows.indexOf(eventPurchaseChoice) < rows.indexOf(receiptChoice);
  const hasExplicitReceiptTarget =
    !eventChoiceIsNewer &&
    receiptChoice?.kind === "set" &&
    typeof receiptChoice.value === "string";
  const purchaseChoice = hasExplicitReceiptTarget
    ? receiptChoice
    : eventPurchaseChoice;
  if (purchaseChoice?.kind === "none") {
    explicitPurchaseNone = true;
  } else if (
    purchaseChoice?.kind === "set" &&
    typeof purchaseChoice.value === "string"
  ) {
    const canonical = await resolveCanonicalEntityId(tx, purchaseChoice.value);
    explicitPurchaseId = parseEntityId("purchase", canonical);
  }
  return { explicitPurchaseId, explicitPurchaseNone, hasExplicitReceiptTarget };
}

async function resolveScopeLineDecisions(
  tx: Database,
  latestAssignment: ReadonlyMap<string, typeof decision.$inferSelect>,
) {
  const lineChoices = new Map<string, OrderLineDecisionChoice>();
  const lineRecordChoices = new Map<string, typeof decision.$inferSelect>();
  for (const [field, row] of latestAssignment) {
    if (field.startsWith("line-record:")) {
      lineRecordChoices.set(field.slice("line-record:".length), row);
      continue;
    }
    if (!field.startsWith("line:") || row.kind !== "set") continue;
    const parsed = lineDecisionValueSchema.safeParse(row.value);
    if (!parsed.success) continue;
    const kind = parsed.data.kind ?? "unknown";
    const productId =
      kind === "existing" && parsed.data.productId
        ? await resolveCanonicalEntityId(tx, parsed.data.productId)
        : null;
    lineChoices.set(field.slice("line:".length), {
      decision: row,
      kind,
      productId,
    });
  }
  return { lineChoices, lineRecordChoices };
}

function resolveScopeSourceHeads(
  observation: typeof sourceOrderObservation.$inferSelect,
  latestAssignment: ReadonlyMap<string, typeof decision.$inferSelect>,
) {
  let sourceHead: { observationId: string; supersedes: string[] } | null = null;
  const supersededByObservationId = new Map<string, string>();
  const headField = orderSourceHeadField(observation);
  for (const [field, row] of latestAssignment) {
    if (!field.startsWith("source-head:") || row.kind !== "set") continue;
    const parsed = reviewedOrderHead.safeParse(row.value);
    if (!parsed.success) continue;
    if (field === headField) sourceHead = parsed.data;
    for (const supersededId of parsed.data.supersedes) {
      supersededByObservationId.set(supersededId, parsed.data.observationId);
    }
  }
  return { sourceHead, supersededByObservationId };
}

export async function loadOrderScopeDecisions(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    effectiveObs: typeof sourceOrderObservation.$inferSelect & {
      orderVendorId: VendorId;
    };
    extraScopeKeys?: readonly string[];
  },
): Promise<OrderScopeDecisions> {
  const { observation, effectiveObs, extraScopeKeys = [] } = input;
  const q = repositoryQueries(tx);
  const eventKeys = [
    ...new Set([
      orderEventKey(effectiveObs),
      orderEventKey(observation),
      ...extraScopeKeys,
    ]),
  ];
  const subjects = [
    ...new Set([...eventKeys, ...eventKeys.map((k) => `purchaseEvent:${k}`)]),
  ];
  const rows = await q
    .select()
    .from(decision)
    .where(
      and(
        inArray(decision.subject, subjects),
        inArray(decision.channel, ["assignment", "identity"]),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id));

  const {
    latestAssignment,
    reimportPurchases,
    identitySameTxIds,
    identityDistinctTxIds,
  } = partitionScopeDecisionRows(rows);

  const { explicitPurchaseId, explicitPurchaseNone, hasExplicitReceiptTarget } =
    await resolveScopePurchaseTarget(tx, observation, rows, latestAssignment);

  const stringField = (name: string): string | null => {
    const row = latestAssignment.get(name);
    if (row?.kind === "set" && typeof row.value === "string") return row.value;
    return null;
  };

  const rawVa = stringField("vendorAccountId");
  const headerVendorAccountId = rawVa
    ? parseEntityId("vendorAccount", rawVa)
    : null;
  const rawTrade = stringField("defaultTrade");
  const parsedTrade =
    rawTrade !== null ? tradeSchema.safeParse(rawTrade) : null;
  const headerDefaultTrade = parsedTrade?.success ? parsedTrade.data : null;
  const rawProject = stringField("defaultProjectId");
  const headerDefaultProjectId = rawProject
    ? parseEntityId("project", rawProject)
    : null;
  const rawOuting = stringField("defaultOutingId");
  const headerDefaultOutingId = rawOuting
    ? parseEntityId("outing", rawOuting)
    : null;
  const rawPurchaser = stringField("purchaserId");
  const headerPurchaserId = rawPurchaser
    ? parseEntityId("ledgerParty", rawPurchaser)
    : null;
  const rawCategory = stringField("spendingCategoryId");
  const headerSpendingCategoryId = rawCategory
    ? parseEntityId("spendingCategory", rawCategory)
    : null;

  const { lineChoices, lineRecordChoices } = await resolveScopeLineDecisions(
    tx,
    latestAssignment,
  );
  const { sourceHead, supersededByObservationId } = resolveScopeSourceHeads(
    observation,
    latestAssignment,
  );
  const reimport = parseReimportDecision(latestAssignment.get("reimport"));

  return {
    explicitPurchaseId,
    explicitPurchaseNone,
    hasExplicitReceiptTarget,
    headerVendorAccountId,
    headerDefaultTrade,
    headerDefaultProjectId,
    headerDefaultOutingId,
    headerPurchaserId,
    headerSpendingCategoryId,
    lineChoices,
    lineRecordChoices,
    sourceHead,
    supersededByObservationId,
    reimport,
    reimportPurchases,
    allScopeDecisions: latestAssignment,
    identitySameTxIds,
    identityDistinctTxIds,
  };
}

export async function loadExpenseAssignmentDecisions(
  tx: Database,
  expenseIds: readonly string[],
): Promise<Map<string, Map<string, typeof decision.$inferSelect>>> {
  const result = new Map<string, Map<string, typeof decision.$inferSelect>>();
  if (expenseIds.length === 0) return result;
  const subjects = expenseIds.map((id) => `expense:${id}`);
  const rows = await repositoryQueries(tx)
    .select()
    .from(decision)
    .where(
      and(
        inArray(decision.subject, subjects),
        eq(decision.channel, "assignment"),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id));
  for (const row of rows) {
    const expId = row.subject.slice("expense:".length);
    let fieldMap = result.get(expId);
    if (!fieldMap) {
      fieldMap = new Map();
      result.set(expId, fieldMap);
    }
    const field = row.field ?? row.slot;
    if (!fieldMap.has(field)) fieldMap.set(field, row);
  }
  return result;
}

export function normalizedPaymentsSignature(
  payments: readonly {
    amount: number;
    chargedAt?: string | null;
    cardLastFour?: string | null;
    tender?: PaymentTender;
  }[],
): string {
  return JSON.stringify(
    payments
      .map((p) => ({
        amountMinor: moneyToMinor(p.amount).toString(),
        chargedDay: p.chargedAt ? p.chargedAt.slice(0, 10) : null,
        cardLastFour: p.cardLastFour ?? null,
        tender: p.tender ?? "unknown",
      }))
      .sort((a, b) =>
        `${a.amountMinor}|${a.chargedDay ?? ""}|${a.cardLastFour ?? ""}|${a.tender}`.localeCompare(
          `${b.amountMinor}|${b.chargedDay ?? ""}|${b.cardLastFour ?? ""}|${b.tender}`,
        ),
      ),
  );
}

export function lineRecordActions(
  subject: string,
  lines: readonly {
    lineIndex: number;
    title: string;
    binding?: { stableLineId?: string | null };
  }[],
  candidates: readonly { id: string; name: string; cost: bigint | null }[],
) {
  return lines.flatMap((line) => {
    const stableLine = line.binding?.stableLineId ?? String(line.lineIndex);
    return candidates.map((cand) => ({
      channel: "assignment" as const,
      kind: "set" as const,
      subject,
      field: `line-record:${stableLine}`,
      value: cand.id,
      label: `Match "${line.title}" to "${cand.name}"`,
    }));
  });
}

type CreatedOrderExpenseEntry = {
  lineIndex: number;
  stableLine: string;
  expenseId: ExpenseId;
};

/** Books the order's item lines and records which Expense each line wrote. */
export async function insertOrderLineRecords(
  tx: Database,
  input: Parameters<typeof insertItemizedOrderExpenses>[1],
): Promise<CreatedOrderExpenseEntry[]> {
  const entries = await insertItemizedOrderExpenses(tx, input);
  await writeLineRecordDecisions(tx, {
    eventKey: input.eventKey,
    entries,
    actor: input.actor,
  });
  return entries;
}

/**
 * Proven Products by line index, and the lines whose proof the catalog could
 * not settle (ambiguous or contested), which no later step may create for.
 */
type ReceiptProductDefaults = ReadonlyMap<number, EntityId<"product">> & {
  readonly blockedLineIndexes?: ReadonlySet<number>;
};

/** Read-only: runs before the unlinked-spending check, so it never writes. */
export async function receiptProductDefaults(
  tx: Database,
  booking: ReturnType<typeof orderBookingInput>,
  lineChoices?: ReadonlyMap<string, OrderLineDecisionChoice>,
): Promise<ReceiptProductDefaults> {
  // Resolve only newly booked order lines, from any live order source, against
  // the whole catalog's proof. Replays never replace a member assignment or
  // add a derived Product id to the source fingerprint.
  const { observation } = booking;
  if (
    observation.sourceKind === "browser_order" ||
    !observation.extraction.candidate ||
    booking.refund ||
    booking.cancelled
  )
    return new Map();
  const lines = booking.lines.filter(
    (line) =>
      line.lineKind === "principal" &&
      line.amountMinor !== null &&
      line.amountMinor >= 0n &&
      !line.productId &&
      !line.binding?.createProduct &&
      !lineChoices?.has(line.binding?.stableLineId ?? String(line.lineIndex)),
  );
  if (!lines.length) return new Map();
  // A retailer capture's SKUs are issued by that retailer.
  const retailer = observation.sourceExternalKey.split(":", 1)[0];
  const issuerSource =
    observation.sourceKind === "vendor_export" &&
    retailerIntakeKey.safeParse(retailer).success
      ? retailer
      : null;
  const { matches, blockedLineIndexes } = await resolveProvenOrderLineProducts(
    tx,
    lines.map((line) => ({ lineIndex: line.lineIndex, line })),
    await loadSellerVendor(tx, observation.vendorId, issuerSource),
  );
  return Object.assign(matches, { blockedLineIndexes });
}

async function resolveOrderLineProductId(
  tx: Database,
  line: ReturnType<typeof orderBookingInput>["lines"][number],
  choice: OrderLineDecisionChoice | undefined,
  receiptProducts: ReadonlyMap<number, EntityId<"product">>,
): Promise<EntityId<"product"> | null> {
  if (line.lineKind !== "principal") return null;
  let rawProductId: string | null = null;
  if (choice?.kind === "existing" && choice.productId) {
    rawProductId = choice.productId;
  } else if (choice?.kind === "expense_only") {
    rawProductId = null;
  } else if (line.productId) {
    rawProductId = await resolveCanonicalEntityId(tx, line.productId);
  } else if (!choice) {
    rawProductId = receiptProducts.get(line.lineIndex) ?? null;
  }
  return rawProductId ? parseEntityId("product", rawProductId) : null;
}

function buildOrderLineExpenseInsertPayload(input: {
  purchaseId: PurchaseId;
  line: ReturnType<typeof orderBookingInput>["lines"][number];
  productId: EntityId<"product"> | null;
  booking: ReturnType<typeof orderBookingInput>;
  choice: OrderLineDecisionChoice | undefined;
  defaultTrade: (typeof purchase.$inferSelect)["defaultTrade"];
  date: string | null;
  outingId: EntityId<"outing"> | null | undefined;
}) {
  const {
    purchaseId,
    line,
    productId,
    booking,
    choice,
    defaultTrade,
    date,
    outingId,
  } = input;
  const resolvedQty =
    line.quantity !== undefined && line.quantity !== null
      ? line.quantity
      : booking.policy.unpriced
        ? null
        : 1;
  const validQuantity =
    productId !== null &&
    resolvedQty !== null &&
    (resolvedQty !== 0 || (line.amountMinor !== null && line.amountMinor < 0n))
      ? resolvedQty
      : null;
  const lineCostType =
    line.costType ??
    (line.lineKind === "principal" && choice?.kind !== "expense_only"
      ? "materials"
      : "services");

  return {
    purchaseId,
    name: line.title.slice(0, 200),
    cost: booking.policy.unpriced ? null : line.amountMinor,
    sourceCurrency: booking.sourceCurrency,
    sourceCostMinor: line.sourceCostMinor,
    date,
    lineKind: line.lineKind,
    lineBasis: "item_line" as const,
    economicRole: "vendor" as const,
    costType: lineCostType,
    trade: defaultTrade ?? "other",
    productId,
    productQuantity: validQuantity,
    productQuantityUnit: receiptProductQuantityUnit(line, validQuantity),
    url: line.productUrl ?? null,
    bookingTransactionCode: null,
    outingId,
    future: false,
  };
}

export async function insertItemizedOrderExpenses(
  tx: Database,
  input: {
    purchaseId: PurchaseId;
    date: string | null;
    defaultTrade: (typeof purchase.$inferSelect)["defaultTrade"];
    booking: ReturnType<typeof orderBookingInput>;
    eventKey: string;
    observationId: string;
    receiptProducts?: ReceiptProductDefaults;
    lineChoices?: ReadonlyMap<string, OrderLineDecisionChoice>;
    /** Of the line these replace. */
    kept?: Awaited<ReturnType<typeof loadKeptFields>>;
    actor: ActorContext;
  },
): Promise<CreatedOrderExpenseEntry[]> {
  const {
    purchaseId,
    date,
    defaultTrade,
    booking,
    eventKey,
    observationId,
    lineChoices,
    actor,
  } = input;
  const proven =
    input.receiptProducts ??
    (await receiptProductDefaults(tx, booking, lineChoices));
  // Callers have passed every conflict and conservation check: a verified
  // structured receipt line that no Product is proven to be gets an observed
  // Product now, so it books linked. Enrichment is requested after settling.
  const { ensureReceiptLineProducts } =
    await loadReceiptProductAutoCreateHooks();
  const created = await ensureReceiptLineProducts(tx, {
    purchaseId,
    vendorId: parseEntityId(
      "vendor",
      booking.observation.orderVendorId ?? booking.observation.vendorId,
    ),
    booking,
    lineChoices,
    existingMatches: proven,
    blockedLineIndexes: proven.blockedLineIndexes ?? new Set(),
    actor,
  });
  const receiptProducts = new Map([...proven, ...created]);
  const createdEntries: CreatedOrderExpenseEntry[] = [];
  const createdPairs: Array<{
    row: typeof expense.$inferSelect;
    lineIndex: number;
    stableLine: string;
    choice?: OrderLineDecisionChoice;
  }> = [];

  await repositoryTransaction(tx, async (innerTx) => {
    for (const line of booking.lines) {
      const stableLine = line.binding?.stableLineId ?? String(line.lineIndex);
      const choice = lineChoices?.get(stableLine);
      const productId = await resolveOrderLineProductId(
        tx,
        line,
        choice,
        receiptProducts,
      );
      const inserted = await insertPayloadWithIdentity(
        innerTx,
        expense,
        "expense",
        buildOrderLineExpenseInsertPayload({
          purchaseId,
          line,
          productId,
          booking,
          choice,
          defaultTrade,
          date,
          outingId: input.kept?.outingId,
        }),
      );
      if (input.kept?.shares.length)
        await innerTx.insert(expenseAttribution).values(
          input.kept.shares.map((share) => ({
            ...share,
            expenseId: inserted.id,
          })),
        );
      createdPairs.push({
        row: inserted,
        lineIndex: line.lineIndex,
        stableLine,
        choice,
      });
    }
  });

  for (const { row, lineIndex, stableLine, choice } of createdPairs) {
    createdEntries.push({ lineIndex, stableLine, expenseId: row.id });
    const provenance = buildOrderProvenance(
      eventKey,
      observationId,
      choice ? [choice.decision] : [],
    );
    await withKernelApply(provenance, () =>
      logAuditEntry(tx, actor, {
        entityKind: "expense",
        entityId: row.id,
        action: "create",
        changes: createdMoneyChanges("expense", row),
      }),
    );
  }
  return createdEntries;
}

export async function insertUnpricedAllocationExpense(
  tx: Database,
  input: {
    purchaseId: PurchaseId;
    name: string;
    cost: bigint;
    date: string | null;
    defaultTrade: (typeof purchase.$inferSelect)["defaultTrade"];
    eventKey: string;
    observationId: string;
    actor: ActorContext;
  },
): Promise<ExpenseId> {
  const inserted = await repositoryTransaction(tx, (innerTx) =>
    insertPayloadWithIdentity(innerTx, expense, "expense", {
      purchaseId: input.purchaseId,
      name: input.name.slice(0, 200),
      cost: input.cost,
      date: input.date,
      lineKind: "principal",
      lineBasis: "allocation",
      economicRole: "vendor",
      costType: "materials",
      trade: input.defaultTrade ?? "other",
      productId: null,
      productQuantity: null,
      bookingTransactionCode: null,
      future: false,
    }),
  );
  await withKernelApply(
    buildOrderProvenance(input.eventKey, input.observationId),
    () =>
      logAuditEntry(tx, input.actor, {
        entityKind: "expense",
        entityId: inserted.id,
        action: "create",
        changes: createdMoneyChanges("expense", inserted),
      }),
  );
  return inserted.id;
}

export async function applyPurchaseEnrichment(
  tx: Database,
  existing: typeof purchase.$inferSelect,
  incoming: PurchaseEnrichmentIncoming,
  actor: ActorContext,
  options?: {
    appendReceiptDateNote?: boolean;
    /** Only a bank-proven revision can replace an existing total. */
    revisionTotalMinor?: bigint | null;
    provenance?: AuditProvenance;
  },
): Promise<boolean> {
  const patch = planPurchaseEnrichment(existing, incoming);
  let nextNotes: string | undefined;
  if (
    options?.appendReceiptDateNote &&
    !existing.notes?.includes(RECEIPT_DATE_NOTE)
  ) {
    nextNotes = [existing.notes, RECEIPT_DATE_NOTE]
      .filter(Boolean)
      .join("\n\n");
  }
  if (patch.vendorAccountId) {
    const [lockedAccount] = await repositoryQueries(tx)
      .select({ id: vendorAccount.id, vendorId: vendorAccount.vendorId })
      .from(vendorAccount)
      .where(
        and(
          eq(vendorAccount.id, patch.vendorAccountId),
          notDeleted(vendorAccount),
        ),
      )
      .for("share");
    if (!lockedAccount || lockedAccount.vendorId !== existing.vendorId) {
      delete patch.vendorAccountId;
    }
  }
  const values = {
    ...(options?.revisionTotalMinor !== undefined
      ? { statedTotal: options.revisionTotalMinor }
      : {}),
    ...patch,
    ...(nextNotes !== undefined ? { notes: nextNotes } : {}),
  };
  if (!Object.keys(values).length) return false;
  await updatePurchaseRowWithOrderIdentity(tx, existing.id, {
    ...values,
    updatedAt: new Date(),
  });
  const changes = purchaseEventAuditDiff(existing, Object.entries(values));
  if (changes) {
    const runAudit = () =>
      logAuditEntry(tx, actor, {
        entityKind: "purchase",
        entityId: existing.id,
        action: "update",
        changes,
      });
    if (options?.provenance) {
      await withKernelApply(options.provenance, runAudit);
    } else {
      await runAudit();
    }
  }
  return true;
}

export async function linkObservationToPurchase(
  tx: Database,
  observation: typeof sourceOrderObservation.$inferSelect,
  purchaseId: PurchaseId,
  effectiveVendorId?: VendorId,
  options?: { forceRepoint?: boolean },
): Promise<void> {
  const shouldUpdatePurchaseId =
    observation.purchaseId === null ||
    (options?.forceRepoint === true && observation.purchaseId !== purchaseId);
  if (shouldUpdatePurchaseId) {
    await repositoryQueries(tx)
      .update(sourceOrderObservation)
      .set({ purchaseId })
      .where(eq(sourceOrderObservation.id, observation.id));
    observation.purchaseId = purchaseId;
    await dismissNeedsYouByDedupeKey(tx, `order:purchase:${observation.id}`);
  }
  await syncObservationFactKeys(tx, observation, {
    effectiveVendorId: effectiveVendorId ?? observation.vendorId,
    purchaseId: observation.purchaseId,
  });
}
