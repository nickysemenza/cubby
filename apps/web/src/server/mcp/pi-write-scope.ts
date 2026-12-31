import { purchaseRepairRunInput } from "@cubby/schemas/browser-repair";
import {
  decisionActorKind,
  recordScopeKey,
} from "@cubby/schemas/field-provenance";
import { financialSettlementAllocationInput } from "@cubby/schemas/financial-booking";
import type { RunId, EmailId, ProductId } from "@cubby/schemas/identifiers";
import { runEntityId } from "@cubby/schemas/identifiers";
import {
  type AgentToolArguments,
  INVESTIGATION_MAIL_ACQUIRE,
  PURCHASE_REPAIR_WRITE_TOOL,
  PRIVATE_REPAIR_WRITES,
  type scriptOperationScope,
} from "@cubby/schemas/import-run-agent";
import {
  completeMailClaim,
  mailReadOut,
  mailResolveInput,
} from "@cubby/schemas/mailbox-research";
import { proposePhotoGroupsInput } from "@cubby/schemas/photo-import-run";
import {
  extractedPurchaseLine,
  type ExtractedPurchaseLine,
  type ExtractedOrderCandidate,
  preparePurchaseImportInput,
  commitPurchaseImportInput,
} from "@cubby/schemas/purchase-import";
import { mailResearchRunInput } from "@cubby/schemas/run-fields";
import {
  recordShipmentEvidenceInput,
  type RetainedShipmentEvidence,
} from "@cubby/schemas/shipment-evidence";
import { shipmentTrackingIdentityNumber } from "@cubby/schemas/shipment-fields";
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { escapeRegExp } from "es-toolkit";
import { z } from "zod";

import {
  orderCitationError,
  recommendationLineError,
} from "~/lib/evidence-text";
import type { Database } from "~/server/db/database";
import { getDb } from "~/server/db/helpers/core";
import { PiEvidenceHold } from "~/server/db/pi-write-context";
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
  vendor,
  entityExternalId,
} from "~/server/db/schema";
import {
  loadPiWriteScopeAuthHooks,
  loadPiWriteScopeCommitHooks,
  loadPiWriteScopeMailHooks,
  loadPiWriteScopePhotoHooks,
  loadPiWriteScopeProductMergeHooks,
  loadPiWriteScopeSettlementHooks,
} from "~/server/entity-kernel/plugins";
import type { OrderShipmentMatch } from "~/server/entity-kernel/ports";
import { createAppError } from "~/server/errors/app-error";
import { parseInput } from "~/server/errors/parse-input";
import {
  resolveOrThrow,
  resolveLiveShortcode,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import type { RunDelegation } from "~/server/http/authenticate";

// Each refusal names what to change, so the agent can correct the call
// instead of repeating it; the reason code stays the telemetry group.
const notAssigned = (detail?: string) =>
  createAppError(
    "RUN_CONTROL_REFUSED",
    detail
      ? `This write is not assigned to the Pi's current claim: ${detail}`
      : "This write is not assigned to the Pi's current claim.",
  );
const noProof = (detail?: string) =>
  createAppError(
    "MACHINERY_DECISION_NOT_OFFERED",
    detail
      ? `Current retained evidence does not prove this target: ${detail}`
      : "Current retained evidence does not prove this target.",
  );
const requireAssigned = (ok: boolean, detail?: string) => {
  if (!ok) throw notAssigned(detail);
};
const requireProof = (ok: boolean, detail?: string) => {
  if (!ok) throw noProof(detail);
};

const repairWrites = new Set<string>(
  PRIVATE_REPAIR_WRITES.map((name) => `${PURCHASE_REPAIR_WRITE_TOOL}.${name}`),
);

/** Whether `phrase` appears in `text` as a whole, case-insensitive phrase. */
function printsPhrase(text: string, phrase: string) {
  const pattern = new RegExp(
    `(?:^|[^\\p{L}\\p{N}])${escapeRegExp(phrase.trim()).replaceAll(/\s+/gu, "\\s+")}(?:$|[^\\p{L}\\p{N}])`,
    "iu",
  );
  return pattern.test(text);
}

/**
 * Explicit structured proof fields on a line must be printed in the claimed
 * Email exactly as supplied (case-insensitive, whole phrase) so a delegated
 * agent cannot steer live catalog proof with unprinted attributes.
 */
export function verifyPrintedLineIdentity(
  line: Pick<
    ExtractedPurchaseLine,
    "title" | "brand" | "model" | "color" | "size" | "fit"
  >,
  printedText: string | null,
) {
  for (const [field, value] of [
    ["brand", line.brand],
    ["model", line.model],
    ["color", line.color],
    ["size", line.size],
    ["fit", line.fit],
  ] as const) {
    const wanted = value?.trim();
    if (!wanted) continue;
    requireProof(
      printedText !== null && printsPhrase(printedText, wanted),
      `line "${line.title}" ${field} "${wanted}" is not printed in the claimed Email; copy it exactly as printed or omit it.`,
    );
  }
}

/**
 * A keyed line may commit to an existing Product its own external identifier
 * uniquely names, or, when no Product owns any of its identifiers, the one
 * Product live zero-LLM proof (GTIN, exact variant id, or brand + model +
 * color + size) finds across the whole catalog.
 */
export function verifyKeyedLineProduct(input: {
  productId: string;
  identifierOwners: ReadonlySet<string>;
  provenWinner: string | null;
  identifierSource: string | null;
}) {
  const { productId, identifierOwners, provenWinner } = input;
  if (identifierOwners.size === 1 && identifierOwners.has(productId)) return;
  if (identifierOwners.size > 0)
    throw noProof(
      `keyed line Product ${productId} is not uniquely proven by its external identifier; ${[...identifierOwners].sort().join(", ")} already own it.`,
    );
  if (provenWinner === productId) return;
  throw noProof(
    provenWinner
      ? `keyed line Product ${productId} is not proven; its identifiers and brand, model, color and size prove ${provenWinner} instead.`
      : input.identifierSource
        ? `keyed line Product ${productId} is not proven by its external identifier or by a unique brand, model, color and size match.`
        : `keyed line Product ${productId} is not proven by a unique brand, model, color and size match, and the sender-proven Vendor has no configured product identifier source for keyed line matching.`,
  );
}

const claimRead = mailReadOut
  .pick({ checksum: true, content: true, subject: true })
  .partial({ subject: true });
const mailClaim = z.object({
  orderImportHold: z.string().optional(),
  read: claimRead.nullish(),
  kind: z.literal("email"),
  email: z.object({
    mailboxId: z.string(),
    messageId: z.string(),
    checksum: z.string(),
  }),
});
/** Pi read the whole Email here, so a number it cites is not cut short. */
const citableClaim = completeMailClaim.and(
  z.object({
    read: z.object({ originalAttachment: z.undefined().optional() }),
    known: z.object({ pendingQuestion: z.undefined().optional() }),
  }),
);
const photoClaim = z.object({ kind: z.literal("photo_inventory") });

/** Held at the household gate before looking up any caller-supplied target. */
export async function assertPiWriteScope(
  db: Database,
  delegation: RunDelegation,
  action: string,
  args: AgentToolArguments,
  script?: ReturnType<typeof scriptOperationScope>,
) {
  if (script) throw notAssigned();
  const q = getDb(db);
  const id = runEntityId.parse(delegation.runId);
  const [owner] = await q
    .select({
      userId: run.actorUserId,
      shortcode: run.shortcode,
      party: run.ledgerPartyId,
      generation: run.dispatchEventId,
      purpose: run.purpose,
      input: run.input,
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
    (owner.purpose !== "mail_import" &&
      owner.purpose !== "photo_inventory" &&
      owner.purpose !== "purchase_repair") ||
    !delegation.generation ||
    owner.generation !== delegation.generation
  )
    throw notAssigned(
      "the delegated Run is no longer running or was dispatched again.",
    );
  const { findActivePurchaseAgentGrant } = await loadPiWriteScopeAuthHooks();
  if (
    !owner.userId ||
    !(await findActivePurchaseAgentGrant(db, owner.userId, delegation.grantId))
  )
    throw notAssigned("the member's purchase-agent grant is no longer active.");
  // A private repair holds a few writes. Each rechecks the capability, the
  // member, the mode, the target and the stop switch in its transaction.
  if (owner.purpose === "purchase_repair") {
    requireAssigned(
      delegation.scope === "purchase_repair" && repairWrites.has(action),
      "a private repair may only make the changes of its own workflow.",
    );
    if (
      action === `${PURCHASE_REPAIR_WRITE_TOOL}.${INVESTIGATION_MAIL_ACQUIRE}`
    ) {
      const input = purchaseRepairRunInput.safeParse(owner.input).data;
      requireAssigned(
        Boolean(
          input &&
          input.mode === "repair" &&
          "investigation" in input &&
          input.investigation,
        ),
      );
    }
    return;
  }
  if (action === "run.command" && args.command === "cancel") {
    requireAssigned(args.runId === owner.shortcode);
    return;
  }
  if (mailResearchRunInput.safeParse(owner.input).data?.receiptRepair)
    requireAssigned(
      action === "purchase_import.prepare" ||
        action === "purchase_import.commit" ||
        (action === "purchase_import.mail_resolve" &&
          mailResolveInput.parse(args).disposition.kind === "unresolved"),
      "this Mail Run can book its selected receipt or leave it unresolved.",
    );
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
        eq(runOperation.kind, "claim_next_work"),
        eq(runOperation.state, "completed"),
      ),
    )
    .orderBy(sql`${runOperation.completedAt} DESC, ${runOperation.id} DESC`)
    .limit(1);
  async function unchanged(records: string[]) {
    if (!latest?.completedAt || !records.length)
      throw notAssigned("claim the next work item before writing.");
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
    requireAssigned(
      !outside,
      "another actor changed a claimed record since the claim; claim the next work item again.",
    );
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
  },
  result: unknown,
  action: string,
  args: AgentToolArguments,
  unchanged: (records: string[]) => Promise<void>,
) {
  const q = getDb(db);
  const claim = mailClaim.safeParse(result).data;
  const claimed = claim?.email;
  if (!owner.party || !claimed)
    throw notAssigned(
      "this Run holds no claimed Email; claim the next work item.",
    );
  const {
    RETAINED_MAIL_PROVIDERS,
    normalizeOrderKey,
    readEmailPurchaseAssociations,
    resolveOrderShipmentTargets,
    corroboratesOrderId,
    mailLinkTargets,
    loadReceiptRepairHandoff,
    matchesReceiptRepairRef,
  } = await loadPiWriteScopeMailHooks();
  const repair = await loadReceiptRepairHandoff(db, id);
  if (repair)
    requireAssigned(
      matchesReceiptRepairRef(repair, claimed) &&
        claimed.checksum === repair.candidate.checksum,
      "this Mail Run holds only the receipt its investigation selected.",
    );
  const [source] = await q
    .select({
      id: email.id,
      shortcode: email.shortcode,
      provider: email.provider,
      keysChecksum: email.mailKeysChecksum,
      orderKeys: email.orderKeys,
      tracking: email.trackingKeys,
    })
    .from(email)
    .where(
      and(
        eq(email.runId, id),
        eq(email.ledgerPartyId, repair?.original.ledgerPartyId ?? owner.party),
        repair ? eq(email.id, repair.original.emailId) : undefined,
        inArray(email.provider, [...RETAINED_MAIL_PROVIDERS]),
        eq(email.mailboxId, claimed.mailboxId),
        eq(email.messageId, claimed.messageId),
        eq(email.checksum, claimed.checksum),
        eq(email.status, "researching"),
        isNull(email.deletedAt),
      ),
    )
    .for("update");
  if (!source)
    throw notAssigned(
      "the claimed Email is no longer in research at its claimed checksum (already resolved, changed or released); claim the next work item.",
    );
  const sourceShortcode = source.shortcode;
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
            .object({
              id: z.string(),
              name: z.string(),
              ownSite: z.boolean().optional(),
            })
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
          printedOrderId: z.string().optional(),
          shipments: z
            .array(
              z.object({
                id: z.string(),
                trackingNumber: z.string().nullable().optional(),
                purchaseId: z.string().nullable().optional(),
              }),
            )
            .optional(),
        })
        .nullable()
        .optional(),
    })
    .parse(result).known;
  const candidateProducts = new Set(
    known?.products?.candidates.map((row) => row.productId),
  );
  const targets = mailLinkTargets(purchaseCodes, {
    ...known,
    // It proves a link, never an import.
    ...(action !== "purchase_import.mail_resolve" && {
      printedOrderId: undefined,
    }),
  });
  const permittedOrderTarget = (code: string) => targets.has(code);
  const printed =
    claim?.read?.checksum === claimed.checksum ? claim.read.content : null;
  const verifyLine = (line: ExtractedPurchaseLine) => {
    verifyPrintedLineIdentity(line, printed ? (printed.bodyText ?? "") : null);
    if (!line.sku && !line.productUrl) return;
    requireProof(
      !!known?.senderVendor && !!printed,
      "Omit sku and productUrl without a sender-proven Vendor and the claimed Email body.",
    );
    if (line.sku) {
      const sku = new RegExp(
        `(?:^|[^\\p{L}\\p{N}_-])${escapeRegExp(line.sku)}(?:$|[^\\p{L}\\p{N}_-])`,
        "u",
      );
      const body = printed?.bodyText ?? "";
      requireProof(
        sku.test(body) && body.includes(line.title),
        "Omit sku unless both the SKU and exact line title appear in the claimed Email body.",
      );
    }
    if (line.productUrl)
      requireProof(
        printed?.links.some((link) => link.href === line.productUrl) === true,
        "Copy productUrl exactly from the claimed read.content.links[].href or omit it. A reconstructed or redirected URL is not evidence.",
      );
  };
  const externalKey = `${source.provider}:${claimed.mailboxId}:${claimed.messageId}`;
  // The claim names an order as its Purchase does, the Email as the store does.
  const orderKeys = known?.orderIds?.length
    ? [
        ...known.orderIds.map(normalizeOrderKey),
        ...(source.keysChecksum === claimed.checksum
          ? (source.orderKeys ?? [])
          : []),
      ]
    : [];
  const checkPackages = async (
    packets: readonly RetainedShipmentEvidence[],
    purchaseCode?: string | null,
  ) => {
    const trackingless = packets.some((packet) => !packet.trackingNumber);
    const [target] =
      trackingless && purchaseCode && permittedOrderTarget(purchaseCode)
        ? await q
            .select({ id: purchase.id })
            .from(purchase)
            .where(
              and(
                eq(purchase.shortcode, purchaseCode),
                isNull(purchase.deletedAt),
              ),
            )
            .limit(1)
        : [];
    // Delivery evidence never waits on itemization: a trackingless notice
    // reaches its Shipment through the Purchase, a ShopOrder or a sibling Email
    // printing the same order number, with or without a proved Purchase.
    const [sender] =
      trackingless && known?.senderVendor
        ? await q
            .select({ id: vendor.id })
            .from(vendor)
            .where(
              and(
                eq(vendor.shortcode, known.senderVendor.id),
                isNull(vendor.deletedAt),
              ),
            )
            .limit(1)
        : [];
    verifyClaimedPackages(
      packets,
      source.keysChecksum === claimed.checksum ? (source.tracking ?? []) : [],
      {
        printed,
        purchaseCode: target ? purchaseCode : null,
        orderMatch:
          trackingless && (target || orderKeys.length)
            ? await resolveOrderShipmentTargets(db, {
                ledgerPartyId: owner.party,
                purchaseIds: target ? [target.id] : [],
                orderKeys,
                vendorId: sender?.id ?? null,
                excludeEmailId: source.id,
                text: printed?.bodyText ?? null,
              })
            : null,
      },
    );
  };
  const linkedPurchases = () =>
    purchaseCodes.size ? [...purchaseCodes].join(", ") : "none";
  if (
    claim.orderImportHold &&
    ["purchase_import.prepare", "purchase_import.commit"].includes(action)
  )
    throw noProof(claim.orderImportHold);
  if (action === "purchase_import.prepare") {
    const completeClaimText =
      completeMailClaim.safeParse(result).success && printed
        ? [claim.read?.subject, printed.preheader, printed.bodyText]
            .filter(Boolean)
            .join("\n")
        : null;
    return checkPreparedSource(
      args,
      claimed,
      externalKey,
      known?.senderVendor,
      (orderId, candidate) =>
        orderKeys.includes(normalizeOrderKey(orderId)) ||
        (!!known?.senderVendor &&
          known.orderIds?.length === 0 &&
          citableClaim.safeParse(result).success &&
          !!candidate &&
          !!printed &&
          source.keysChecksum === claimed.checksum &&
          source.orderKeys?.length === 0 &&
          !!source.tracking &&
          corroboratesOrderId(candidate, printed, source.tracking) &&
          !orderCitationError(
            candidate,
            [claim.read?.subject, printed.preheader, printed.bodyText]
              .filter(Boolean)
              .join("\n"),
          )),
      checkPackages,
      verifyLine,
      permittedOrderTarget,
      completeClaimText,
    );
  }
  if (action === "purchase_import.commit")
    return checkCommit(
      db,
      id,
      args,
      claimed,
      externalKey,
      candidateProducts,
      known?.senderVendor?.id,
      printed ? (printed.bodyText ?? "") : null,
      verifyLine,
      permittedOrderTarget,
      !!known?.orderIds?.length,
      receiptRepairTargetMode(repair),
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
      `source must be the claimed Email: kind "email", emailId ${source.shortcode} and checksum ${claimed.checksum}.`,
    );
    if (input.purchaseId)
      requireProof(
        purchaseCodes.has(input.purchaseId),
        `purchaseId ${input.purchaseId} is not linked to the claimed Email (linked: ${linkedPurchases()}). Pass null; a package without a proved Purchase stays retained unmatched.`,
      );
    await checkPackages(input.shipments, input.purchaseId);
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
  if (action === "field_authority.research") {
    requireAssigned(!args.run || args.run === owner.shortcode);
    return checkMailRecord(args);
  }
  if (action === "entity.update") {
    parseInput(z.strictObject({ notes: z.string() }), args.data);
    return checkMailRecord(args);
  }
  async function checkMailRecord(target: AgentToolArguments) {
    const { entity, id: code } = parseInput(
      z.object({
        entity: z.enum(["email", "purchase", "expense", "product"]),
        id: z.string(),
      }),
      target,
    );
    const assigned =
      entity === "email"
        ? code === sourceShortcode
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
    throw noProof(`${action} requires member review.`);
  throw notAssigned(`a Mail import Run cannot call ${action}.`);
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
  const { readOfferedPhotoPage, readRemainingPhotoRunContext } =
    await loadPiWriteScopePhotoHooks();
  const page = await readRemainingPhotoRunContext(db, runCode);
  const offered = await readOfferedPhotoPage(db, id, claimId, generation);
  if (!offered) throw notAssigned();
  const photos = new Set<string>(
    page.images
      .filter((row) => offered.images.includes(row.id))
      .map((row) => row.id),
  );
  const boundary = page.boundaryGroup;
  const currentBoundary =
    boundary &&
    offered.boundary?.groupKey === boundary.groupKey &&
    offered.boundary.updatedAt === boundary.updatedAt
      ? boundary
      : null;
  if (currentBoundary)
    for (const row of [
      ...currentBoundary.images,
      ...(currentBoundary.skip ?? []),
    ])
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
    const data = parseInput(z.record(z.string(), z.unknown()), args.data);
    requireAssigned(
      Object.keys(data).every((key) => ["description", "notes"].includes(key)),
    );
    return;
  }
  if (action === "field_authority.research") {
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

async function checkProductMerge(
  db: Database,
  sourceId: EmailId,
  lines: {
    id: string;
    product: ProductId | null;
    productCode: string | null;
  }[],
  args: AgentToolArguments,
  unchanged: (ids: string[]) => Promise<void>,
  claimed: z.output<typeof mailClaim>["email"],
) {
  const q = getDb(db);
  requireProof(args.entity === "product");
  const { keepId, mergeIds } = parseInput(
    z.strictObject({
      keepId: z.string(),
      mergeIds: z.array(z.string()).length(1),
    }),
    args.data,
  );
  const keep = lines.find((row) => row.productCode === keepId)?.product;
  const retire = lines.find((row) => row.productCode === mergeIds[0])?.product;
  if (!keep || !retire || keep === retire) throw noProof();
  await unchanged([keep, retire]);
  const {
    loadProductIdentifierClaims,
    previewMergeProducts,
    readEmailAcceptedSourceOrders,
  } = await loadPiWriteScopeProductMergeHooks();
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
  const acceptedOrders = await readEmailAcceptedSourceOrders(db, sourceId);
  const exact = claims.filter((claim) => claim.exactVariant);
  const covers = (sourceOrderId: string) =>
    acceptedOrders.some(
      (order) =>
        !order.purchaseDeleted && order.sourceOrderId === sourceOrderId,
    );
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
        acceptedOrders.some(
          (order) => order.sourceOrderId === original.observation,
        ),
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
  if (!exact.some(keyMatches))
    throw new PiEvidenceHold(
      claimed,
      "identity_ambiguity",
      "The claimed Products lack a shared, verified variant identifier. Review the possible duplicate.",
    );
  const subject = recordScopeKey("product", retire);
  const [choice] = await q
    .select({ id: decision.id })
    .from(decision)
    .where(
      sql`${decision.actorKind} = ${decisionActorKind.enum.member} AND (${decision.subject} = ${subject} OR ${decision.other} = ${subject})`,
    )
    .limit(1);
  if (choice)
    throw new PiEvidenceHold(
      claimed,
      "identity_ambiguity",
      "The absorbed Product has a member decision. Review the possible duplicate.",
    );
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
  const parsed = parseInput(z.object({ transactionId: z.string() }), args);
  const txId = await resolveLiveShortcode(
    db,
    parsed.transactionId,
    "financialTransaction",
  );
  if (!txId) throw noProof();
  const { provenEmailSettlement, readEmailAcceptedSourceOrders } =
    await loadPiWriteScopeSettlementHooks();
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
  const target = await resolveOrThrow(db, "purchase", proven.purchaseId);
  await unchanged([txId, source.id, target]);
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
  // The matcher chooses independently. Its actual allocation must still
  // belong to this claimed order when the money transaction commits.
  return async (
    records: string[],
    _children?: string[],
    writeDb?: Database,
  ) => {
    if (
      !writeDb ||
      records.length !== 2 ||
      records[0] !== txId ||
      records[1] !== target
    )
      throw noProof();
    const current = await provenEmailSettlement(
      writeDb,
      source.id,
      txId,
      "publication",
    );
    requireProof(
      current?.sourceOrderId === proven.sourceOrderId &&
        current.purchaseId === proven.purchaseId,
    );
  };
}

async function checkPreparedSource(
  args: AgentToolArguments,
  claimed: z.output<typeof mailClaim>["email"],
  externalKey: string,
  vendor: { id: string; name: string; ownSite?: boolean } | null | undefined,
  provesOrderId: (
    id: string,
    candidate: ExtractedOrderCandidate | null,
  ) => boolean,
  checkPackages: (
    packets: readonly RetainedShipmentEvidence[],
    purchaseCode?: string | null,
  ) => Promise<void>,
  verifyLine: (line: ExtractedPurchaseLine) => void,
  permittedOrderTarget: (code: string) => boolean,
  completeClaimText: string | null = null,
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
      requireProof(
        permittedOrderTarget(order.targetPurchaseId),
        `targetPurchaseId ${order.targetPurchaseId} is not proven by the claimed Email's known purchases or shipments.`,
      );
    requireProof(
      (!order.vendorId || order.vendorId === vendor?.id) &&
        (!order.vendor ||
          (order.vendor.name === vendor?.name &&
            !order.vendor.distinctFrom?.length &&
            !order.vendor.website &&
            !order.vendor.sources?.length)),
      !vendor
        ? "the sender proves no Vendor, so this import cannot name one."
        : vendor.ownSite
          ? `the order belongs to ${vendor.name}, whose own site sent the Email, whichever shop it prints. Set vendorId ${vendor.id}, omit vendor and keep the extraction.`
          : `the sender proves only ${vendor.name} (${vendor.id}). If the Email prints another seller, do not import it; resolve it with mail_resolve.`,
    );
    const candidate = order.extraction.candidate;
    if (candidate?.orderId)
      requireProof(
        provesOrderId(
          candidate.orderId,
          input.orders.length === 1 &&
            !order.targetPurchaseId &&
            order.vendorId === vendor?.id &&
            !candidate.orderAliases?.length &&
            (order.extraction.status === "ready" ||
              (order.extraction.status === "needs_review" &&
                (order.extraction.reason === "unpriced_itemization" ||
                  order.extraction.reason === "open_total")))
            ? candidate
            : null,
        ),
        `orderId ${candidate.orderId} is not proven by this Email. Use an ID from known.orderIds. When that list is empty, import one order without a target or aliases and quote the body lines that print the exact ID and, with no other amount, the USD total. Otherwise retain the original for review with mail_resolve. Do not drop the ID or repeat this extraction.`,
      );
    for (const line of candidate?.lines ?? []) verifyLine(line);
    if (candidate && completeClaimText) {
      const adError = recommendationLineError(candidate, completeClaimText);
      requireProof(!adError, adError ?? undefined);
    }
    await checkPackages(
      candidate?.shipments ?? [],
      order.targetPurchaseId ?? null,
    );
    requireAssigned(
      !order.distinctFromPurchases?.length,
      "A delegated import cannot mark candidates distinct. If identity is ambiguous, use mail_resolve with disposition.category member_decision and disposition.question purchase_link.",
    );
    requireAssigned(
      !order.purchaser &&
        !order.via &&
        !order.primaryDocumentImageId &&
        !order.screenshotImageId,
    );
  }
  return;
}

const preparedLineCandidatesSchema = z.array(
  z.object({ productId: z.string() }),
);

/**
 * Verifies an existing-Product resolution on a non-keyed commit line: the
 * chosen Product must appear in either the claim's known candidates or the
 * server-returned candidates saved on that prepared line.
 */
export function verifyCommitExistingProductCandidate(input: {
  productId: string;
  stableLineId: string;
  claimCandidates: ReadonlySet<string>;
  preparedCandidates: unknown;
}) {
  const prepared = new Set(
    (
      preparedLineCandidatesSchema.safeParse(input.preparedCandidates).data ??
      []
    ).map((candidate) => candidate.productId),
  );
  requireProof(
    input.claimCandidates.has(input.productId) || prepared.has(input.productId),
    `product ${input.productId} for line ${input.stableLineId} is not among the claimed Email's or prepared line's candidate Products; choose a returned candidate or create a new Product.`,
  );
}

function receiptRepairTargetMode(
  repair: {
    scope: { householdReceipt?: object };
    orderKey: string | null;
  } | null,
) {
  if (repair?.scope.householdReceipt) return "household";
  return repair && !repair.orderKey ? "numberless" : null;
}

async function checkCommit(
  db: Database,
  id: RunId,
  args: AgentToolArguments,
  claimed: z.output<typeof mailClaim>["email"],
  externalKey: string,
  candidateProducts: ReadonlySet<string>,
  senderVendor: string | undefined,
  printedBody: string | null,
  verifyLine: (line: ExtractedPurchaseLine) => void,
  permittedOrderTarget: (code: string) => boolean,
  indexed: boolean,
  verifiedReceiptRepair: "household" | "numberless" | null,
) {
  const q = getDb(db);
  const input = commitPurchaseImportInput.parse(args);
  requireAssigned(!input.defaultProjectId);
  const rows = await q
    .select({
      stableOrderId: importPreparedOrder.stableOrderId,
      stableLineId: importPreparedLine.stableLineId,
      line: importPreparedLine.line,
      candidates: importPreparedLine.candidates,
      vendorId: vendor.id,
      vendorCode: vendor.shortcode,
      key: importPreparedOrder.sourceExternalKey,
      checksum: importPreparedOrder.sourceChecksum,
      target: purchase.shortcode,
      numberless: sql<boolean>`${importPreparedOrder.extraction}#>'{candidate,orderId}' = 'null'::jsonb`,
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
        (row) => row.key === externalKey && row.checksum === claimed.checksum,
      ),
  );
  // A sealed receipt repair proves its own target during preparation and
  // reviews the evidence again under the commit money lock.
  const held = rows.find(
    ({ target, numberless }) =>
      target &&
      !permittedOrderTarget(target) &&
      !(
        verifiedReceiptRepair === "household" ||
        (verifiedReceiptRepair === "numberless" && numberless)
      ),
  );
  requireProof(
    !held,
    `${held?.target} already has this order number. ${
      indexed
        ? "Claim the next work item again to read it."
        : "The number you cite does not prove this Email is of the same order, so do not prepare or commit it again. Link that Purchase with mail_resolve if known.linkablePurchaseIds lists it. Otherwise leave the Email unresolved as identity_ambiguity and name that Purchase in the reason."
    }`,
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
    if (choice?.kind === "new")
      requireProof(
        !choice.distinctFrom?.length,
        `line ${row.stableLineId} cannot assert distinctFrom on a new Product during delegated commit.`,
      );
    if (line.sku || line.productUrl) {
      if (!row.vendorId || row.vendorCode !== senderVendor)
        throw noProof(
          `line ${row.stableLineId} carries a SKU/URL but its Vendor does not match the claimed Email's sender-proven Vendor.`,
        );
      if (choice?.kind === "existing")
        keyed.push({
          vendorId: row.vendorId,
          line,
          productId: choice.productId,
        });
    } else if (choice?.kind === "existing")
      verifyCommitExistingProductCandidate({
        productId: choice.productId,
        stableLineId: row.stableLineId,
        claimCandidates: candidateProducts,
        preparedCandidates: row.candidates,
      });
  }
  requireAssigned(choices.size === 0);
  const first = keyed[0];
  if (!first) return;
  const {
    externalIdKey,
    findProductsByExternalIds,
    findUnstatedVariants,
    lineIdentifierRequests,
    loadSellerVendor,
    lookupProductIdentifierSources,
    proveOrderLine,
  } = await loadPiWriteScopeCommitHooks();
  // All keyed lines belong to the one sender-proven Vendor checked above.
  const [issuer] = await lookupProductIdentifierSources(db, [
    { vendorId: first.vendorId },
  ]);
  const source = issuer?.source || null;
  const targets = keyed.map(({ line, productId }) => ({
    line,
    pairs: source ? lineIdentifierRequests(source, line) : [],
    productId,
  }));
  const hits = await findProductsByExternalIds(
    db,
    targets.flatMap(({ pairs }) => pairs),
  );
  const seller = await loadSellerVendor(db, first.vendorId, source);
  for (const { line, pairs, productId } of targets) {
    const owned = pairs.flatMap((pair) => hits.get(externalIdKey(pair)) ?? []);
    const owners = new Set(owned.map((hit) => hit.shortcode));
    const unstated = await findUnstatedVariants(
      db,
      { name: line.title },
      owned.map((hit) => hit.id),
    );
    requireProof(
      unstated.size === 0,
      `line "${line.title}" does not say which variant it is, and its external identifier may be shared by others. Leave the item unresolved.`,
    );
    // Live proof, never the prepare-time candidate snapshot, and only when
    // no Product already owns one of the line's identifiers. Require the line
    // title to be printed in the Email too (a URL-only keyed line skips the
    // SKU title check above, so without this a forged title could steer proof).
    let provenWinner: string | null = null;
    if (owners.size === 0) {
      requireProof(
        printedBody !== null &&
          (printedBody.includes(line.title) ||
            printsPhrase(printedBody, line.title)),
        `line "${line.title}" title is not printed in the claimed Email; copy the printed title to prove an existing Product.`,
      );
      const { lookup } = await proveOrderLine(db, line, seller);
      provenWinner =
        lookup.status === "unique" ? (lookup.winner?.shortcode ?? null) : null;
    }
    verifyKeyedLineProduct({
      productId,
      identifierOwners: owners,
      provenWinner,
      identifierSource: source,
    });
  }
  return;
}

/** A tracking number printed in the retained text or a link, ignoring spacing and hyphens. */
function printedTrackingNumber(
  number: string,
  printed: Pick<RetainedMailRead, "bodyText" | "links"> | null | undefined,
) {
  const wanted = shipmentTrackingIdentityNumber(number);
  if (!printed || wanted.length < 8 || !/\d/u.test(wanted)) return false;
  const pattern = new RegExp(
    `(?<![A-Z0-9])${Array.from(wanted, escapeRegExp).join("[\\s-]*")}(?![A-Z0-9])`,
    "iu",
  );
  const decode = (href: string) => {
    try {
      return decodeURIComponent(href);
    } catch {
      // SILENT: a malformed escape is read as printed.
      return href;
    }
  };
  return (
    pattern.test(printed.bodyText ?? "") ||
    printed.links.some((link) => pattern.test(decode(link.href)))
  );
}

type RetainedMailRead = NonNullable<z.output<typeof claimRead>["content"]>;

/**
 * A package reaches an existing Shipment by a tracking number the claimed
 * Email prints, or, when an order-level notice omits it, by the one open
 * Shipment the server proves on the claimed Purchase.
 */
export function verifyClaimedPackages(
  packets: readonly RetainedShipmentEvidence[],
  keys: readonly { number: string }[],
  proof: {
    printed?: Pick<RetainedMailRead, "bodyText" | "links"> | null;
    purchaseCode?: string | null;
    orderMatch?: OrderShipmentMatch | null;
  } = {},
) {
  const hasNumber = (number: string) =>
    keys.some((key) => key.number === shipmentTrackingIdentityNumber(number)) ||
    printedTrackingNumber(number, proof.printed);
  const retained = keys.length
    ? `the claimed Email's retained tracking numbers are ${keys
        .slice(0, 10)
        .map((key) => key.number)
        .join(", ")}`
    : "the claimed Email has no retained tracking number at this checksum, so resolve it without package observations";
  const requireRetained = (number: string) =>
    requireProof(
      hasNumber(number),
      `tracking number ${number} is not printed in the claimed Email; ${retained}.`,
    );
  const match = proof.orderMatch;
  for (const packet of packets) {
    const carrierRefs = [
      packet.carrierId,
      ...packet.extraTrackingNumbers.map((ref) => ref.carrierId),
      ...packet.observations.map((ref) => ref.carrierId),
    ];
    requireProof(
      carrierRefs.every((carrierId) => !carrierId),
      "set every carrierId to null and name the carrier with carrierName or carrierClaims as the Email prints it.",
    );
    if (packet.trackingNumber) {
      requireProof(
        !packet.shipmentId,
        "omit shipmentId; Cubby matches an existing Shipment by its tracking number.",
      );
      requireRetained(packet.trackingNumber);
    } else if (match?.kind === "unique") {
      requireProof(
        packet.shipmentId === match.shipment.shortcode,
        `this order-level notice prints no tracking number; pass shipmentId ${match.shipment.shortcode}, the one open Shipment on ${proof.purchaseCode ?? "the Email's order"}${match.basis === "items" ? " whose items the Email names" : ""}.`,
      );
    } else if (match?.kind === "ambiguous") {
      requireProof(
        false,
        match.reason === "partial_order"
          ? `${proof.purchaseCode ?? "The Email's order"} has one open Shipment (${match.candidates.join(", ")}) but still has unshipped items, and the Email names no tracking number or item that proves this box; resolve without package observations so a member chooses.`
          : `${proof.purchaseCode ?? "The Email's order"} has several open Shipments (${match.candidates.join(", ")}) and the Email names no tracking number or item that picks one; resolve without package observations so a member chooses.`,
      );
    } else {
      requireProof(
        !packet.shipmentId,
        "omit shipmentId; Cubby matches an existing Shipment by its tracking number.",
      );
      requireProof(
        false,
        `each package needs the trackingNumber the claimed Email prints${match?.kind === "none" ? ` (${proof.purchaseCode ?? "the Email's order"} has no open Shipment to update)` : "; for an order-level notice name the claimed purchaseId, or rely on the Email's order number, so Cubby can prove its one open Shipment"}; ${retained}.`,
      );
    }
    for (const ref of packet.extraTrackingNumbers)
      requireRetained(ref.trackingNumber);
    for (const ref of packet.observations)
      if (ref.trackingNumber) requireRetained(ref.trackingNumber);
    for (const ref of packet.carrierClaims ?? [])
      requireRetained(ref.trackingNumber);
  }
}

async function checkMailDisposition(
  args: AgentToolArguments,
  claimed: z.output<typeof mailClaim>["email"],
  permittedOrderTarget: (code: string) => boolean,
  checkPackages: (
    packets: readonly RetainedShipmentEvidence[],
    purchaseCode?: string | null,
  ) => Promise<void>,
) {
  const input = mailResolveInput.parse(args);
  requireAssigned(
    input.mailboxId === claimed.mailboxId &&
      input.messageId === claimed.messageId &&
      input.checksum === claimed.checksum,
    `name the claimed Email: mailboxId ${claimed.mailboxId}, messageId ${claimed.messageId} and checksum ${claimed.checksum}.`,
  );
  if (input.disposition.kind === "linked") {
    const { disposition } = input;
    for (const packet of disposition.shipments ?? [])
      await checkPackages(packet.shipments, packet.purchaseId);
    const unproved = disposition.purchaseIds.filter(
      (code) => !permittedOrderTarget(code),
    );
    requireProof(
      unproved.length === 0,
      `${unproved.join(", ")} is not an eligible Purchase for this Email. A sibling alone cannot prove a link. If no target can be proved, resolve as unresolved and name the gap.`,
    );
    requireProof(
      !disposition.settlement && !disposition.via && !disposition.purchaser,
      "a Mail import Run omits settlement, via and purchaser; settle refunds through the settlement writer.",
    );
  }
  if (input.disposition.kind === "financial") {
    requireProof(
      !input.disposition.review,
      "a Mail import Run omits review; only a member records an account review.",
    );
    // The financial writer re-reads the bank notice and proves account and posting.
  }
  return;
}
