import { financialSettlementAllocationInput } from "@cubby/schemas/financial-booking";
import type { RunId, EmailId, ProductId } from "@cubby/schemas/identifiers";
import { runEntityId } from "@cubby/schemas/identifiers";
import { imageAttachExistingInput } from "@cubby/schemas/image";
import {
  type AgentToolArguments,
  type scriptOperationScope,
} from "@cubby/schemas/import-run-agent";
import { GROUP_ANSWER_FIELD, groupAnswer } from "@cubby/schemas/kernel/stage";
import { decisionActorKind } from "@cubby/schemas/kernel/stage";
import { mailReadOut, mailResolveInput } from "@cubby/schemas/mailbox-research";
import { proposePhotoGroupsInput } from "@cubby/schemas/photo-import-run";
import {
  extractedPurchaseLine,
  type ExtractedPurchaseLine,
  preparePurchaseImportInput,
  commitPurchaseImportInput,
} from "@cubby/schemas/purchase-import";
import { runStatus } from "@cubby/schemas/run-fields";
import {
  recordShipmentEvidenceInput,
  type RetainedShipmentEvidence,
} from "@cubby/schemas/shipment-evidence";
import { parseShortcode } from "@cubby/shared";
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { escapeRegExp } from "es-toolkit";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { boundTransaction, getDb } from "~/server/db/helpers/core";
import {
  PiCohortEvidenceWait,
  PiEvidenceHold,
} from "~/server/db/pi-write-context";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  auditLog,
  decision,
  email,
  expense,
  importPreparedLine,
  importPreparedOrder,
  importSourceProduct,
  importSourceOrder,
  run,
  runOperation,
  purchase,
  product,
  financialTransaction,
  sourceTransactionRecord,
  vendor,
  entityExternalId,
} from "~/server/db/schema";
import {
  readEmailPurchaseAssociations,
  readEmailAcceptedSourceOrders,
} from "~/server/domains/email/repo/email-purchase-associations";
import { readOfferedPhotoPage } from "~/server/domains/photo-import/repo/run/photo-page-claim";
import { readRemainingPhotoRunContext } from "~/server/domains/photo-import/repo/run/proposals";
import {
  externalIdKey,
  findProductsByExternalIds,
} from "~/server/domains/product/repo/find-by-external-ids";
import { previewMergeProducts } from "~/server/domains/product/repo/merge";
import { lookupProductIdentifierSources } from "~/server/domains/product/repo/product-identifier-source";
import { loadProductIdentifierClaims } from "~/server/domains/product/repo/product-identity-claims";
import { cohortScriptWrites } from "~/server/domains/purchase-agent/service/tool-protocol";
import { normalizeOrderKey } from "~/server/domains/purchase-import/policy/order-identity";
import {
  provenEmailSettlement,
  provenPurchasePosting,
} from "~/server/domains/purchase-import/repo/settlement-proof";
import { lineIdentifierRequests } from "~/server/domains/purchase-import/repo/writer-decisions";
import { findActivePurchaseAgentGrant } from "~/server/domains/run/repo/agent-auth";
import { liveRecordAssignment } from "~/server/domains/run/repo/member-session-lease";
import { preparedImportReady } from "~/server/domains/run/repo/prepared-import-work";
import { preparedImportWaitingSql } from "~/server/domains/run/repo/run-execution";
import { trackingIdentityNumber } from "~/server/domains/shipment/repo/carrier-recognition";
import { createAppError } from "~/server/errors/app-error";
import {
  resolveOrThrow,
  resolveLiveShortcode,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import type { RunDelegation } from "~/server/http/authenticate";
import { fenceClaim } from "~/server/kernel/claim";
import { recordSubject, rowKey } from "~/server/kernel/keys";

const notAssigned = () =>
  createAppError(
    "RUN_CONTROL_REFUSED",
    "This write is not assigned to the Pi's current claim.",
  );
const noProof = () =>
  createAppError(
    "MACHINERY_DECISION_NOT_OFFERED",
    "Current retained evidence does not prove this target.",
  );
const requireAssigned = (ok: boolean) => {
  if (!ok) throw notAssigned();
};
const requireProof = (ok: boolean) => {
  if (!ok) throw noProof();
};

const claimRead = mailReadOut.pick({ checksum: true, content: true });
const mailClaim = z.object({
  read: claimRead.nullish(),
  kind: z.literal("email"),
  email: z.object({
    mailboxId: z.string(),
    messageId: z.string(),
    checksum: z.string(),
  }),
});
const photoClaim = z.object({ kind: z.literal("photo_inventory") });

const standingAnswerRequest = z.object({
  decisions: z.tuple([
    z.object({
      field: z.literal(GROUP_ANSWER_FIELD),
      value: groupAnswer,
    }),
  ]),
});

/** Held at the household gate before looking up any caller-supplied target. */
export async function assertPiWriteScope(
  db: Database,
  delegation: RunDelegation,
  action: string,
  args: AgentToolArguments,
  script?: ReturnType<typeof scriptOperationScope>,
) {
  if (
    script &&
    (!cohortScriptWrites.has(action) || Date.now() >= script.deadline)
  )
    throw notAssigned();
  const q = getDb(db);
  const id = runEntityId.parse(delegation.runId);
  if (!delegation.passToken) throw notAssigned();
  await fenceClaim(
    repositoryQueries(db),
    { table: "Pass", name: "run.execute", key: id },
    delegation.passToken,
  );
  const [owner] = await q
    .select({
      userId: run.actorUserId,
      shortcode: run.shortcode,
      party: run.ledgerPartyId,
      generation: run.dispatchEventId,
      purpose: run.purpose,
    })
    .from(run)
    .where(
      and(
        eq(run.id, id),
        eq(run.status, "running"),
        isNull(run.retiredAt),
        isNull(run.deletedAt),
      ),
    )
    .for("no key update");
  if (
    !owner ||
    !delegation.generation ||
    owner.generation !== delegation.generation
  )
    throw notAssigned();
  if (
    !owner.userId ||
    !(await findActivePurchaseAgentGrant(db, owner.userId, delegation.grantId))
  )
    throw notAssigned();
  // The shared action validates retained evidence and the target under the gate.
  if (
    owner.purpose !== "agent_work" &&
    action === "machinery.decide" &&
    standingAnswerRequest.safeParse(args).success
  )
    return;
  if (action === "ai.stop_automatic_work") return;
  // The crawl writer independently verifies the caller's connected mailbox.
  // Starting coverage gives the delegated Run no authority over any Email.
  if (action === "run.crawl_mail_history") return;
  if (action === "run.lifecycle" && args.controlAction === "cancel") {
    requireAssigned(
      owner.purpose !== "agent_work" && args.runId === owner.shortcode,
    );
    return;
  }
  const [latest] = await q
    .select({
      id: runOperation.id,
      result: runOperation.result,
      completedAt: runOperation.completedAt,
    })
    .from(runOperation)
    .where(
      and(
        eq(runOperation.runId, id),
        eq(
          runOperation.kind,
          owner.purpose === "agent_work"
            ? "agent_work_cohort"
            : "claim_next_work",
        ),
        eq(runOperation.state, "completed"),
      ),
    )
    .orderBy(sql`${runOperation.completedAt} DESC, ${runOperation.id} DESC`)
    .limit(1);
  if (
    script &&
    (Date.now() >= script.deadline ||
      owner.purpose !== "agent_work" ||
      latest?.id !== script.claim)
  )
    throw notAssigned();
  async function unchanged(records: string[]) {
    if (!latest?.completedAt || !records.length) throw notAssigned();
    if (owner?.purpose === "agent_work") {
      const [other] = await q
        .select({ id: runOperation.id })
        .from(runOperation)
        .innerJoin(run, eq(run.id, runOperation.runId))
        .where(
          and(
            sql`${run.id} <> ${id}`,
            eq(run.status, "running"),
            isNull(run.retiredAt),
            isNull(run.deletedAt),
            eq(runOperation.kind, "member_session_assignment"),
            eq(runOperation.state, "started"),
            liveRecordAssignment(),
            inArray(sql<string>`${runOperation.result}->>'entityId'`, records),
          ),
        )
        .limit(1);
      requireAssigned(!other);
    }
    const [outside] = await q
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(
        and(
          inArray(auditLog.entityId, records),
          gt(auditLog.createdAt, latest.completedAt),
          sql`${auditLog.runId} IS DISTINCT FROM ${id}`,
        ),
      )
      .limit(1);
    requireAssigned(!outside);
  }
  if (owner.purpose === "agent_work") {
    await checkCohortScope(
      db,
      id,
      { shortcode: owner.shortcode, userId: owner.userId, party: owner.party },
      latest?.result,
      action,
      args,
      unchanged,
    );
    const claim = latest?.id;
    if (!claim) throw notAssigned();
    return async (records: string[], children: string[] = [], writeDb = db) => {
      if (records.length) await unchanged(records);
      if (children.length)
        await (
          await import("~/server/domains/run/repo/run-operation")
        ).reserveCohortWriteTargets(writeDb, id, claim, children, 20);
    };
  }
  if (owner.purpose === "photo_inventory") {
    if (!latest || !photoClaim.safeParse(latest.result).success)
      throw notAssigned();
    return checkPhotoScope(
      db,
      id,
      owner.shortcode,
      latest.id,
      delegation.generation,
      action,
      args,
      unchanged,
    );
  }
  return checkMailScope(db, id, owner, latest?.result, action, args, unchanged);
}

async function checkMailScope(
  db: Database,
  id: RunId,
  owner: {
    shortcode: string;
    party: typeof run.$inferSelect.ledgerPartyId;
    purpose: string;
  },
  result: unknown,
  action: string,
  args: AgentToolArguments,
  unchanged: (records: string[]) => Promise<void>,
) {
  const q = getDb(db);
  const claim = mailClaim.safeParse(result).data;
  const claimed = claim?.email;
  if (owner.purpose !== "mail_import" || !owner.party || !claimed)
    throw notAssigned();
  const [source] = await q
    .select({
      id: email.id,
      shortcode: email.shortcode,
      keysChecksum: email.mailKeysChecksum,
      tracking: email.trackingKeys,
    })
    .from(email)
    .where(
      and(
        eq(email.runId, id),
        eq(email.ledgerPartyId, owner.party),
        eq(email.provider, "gmail"),
        eq(email.mailboxId, claimed.mailboxId),
        eq(email.messageId, claimed.messageId),
        eq(email.checksum, claimed.checksum),
        eq(email.status, "researching"),
        isNull(email.deletedAt),
      ),
    )
    .for("update");
  if (!source) throw notAssigned();
  await unchanged([source.id]);
  const purchases = (await readEmailPurchaseAssociations(db, source.id)).filter(
    (row) => !row.purchaseDeleted,
  );
  const purchaseCodes = new Set(purchases.map((row) => row.shortcode));
  const known = z
    .object({
      known: z
        .object({
          senderVendor: z
            .object({ id: z.string(), name: z.string() })
            .nullable()
            .optional(),
          products: z
            .object({
              candidates: z.array(z.object({ productId: z.string() })),
            })
            .optional(),
          purchases: z
            .array(
              z.object({
                id: z.string(),
                basis: z.string().optional(),
                orderId: z.string().nullable().optional(),
                vendorId: z.string().optional(),
              }),
            )
            .optional(),
          orderIds: z.array(z.string()).optional(),
        })
        .nullable()
        .optional(),
    })
    .parse(result).known;
  const candidateProducts = new Set(
    known?.products?.candidates.map((row) => row.productId),
  );
  const permittedOrderTarget = (code: string): boolean => {
    if (purchaseCodes.has(code)) return true;
    const matches = known?.purchases?.filter(
      (p) =>
        (p.basis === undefined || p.basis === "order_id") &&
        !!p.vendorId &&
        p.vendorId === known.senderVendor?.id &&
        typeof p.orderId === "string" &&
        known.orderIds?.includes(p.orderId),
    );
    return matches?.length === 1 && matches[0]?.id === code;
  };
  const printed =
    claim?.read?.checksum === claimed.checksum ? claim.read.content : null;
  const verifyLine = (line: ExtractedPurchaseLine) => {
    if (!line.sku && !line.productUrl) return;
    requireProof(!!known?.senderVendor && !!printed);
    if (line.sku) {
      const sku = new RegExp(
        `(?:^|[^\\p{L}\\p{N}_-])${escapeRegExp(line.sku)}(?:$|[^\\p{L}\\p{N}_-])`,
        "u",
      );
      const body = printed?.bodyText ?? "";
      requireProof(sku.test(body) && body.includes(line.title));
    }
    if (line.productUrl)
      requireProof(
        printed?.links.some((link) => link.href === line.productUrl) === true,
      );
  };
  const externalKey = `gmail:${claimed.mailboxId}:${claimed.messageId}`;
  const checkPackages = (packets: readonly RetainedShipmentEvidence[]) =>
    verifyClaimedPackages(
      packets,
      source.keysChecksum === claimed.checksum ? (source.tracking ?? []) : [],
    );
  if (action === "purchase_import.prepare")
    return checkPreparedSource(
      args,
      claimed,
      externalKey,
      known?.senderVendor,
      known?.orderIds ?? [],
      checkPackages,
      verifyLine,
      permittedOrderTarget,
    );
  if (action === "purchase_import.commit")
    return checkCommit(
      db,
      id,
      args,
      claimed,
      externalKey,
      candidateProducts,
      known?.senderVendor?.id,
      verifyLine,
      permittedOrderTarget,
    );
  if (action === "purchase_import.mail_resolve")
    return checkMailDisposition(
      args,
      claimed,
      permittedOrderTarget,
      checkPackages,
    );
  if (action === "shipments.record") {
    const input = recordShipmentEvidenceInput.parse(args);
    requireAssigned(
      input.source.kind === "email" &&
        input.source.emailId === source.shortcode &&
        input.source.checksum === claimed.checksum,
    );
    if (input.purchaseId) requireProof(purchaseCodes.has(input.purchaseId));
    checkPackages(input.shipments);
    return;
  }
  const lines = purchases.length
    ? await q
        .select({
          id: expense.shortcode,
          product: product.id,
          productCode: product.shortcode,
        })
        .from(expense)
        .leftJoin(
          product,
          and(eq(product.id, expense.productId), isNull(product.deletedAt)),
        )
        .where(
          and(
            inArray(
              expense.purchaseId,
              purchases.map((row) => row.id),
            ),
            isNull(expense.deletedAt),
          ),
        )
    : [];
  if (action === "suggestions.research" || action === "machinery.decide") {
    requireAssigned(!args.run || args.run === owner.shortcode);
    return checkMailRecord(args);
  }
  if (action === "entity.update") {
    z.strictObject({ notes: z.string() }).parse(args.data);
    return checkMailRecord(args);
  }
  async function checkMailRecord(target: AgentToolArguments) {
    const { entity, id: code } = z
      .object({
        entity: z.enum(["email", "purchase", "expense", "product"]),
        id: z.string(),
      })
      .parse(target);
    const assigned =
      entity === "email"
        ? code === source?.shortcode
        : entity === "purchase"
          ? purchaseCodes.has(code)
          : entity === "expense"
            ? lines.some((row) => row.id === code)
            : lines.some((row) => row.productCode === code);
    requireAssigned(assigned);
    await unchanged([await resolveOrThrow(db, entity, code)]);
  }
  if (action === "entity.merge")
    return checkProductMerge(db, source.id, lines, args, unchanged, claimed);
  if (action === "finance.allocate_settlement" || action === "finance.converge")
    return checkSettlement(db, source, action, args, unchanged, claimed);
  if (action.startsWith("finance.") || action === "shipments.merge")
    throw noProof();
  throw notAssigned();
}

async function checkCohortFieldEdit(
  db: Database,
  args: AgentToolArguments,
  assigned: (records: { entity: string; id: string }[]) => Promise<void>,
  unchanged: (ids: string[]) => Promise<void>,
) {
  // Generic CRUD records a field assignment. Only issue it for a supported
  // first fill that the current fields reconciler itself would write.
  const {
    entity,
    id: code,
    data,
  } = z
    .object({
      entity: z.string(),
      id: z.string(),
      data: z.record(
        z.string(),
        z.union([z.string(), z.number(), z.boolean()]),
      ),
    })
    .parse(args);
  await assigned([{ entity, id: code }]);
  const { fieldsPlanOf } = await import("~/server/ai/fields/repo/plan");
  const plan = fieldsPlanOf(entity);
  if (!plan || !Object.keys(data).length) throw noProof();
  const target = await resolveOrThrow(db, plan.entity, code);
  const { externalIds, ...scalar } = data;
  if (externalIds !== undefined) {
    if (entity !== "product") throw noProof();
    const productId = await resolveOrThrow(db, "product", code);
    const requests = z
      .array(
        z.strictObject({
          op: z.literal("add"),
          key: z.strictObject({
            source: z.string(),
            kind: z.string(),
            externalId: z.string(),
          }),
          value: z
            .strictObject({ isPrimary: z.literal(false).optional() })
            .optional(),
        }),
      )
      .min(1)
      .max(8)
      .parse(externalIds);
    const claims = await loadProductIdentifierClaims(db, productId);
    requireProof(
      requests.every(({ key }) =>
        claims.some(
          (claim) =>
            claim.exactVariant &&
            claim.source === key.source &&
            claim.kind === key.kind &&
            claim.value === key.externalId,
        ),
      ),
    );
  }
  if (!Object.keys(scalar).length) return unchanged([target]);
  const { inspectScopes } = await import("~/server/kernel/api");
  const { FIELDS_SCOPE, recordScopeKey } =
    await import("@cubby/schemas/kernel/capability");
  const [scope] = await inspectScopes(db, FIELDS_SCOPE, [
    recordScopeKey(plan.entity, target),
  ]);
  const dependencies = [String(target)];
  for (const [key, value] of Object.entries(scalar)) {
    const field = plan.fields.find(
      (f) => f.key === key && f.apply === "auto" && f.mode === "fill",
    );
    if (!field) throw noProof();
    if (
      typeof value !== "string" &&
      typeof value !== "boolean" &&
      typeof value !== "number"
    )
      throw noProof();
    const stored = field.reference
      ? await resolveOrThrow(db, field.reference, String(value))
      : value;
    const matches = scope?.desired.patches.some(
      (patch) =>
        patch.id === target &&
        patch.target.entity === entity &&
        patch.provenance[key] === "supported-field-fill" &&
        patch.values[key] === stored,
    );
    requireProof(Boolean(matches));
    if (field.reference) dependencies.push(String(stored));
  }
  return unchanged(dependencies);
}

async function checkCohortCreation(
  db: Database,
  userId: NonNullable<typeof run.$inferSelect.actorUserId>,
  records: string[],
  action: string,
  args: AgentToolArguments,
  assigned: (records: { entity: string; id: string }[]) => Promise<void>,
  unchanged: (ids: string[]) => Promise<void>,
) {
  const q = getDb(db);
  if (action === "entity.create" && args.entity === "vendor") {
    const { name } = z
      .strictObject({ name: z.string().trim().min(1) })
      .parse(args.data);
    const [source] = await q
      .select({
        id: sourceTransactionRecord.id,
        code: sourceTransactionRecord.shortcode,
      })
      .from(sourceTransactionRecord)
      .where(
        and(
          inArray(sourceTransactionRecord.shortcode, records),
          eq(sourceTransactionRecord.merchant, name),
          isNull(sourceTransactionRecord.deletedAt),
        ),
      )
      .limit(1);
    if (!source) throw noProof();
    await assigned([{ entity: "sourceTransactionRecord", id: source.code }]);
    await unchanged([source.id]);
    const { importVendorCandidates } =
      await import("~/server/domains/purchase-import/repo/import-vendor");
    requireProof(
      (await importVendorCandidates(db, { name, sender: null })).length === 0,
    );
    return;
  }
  if (action === "entity.create" && args.entity === "product") {
    const {
      name,
      externalIds: [identity],
    } = z
      .strictObject({
        name: z.string().min(1),
        externalIds: z.tuple([
          z.strictObject({
            source: z.string(),
            kind: z.literal("retailer_sku"),
            externalId: z.string().min(1),
            isPrimary: z.literal(true).optional(),
          }),
        ]),
      })
      .parse(args.data);
    // Use the latest preparation of a leased file import. Exact seller SKU,
    // title and a principal line bind this creation to one sourced variant.
    const [proof, duplicate] = await q
      .select({
        line: importPreparedLine.line,
        vendorId: importPreparedOrder.vendorId,
        code: run.shortcode,
        id: run.id,
      })
      .from(importPreparedLine)
      .innerJoin(
        importPreparedOrder,
        eq(importPreparedOrder.id, importPreparedLine.preparedOrderId),
      )
      .innerJoin(run, eq(run.id, importPreparedOrder.runId))
      .where(
        and(
          inArray(run.shortcode, records),
          eq(run.purpose, "file_import"),
          eq(run.status, "running"),
          eq(run.actorUserId, userId),
          isNull(run.deletedAt),
          isNull(run.retiredAt),
          sql`${importPreparedLine.line}->>'title' = ${name} AND ${importPreparedLine.line}->>'sku' = ${identity.externalId}`,
          sql`${importPreparedOrder.prepareOperationId} = (SELECT "operationId" FROM "RunOperation" WHERE "runId" = ${run.id}
          AND kind = 'prepare_purchase_import' AND state = ${runStatus.enum.completed} ORDER BY "completedAt" DESC, id DESC LIMIT 1)`,
        ),
      )
      .limit(2);
    const tx = boundTransaction(db);
    if (!tx || !proof?.vendorId || duplicate) throw noProof();
    await assigned([{ entity: "run", id: proof.code }]);
    await unchanged([proof.id]);
    const line = extractedPurchaseLine.parse(proof.line);
    requireProof(line.lineKind === "principal");
    const [issuer] = await lookupProductIdentifierSources(db, [
      { vendorId: proof.vendorId },
    ]);
    requireProof(issuer?.source === identity.source);
    const { assertNewLineProductIdentity } =
      await import("~/server/domains/purchase-import/repo/writer");
    return assertNewLineProductIdentity(tx, line, proof.vendorId, []);
  }
  if (action === "entity.resolve") {
    const ingredient = args.entity === "ingredient";
    const name = ingredient
      ? z
          .strictObject({
            entity: z.literal("ingredient"),
            names: z.tuple([z.string()]),
          })
          .parse(args).names[0]
      : z
          .strictObject({
            entity: z.literal("plant"),
            plants: z.tuple([z.strictObject({ name: z.string() })]),
          })
          .parse(args).plants[0].name;
    const { categoryFeatureSql } =
      await import("~/server/domains/product-category/repo/category-feature");
    const [row] = await q
      .select({ id: product.id, code: product.shortcode })
      .from(product)
      .where(
        and(
          inArray(product.shortcode, records),
          eq(product.name, name),
          isNull(product.deletedAt),
          isNull(ingredient ? product.ingredientId : product.growsPlantId),
          categoryFeatureSql(
            sql`${product.categoryId}`,
            ingredient ? "food" : "planting",
          ),
        ),
      )
      .limit(1);
    if (!row) throw noProof();
    await assigned([{ entity: "product", id: row.code }]);
    // Resolve the name only. A link on the source Product is a researched field
    // with its own basis, vetoes, member precedence and auto-apply threshold.
    return unchanged([row.id]);
  }
  if (action === "entity.create" && args.entity === "vendorAccount") {
    const account = z
      .strictObject({
        vendorId: z.string(),
        ledgerPartyId: z.string(),
        standingMailPurchaser: z.literal(false).optional(),
        inventoryOwnerDefaultEnabled: z.literal(false).optional(),
      })
      .parse(args.data);
    const originals = await q
      .select({
        emailId: email.id,
        code: email.shortcode,
        checksum: email.checksum,
      })
      .from(email)
      .where(and(inArray(email.shortcode, records), isNull(email.deletedAt)));
    if (!originals.length) throw noProof();
    const vendorId = await resolveOrThrow(db, "vendor", account.vendorId);
    const partyId = await resolveOrThrow(
      db,
      "ledgerParty",
      account.ledgerPartyId,
    );
    const { provenAccountForEmail } =
      await import("~/server/domains/purchase-import/repo/purchaser-evidence");
    for (const original of originals) {
      if (!original.checksum) continue;
      const proof = await provenAccountForEmail(db, original);
      if (proof?.vendorId === vendorId && proof.partyId === partyId) {
        await assigned([{ entity: "email", id: original.code }]);
        return unchanged([original.emailId, vendorId, partyId]);
      }
    }
    throw noProof();
  }
  throw notAssigned();
}

/** These operations have a single caller-selected record. The publication
 * boundary checks any further records the domain is actually about to affect. */
function publicationRoot(action: string, args: AgentToolArguments) {
  switch (action) {
    case "entity.confirm_ownership":
      requireProof(args.quantity === undefined);
      return {
        entity: "inventory",
        id: z.string().parse(args.inventoryEntryId),
      } as const;
    case "data_exception.report_research_duplicate": {
      const id = z.string().parse(args.record);
      const entity = parseShortcode(id)?.type;
      requireProof(entity === "product" || entity === "vendor");
      return {
        entity: entity === "vendor" ? "vendor" : "product",
        id,
      } as const;
    }
    case "data_exception.set_exception": {
      if (
        args.reason === "research_no_public_source" ||
        args.reason === "research_not_identifiable"
      ) {
        const id = z.string().parse(args.entityId);
        const entity = parseShortcode(id)?.type;
        requireProof(entity === "product" || entity === "vendor");
        return {
          entity: entity === "vendor" ? "vendor" : "product",
          id,
        } as const;
      }
      requireProof(
        args.check === "email_original_missing" &&
          args.reason === "unavailable",
      );
      return { entity: "email", id: z.string().parse(args.entityId) } as const;
    }
    case "shipments.associate":
      return {
        entity: "shipment",
        id: z
          .object({ shipmentId: z.string(), purchaseId: z.string() })
          .parse(args).shipmentId,
      } as const;
    default:
      return null;
  }
}

async function checkCatalogCohortAction(
  action: string,
  args: AgentToolArguments,
  db: Database,
  context: {
    userId: NonNullable<typeof run.$inferSelect.actorUserId>;
    records: string[];
  },
  assigned: (records: { entity: string; id: string }[]) => Promise<void>,
  unchanged: (ids: string[]) => Promise<void>,
) {
  const target = publicationRoot(action, args);
  if (target) {
    await assigned([target]);
    await unchanged([await resolveOrThrow(db, target.entity, target.id)]);
    return true;
  }
  if (action === "entity.create" || action === "entity.resolve") {
    await checkCohortCreation(
      db,
      context.userId,
      context.records,
      action,
      args,
      assigned,
      unchanged,
    );
    return true;
  }
  if (action === "product_enrichment.propose_product_match") {
    const { productIds } = z
      .object({
        productIds: z.tuple([z.string(), z.string()]),
        sourceUrls: z.array(z.never()).optional(),
      })
      .parse(args);
    requireAssigned(productIds[0] !== productIds[1]);
    await assigned(productIds.map((id) => ({ entity: "product", id })));
    const pair = [
      await resolveOrThrow(db, "product", productIds[0]),
      await resolveOrThrow(db, "product", productIds[1]),
    ] as const;
    const { prepareProductIdentityPair } =
      await import("~/server/domains/product/repo/match/product-identity-snapshot");
    const proof = await prepareProductIdentityPair(db, pair);
    requireProof(proof?.exact === true && !proof.conflict);
    await unchanged([...pair]);
    return true;
  }
  if (action === "ai.apply_finance_category_suggestion") {
    const { entity, entityId, spendingCategoryId } = z
      .object({
        entity: z.literal("expense"),
        entityId: z.string(),
        spendingCategoryId: z.string(),
        defaultSpendingCategoryId: z.never().optional(),
        spendingProfile: z.never().optional(),
      })
      .parse(args);
    await checkCohortFieldEdit(
      db,
      { entity, id: entityId, data: { spendingCategoryId } },
      assigned,
      unchanged,
    );
    return true;
  }
  return false;
}

function cohortMailClassificationTarget(
  args: AgentToolArguments,
  runCode: string,
  work: unknown[],
) {
  const input = z
    .object({
      id: z.string(),
      run: z.string(),
      classification: z.literal("related"),
    })
    .parse(args);
  requireAssigned(
    input.run === runCode &&
      work.some(
        (offer) =>
          z
            .object({
              record: z.literal(input.id),
              action: z.literal("purchase_import.classify_mail"),
            })
            .safeParse(offer).success,
      ),
  );
  return input.id;
}

async function checkCohortBulkEdit(
  db: Database,
  args: AgentToolArguments,
  assigned: (records: { entity: string; id: string }[]) => Promise<void>,
  unchanged: (records: string[]) => Promise<void>,
) {
  const { ids } = z
    .object({ ids: z.array(z.string()).min(1).max(20) })
    .parse(args);
  for (const id of ids)
    await checkCohortFieldEdit(db, { ...args, id }, assigned, unchanged);
}

async function checkCohortScope(
  db: Database,
  id: RunId,
  owner: {
    shortcode: string;
    userId: NonNullable<typeof run.$inferSelect.actorUserId>;
    party: typeof run.$inferSelect.ledgerPartyId;
  },
  result: unknown,
  action: string,
  args: AgentToolArguments,
  unchanged: (records: string[]) => Promise<void>,
) {
  const q = getDb(db);
  const claim = z
    .object({
      kind: z.literal("agent_work"),
      work: z.array(z.unknown()).default([]),
      records: z.array(z.string()).min(1).max(20),
    })
    .safeParse(result);
  if (!claim.success) throw notAssigned();
  const selected = new Set(claim.data.records);
  const { assertPiRecordLeases } =
    await import("~/server/domains/run/repo/member-session");
  async function assigned(records: { entity: string; id: string }[]) {
    requireAssigned(records.every((row) => selected.has(row.id)));
    await assertPiRecordLeases(db, id, owner.userId, records);
  }
  if (
    await checkCatalogCohortAction(
      action,
      args,
      db,
      { userId: owner.userId, records: claim.data.records },
      assigned,
      unchanged,
    )
  )
    return;
  if (action === "purchase_import.classify_mail") {
    const code = cohortMailClassificationTarget(
      args,
      owner.shortcode,
      claim.data.work,
    );
    await assigned([{ entity: "email", id: code }]);
    return unchanged([await resolveOrThrow(db, "email", code)]);
  }
  if (action === "entity.update")
    return checkCohortFieldEdit(db, args, assigned, unchanged);
  if (action === "entity.bulkUpdate")
    return checkCohortBulkEdit(db, args, assigned, unchanged);
  if (action === "product_enrichment.verify_images") {
    const { id: code } = z.object({ id: z.string() }).parse(args);
    await assigned([{ entity: "product", id: code }]);
    const product = await resolveOrThrow(db, "product", code);
    const { getImagesAttachedToEntity } =
      await import("~/server/domains/image/repo/image");
    const images = await getImagesAttachedToEntity(db, {
      entity: "product",
      id: product,
    });
    return unchanged([product, ...images.map((image) => image.id)]);
  }
  if (action === "image.attach_existing") {
    const { imageId, targetId, role } = imageAttachExistingInput.parse(args);
    // A singular cover or logo can detach and retire a third image.
    requireAssigned(!role || role === "attachment");
    requireAssigned(selected.has(imageId) && selected.has(targetId));
    const { resolveForRead } = await import("~/server/kernel/api");
    const target = await resolveForRead(db, targetId);
    const image = await resolveForRead(db, imageId);
    if (
      target?.shortcode !== targetId ||
      image?.shortcode !== imageId ||
      image.entity !== "image"
    )
      throw notAssigned();
    await assigned([
      { entity: target.entity, id: targetId },
      { entity: "image", id: imageId },
    ]);
    await unchanged([target.id, image.id]);
    return;
  }
  if (action === "maintenance.clear_uncertain_write") {
    const input = z
      .object({ record: z.string(), collection: z.enum(["meals", "tasks"]) })
      .parse(args);
    return assigned([
      {
        entity: input.collection === "meals" ? "meal" : "task",
        id: input.record,
      },
    ]);
  }
  if (await checkCohortVendorIdentity(db, action, args, assigned, unchanged))
    return;
  if (action === "entity.merge") {
    requireProof(args.entity === "product");
    const { keepId, mergeIds } = z
      .object({ keepId: z.string(), mergeIds: z.array(z.string()).length(1) })
      .parse(args.data);
    const codes = [keepId, ...mergeIds];
    await assigned(codes.map((code) => ({ entity: "product", id: code })));
    const products = await q
      .select({ product: product.id, productCode: product.shortcode })
      .from(product)
      .where(and(inArray(product.shortcode, codes), isNull(product.deletedAt)));
    return checkProductMerge(
      db,
      null,
      products.map((row) => ({ ...row, id: row.productCode })),
      args,
      unchanged,
    );
  }
  if (["finance.converge", "finance.allocate_settlement"].includes(action)) {
    const { transactionId } = z
      .object({ transactionId: z.string() })
      .parse(args);
    await assigned([{ entity: "financialTransaction", id: transactionId }]);
    const posting = await resolveOrThrow(
      db,
      "financialTransaction",
      transactionId,
    );
    let destination: string | null = null;
    if (action === "finance.converge") {
      requireProof(!args.advice);
      const { emailId } = z.object({ emailId: z.string() }).parse(args);
      const source = await resolveOrThrow(db, "email", emailId);
      const proven = await provenEmailSettlement(db, source, posting);
      destination = proven?.purchaseId ?? null;
      await unchanged([source]);
    } else {
      const input = financialSettlementAllocationInput.parse(args);
      const [allocation] = input.allocations;
      requireProof(
        !input.acknowledgeConflicts &&
          !input.priorAllocations.length &&
          input.allocations.length === 1,
      );
      if (!allocation || allocation.confirmsMerchant) throw noProof();
      const purchaseId = await resolveOrThrow(
        db,
        "purchase",
        allocation.purchaseId,
      );
      const [row] = await q
        .select({ amount: financialTransaction.amount })
        .from(financialTransaction)
        .where(eq(financialTransaction.id, posting));
      if (
        row?.amount === BigInt(Math.round(allocation.amount * 100)) &&
        (await provenPurchasePosting(db, purchaseId, posting))
      )
        destination = allocation.purchaseId;
    }
    if (!destination) {
      // The payment owner checks the entire retained candidate set and publishes
      // the exact Same/Different actions when evidence leaves a choice.
      const { raiseKeys } = await import("~/server/kernel/api");
      await raiseKeys(
        db,
        [rowKey("FinancialTransaction", posting)],
        "settlement-proof-review",
      );
      throw new PiCohortEvidenceWait(
        "Waiting for the payment matcher to confirm the retained order or publish the payment choices.",
      );
    }
    const purchaseId = await resolveOrThrow(db, "purchase", destination);
    const lines = await q
      .select({ id: expense.id })
      .from(expense)
      .where(
        and(eq(expense.purchaseId, purchaseId), isNull(expense.deletedAt)),
      );
    await unchanged([posting, purchaseId, ...lines.map((row) => row.id)]);
    return;
  }
  if (action === "run.sweep") {
    const families = z
      .tuple([
        z.object({
          family: z.literal("reconciliation"),
          records: z
            .array(z.object({ entity: z.string(), id: z.string() }))
            .min(1)
            .max(20),
        }),
      ])
      .parse(args.families);
    return assigned(families[0].records);
  }
  if (
    action === "purchase_import.prepare_reconciliation" ||
    action === "purchase_import.review_import_evidence"
  ) {
    const { id: reviewId } = z.object({ id: z.uuid() }).parse(args);
    requireAssigned(
      action !== "purchase_import.review_import_evidence" ||
        args.action === "apply",
    );
    const { sourceOrderReviewOffer } =
      await import("~/server/domains/run/repo/agent-capabilities");
    const offer = claim.data.work
      .map((work) => sourceOrderReviewOffer.safeParse(work).data)
      .find((work) => work?.reviewIds.includes(reviewId));
    if (!offer) throw notAssigned();
    await assigned([{ entity: offer.entity, id: offer.record }]);
    const { importReviewGap } =
      await import("~/server/domains/run/repo/import-review-read");
    const purchaseId = await resolveOrThrow(db, offer.entity, offer.record);
    const [review] = await q
      .select({ id: importReviewGap.id })
      .from(importReviewGap)
      .where(
        and(
          eq(importReviewGap.id, reviewId),
          eq(importReviewGap.entityKind, "purchase"),
          eq(importReviewGap.entityId, purchaseId),
          eq(importReviewGap.active, true),
          sql`${importReviewGap.proposedFix}->>'kind' = ${"reconcile_source_order"}`,
        ),
      );
    if (!review) throw noProof();
    await unchanged([purchaseId]);
    const { hasExclusivePurchaseReviewAuthority } =
      await import("~/server/domains/purchase/repo/work-owners");
    if (
      !(await hasExclusivePurchaseReviewAuthority(q, purchaseId, owner.party))
    )
      throw new PiCohortEvidenceWait(
        "Waiting for current source and payment ownership.",
      );
    return;
  }
  if (action === "run.commit_prepared") {
    const input = z
      .object({
        runId: z.string(),
        prepareOperationId: z.string(),
        resolutions: z.array(z.never()).max(0),
      })
      .parse(args);
    requireAssigned(!args.defaultProjectId && !args.defaultTrade);
    await assigned([{ entity: "run", id: input.runId }]);
    const [prep] = await q
      .select({
        result: runOperation.result,
        id: run.id,
        operation: runOperation.operationId,
      })
      .from(runOperation)
      .innerJoin(run, eq(run.id, runOperation.runId))
      .where(
        and(
          eq(run.shortcode, input.runId),
          eq(run.actorUserId, owner.userId),
          eq(run.purpose, "file_import"),
          eq(run.status, "running"),
          isNull(run.deletedAt),
          isNull(run.retiredAt),
          eq(runOperation.kind, "prepare_purchase_import"),
          preparedImportWaitingSql({
            id: sql`${run.id}`,
            purpose: sql`${run.purpose}`,
            status: sql`${run.status}`,
          }),
          eq(runOperation.state, "completed"),
        ),
      )
      .orderBy(sql`${runOperation.completedAt} DESC, ${runOperation.id} DESC`)
      .limit(1);
    requireAssigned(prep?.operation === input.prepareOperationId);
    const { preparePurchaseImportOut } =
      await import("@cubby/schemas/purchase-import");
    const preparation = preparePurchaseImportOut.safeParse(prep?.result);
    if (!prep || !preparation.success) throw noProof();
    if (!preparedImportReady(preparation.data))
      throw new PiCohortEvidenceWait(
        "Waiting for a prepared Product identity. A new preparation with resolved lines reopens the import.",
      );
    await unchanged([prep.id]);
    return;
  }
  if (action === "machinery.decide") {
    const target = z.object({ entity: z.string(), id: z.string() }).parse(args);
    await assigned([target]);
    const resolved = await (
      await import("~/server/kernel/api")
    ).resolveForRead(db, target.id);
    if (
      !resolved ||
      resolved.entity !== target.entity ||
      resolved.shortcode !== target.id
    )
      throw notAssigned();
    await unchanged([resolved.id]);
    (
      await import("~/server/domains/run/repo/agent-capabilities")
    ).assertCohortDecision(claim.data.work, args);
    return;
  }
  throw notAssigned();
}

async function checkPhotoScope(
  db: Database,
  id: RunId,
  runCode: string,
  claimId: string,
  generation: string,
  action: string,
  args: AgentToolArguments,
  unchanged: (ids: string[]) => Promise<void>,
) {
  const page = await readRemainingPhotoRunContext(db, runCode);
  const offered = await readOfferedPhotoPage(db, id, claimId, generation);
  if (!offered) throw notAssigned();
  const photos = new Set(
    page.images
      .filter((row) => offered.images.includes(row.id))
      .map((row) => String(row.id)),
  );
  const boundary = page.boundaryGroup;
  const currentBoundary =
    boundary &&
    offered.boundary?.groupKey === boundary.groupKey &&
    offered.boundary.updatedAt === boundary.updatedAt;
  if (boundary && currentBoundary)
    for (const row of [...boundary.images, ...(boundary.skip ?? [])])
      photos.add(row.id);
  if (action === "run.propose_groups") {
    const input = proposePhotoGroupsInput.parse(args);
    requireAssigned(
      input.runId === runCode &&
        (input.removeGroupKeys ?? []).every(
          (key) =>
            key === offered.boundary?.groupKey &&
            key === boundary?.groupKey &&
            offered.boundary?.updatedAt === boundary?.updatedAt,
        ),
    );
    for (const group of input.groups) {
      if (group.groupKey === boundary?.groupKey)
        requireAssigned(!!currentBoundary);
      requireAssigned(
        [...group.images, ...(group.skip ?? [])].every((row) =>
          photos.has(row.id),
        ),
      );
    }
    const codes = [
      ...new Set(
        input.groups.flatMap((group) =>
          [...group.images, ...(group.skip ?? [])].map((photo) => photo.id),
        ),
      ),
    ];
    if (codes.length)
      await unchanged(
        await Promise.all(
          codes.map((code) => resolveOrThrow(db, "image", code)),
        ),
      );
    return;
  }
  if (action === "entity.update" && args.entity === "image") {
    requireAssigned(typeof args.id === "string" && photos.has(args.id));
    await unchanged([await resolveOrThrow(db, "image", String(args.id))]);
    const data = z.record(z.string(), z.unknown()).parse(args.data);
    requireAssigned(
      Object.keys(data).every((key) => ["description", "notes"].includes(key)),
    );
    return;
  }
  if (action === "suggestions.research" || action === "machinery.decide") {
    requireAssigned(
      args.entity === "image" &&
        typeof args.id === "string" &&
        photos.has(args.id) &&
        (!args.run || args.run === runCode),
    );
    await unchanged([await resolveOrThrow(db, "image", String(args.id))]);
    return;
  }
  throw notAssigned();
}

async function checkCohortVendorIdentity(
  db: Database,
  action: string,
  args: AgentToolArguments,
  assigned: (records: { entity: string; id: string }[]) => Promise<void>,
  unchanged: (ids: string[]) => Promise<void>,
) {
  if (action === "imports.keep_separate") {
    const { vendors } = z
      .strictObject({ vendors: z.array(z.string()).min(2) })
      .parse(args);
    await assigned(vendors.map((code) => ({ entity: "vendor", id: code })));
    await unchanged(
      await Promise.all(
        vendors.map((code) => resolveOrThrow(db, "vendor", code)),
      ),
    );
    return true;
  }
  if (action === "entity.merge" && args.entity === "vendor") {
    const q = getDb(db);
    const { mergeVendorsInput } = await import("@cubby/schemas/vendor");
    const input = mergeVendorsInput.parse(args.data);
    requireProof(
      input.mergeIds.length === 1 &&
        input.orderChoices === undefined &&
        args.survivorValues === undefined,
    );
    const codes = [input.keepId, ...input.mergeIds];
    await assigned(codes.map((code) => ({ entity: "vendor", id: code })));
    const ids = await Promise.all(
      codes.map((code) => resolveOrThrow(db, "vendor", code)),
    );
    await unchanged(ids);
    const [keepId, loserId] = ids;
    if (!keepId || !loserId || keepId === loserId) throw noProof();
    const { readVendorPairDecisions, vendorPair } =
      await import("~/server/domains/vendor/repo/vendor-name-write");
    const decision = (await readVendorPairDecisions(db)).get(
      vendorPair(keepId, loserId).join("|"),
    );
    requireProof(decision?.kind !== "distinct");
    const { previewVendorMerge, vendorIdentityMatches } =
      await import("~/server/domains/vendor/repo/vendor");
    if (decision?.kind !== "same" || decision.actorKind !== "member") {
      const [keep] = await q
        .select({ name: vendor.name, aliases: vendor.aliases })
        .from(vendor)
        .where(eq(vendor.id, keepId));
      if (!keep) throw noProof();
      const matches = await vendorIdentityMatches(db, {
        names: [keep.name, ...keep.aliases],
        website: null,
        excludeIds: [keepId],
      });
      requireProof(matches.some((row) => row.id === loserId));
    }
    requireProof(!(await previewVendorMerge(db, input)).blockers.length);
    return true;
  }
  return false;
}

async function checkProductMerge(
  db: Database,
  sourceId: EmailId | null,
  lines: {
    id: string;
    product: ProductId | null;
    productCode: string | null;
  }[],
  args: AgentToolArguments,
  unchanged: (ids: string[]) => Promise<void>,
  claimed?: z.output<typeof mailClaim>["email"],
) {
  const q = getDb(db);
  requireProof(args.entity === "product");
  const { keepId, mergeIds } = z
    .strictObject({
      keepId: z.string(),
      mergeIds: z.array(z.string()).length(1),
    })
    .parse(args.data);
  const keep = lines.find((row) => row.productCode === keepId)?.product;
  const retire = lines.find((row) => row.productCode === mergeIds[0])?.product;
  if (!keep || !retire || keep === retire) throw noProof();
  await unchanged([keep, retire]);
  const impacts = await previewMergeProducts(db, {
    keepId: keep,
    mergeIds: [retire],
  });
  requireAssigned(
    !impacts.blockers.length &&
      impacts.changes.every(
        (change) =>
          change.edgeKey === "Expense.productId" ||
          change.edgeKey === "EntityExternalId.entityId" ||
          change.edgeKey === "ImportSourceProduct.productId" ||
          (!change.edgeKey &&
            [
              "soft-delete-merged-product",
              "carry-product-fields",
              "carry-product-aliases",
              "carry-product-tags",
              "rebuild-conversion-coverage",
            ].includes(change.code)),
      ),
  );
  const otherExpenses = await q
    .select({ code: expense.shortcode, id: expense.id })
    .from(expense)
    .where(eq(expense.productId, retire));
  if (sourceId)
    requireAssigned(
      otherExpenses.every((row) => lines.some((line) => line.id === row.code)),
    );
  if (otherExpenses.length) await unchanged(otherExpenses.map((row) => row.id));
  const claims = await loadProductIdentifierClaims(db, retire);
  const keys = await q
    .select()
    .from(entityExternalId)
    .where(
      and(
        eq(entityExternalId.entityId, keep),
        isNull(entityExternalId.deletedAt),
      ),
    );
  const acceptedOrders = sourceId
    ? await readEmailAcceptedSourceOrders(db, sourceId)
    : null;
  const exact = claims.filter((claim) => claim.exactVariant);
  const covers = (sourceOrderId: string) =>
    acceptedOrders
      ? acceptedOrders.some(
          (order) =>
            !order.purchaseDeleted && order.sourceOrderId === sourceOrderId,
        )
      : exact.some((claim) => claim.sourceOrderId === sourceOrderId);
  const originals = await q
    .select({ observation: importSourceOrder.acceptedObservationId })
    .from(importSourceProduct)
    .innerJoin(
      importSourceOrder,
      eq(importSourceOrder.id, importSourceProduct.sourceOrderId),
    )
    .where(eq(importSourceProduct.productId, retire));
  requireAssigned(
    originals.every(
      (original) =>
        !!original.observation &&
        (acceptedOrders
          ? acceptedOrders.some(
              (order) => order.sourceOrderId === original.observation,
            )
          : covers(original.observation)),
    ),
  );
  const keyMatches = (claim: (typeof exact)[number]) =>
    covers(claim.sourceOrderId) &&
    keys.some(
      (key) =>
        key.source === claim.source &&
        key.kind === claim.kind &&
        key.externalId === claim.value,
    );
  const matched =
    exact.length > 0 &&
    (sourceId ? exact.some(keyMatches) : exact.every(keyMatches));
  if (!matched && !claimed)
    throw new PiCohortEvidenceWait(
      "Waiting for a shared exact Product variant identifier. A new accepted source line reopens the merge.",
    );
  if (!matched && claimed)
    throw new PiEvidenceHold(
      claimed,
      "identity_ambiguity",
      "The claimed Products lack a shared, verified variant identifier. Review the possible duplicate.",
    );
  const subject = recordSubject("product", retire);
  const [choice] = await q
    .select({ id: decision.id })
    .from(decision)
    .where(
      sql`${decision.actorKind} = ${decisionActorKind.enum.member} AND (${decision.subject} = ${subject} OR ${decision.other} = ${subject})`,
    )
    .limit(1);
  if (choice && !claimed) throw noProof();
  if (choice && claimed)
    throw new PiEvidenceHold(
      claimed,
      "identity_ambiguity",
      "The absorbed Product has a member decision. Review the possible duplicate.",
    );
  return;
}

async function checkSettlement(
  db: Database,
  source: { id: EmailId; shortcode: string },
  action: string,
  args: AgentToolArguments,
  unchanged: (ids: string[]) => Promise<void>,
  claimed: z.output<typeof mailClaim>["email"],
) {
  const q = getDb(db);
  const parsed = z.object({ transactionId: z.string() }).parse(args);
  const txId = await resolveLiveShortcode(
    db,
    parsed.transactionId,
    "financialTransaction",
  );
  if (!txId) throw noProof();
  const proven = await provenEmailSettlement(db, source.id, txId);
  if (!proven) {
    const orders = await readEmailAcceptedSourceOrders(db, source.id);
    if (orders.some((order) => !order.purchaseDeleted))
      throw new PiEvidenceHold(
        claimed,
        "member_decision",
        "The accepted order and bank evidence do not prove a unique settlement. Review the conflict.",
      );
    throw noProof();
  }
  await unchanged([txId, source.id]);
  if (action === "finance.allocate_settlement") {
    const input = financialSettlementAllocationInput.parse(args);
    const [allocation] = input.allocations;
    const [posting] = await q
      .select({ amount: financialTransaction.amount })
      .from(financialTransaction)
      .where(eq(financialTransaction.id, txId));
    requireProof(
      input.priorAllocations.length === 0 &&
        !input.acknowledgeConflicts &&
        input.allocations.length === 1 &&
        !!allocation &&
        allocation.purchaseId === proven.purchaseId &&
        allocation.confirmsMerchant === false &&
        posting?.amount === BigInt(Math.round(allocation.amount * 100)),
    );
  } else
    requireProof(
      !args.advice && (!args.emailId || args.emailId === source.shortcode),
    );
  return;
}

function checkPreparedSource(
  args: AgentToolArguments,
  claimed: z.output<typeof mailClaim>["email"],
  externalKey: string,
  vendor: { id: string; name: string } | null | undefined,
  orderKeys: readonly string[],
  checkPackages: (packets: readonly RetainedShipmentEvidence[]) => void,
  verifyLine: (line: ExtractedPurchaseLine) => void,
  permittedOrderTarget: (code: string) => boolean,
) {
  const input = preparePurchaseImportInput.parse(args);
  for (const order of input.orders) {
    requireAssigned(
      order.source.kind === "mail_message" &&
        order.source.externalKey === externalKey &&
        order.source.checksum === claimed.checksum &&
        order.evidenceChecksum === claimed.checksum,
    );
    if (order.targetPurchaseId)
      requireProof(permittedOrderTarget(order.targetPurchaseId));
    requireProof(!order.vendorId || order.vendorId === vendor?.id);
    if (order.vendor)
      requireProof(
        order.vendor.name === vendor?.name &&
          !order.vendor.distinctFrom?.length &&
          !order.vendor.website &&
          !order.vendor.sources?.length,
      );
    const candidate = order.extraction.candidate;
    if (candidate?.orderId)
      requireProof(orderKeys.includes(normalizeOrderKey(candidate.orderId)));
    for (const line of candidate?.lines ?? []) verifyLine(line);
    checkPackages(candidate?.shipments ?? []);
    requireAssigned(
      !order.distinctFromPurchases?.length &&
        !order.purchaser &&
        !order.via &&
        !order.primaryDocumentImageId &&
        !order.screenshotImageId,
    );
  }
  return;
}

async function checkCommit(
  db: Database,
  id: RunId,
  args: AgentToolArguments,
  claimed: z.output<typeof mailClaim>["email"],
  externalKey: string,
  candidateProducts: ReadonlySet<string>,
  senderVendor: string | undefined,
  verifyLine: (line: ExtractedPurchaseLine) => void,
  permittedOrderTarget: (code: string) => boolean,
) {
  const q = getDb(db);
  const input = commitPurchaseImportInput.parse(args);
  requireAssigned(!input.defaultProjectId);
  const rows = await q
    .select({
      stableOrderId: importPreparedOrder.stableOrderId,
      stableLineId: importPreparedLine.stableLineId,
      line: importPreparedLine.line,
      vendorId: vendor.id,
      vendorCode: vendor.shortcode,
      key: importPreparedOrder.sourceExternalKey,
      checksum: importPreparedOrder.sourceChecksum,
      target: purchase.shortcode,
    })
    .from(importPreparedOrder)
    .leftJoin(
      importPreparedLine,
      eq(importPreparedLine.preparedOrderId, importPreparedOrder.id),
    )
    .leftJoin(vendor, eq(vendor.id, importPreparedOrder.vendorId))
    .leftJoin(purchase, eq(purchase.id, importPreparedOrder.targetPurchaseId))
    .where(
      and(
        eq(importPreparedOrder.runId, id),
        eq(importPreparedOrder.prepareOperationId, input.prepareOperationId),
      ),
    );
  requireAssigned(
    rows.length > 0 &&
      rows.every(
        (row) =>
          row.key === externalKey &&
          row.checksum === claimed.checksum &&
          (!row.target || permittedOrderTarget(row.target)),
      ),
  );
  const lineKey = (order: string, line: string) =>
    JSON.stringify([order, line]);
  const choices = new Map(
    input.resolutions.map((r) => [
      lineKey(r.stableOrderId, r.stableLineId),
      r.resolution,
    ]),
  );
  const keyed = [];
  for (const row of rows) {
    if (!row.stableLineId) continue;
    const line = extractedPurchaseLine.parse(row.line);
    verifyLine(line);
    const key = lineKey(row.stableOrderId, row.stableLineId);
    const choice = choices.get(key);
    choices.delete(key);
    if (choice?.kind === "new") requireProof(!choice.distinctFrom?.length);
    if (line.sku || line.productUrl) {
      if (!row.vendorId || row.vendorCode !== senderVendor) throw noProof();
      if (choice?.kind === "existing")
        keyed.push({
          vendorId: row.vendorId,
          line,
          productId: choice.productId,
        });
    } else if (choice?.kind === "existing")
      requireProof(candidateProducts.has(choice.productId));
  }
  requireAssigned(choices.size === 0);
  const first = keyed[0];
  if (!first) return;
  // All keyed lines belong to the one sender-proven Vendor checked above.
  const [issuer] = await lookupProductIdentifierSources(db, [
    { vendorId: first.vendorId },
  ]);
  if (!issuer?.source) throw noProof();
  const source = issuer.source;
  const targets = keyed.map(({ line, productId }) => ({
    pairs: lineIdentifierRequests(source, line),
    productId,
  }));
  const hits = await findProductsByExternalIds(
    db,
    targets.flatMap(({ pairs }) => pairs),
  );
  for (const { pairs, productId } of targets) {
    const eligible = new Set(
      pairs.flatMap((pair) =>
        (hits.get(externalIdKey(pair)) ?? []).map((hit) => hit.shortcode),
      ),
    );
    requireProof(eligible.size === 1 && eligible.has(productId));
  }
  return;
}

/** A package may reach an existing Shipment by its tracking key even without a supplied id. */
function verifyClaimedPackages(
  packets: readonly RetainedShipmentEvidence[],
  keys: readonly { number: string }[],
) {
  const hasNumber = (number: string) =>
    keys.some((key) => key.number === trackingIdentityNumber(number));
  for (const packet of packets) {
    requireProof(
      !packet.shipmentId &&
        !packet.carrierId &&
        !!packet.trackingNumber &&
        hasNumber(packet.trackingNumber),
    );
    requireProof(
      packet.extraTrackingNumbers.every(
        (ref) => !ref.carrierId && hasNumber(ref.trackingNumber),
      ),
    );
    requireProof(
      packet.observations.every(
        (ref) =>
          !ref.carrierId &&
          (!ref.trackingNumber || hasNumber(ref.trackingNumber)),
      ),
    );
    requireProof(
      (packet.carrierClaims ?? []).every((ref) =>
        hasNumber(ref.trackingNumber),
      ),
    );
  }
}

function checkMailDisposition(
  args: AgentToolArguments,
  claimed: z.output<typeof mailClaim>["email"],
  permittedOrderTarget: (code: string) => boolean,
  checkPackages: (packets: readonly RetainedShipmentEvidence[]) => void,
) {
  const input = mailResolveInput.parse(args);
  requireAssigned(
    input.mailboxId === claimed.mailboxId &&
      input.messageId === claimed.messageId &&
      input.checksum === claimed.checksum,
  );
  if (input.disposition.kind === "linked") {
    for (const packet of input.disposition.shipments ?? [])
      checkPackages(packet.shipments);
    requireProof(
      input.disposition.purchaseIds.every(permittedOrderTarget) &&
        !input.disposition.settlement &&
        !input.disposition.via &&
        !input.disposition.purchaser,
    );
  }
  if (input.disposition.kind === "financial") {
    requireProof(!input.disposition.review);
    // The financial writer re-reads the bank notice and proves account and posting.
  }
  return;
}
