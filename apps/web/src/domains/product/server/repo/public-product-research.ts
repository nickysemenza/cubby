import {
  purchaseRepairRunInput,
  type PurchaseRepairRunInput,
} from "@cubby/schemas/browser-repair";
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
  insertOperation,
} from "~/domains/run/server/repo/run-operation";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  unwrapDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  ledgerParty,
  product,
  run,
  runOperation,
  vendor,
} from "~/server/db/schema";

import type {
  PublicProductResearchAttempt,
  PublicProductResearchHost,
} from "../service/public-product-research";
import { loadAllGtins } from "./gtin";
import { scheduledProductResearchAllowed } from "./unattended-product-research";

const operationKind = "public_product_research";
const reuseKind = "public_product_research_reuse";
const storedAttempt = z.object({
  callId: z.string(),
  focus: productResearchFocus,
  generation: z.uuid(),
  grantId: z.string(),
  productId: z.uuid(),
  revision: z.string(),
  result: productResearchResult.nullable(),
});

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
        inArray(runOperation.kind, [operationKind, reuseKind]),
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
        inArray(runOperation.kind, [operationKind, reuseKind]),
        sql`${runOperation.result}->>'generation'=${generation}`,
        sql`${runOperation.result}->>'result' is not null`,
      ),
    )
    .limit(1);
  return !!storedAttempt.safeParse(row?.result).data?.result;
}

function attemptLedger(
  tx: DrizzleTransaction,
  productId: string,
  runId: RunId,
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
          result: storedAttempt.parse({ ...attempt, productId }),
        },
        { ifAbsent: true },
      );
    },
    async insert(attempt: PublicProductResearchAttempt) {
      const record = storedAttempt.parse({ ...attempt, productId });
      await insertOperation(tx, {
        ...key(record.callId),
        kind: operationKind,
        inputFingerprint: record.revision,
        result: record,
      });
    },
    async complete(attempt: Omit<z.input<typeof storedAttempt>, "productId">) {
      await completeOperation(
        tx,
        key(attempt.callId),
        storedAttempt.parse({ ...attempt, productId }),
        attempt.revision,
      );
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
    withTarget(generation, operation) {
      return withTransaction(database, async (tx) => {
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

        const [target] = await tx
          .select({
            id: product.id,
            name: product.name,
            brandId: product.brandId,
            model: product.model,
            size: product.size,
            color: product.color,
          })
          .from(product)
          .where(and(eq(product.id, productId), notDeleted(product)))
          .for("update");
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

        const [brand] = target.brandId
          ? await tx
              .select({ name: vendor.name })
              .from(vendor)
              .where(and(eq(vendor.id, target.brandId), notDeleted(vendor)))
              .for("share")
          : [];
        const gtins =
          (await loadAllGtins(tx, [productId])).get(productId) ?? [];
        return operation({
          ownerRunId: runId,
          grantId: grant.id,
          target: {
            id: productId,
            gtins,
            brand: brand?.name ?? null,
            model: target.model,
            name: target.name,
            size: target.size,
            color: target.color,
            unattended: owner.trigger === "scheduled",
          },
          ...attemptLedger(tx, productId, runId),
        });
      });
    },
  };
}
