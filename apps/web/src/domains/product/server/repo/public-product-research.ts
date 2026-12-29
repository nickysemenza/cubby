import {
  productResearchField,
  purchaseRepairRunInput,
  type PurchaseRepairRunInput,
} from "@cubby/schemas/browser-repair";
import { normalizeGtin } from "@cubby/schemas/external-id";
import { parseEntityId, type RunId } from "@cubby/schemas/identifiers";
import {
  productResearchFocus,
  productResearchRefusal,
  productResearchResult,
} from "@cubby/schemas/purchase-agent-services";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";

import { findActivePurchaseAgentGrant } from "~/domains/run/server/repo/agent-auth";
import {
  completeOperation,
  failOperationsForRun,
  insertOperation,
} from "~/domains/run/server/repo/run-operation";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  unwrapDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { ledgerParty, run, runOperation } from "~/server/db/schema";
import { recordChange } from "~/server/generic/changes/repo/change";

import type {
  PublicProductResearchAttempt,
  PublicProductResearchHost,
} from "../service/public-product-research";
import {
  applyProductResearchFacts,
  lockProductResearchTarget,
  type ProvenProductResearchFact,
} from "./product-research-facts";
import { readPublicProductListingBindings } from "./public-product-listing-bindings";
import { scheduledProductResearchAllowed } from "./unattended-product-research";

const operationKind = "public_product_research";
const reuseKind = "public_product_research_reuse";
const publicResearchResultKinds = [operationKind, reuseKind];
const storedAttempt = z.object({
  disputedFields: z.array(productResearchField).optional(),
  callId: z.string(),
  focus: productResearchFocus,
  generation: z.uuid(),
  grantId: z.string(),
  productId: z.uuid(),
  revision: z.string(),
  writeRevision: z.string().optional(),
  coveredWriteRevision: z.string().optional(),
  result: productResearchResult.nullable(),
});

class StaleProductResearch extends Error {}

export function publicResearchScope(scope: PurchaseRepairRunInput | undefined) {
  return scope?.targetKind === "product" &&
    scope.mode === "investigate" &&
    scope.publicResearch &&
    !scope.targetGrantId &&
    !scope.initialUrl &&
    scope.allowedOrigins.length === 0
    ? {
        productId: parseEntityId("product", scope.productId),
        includedOnly: scope.kind === "included_product_research",
        researchGrantId: scope.researchGrantId,
      }
    : null;
}

export function publicResearchProductId(input: unknown) {
  return (
    publicResearchScope(purchaseRepairRunInput.safeParse(input).data)
      ?.productId ?? null
  );
}

/** Research records tool outcomes as operations, not Run steps. Read only the
 * displayed generation and never send page excerpts to the summary model. */
export async function readResearchOutcomes(
  db: Database | DrizzleTransaction,
  rows: readonly Pick<
    typeof run.$inferSelect,
    "id" | "input" | "dispatchEventId" | "purpose" | "status"
  >[],
) {
  const targets = new Map(
    rows.flatMap((row) => {
      if (
        row.purpose !== "purchase_repair" ||
        row.status !== "completed" ||
        !row.dispatchEventId
      )
        return [];
      const productId = publicResearchProductId(row.input);
      return productId
        ? [[row.id, { productId, generation: row.dispatchEventId }] as const]
        : [];
    }),
  );
  const lines = new Map<string, string[]>();
  if (!targets.size) return lines;
  const operations = await unwrapDb(db)
    .select({
      runId: runOperation.runId,
      kind: runOperation.kind,
      result: runOperation.result,
    })
    .from(runOperation)
    .where(
      and(
        inArray(runOperation.runId, [...targets.keys()]),
        inArray(runOperation.kind, publicResearchResultKinds),
        eq(runOperation.state, "completed"),
      ),
    );
  for (const op of operations) {
    const target = targets.get(op.runId);
    const attempt = storedAttempt.safeParse(op.result).data;
    if (
      !target ||
      !attempt?.result ||
      target.generation !== attempt.generation ||
      target.productId !== attempt.productId
    )
      continue;
    const result = attempt.result;
    const reason =
      result.status === "verified"
        ? "verified"
        : result.preview
          ? result.preview.matchBasis === "product_terms"
            ? "public listing found · exact variant unverified"
            : "barcode and title found · product match unverified"
          : (
              {
                no_exact_identifier: "missing exact barcode",
                no_safe_search_terms:
                  "catalog fields unavailable for public search",
                already_attempted: "already checked",
                call_conflict: "conflicting request",
                no_cited_source: "no source cited",
                funding_unavailable: "funding unavailable",
                source_unverified: result.citationFailure
                  ? {
                      unreadable: "no usable page to check",
                      ambiguous: "could not isolate one product on the page",
                      identity: "could not confirm the exact variant",
                      quote: "could not verify the quoted title and barcode",
                    }[result.citationFailure]
                  : "source could not be verified",
                stale_target: "product changed",
              } as const
            )[result.reason];
    const focus = attempt.focus === "listing" ? "Listing" : "Specifications";
    const panel =
      result.status === "verified" && result.label
        ? ` · ${result.label.servingGrams} g serving · ${Object.keys(result.label.nutrients).length} measured · ${result.publisherHost}`
        : "";
    const conflictFields =
      result.status === "verified"
        ? [...new Set(result.conflictingFacts?.map(({ field }) => field))]
        : [];
    const line =
      focus +
      (op.kind === reuseKind ? " (reused)" : "") +
      " · " +
      reason +
      panel +
      (conflictFields.length
        ? ` · conflicting ${conflictFields.join(" and ")}`
        : "");
    const group = lines.get(op.runId) ?? [];
    if (!group.includes(line)) group.push(line);
    lines.set(op.runId, group);
  }
  return lines;
}

export async function hasPublicResearchResult(
  tx: DrizzleTransaction,
  runId: RunId,
  generation: string,
) {
  const [row] = await tx
    .select({ result: runOperation.result })
    .from(runOperation)
    .where(
      and(
        eq(runOperation.runId, runId),
        inArray(runOperation.kind, publicResearchResultKinds),
        sql`${runOperation.result}->>'generation'=${generation}`,
        sql`${runOperation.result}->>'result' is not null`,
      ),
    )
    .limit(1);
  return !!storedAttempt.safeParse(row?.result).data?.result;
}

export const completedPublicResearchResultForRun = (
  revision?: string,
) => sql`EXISTS (
  SELECT 1 FROM ${runOperation}
  WHERE ${runOperation.runId} = ${run.id}
    AND ${inArray(runOperation.kind, publicResearchResultKinds)}
    AND ${runOperation.state} = ${"completed"}
    AND ${runOperation.result}->>'generation' = ${run.dispatchEventId}::text
    AND ${runOperation.result}->>'productId' = ${run.input}->>'productId'
    AND ${runOperation.result}->'result'->>'status' IS NOT NULL
    ${revision === undefined ? sql`` : sql`AND coalesce(${runOperation.result}->>'coveredWriteRevision', ${runOperation.result}->>'writeRevision') = ${revision}`}
)`;

const publicFactDisputes = z.object({
  disputedFields: z.array(z.string()).optional(),
  result: z.object({
    conflictingFacts: z.array(z.object({ field: z.string() })).optional(),
  }),
});

export async function readPublicCaptureDisputes(
  tx: DrizzleTransaction,
  publicRunId: RunId,
) {
  const records = await tx
    .select({ result: runOperation.result })
    .from(runOperation)
    .innerJoin(run, eq(run.id, runOperation.runId))
    .where(
      and(
        eq(run.id, publicRunId),
        eq(runOperation.state, "completed"),
        inArray(runOperation.kind, publicResearchResultKinds),
        sql`${runOperation.result}->>'generation' = ${run.dispatchEventId}::text`,
      ),
    );
  return new Set(
    records.flatMap(({ result }) => {
      const entry = publicFactDisputes.safeParse(result).data;
      return [
        ...(entry?.disputedFields ?? []),
        ...(entry?.result.conflictingFacts?.map(({ field }) => field) ?? []),
      ];
    }),
  );
}

function attemptLedger(
  tx: DrizzleTransaction,
  productId: string,
  runId: RunId,
  writeRevision: string,
) {
  const productAttempts = (condition: ReturnType<typeof sql>, limit: number) =>
    tx
      .select({ ownerRunId: runOperation.runId, attempt: runOperation.result })
      .from(runOperation)
      .where(
        and(
          eq(runOperation.kind, operationKind),
          sql`${runOperation.result}->>'productId' = ${productId}`,
          // A refusal spends no search. Keep it idempotent for the current Run
          // but allow another Run to try when funding becomes available.
          sql`(${runOperation.runId} = ${runId} or ${runOperation.result} #>> '{result,reason}' is distinct from ${productResearchRefusal.enum.funding_unavailable})`,
          condition,
        ),
      )
      .limit(limit)
      .then((rows) =>
        rows.map(({ ownerRunId, attempt }) => ({
          ...storedAttempt.parse(attempt),
          ownerRunId,
        })),
      );
  const key = (callId: string) => ({
    runId,
    operationId: `${operationKind}:${productId}:${callId}`,
  });
  return {
    async findCall(callId: string) {
      const [existing] = await productAttempts(
        sql`${runOperation.result}->>'callId' = ${callId}`,
        1,
      );
      return existing;
    },
    list(revision: string) {
      return productAttempts(
        sql`${runOperation.result}->>'revision' = ${revision}`,
        2,
      );
    },
    async recordReuse(attempt: PublicProductResearchAttempt) {
      await insertOperation(
        tx,
        {
          runId,
          operationId: `${reuseKind}:${attempt.generation}:${attempt.focus}`,
          kind: reuseKind,
          state: "completed",
          inputFingerprint: attempt.revision,
          result: storedAttempt.parse({
            ...attempt,
            productId,
            coveredWriteRevision: writeRevision,
          }),
        },
        { ifAbsent: true },
      );
    },
    async insert(attempt: PublicProductResearchAttempt) {
      const record = storedAttempt.parse({
        ...attempt,
        productId,
        writeRevision,
      });
      await insertOperation(tx, {
        ...key(record.callId),
        kind: operationKind,
        inputFingerprint: record.revision,
        result: record,
      });
    },
    async complete(attempt: Omit<z.input<typeof storedAttempt>, "productId">) {
      const updated = await completeOperation(
        tx,
        key(attempt.callId),
        storedAttempt.parse({ ...attempt, productId }),
        attempt.revision,
      );
      if (!updated) throw new StaleProductResearch();
    },
  };
}

/** The product row serializes all attempts for this Product, across Run owners. */
export function publicProductResearchHost(
  database: Database,
  runId: RunId,
  fence: (db: Database, generation: string) => Promise<void>,
): PublicProductResearchHost {
  return {
    async withTarget(generation, operation) {
      const check = async (tx: DrizzleTransaction) => {
        const [owner] = await tx
          .select({
            input: run.input,
            trigger: run.trigger,
            clientKey: run.clientKey,
            userId: run.actorUserId,
            partyId: run.ledgerPartyId,
          })
          .from(run)
          .where(
            and(
              eq(run.id, runId),
              eq(run.purpose, "purchase_repair"),
              or(
                and(eq(run.trigger, "manual"), eq(run.cause, "member_request")),
                and(eq(run.trigger, "scheduled"), eq(run.cause, "scheduled")),
              ),
              eq(run.status, "running"),
              eq(run.dispatchEventId, generation),
              notDeleted(run),
              sql`${run.retiredAt} IS NULL`,
            ),
          )
          .for("no key update");
        if (!owner?.userId || !owner.partyId) return null;
        const member = {
          userId: owner.userId,
          ledgerPartyId: owner.partyId,
        };
        const scope = publicResearchScope(
          purchaseRepairRunInput.safeParse(owner.input).data,
        );
        if (!scope) return null;
        const { productId, researchGrantId } = scope;
        const txDb = databaseForTransaction(tx);
        if (owner.trigger === "scheduled") {
          if (
            !researchGrantId ||
            !(await scheduledProductResearchAllowed(
              txDb,
              { userId: owner.userId, ledgerPartyId: owner.partyId },
              {
                productId,
                grantId: researchGrantId,
                clientKey: owner.clientKey,
              },
            ))
          )
            return null;
        } else if (researchGrantId) return null;

        const target = await lockProductResearchTarget(tx, productId);
        if (!target) return null;
        await fence(txDb, generation);
        const [party] = await tx
          .select({ id: ledgerParty.id })
          .from(ledgerParty)
          .where(
            and(
              eq(ledgerParty.id, owner.partyId),
              eq(ledgerParty.userId, owner.userId),
              eq(ledgerParty.kind, "member"),
              notDeleted(ledgerParty),
            ),
          )
          .for("share");
        if (!party) return null;
        const grant = await findActivePurchaseAgentGrant(
          txDb,
          owner.userId,
          undefined,
          { lock: true },
        );
        if (!grant) return null;

        const ledger = attemptLedger(tx, productId, runId, target.revision);
        return operation({
          ownerRunId: runId,
          grantId: grant.id,
          target: {
            id: productId,
            gtins: target.gtins,
            brand: target.brand,
            trustedBrand: target.trustedBrand,
            model: target.model,
            name: target.name,
            size: target.size,
            color: target.color,
            unattended: owner.trigger === "scheduled",
            ...(owner.trigger === "scheduled" && {
              admissionKey: owner.clientKey,
              listingBindings: target.gtins.length
                ? []
                : await readPublicProductListingBindings(
                    txDb,
                    member,
                    productId,
                  ),
            }),
          },
          ...ledger,
          async complete(
            attempt,
            provenFacts?: readonly ProvenProductResearchFact[],
          ) {
            const stored = await ledger.findCall(attempt.callId);
            if (
              !stored ||
              stored.ownerRunId !== runId ||
              stored.result ||
              stored.generation !== generation ||
              stored.focus !== attempt.focus ||
              stored.grantId !== grant.id ||
              stored.revision !== attempt.revision
            )
              throw new StaleProductResearch();
            let savedFacts = false;
            let coveredWriteRevision = target.revision;
            if (owner.trigger === "scheduled" && stored.writeRevision) {
              if (stored.writeRevision !== target.revision)
                throw new StaleProductResearch();
              const { result } = attempt;
              const gtins = new Set(target.gtins.map(normalizeGtin));
              const verifiedGtin =
                result.status === "verified"
                  ? normalizeGtin(result.gtin)
                  : null;
              const existingVerifiedFacts =
                result.status === "verified" &&
                verifiedGtin &&
                gtins.size === 1 &&
                gtins.has(verifiedGtin)
                  ? (result.facts ?? []).map((fact) => ({
                      ...fact,
                      proof: "exact_variant" as const,
                    }))
                  : [];
              const prior = await ledger.list(stored.revision);
              const conflicts = new Set<ProvenProductResearchFact["field"]>(
                [result, ...prior.map((entry) => entry.result)].flatMap(
                  (entry) =>
                    entry?.status === "verified"
                      ? (entry.conflictingFacts ?? []).map(({ field }) => field)
                      : [],
                ),
              );
              for (const entry of prior) {
                for (const field of entry.disputedFields ?? [])
                  conflicts.add(field);
              }
              const facts = [
                ...existingVerifiedFacts,
                ...(provenFacts ?? []),
              ].filter(({ field }) => !conflicts.has(field));
              if (facts.length) {
                const writes = await applyProductResearchFacts(tx, {
                  runId,
                  generation,
                  member,
                  target,
                  expectedRevision: stored.writeRevision,
                  source: "public",
                  sourceRef: `${runId}:${attempt.callId}`,
                  facts,
                });
                if (!writes) throw new StaleProductResearch();
                savedFacts = writes.length > 0;
                if (savedFacts) {
                  const after = await lockProductResearchTarget(tx, productId);
                  if (!after) throw new StaleProductResearch();
                  coveredWriteRevision = after.revision;
                }
              }
            }
            await ledger.complete({
              ...attempt,
              writeRevision: stored.writeRevision,
              coveredWriteRevision,
            });
            if (savedFacts) {
              // The writer consumed this evidence key. Keep its deterministic
              // summary and finish before any further coordinator turn.
              const now = new Date();
              await tx
                .update(run)
                .set({
                  status: "completed",
                  endedAt: now,
                  updatedAt: now,
                  dispatchError: null,
                  failureCode: null,
                })
                .where(eq(run.id, runId));
              await failOperationsForRun(
                tx,
                runId,
                "Product research finished after saving facts.",
              );
              await recordChange(tx, { kind: "source", categories: ["run"] });
            }
          },
        });
      };
      return withMoneyLock(database, (locked) =>
        withTransaction(locked, check),
      ).catch((error: unknown) => {
        if (error instanceof StaleProductResearch) return null;
        throw error;
      });
    },
  };
}
