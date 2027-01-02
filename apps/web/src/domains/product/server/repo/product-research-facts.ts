import {
  productRepairKind,
  productResearchField,
  repairWriteRef,
  type RunRepairWrite,
} from "@cubby/schemas/browser-repair";
import { buildActorContext, type ActorContext } from "@cubby/schemas/context";
import {
  externalIdInput,
  GTIN_KIND,
  GTIN_SOURCE,
  normalizeGtin,
} from "@cubby/schemas/external-id";
import {
  ledgerPartyId,
  productId,
  productShortcode,
  runEntityId,
  vendorShortcode,
  type LedgerPartyId,
  type ProductId,
  type RunId,
  type UserId,
} from "@cubby/schemas/identifiers";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { resolveVendorNames } from "~/domains/vendor/server/repo/vendor";
import { fieldsPlanOf } from "~/server/ai/fields/repo/plan";
import { recordScopeKey } from "~/server/ai/fields/repo/provenance-keys";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  entityExternalId,
  externalSource,
} from "~/server/db/external-identifier-tables";
import {
  databaseForTransaction,
  unwrapDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryQueries,
  type RepositoryQueryClient,
} from "~/server/db/repository-access.boundary";
import {
  auditLog,
  dataExceptionRecord,
  decision,
  decisionCurrentState,
  ledgerParty,
  product,
  productCategory,
  run,
  vendor,
} from "~/server/db/schema";
import {
  AppError,
  constraintViolation,
  createAppError,
} from "~/server/errors/app-error";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

import { updateProduct, type ProductRepoUpdateData } from "./crud";
import { lockProductIdentifierParents } from "./identifier-locks";
import { trustedPublicCatalogBrand } from "./public-product-listing-bindings";
import { repairProductLinksDigest } from "./repair-dependencies";
import { recordProductResearchEvidenceKey } from "./unattended-product-research";

const receiptSubject = "productResearchFact";
const scalarField = productResearchField.exclude(["identifier"]);
const storageField = {
  brand: "brandId",
  category: "categoryId",
  model: "model",
  size: "size",
  color: "color",
  identifier: "externalIds",
} as const;

const qualityCheck = {
  brand: "product_brand",
  category: "product_category",
  model: "product_external_id",
  size: null,
  color: null,
  identifier: "product_external_id",
} as const;

const identifierKey = externalIdInput.pick({
  kind: true,
  source: true,
  externalId: true,
});
const sourceEvidence = {
  proof: z.enum(["exact_variant", "product_family"]),
  sourceUrl: z.string().max(1024),
  observedAt: z.iso.datetime(),
  excerpt: z.string().trim().min(1).max(300),
};
const provenFact = z.union([
  z.object({
    ...sourceEvidence,
    field: scalarField,
    value: z.string().trim().min(1).max(120),
  }),
  z.object({
    ...sourceEvidence,
    proof: z.literal("exact_variant"),
    field: z.literal("identifier"),
    value: identifierKey,
  }),
]);
export type ProvenProductResearchFact = z.input<typeof provenFact>;

const receipt = z.object({
  receiptRef: repairWriteRef,
  productId,
  productShortcode,
  runId: runEntityId,
  generation: z.string(),
  ledgerPartyId,
  source: z.enum(["public", "capture"]),
  fact: provenFact,
  sourceRef: z.string().optional(),
  evidenceHash: z.string(),
  revision: z.string(),
  identityDigest: z.string(),
  useDigest: z.string(),
  auditDigest: z.string(),
  assignmentDigest: z.string(),
  dependentDecisionDigest: z.string().optional(),
  decisionIds: z.array(z.uuid()).default([]),
  before: z.null(),
  after: z.string(),
  // Inverse of an identifier addition names the precise row it inserted.
  identifierSlotDigest: z.string().optional(),
});

type Fact = z.output<typeof provenFact>;
type Field = Fact["field"];
type Receipt = z.output<typeof receipt>;
type Member = { userId: UserId; ledgerPartyId: LedgerPartyId };
type LockedTarget = NonNullable<
  Awaited<ReturnType<typeof lockProductResearchTarget>>
>;
type ProductFactWrite = Extract<RunRepairWrite, { kind: "save_product_fact" }>;

const hash = (value: unknown) => sha256CanonicalJson(jsonSnapshot.parse(value));

const factChoices = [...Object.values(storageField), "barcode"];

const receiptScope = and(
  eq(decisionCurrentState.channel, "assignment"),
  eq(decisionCurrentState.field, receiptSubject),
);

const scopeForProduct = (id: ProductId) => `${receiptSubject}:${id}`;

const expectedRefusal = new Set([
  "CLASSIFICATION_POLICY_REFUSED",
  "CONSTRAINT_VIOLATION",
  "EXTERNAL_ID_CONFLICT",
  "PRODUCT_ALREADY_EXISTS",
  "PRODUCT_EXTERNAL_ID_PRECONDITION_FAILED",
  "PRODUCT_GTIN_INVALID",
]);

function assignmentScope(id: ProductId) {
  return and(
    eq(decisionCurrentState.subject, recordScopeKey("product", id)),
    inArray(decisionCurrentState.field, factChoices),
    inArray(decisionCurrentState.channel, ["assignment", "veto"]),
  );
}

function decisionRows(tx: RepositoryQueryClient, id: ProductId) {
  return tx
    .select({
      id: decisionCurrentState.decisionId,
      channel: decisionCurrentState.channel,
      field: decisionCurrentState.field,
      kind: decisionCurrentState.kind,
      value: decisionCurrentState.value,
    })
    .from(decisionCurrentState)
    .where(assignmentScope(id))
    .orderBy(decisionCurrentState.slot, decisionCurrentState.channel);
}

const readIdentifiers = (tx: RepositoryQueryClient, id: ProductId) =>
  tx
    .select()
    .from(entityExternalId)
    .where(
      and(
        eq(entityExternalId.entityId, id),
        eq(entityExternalId.entityKind, "product"),
      ),
    )
    .orderBy(entityExternalId.id);

const identifierIsGtin = ({ kind, source }: { kind: string; source: string }) =>
  kind === GTIN_KIND || source === GTIN_SOURCE;

const targetIdentity = (
  target: Pick<typeof product.$inferSelect, "name" | "aliases" | "attributes">,
) => ({
  name: target.name,
  aliases: target.aliases,
  attributes: target.attributes,
});

/** An admission hint. Writers must recompute the revision under lock. */
export function readProductResearchTarget(db: Database, id: ProductId) {
  return productResearchTarget(repositoryQueries(db), id);
}

/**
 * Hold the Product before reading the revision sent through a verifier.
 * Callers hold the repair money lock and fence the live Run, member and source.
 */
export function lockProductResearchTarget(
  tx: DrizzleTransaction,
  id: ProductId,
) {
  return productResearchTarget(tx, id, tx);
}

async function productResearchTarget(
  q: RepositoryQueryClient,
  id: ProductId,
  lock?: DrizzleTransaction,
) {
  const target = q
    .select({
      id: product.id,
      name: product.name,
      aliases: product.aliases,
      attributes: product.attributes,
      shortcode: product.shortcode,
      brandId: product.brandId,
      categoryId: product.categoryId,
      model: product.model,
      size: product.size,
      color: product.color,
      updatedAt: product.updatedAt,
    })
    .from(product)
    .where(and(eq(product.id, id), notDeleted(product)));
  const [row] = await (lock ? target.for("update") : target);
  if (!row) return null;
  if (lock)
    await lockProductIdentifierParents(lock, [
      { entityId: id, entityKind: "product" },
    ]);
  const brandQuery = row.brandId
    ? q
        .select({
          name: vendor.name,
          website: vendor.website,
          kind: vendor.kind,
        })
        .from(vendor)
        .where(and(eq(vendor.id, row.brandId), notDeleted(vendor)))
    : null;
  const [brand] = brandQuery
    ? await (lock ? brandQuery.for("share") : brandQuery)
    : [];
  const [identifiers, assignments, exceptions, receipts] = await Promise.all([
    readIdentifiers(q, id),
    decisionRows(q, id),
    q
      .select({
        check: dataExceptionRecord.check,
        reason: dataExceptionRecord.reason,
        changedAt: dataExceptionRecord.updatedAt,
      })
      .from(dataExceptionRecord)
      .where(
        and(
          eq(dataExceptionRecord.entityKind, "product"),
          eq(dataExceptionRecord.entityId, id),
          inArray(dataExceptionRecord.check, [
            "product_brand",
            "product_category",
            "product_external_id",
          ]),
        ),
      )
      .orderBy(dataExceptionRecord.check),
    q
      .select({
        id: decisionCurrentState.decisionId,
        kind: decisionCurrentState.kind,
        value: decisionCurrentState.value,
      })
      .from(decisionCurrentState)
      .where(
        and(
          receiptScope,
          eq(decisionCurrentState.subject, scopeForProduct(id)),
        ),
      )
      .orderBy(decisionCurrentState.slot),
  ]);
  const gtins = identifiers.flatMap((entry) =>
    !entry.deletedAt && identifierIsGtin(entry) ? [entry.externalId] : [],
  );
  return {
    ...row,
    brand: brand?.name ?? null,
    trustedBrand: brand ? trustedPublicCatalogBrand(brand) : null,
    gtins,
    identifiers,
    assignments,
    exceptions,
    receipts,
    revision: await hash([
      row,
      brand?.name ?? null,
      identifiers,
      assignments,
      exceptions,
      receipts.map(({ id }) => id),
    ]),
  };
}

const displayedValue = (fact: Fact) =>
  fact.field === "identifier" ? fact.value.externalId : fact.value;

function toRunWrite(entry: Receipt, undone: boolean): ProductFactWrite {
  return {
    kind: "save_product_fact",
    receiptRef: entry.receiptRef,
    productShortcode: entry.productShortcode,
    field: entry.fact.field,
    value: displayedValue(entry.fact),
    sourceUrl: entry.fact.sourceUrl,
    observedAt: entry.fact.observedAt,
    evidenceHash: entry.evidenceHash,
    undone,
  };
}

export async function readRunProductResearchWrites(
  tx: Database | DrizzleTransaction,
  runId: RunId,
  generation?: string,
): Promise<ProductFactWrite[]> {
  const rows = await unwrapDb(tx)
    .select({
      kind: decisionCurrentState.kind,
      value: decisionCurrentState.value,
    })
    .from(decisionCurrentState)
    .where(
      and(
        receiptScope,
        sql`${decisionCurrentState.value}->>'runId' = ${runId}`,
        generation
          ? sql`${decisionCurrentState.value}->>'generation' = ${generation}`
          : undefined,
      ),
    )
    .orderBy(decisionCurrentState.at, decisionCurrentState.slot);
  return rows.map((row) =>
    toRunWrite(receipt.parse(row.value), row.kind === "none"),
  );
}

async function appendReceipt(
  tx: DrizzleTransaction,
  actor: ActorContext,
  entry: Receipt,
  kind: "set" | "none",
) {
  await tx.insert(decision).values({
    channel: "assignment",
    subject: scopeForProduct(entry.productId),
    field: receiptSubject,
    slot: entry.receiptRef,
    kind,
    value: entry,
    actorKind: actor.agentId ? "agent" : "member",
    actorId: actor.userId,
    at: sql`clock_timestamp()`,
  });
  await tx
    .update(run)
    .set({ updated: sql`${run.updated} + 1` })
    .where(eq(run.id, entry.runId));
}

function normalizedFact(raw: ProvenProductResearchFact): Fact | null {
  const parsed = provenFact.safeParse(raw);
  if (!parsed.success) return null;
  const fact = parsed.data;
  const sourceUrl = verifiedPageUrl(fact.sourceUrl);
  if (!sourceUrl || Date.parse(fact.observedAt) > Date.now() + 5 * 60_000)
    return null;
  if (fact.field === "identifier") {
    const code = fact.value.externalId.trim();
    if (!code || code.length > 120 || !fact.excerpt.includes(code)) return null;
    if (identifierIsGtin(fact.value)) {
      const gtin = normalizeGtin(code);
      if (
        !gtin ||
        fact.value.kind !== GTIN_KIND ||
        fact.value.source !== GTIN_SOURCE
      )
        return null;
      return { ...fact, sourceUrl, value: { ...fact.value, externalId: gtin } };
    }
    if (
      fact.value.kind === "asin" &&
      (fact.value.source !== "amazon" || !/^[A-Z0-9]{10}$/u.test(code))
    )
      return null;
    return { ...fact, sourceUrl, value: { ...fact.value, externalId: code } };
  }
  if (
    ((fact.field === "size" || fact.field === "color") &&
      fact.proof !== "exact_variant") ||
    (fact.field === "model" &&
      /^\d+$/u.test(fact.value) &&
      ![
        ...fact.excerpt.matchAll(
          /\bmodel(?:\s+(?:no\.?|number))?\s*[:#]?\s*(\d+)\b/giu,
        ),
      ].some((match) => match[1] === fact.value)) ||
    !fact.excerpt.toLowerCase().includes(fact.value.toLowerCase())
  )
    return null;
  return { ...fact, sourceUrl };
}

const factSlot = (fact: Fact) =>
  fact.field === "identifier"
    ? `identifier:${fact.value.source}:${fact.value.kind}`
    : fact.field;

async function repairFieldPatch(
  tx: DrizzleTransaction,
  target: LockedTarget,
  fact: Fact,
): Promise<{ patch: ProductRepoUpdateData; after: string } | null> {
  const db = databaseForTransaction(tx);
  const key = storageField[fact.field];
  const check = qualityCheck[fact.field];
  if (
    target.receipts.some(
      ({ kind, value }) =>
        kind === "none" &&
        factSlot(receipt.parse(value).fact) === factSlot(fact),
    ) ||
    target.assignments.some(
      (entry) =>
        (entry.field === key ||
          (fact.field === "identifier" && entry.field === "barcode")) &&
        (entry.kind === "none" ||
          entry.channel === "veto" ||
          entry.kind === "set"),
    ) ||
    (check &&
      target.exceptions.some(
        (entry) =>
          entry.check === check && entry.reason !== "research_unresolvable",
      ))
  )
    return null;

  if (fact.field === "identifier") {
    // A live or removed value holds the slot. A different issuer's slot is independent.
    if (
      target.identifiers.some(
        (entry) =>
          entry.source === fact.value.source && entry.kind === fact.value.kind,
      )
    )
      return null;
    const [source] = await tx
      .select({ slug: externalSource.slug })
      .from(externalSource)
      .where(eq(externalSource.slug, fact.value.source))
      .for("share");
    if (!source) return null;
    return {
      patch: { externalIds: [{ op: "add", key: fact.value }] },
      after: fact.value.externalId,
    };
  }
  if (target[storageField[fact.field]] !== null) return null;
  if (fact.field === "brand") {
    // Use an existing Vendor only. Creating one would require its own inverse.
    const [match] = await resolveVendorNames(db, [fact.value]);
    if (match?.status !== "matched" || !match.id) return null;
    const [brand] = await tx
      .select({ id: vendor.id })
      .from(vendor)
      .where(and(eq(vendor.shortcode, match.id), notDeleted(vendor)))
      .for("share");
    return brand
      ? { patch: { brandId: vendorShortcode.parse(match.id) }, after: brand.id }
      : null;
  }
  if (fact.field === "category") {
    const matches = await tx
      .select({ id: productCategory.id })
      .from(productCategory)
      .where(
        and(
          sql`lower(${productCategory.name}) = lower(${fact.value})`,
          notDeleted(productCategory),
        ),
      )
      .limit(2)
      .for("share");
    const [match] = matches;
    return matches.length === 1 && match
      ? { patch: { categoryId: match.id }, after: match.id }
      : null;
  }
  return { patch: { [fact.field]: fact.value }, after: fact.value };
}

const assignmentsFor = (target: LockedTarget, field: Field) =>
  target.assignments.filter(
    (entry) =>
      entry.field === storageField[field] ||
      (field === "identifier" && entry.field === "barcode"),
  );

const factPolicyDigest = (target: LockedTarget, field: Field) =>
  hash([
    assignmentsFor(target, field),
    target.exceptions.filter(({ check }) => check === qualityCheck[field]),
  ]);

function fieldDecisionChanges(
  before: LockedTarget,
  after: LockedTarget,
  field: Field,
) {
  const previous = new Set(assignmentsFor(before, field).map(({ id }) => id));
  return assignmentsFor(after, field).flatMap(({ id }) =>
    previous.has(id) ? [] : [id],
  );
}

/** Follow the Product declaration's suggestion bases, including indirect uses. */
function dependentFields(field: Field) {
  const seen = new Set<string>(
    field === "identifier" ? ["externalIds", "barcode"] : [storageField[field]],
  );
  const dependencies = new Set<string>();
  const plan = fieldsPlanOf("product");
  for (const basis of seen) {
    for (const { key, basis: inputs } of plan?.fields ?? []) {
      if (!inputs.includes(basis) || seen.has(key)) continue;
      seen.add(key);
      dependencies.add(key);
    }
  }
  return [...dependencies];
}

type EvidenceBatch = Pick<
  Receipt,
  "runId" | "generation" | "revision" | "source" | "sourceRef"
>;

/** Reversible siblings used the same pre-write evidence snapshot. An accepted
 * decision outside that batch may have used the fact and blocks its inverse. */
async function dependentDecisions(
  tx: DrizzleTransaction,
  target: LockedTarget,
  field: Field,
  batch: EvidenceBatch,
) {
  const fields = dependentFields(field);
  if (!fields.length) return [];
  const rows = await tx
    .select({ id: decision.id })
    .from(decision)
    .where(
      and(
        eq(decision.subject, recordScopeKey("product", target.id)),
        eq(decision.channel, "assignment"),
        inArray(decision.field, fields),
      ),
    )
    .orderBy(decision.id);
  const siblings = new Set(
    target.receipts.flatMap(({ value }) => {
      const other = receipt.parse(value);
      return other.runId === batch.runId &&
        other.generation === batch.generation &&
        other.revision === batch.revision &&
        other.source === batch.source &&
        other.sourceRef === batch.sourceRef
        ? other.decisionIds
        : [];
    }),
  );
  return rows.filter(({ id }) => !siblings.has(id));
}

function matchingIdentifier(
  target: LockedTarget,
  fact: Extract<Fact, { field: "identifier" }>,
) {
  return target.identifiers.find(
    (entry) =>
      !entry.deletedAt &&
      entry.source === fact.value.source &&
      entry.kind === fact.value.kind &&
      entry.externalId === fact.value.externalId,
  );
}

const identifierSlot = (
  target: LockedTarget,
  fact: Extract<Fact, { field: "identifier" }>,
) =>
  target.identifiers.filter(
    ({ source, kind }) =>
      source === fact.value.source && kind === fact.value.kind,
  );

async function factAuditDigest(
  tx: DrizzleTransaction,
  id: ProductId,
  field: Field,
) {
  const rows = await tx
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityKind, "product"),
        eq(auditLog.entityId, id),
        sql`${auditLog.changes} ? ${storageField[field]}`,
      ),
    )
    .orderBy(auditLog.id);
  return hash(rows);
}

function ensureOnlyFactChanged(
  before: LockedTarget,
  after: LockedTarget,
  field: Field,
) {
  for (const key of Object.values(storageField)) {
    if (key === "externalIds" || key === storageField[field]) continue;
    if (before[key] !== after[key])
      constraintViolation(
        "Saving this fact would also change another Product field.",
      );
  }
  if (
    field !== "identifier" &&
    JSON.stringify(before.identifiers) !== JSON.stringify(after.identifiers)
  )
    constraintViolation(
      "Saving this fact would also change Product identifiers.",
    );
  const otherAssignments = (target: LockedTarget) =>
    target.assignments.filter(
      ({ field: key }) =>
        key !== storageField[field] &&
        !(field === "identifier" && key === "barcode"),
    );
  if (
    JSON.stringify(otherAssignments(before)) !==
    JSON.stringify(otherAssignments(after))
  )
    constraintViolation(
      "Saving this fact would also change another Product decision.",
    );
}

export const scheduledProductCapture = () =>
  and(
    eq(run.purpose, "product_enrichment"),
    eq(run.trigger, "scheduled"),
    eq(run.cause, "scheduled"),
    sql`${run.input}->>'kind' = 'product_capture_research'`,
  );

export async function applyProductResearchFacts(
  tx: DrizzleTransaction,
  input: {
    runId: RunId;
    generation: string;
    member: Member;
    target: LockedTarget;
    expectedRevision: string;
    facts: readonly ProvenProductResearchFact[];
    source: "public" | "capture";
    sourceRef?: string;
  },
): Promise<ProductFactWrite[] | null> {
  const [owner] = await tx
    .select({ id: run.id })
    .from(run)
    .where(
      and(
        eq(run.id, input.runId),
        input.source === "capture"
          ? scheduledProductCapture()
          : and(
              eq(run.purpose, "purchase_repair"),
              sql`${run.input}->>'kind' = ${productRepairKind.enum.included_product_research}`,
            ),
        sql`${run.input}->>'productId' = ${input.target.id}::text`,
        eq(run.trigger, "scheduled"),
        eq(run.status, "running"),
        eq(run.dispatchEventId, input.generation),
        eq(run.actorUserId, input.member.userId),
        eq(run.ledgerPartyId, input.member.ledgerPartyId),
        notDeleted(run),
        sql`${run.retiredAt} IS NULL`,
      ),
    )
    .for("no key update");
  if (!owner) return null;
  const [party] = await tx
    .select({ id: ledgerParty.id })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.id, input.member.ledgerPartyId),
        eq(ledgerParty.userId, input.member.userId),
        eq(ledgerParty.kind, "member"),
        notDeleted(ledgerParty),
      ),
    )
    .for("share");
  if (!party) return null;
  const live = await lockProductResearchTarget(tx, input.target.id);
  if (!live || live.revision !== input.expectedRevision) return null;
  let target = live;
  const batch = {
    runId: input.runId,
    generation: input.generation,
    source: input.source,
    sourceRef: input.sourceRef,
    revision: input.expectedRevision,
  };
  const db = databaseForTransaction(tx);
  const actor = buildActorContext(input.member.userId, "api", {
    agentId: "product-research",
    writeSource: "pi_repair",
    runId: input.runId,
    generation: input.generation,
  });
  const candidates = new Map<string, Fact[]>();
  for (const raw of input.facts) {
    const fact = normalizedFact(raw);
    if (!fact) continue;
    const slot = factSlot(fact);
    const existing = candidates.get(slot) ?? [];
    existing.push(fact);
    candidates.set(slot, existing);
  }
  const saved: ProductFactWrite[] = [];
  for (const observations of candidates.values()) {
    const [fact] = observations;
    if (
      !fact ||
      observations.some((other) =>
        fact.field === "identifier"
          ? displayedValue(other) !== displayedValue(fact)
          : displayedValue(other).toLowerCase() !==
            displayedValue(fact).toLowerCase(),
      )
    )
      continue;
    try {
      const changed = await withTransaction(db, async (sp) => {
        const spDb = databaseForTransaction(sp);
        const write = await repairFieldPatch(sp, target, fact);
        if (!write) return null;
        const useDigest = await repairProductLinksDigest(spDb, target.id);
        await updateProduct(
          spDb,
          target.id,
          write.patch,
          actor,
          async () => undefined,
          {
            deferConvergence: true,
            enqueueFieldFill: false,
          },
        );
        const after = await lockProductResearchTarget(sp, target.id);
        if (!after)
          throw new Error("Product disappeared while saving research.");
        ensureOnlyFactChanged(target, after, fact.field);
        const identifier =
          fact.field === "identifier"
            ? matchingIdentifier(after, fact)
            : undefined;
        if (
          fact.field === "identifier"
            ? !identifier
            : after[storageField[fact.field]] !== write.after
        )
          throw new Error("Product research did not read back what it saved.");
        const entry = receipt.parse({
          receiptRef: `repair_${crypto.randomUUID().replaceAll("-", "")}`,
          productId: target.id,
          productShortcode: target.shortcode,
          ledgerPartyId: input.member.ledgerPartyId,
          ...batch,
          fact,
          evidenceHash: await hash([
            input.source,
            input.sourceRef ?? null,
            fact,
          ]),
          identityDigest: await hash(targetIdentity(after)),
          useDigest,
          auditDigest: await factAuditDigest(sp, after.id, fact.field),
          assignmentDigest: await factPolicyDigest(after, fact.field),
          decisionIds: fieldDecisionChanges(target, after, fact.field),
          dependentDecisionDigest: await hash(
            await dependentDecisions(sp, after, fact.field, batch),
          ),
          before: null,
          after: write.after,
          ...(fact.field === "identifier" && {
            identifierSlotDigest: await hash(identifierSlot(after, fact)),
          }),
        });
        await appendReceipt(sp, actor, entry, "set");
        return { after, entry };
      });
      if (changed) {
        target = changed.after;
        saved.push(toRunWrite(changed.entry, false));
      }
    } catch (error) {
      if (!(error instanceof AppError) || !expectedRefusal.has(error.reason))
        throw error;
    }
  }
  if (saved.length)
    await recordProductResearchEvidenceKey(tx, target.id, input.member);
  return saved;
}

export async function undoProductResearchFact(
  db: Database,
  actor: ActorContext,
  ledgerPartyId: LedgerPartyId,
  input: { productShortcode: string; receiptRef: string },
): Promise<{ replayed: boolean }> {
  return withMoneyLock(db, (locked) =>
    withTransaction(locked, async (tx) => {
      const [entry] = await tx
        .select({
          kind: decisionCurrentState.kind,
          value: decisionCurrentState.value,
          owner: run.actorUserId,
          party: run.ledgerPartyId,
        })
        .from(decisionCurrentState)
        .innerJoin(
          run,
          sql`${run.id}::text = ${decisionCurrentState.value}->>'runId'`,
        )
        .where(
          and(receiptScope, eq(decisionCurrentState.slot, input.receiptRef)),
        )
        .for("no key update", { of: run });
      if (
        !entry ||
        entry.owner !== actor.userId ||
        entry.party !== ledgerPartyId
      )
        throw createAppError(
          "FOREIGN_ORIGIN",
          "Only the member who started this Product research can undo it.",
        );
      const saved = receipt.parse(entry.value);
      const [member] = await tx
        .select({ id: ledgerParty.id })
        .from(ledgerParty)
        .where(
          and(
            eq(ledgerParty.id, ledgerPartyId),
            eq(ledgerParty.userId, actor.userId),
            eq(ledgerParty.kind, "member"),
            notDeleted(ledgerParty),
          ),
        )
        .for("share");
      if (!member || saved.ledgerPartyId !== member.id)
        throw createAppError(
          "FOREIGN_ORIGIN",
          "The member who started this Product research is unavailable.",
        );
      if (saved.productShortcode !== input.productShortcode)
        constraintViolation("This Product has no such research receipt.");
      if (entry.kind === "none") return { replayed: true };
      const target = await lockProductResearchTarget(tx, saved.productId);
      if (!target)
        constraintViolation("The Product changed after this fact was saved.");
      const { fact } = saved;
      const txDb = databaseForTransaction(tx);
      const dependents = await dependentDecisions(
        tx,
        target,
        fact.field,
        saved,
      );
      const changed =
        saved.identityDigest !== (await hash(targetIdentity(target))) ||
        saved.useDigest !== (await repairProductLinksDigest(txDb, target.id)) ||
        saved.assignmentDigest !==
          (await factPolicyDigest(target, fact.field)) ||
        (saved.dependentDecisionDigest
          ? saved.dependentDecisionDigest !== (await hash(dependents))
          : dependents.length > 0) ||
        (fact.field !== "identifier" &&
          saved.auditDigest !==
            (await factAuditDigest(tx, target.id, fact.field)));
      if (changed)
        constraintViolation(
          "This Product fact or its dependencies changed after it was saved.",
        );
      let inverse: ProductRepoUpdateData;
      if (fact.field === "identifier") {
        const current = matchingIdentifier(target, fact);
        if (
          !current ||
          saved.identifierSlotDigest !==
            (await hash(identifierSlot(target, fact)))
        )
          constraintViolation(
            "This identifier or its slot changed after it was saved.",
          );
        inverse = {
          externalIds: [
            {
              op: "remove",
              key: fact.value,
              expect: { isPrimary: current.isPrimary, url: current.url },
            },
          ],
        };
      } else {
        const key = storageField[fact.field];
        if (target[key] !== saved.after)
          constraintViolation("This Product fact changed after it was saved.");
        inverse = { [key]: saved.before };
      }
      const undoActor = { ...actor, writeSource: "repair_undo" as const };
      await updateProduct(
        txDb,
        target.id,
        inverse,
        undoActor,
        async () => undefined,
        {
          deferConvergence: true,
          enqueueFieldFill: false,
        },
      );
      const after = await lockProductResearchTarget(tx, target.id);
      if (!after)
        throw new Error("Product disappeared while undoing research.");
      ensureOnlyFactChanged(target, after, fact.field);
      if (
        fact.field === "identifier"
          ? matchingIdentifier(after, fact)
          : after[storageField[fact.field]] !== saved.before
      )
        throw new Error(
          "Product research undo did not restore the prior value.",
        );
      await appendReceipt(
        tx,
        undoActor,
        {
          ...saved,
          decisionIds: [
            ...saved.decisionIds,
            ...fieldDecisionChanges(target, after, fact.field),
          ],
        },
        "none",
      );
      await recordProductResearchEvidenceKey(tx, target.id, {
        userId: actor.userId,
        ledgerPartyId: member.id,
      });
      return { replayed: false };
    }),
  );
}
