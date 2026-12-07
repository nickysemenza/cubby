import { enterWriteTransaction } from "~/server/kernel/gate";
import { buildEntity } from "tooling/factories/build";
import { createBankTransactions } from "~/server/domains/financial-transaction/repo/bank-mutations";
import { createPurchaseEventRecords } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { moneyToMinor, minorToMoney } from "@cubby/shared";
import { randomUUID, createHash } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { generateShortcode, type ShortcodeType } from "@cubby/shared";
import {
  parseEntityId,
  type PurchaseId,
  type UserId,
} from "@cubby/schemas/identifiers";
import type { SearchableEntity } from "@cubby/schemas/search";
import { shipmentObservationInput } from "@cubby/schemas/shipment-evidence";

import { mailResearchRunInput } from "@cubby/schemas/run-fields";
import type { Database } from "~/server/db";
import {
  getDb,
  withTransaction,
  databaseForTransaction,
} from "~/server/db/helpers/core";
import {
  ledgerParty,
  recordKey,
  orderMail,
  product,
  inventoryEntry,
  purchase,
  expense,
  vendor,
  location,
  entityLink,
  entityIdentity,
  run,
  email,
  vendorAccount,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  image,
  importSourceClaim,
  importSourceOrder,
  spendingCategory,
  productCategory,
  shipment,
  shipmentObservation,
  shipmentObservationCapture,
  shipmentSourceCapture,
  shipmentSourcePackage,
} from "~/server/db/schema";
import { emailEvidence } from "~/server/domains/purchase-import/repo/order-evidence";
import { emailPredictionEvidence } from "~/server/domains/email/repo/email-state";
import { shipmentPackageEvidence } from "~/server/domains/shipment/repo/shipment-event";
import { jsonSnapshot } from "~/server/lib/canonical-json";
import { entityAttachment } from "~/server/db/retained-tables";
import { writeOutcomeReceipts } from "~/server/domains/purchase-import/service/run-outcome.fixtures";
import {
  logAuditEntries,
  type AuditEntryInput,
} from "~/server/generic/audit-log/repo/audit-log";
import { refreshSearchDocuments } from "~/server/generic/search/repo/search-document";
import { linkValues } from "~/server/generic/entity-links/repo/entity-links";
import { buildKernelContext } from "./context";

async function batches<T, Result>(
  rows: T[],
  write: (batch: T[]) => PromiseLike<Result>,
) {
  for (let offset = 0; offset < rows.length; offset += 500)
    await write(rows.slice(offset, offset + 500));
}

const optionsSchema = z
  .object({
    bundles: z.number().int().min(1).max(1200).optional(),
    /**
     * `production` matches the household's current row counts and fan-out for
     * list/detail CPU work: categorized Products with attached Images, extra
     * single-line Purchases from many Vendors, and unallocated charges.
     */
    scale: z.enum(["default", "production"]).default("default"),
  })
  .transform(({ bundles, scale }) => ({
    scale,
    bundles: bundles ?? (scale === "production" ? 1200 : 1000),
  }));

/** Optional local pack: one household's repeated purchase/research history.
 * Call only through the guarded dev pack runner or an isolated test lease.
 * This never dispatches providers and never copies production records.
 */
export async function seedPerformanceCorpus(
  db: Database,
  userId: UserId,
  options: z.input<typeof optionsSchema> = {},
) {
  const { scale, bundles } = optionsSchema.parse(options);
  const production = scale === "production";
  const bodyBytes = 32768;
  // Distinct blocks keep the raw profile out of line. Repeated prose models
  // compression too; both reuse bounded padding instead of per-record entropy.
  const hashBlocks = Array.from(
    { length: Math.ceil(bodyBytes / 64) },
    (_, index) =>
      createHash("sha256")
        .update(`Synthetic content block ${index}`)
        .digest("hex"),
  );
  const rawPadding = hashBlocks.join("").slice(0, bodyBytes);
  const prosePadding = hashBlocks
    .map(
      (hash) =>
        `Synthetic supplier delivery information. This paragraph is invented for local performance fixtures. Reference ${hash}. Synthetic terms and packaging details follow.\n`,
    )
    .join("")
    .slice(0, bodyBytes);
  const context = buildKernelContext(db, userId);
  const [member] = await getDb(db)
    .select()
    .from(ledgerParty)
    .where(eq(ledgerParty.userId, userId))
    .limit(1);
  if (!member) throw new Error("Seed the synthetic household member first");
  // Volume fixtures materialize a known graph, rather than replaying interactive
  // commands. Keep identity constraints, audit and search projections intact.
  const usedCodes = new Set(
    (
      await getDb(db)
        .select({ code: entityIdentity.shortcode })
        .from(entityIdentity)
    ).map((row) => row.code),
  );
  const identities: (typeof entityIdentity.$inferInsert)[] = [];
  function identity<K extends ShortcodeType>(kind: K) {
    let shortcode = generateShortcode(kind);
    while (usedCodes.has(shortcode)) shortcode = generateShortcode(kind);
    usedCodes.add(shortcode);
    const row = { id: parseEntityId(kind, randomUUID()), shortcode };
    identities.push({ ...row, kind });
    return row;
  }
  const audits: AuditEntryInput[] = [];
  const refs: { entityKind: SearchableEntity; entityId: string }[] = [];
  function created(kind: SearchableEntity, id: string) {
    audits.push({ entityKind: kind, entityId: id, action: "create" });
    refs.push({ entityKind: kind, entityId: id });
  }
  // Settlement, routing and import-claim predicates read accounts, tenders,
  // allocations and accepted source orders; one supplier without them leaves
  // those correlated paths unexercised at volume.
  const suppliers = [0, 1, 2, 3].map((index) => ({
    ...identity("vendor"),
    name:
      index === 0
        ? "Synthetic performance supplier"
        : `Synthetic performance supplier ${index + 1}`,
  }));
  const supplier = suppliers[0]!;
  const sourceAccounts = suppliers.map((row) => ({
    ...identity("vendorAccount"),
    vendorId: row.id,
    ledgerPartyId: member.id,
  }));
  const tenders = [0, 1].map((index) => ({
    ...identity("financialAccount"),
    name: `Synthetic performance tender ${index + 1}`,
    identity: { kind: "cash" as const },
    ledgerPartyId: member.id,
  }));
  const spending = {
    ...identity("spendingCategory"),
    name: "Synthetic performance supplies",
  };
  const parentCategory = {
    ...identity("productCategory"),
    name: "Synthetic performance goods",
    spendingCategoryMode: "mapped" as const,
    spendingCategoryId: spending.id,
  };
  const childCategory = {
    ...identity("productCategory"),
    name: "Synthetic performance parts",
    parentId: parentCategory.id,
  };
  // A production-shaped taxonomy: ten branches of sixteen leaves under the
  // mapped root, so vocabulary and hierarchy reads see ~170 categories.
  const extraCategories: (typeof productCategory.$inferInsert)[] = [];
  const leafCategories: NonNullable<
    (typeof productCategory.$inferInsert)["id"]
  >[] = [];
  function addTaxonomy() {
    if (!production) return;
    for (let branch = 0; branch < 10; branch++) {
      const parent = {
        ...identity("productCategory"),
        name: `Synthetic performance branch ${branch + 1}`,
        parentId: parentCategory.id,
      };
      extraCategories.push(parent);
      for (let leaf = 0; leaf < 16; leaf++) {
        const row = {
          ...identity("productCategory"),
          name: `Synthetic performance branch ${branch + 1} leaf ${leaf + 1}`,
          parentId: parent.id,
        };
        extraCategories.push(row);
        leafCategories.push(row.id);
      }
    }
  }
  addTaxonomy();
  const categoryFor = (bundle: number, index: number) =>
    production
      ? leafCategories[(bundle * 6 + index) % leafCategories.length]!
      : index >= 3
        ? childCategory.id
        : null;
  const shelf = {
    ...identity("location"),
    name: "Synthetic performance shelf",
    type: "room" as const,
  };
  for (const row of suppliers) created("vendor", row.id);
  for (const row of tenders) created("financialAccount", row.id);
  // Not searchable: audit history only.
  for (const [entityKind, entityId] of [
    ...sourceAccounts.map((row) => ["vendorAccount", row.id] as const),
    ...extraCategories.map((row) => ["productCategory", row.id!] as const),
    ["spendingCategory", spending.id] as const,
    ["productCategory", parentCategory.id] as const,
    ["productCategory", childCategory.id] as const,
  ])
    audits.push({ entityKind, entityId, action: "create" });
  created("location", shelf.id);
  const products: (typeof product.$inferInsert)[] = [];
  const inventory: (typeof inventoryEntry.$inferInsert)[] = [];
  const purchases: (typeof purchase.$inferInsert)[] = [];
  const expenses: (typeof expense.$inferInsert)[] = [];
  const links: (typeof entityLink.$inferInsert)[] = [];
  const mails: (typeof orderMail.$inferInsert)[] = [];
  const runs: (typeof run.$inferInsert)[] = [];
  const emails: (typeof email.$inferInsert)[] = [];
  const receipts: Parameters<typeof writeOutcomeReceipts>[1][number][] = [];
  const transactions: (typeof financialTransaction.$inferInsert)[] = [];
  const allocations: (typeof financialTransactionAllocation.$inferInsert)[] =
    [];
  const images: (typeof image.$inferInsert)[] = [];
  const attachments: (typeof entityAttachment.$inferInsert)[] = [];
  const extraVendors: (typeof vendor.$inferInsert)[] = [];
  function addImage(
    entityKind: "product" | "purchase",
    entityId: string,
    label: string,
  ) {
    if (!production) return;
    const row = {
      ...identity("image"),
      key: `synthetic-performance/${entityKind}/${entityId}.jpg`,
      filename: `${label}.jpg`,
      size: 48_000,
      contentType: "image/jpeg",
      status: "UPLOADED" as const,
      width: 1200,
      height: 900,
      source: "own",
      useOriginal: false,
      captureAttribution: "none",
    } satisfies typeof image.$inferInsert;
    images.push(row);
    created("image", row.id);
    // Product attachments declare what they show; Purchase receipts do not.
    attachments.push({
      entityKind,
      entityId,
      imageId: row.id,
      purpose: entityKind === "product" ? "item" : null,
    });
  }
  const claims: (typeof importSourceClaim.$inferInsert)[] = [];
  const sourceOrders: (typeof importSourceOrder.$inferInsert)[] = [];
  const parcels: (typeof shipment.$inferInsert)[] = [];
  const packages: (typeof shipmentSourcePackage.$inferInsert)[] = [];
  const observations: (typeof shipmentObservation.$inferInsert)[] = [];
  const captureMemberships: (typeof shipmentObservationCapture.$inferInsert)[] =
    [];
  const capturedAt = new Date("2026-01-18T12:00:00Z");
  const trackingCapture = {
    id: randomUUID(),
    sourceKey: "synthetic-performance-tracking",
    checksum: createHash("sha256")
      .update("Synthetic tracking evidence")
      .digest("hex"),
    actorUserId: userId,
    source: {
      kind: "tracking_page" as const,
      url: "https://tracking.example/performance",
      externalKey: "synthetic-performance-tracking",
      capturedAt: capturedAt.toISOString(),
      content: "Synthetic tracking evidence",
    },
  };

  function addShipment(orderId: PurchaseId, label: string, bundle: number) {
    const parcel = {
      ...identity("shipment"),
      name: `${label} parcel`,
      purchaseId: orderId,
      // Undated evidence has no bounded period for a tracking identity.
      trackingNumber: bundle % 3 === 2 ? null : `SYNTHETIC-TRACK-${bundle + 1}`,
      purpose: "incoming" satisfies NonNullable<
        (typeof shipment.$inferInsert)["purpose"]
      >,
    } satisfies typeof shipment.$inferInsert;
    parcels.push(parcel);
    created("shipment", parcel.id);
    const packet = {
      id: randomUUID(),
      shipmentId: parcel.id,
      sourceKey: trackingCapture.sourceKey,
      packageKey: `synthetic-package-${bundle}`,
    };
    packages.push(packet);
    // Complete, sparse and undated evidence exercise stored gap filters and score sorts.
    for (const kind of bundle % 3 === 1
      ? ["carrier_possession"]
      : ["carrier_possession", "delivered"]) {
      const event = shipmentObservationInput.parse({
        kind,
        sourceEventKey: `${bundle}-${kind}`,
        time:
          bundle % 3 === 2
            ? { kind: "unknown" }
            : {
                kind: "instant",
                value:
                  kind === "delivered"
                    ? "2026-01-18T09:00:00Z"
                    : "2026-01-15T09:00:00Z",
              },
        rawStatus: `Synthetic ${kind}`,
        location: null,
        carrierId: null,
        carrierName: null,
        trackingNumber: parcel.trackingNumber,
      });
      const observation = {
        id: randomUUID(),
        shipmentId: parcel.id,
        sourceCaptureId: trackingCapture.id,
        sourceKey: trackingCapture.sourceKey,
        sourcePackageId: packet.id,
        sourceEventKey: event.sourceEventKey,
        occurrenceKey: `synthetic-${bundle}-${kind}`,
        fingerprint: createHash("sha256")
          .update(JSON.stringify(event))
          .digest("hex"),
        firstSeenAt: capturedAt,
        lastSeenAt: capturedAt,
        event,
      };
      observations.push(observation);
      captureMemberships.push({
        observationId: observation.id,
        captureId: trackingCapture.id,
        firstSeenAt: capturedAt,
        lastSeenAt: capturedAt,
      });
    }
  }

  function addLongTail(
    bundle: number,
    label: string,
    unpricedId: NonNullable<(typeof product.$inferInsert)["id"]>,
  ) {
    if (!production) return;
    // Production's long tail: many Vendors with one-line Purchases, a
    // receipt Image on some orders, and charges not yet allocated.
    for (let extra = 0; extra < 2; extra++) {
      const row = {
        ...identity("vendor"),
        name: `${label} vendor ${extra + 1}`,
      };
      extraVendors.push(row);
      created("vendor", row.id);
    }
    for (let extra = 0; extra < 3; extra++) {
      const seller = extraVendors.at(-1 - (extra % 2))!;
      const small = {
        ...identity("purchase"),
        vendorId: seller.id!,
        vendorAccountId: null,
        orderId: `SYNTHETIC-PERF-${bundle + 1}-${extra + 1}`,
        date: "2026-02-01",
        statedTotal: 2500n,
        spendingCategoryId: extra === 0 ? spending.id : null,
      };
      purchases.push(small);
      created("purchase", small.id);
      if (extra < 2)
        addImage("purchase", small.id, `${label} receipt ${extra + 1}`);
      const line = {
        ...identity("expense"),
        name: `${label} extra line ${extra + 1}`,
        purchaseId: small.id,
        productId: extra === 0 ? unpricedId : null,
        productQuantity: extra === 0 ? 1 : null,
        cost: 2500n,
        date: "2026-02-01",
        future: false,
        trade: "other" as const,
        costType: "materials" as const,
        lineKind: "principal" as const,
      };
      expenses.push(line);
      created("expense", line.id);
      const charge = {
        ...identity("financialTransaction"),
        accountId: tenders[extra % 2]!.id,
        kind: "purchase" satisfies NonNullable<
          (typeof financialTransaction.$inferInsert)["kind"]
        >,
        status: "posted",
        amount: moneyToMinor(25),
        transactionDate: "2026-02-02",
        postedDate: "2026-02-03",
        merchant: `${label} vendor charge ${extra + 1}`,
      } satisfies typeof financialTransaction.$inferInsert;
      transactions.push(charge);
      created("financialTransaction", charge.id);
    }
  }

  for (let bundle = 0; bundle < bundles; bundle++) {
    const label = `Synthetic performance ${String(bundle + 1).padStart(4, "0")}`;
    const bundleProducts = [];
    for (const [index, role] of [
      "kit",
      "inner kit",
      "part",
      "priced sibling",
      "sold item",
      "unpriced stock",
    ].entries()) {
      const row = {
        ...identity("product"),
        name: `${label} ${role}`,
        brandId: supplier.id,
        price: index === 3 ? 5 : null,
        expectedQuantity: null,
        model: null,
        categoryId: categoryFor(bundle, index),
      };
      products.push(row);
      bundleProducts.push(row);
      created("product", row.id);
      addImage("product", row.id, row.name);
    }
    const [kit, inner, part, sibling, sold, unpriced] = bundleProducts;
    if (!kit || !inner || !part || !sibling || !sold || !unpriced)
      throw new Error("Incomplete performance kit");
    links.push(
      linkValues("productComponent", kit.id, inner.id, 2),
      linkValues("productComponent", kit.id, sibling.id, 1),
      linkValues("productComponent", inner.id, part.id, 4),
    );
    audits.push(
      {
        entityKind: "product",
        entityId: kit.id,
        action: "update",
        changes: {
          componentProductIds: {
            from: [],
            to: [inner.shortcode, sibling.shortcode],
          },
        },
      },
      {
        entityKind: "product",
        entityId: inner.id,
        action: "update",
        changes: { componentProductIds: { from: [], to: [part.shortcode] } },
      },
    );
    for (const item of [part, unpriced]) {
      const row = {
        ...identity("inventory"),
        productId: item.id,
        locationId: shelf.id,
        amountValue: 1,
        amountUnit: "each",
      };
      inventory.push(row);
      created("inventory", row.id);
    }
    // A fifth of orders have no source account and route through their Run.
    const accountIndex = bundle % 4;
    const sourceAccount =
      bundle % 5 === 0 ? null : sourceAccounts[accountIndex]!;
    const order = {
      ...identity("purchase"),
      vendorId: suppliers[accountIndex]!.id,
      vendorAccountId: sourceAccount?.id ?? null,
      orderId: `SYNTHETIC-PERF-${bundle + 1}`,
      date: "2026-01-15",
      statedTotal: 12000n,
      spendingCategoryId: bundle % 3 === 0 ? spending.id : null,
    };
    purchases.push(order);
    created("purchase", order.id);

    addShipment(order.id, label, bundle);
    // Nested inherited price, signed exits, refunds, and future work all take
    // different ledger branches; the unpriced stocked SKU has no acquisition.
    for (let line = 0; line < 12; line++) {
      const row = {
        ...identity("expense"),
        name: `${label} line ${line + 1}`,
        purchaseId: order.id,
        productId:
          line === 0 ? kit.id : line === 1 || line === 2 ? sold.id : sibling.id,
        productQuantity: line === 2 ? -3 : 1,
        cost: line === 2 ? -1000n : 1000n,
        date: "2026-01-15",
        future: line === 11,
        trade: "other" as const,
        costType: "materials" as const,
        lineKind: "principal" as const,
      };
      expenses.push(row);
      created("expense", row.id);
    }
    addLongTail(bundle, label, unpriced.id);
    // Incurred lines total 90: settled, mismatched, pending, split and
    // unsettled orders each take a different settlement branch.
    const tenderId = tenders[bundle % 2]!.id;
    const settlements = [
      [],
      [{ status: "posted", amount: 90 }],
      [{ status: "posted", amount: 85 }],
      [{ status: "pending", amount: 90 }],
      [
        { status: "posted", amount: 45 },
        { status: "posted", amount: 45 },
      ],
    ] satisfies Array<
      Array<
        Pick<typeof financialTransaction.$inferInsert, "status"> & {
          amount: number;
        }
      >
    >;
    const settlement = settlements[bundle % settlements.length]!;
    for (const charge of settlement) {
      const row = {
        ...identity("financialTransaction"),
        accountId: tenderId,
        kind: "purchase" satisfies NonNullable<
          (typeof financialTransaction.$inferInsert)["kind"]
        >,
        status: charge.status,
        amount: moneyToMinor(charge.amount),
        transactionDate: "2026-01-16",
        postedDate: charge.status === "posted" ? "2026-01-17" : null,
        merchant: `${label} supplier charge`,
      } satisfies typeof financialTransaction.$inferInsert;
      transactions.push(row);
      created("financialTransaction", row.id);
      allocations.push({
        transactionId: row.id,
        purchaseId: order.id,
        amountMinor: moneyToMinor(charge.amount),
      });
    }
    for (let message = 0; message < 8; message++) {
      const snippet = `${label} invented receipt ${message + 1}. Order SYNTHETIC-PERF-${bundle + 1}. Total 120 USD.`;
      const body = `${snippet}\n${message % 4 === 0 ? rawPadding : prosePadding}`;
      const original =
        message % 4 === 0
          ? { snippet, bodyText: body, bodyHtml: null }
          : message % 4 === 2
            ? {
                snippet: " ",
                bodyText: null,
                bodyHtml: `<article><p>${body.replaceAll("\n", "</p><p>")}</p></article>`,
              }
            : { snippet: null, bodyText: body, bodyHtml: null };
      const checksum = createHash("sha256")
        .update(
          JSON.stringify([
            original.snippet,
            original.bodyText,
            original.bodyHtml,
          ]),
        )
        .digest("hex");
      const cleared = message % 4 === 3;
      const content = cleared
        ? { snippet: null, bodyText: null, bodyHtml: null }
        : original;
      const mail = {
        id: randomUUID(),
        ledgerPartyId: member.id,
        vendorId: supplier.id,
        rawChecksum: checksum,
        content,
      };
      mails.push(mail);
      const historical = message < 5;
      const historicalRun = historical
        ? ({
            ...identity("run"),
            purpose: "mail_import",
            trigger: "manual",
            status: "completed",
            ledgerPartyId: member.id,
            actorUserId: userId,
            actorName: member.name,
            actorEmail: "member@example.test",
            actorLedgerPartyShortcode: member.shortcode,
            actorLedgerPartyName: member.name,
            actorLedgerPartyKind: "member",
            input: mailResearchRunInput.parse({
              kind: "mail_research",
              sources: [{ orderMailId: mail.id, checksum }],
            }),
            startedAt: new Date("2026-01-15T12:00:00Z"),
            endedAt: new Date("2026-01-15T12:01:00Z"),
          } satisfies typeof run.$inferInsert)
        : null;
      if (historicalRun) runs.push(historicalRun);
      const messageRow = {
        ...identity("email"),
        ledgerPartyId: member.id,
        orderMailId: mail.id,
        runId: historicalRun?.id ?? null,
        mailboxId: "synthetic-performance-mailbox",
        messageId: `synthetic-performance-${bundle}-${message}`,
        sender: "Synthetic supplier <orders@example.test>",
        subject: `${label} receipt ${message + 1}`,
        receivedAt: new Date("2026-01-15T12:00:00Z"),
        checksum,
        contentClearedAt: cleared ? new Date("2026-01-16T12:00:00Z") : null,
        classification: historical ? "related" : "uncertain",
        classificationStage: "rule",
        classificationVersion: "synthetic-performance/v1",
        status: historical ? "completed" : "pending",
      } satisfies typeof email.$inferInsert;
      emails.push(messageRow);
      if (historicalRun)
        receipts.push({
          runId: historicalRun.id,
          entityKind: "email",
          entityId: messageRow.id,
          workKey: mail.id,
          targetFingerprint: checksum,
          state: "completed",
          outcome: "verified",
          completedAt: new Date("2026-01-15T12:01:00Z"),
          diff: {},
        });
    }
    const firstRun = runs.at(-5);
    if (!firstRun?.id) throw new Error("Incomplete performance mail history");
    const firstRunId = firstRun.id;
    if (!sourceAccount) Object.assign(order, { runId: firstRunId });
    if (bundle % 2 === 0) {
      const claim = {
        id: randomUUID(),
        ledgerPartyId: member.id,
        vendorAccountId: sourceAccount?.id ?? null,
        kind: "mail_message",
        externalKey: `synthetic-performance-claim-${bundle}`,
        checksum: `synthetic-performance-claim-${bundle}`,
        firstRunId,
        lastRunId: firstRunId,
      };
      claims.push(claim);
      sourceOrders.push({
        sourceClaimId: claim.id,
        orderKey: `synthetic-performance/order/${bundle}`,
        purchaseId: order.id,
        checksum: `synthetic-performance-order-${bundle}`,
        outputFingerprint: `synthetic-performance-output-${bundle}`,
      });
    }
    // Failed history keeps the Run attention branch populated at volume.
    runs.push({
      ...identity("run"),
      purpose: "mail_import",
      trigger: "manual",
      status: "failed",
      ledgerPartyId: member.id,
      vendorAccountId: sourceAccount?.id ?? null,
      actorUserId: userId,
      actorName: member.name,
      actorEmail: "member@example.test",
      actorLedgerPartyShortcode: member.shortcode,
      actorLedgerPartyName: member.name,
      actorLedgerPartyKind: "member",
      input: firstRun.input,
      startedAt: new Date("2026-01-16T12:00:00Z"),
      endedAt: new Date("2026-01-16T12:01:00Z"),
    });
  }
  // Reconciled identities come from the owning writer. Rewrite the synthetic
  // graph after each creation phase so all retained references use those ids.
  const remapRecords = (
    before: readonly { id?: string; shortcode?: string }[],
    after: readonly { id: string; shortcode: string }[],
  ) => {
    const replacements = new Map<string, string>();
    for (const [index, row] of before.entries()) {
      const saved = after[index];
      if (!saved) throw new Error("Synthetic reconciled batch lost a record");
      if (row.id) replacements.set(row.id, saved.id);
      if (row.shortcode) replacements.set(row.shortcode, saved.shortcode);
    }
    const rewrite = (value: unknown): void => {
      if (!value || typeof value !== "object" || value instanceof Date) return;
      for (const [key, item] of Object.entries(value)) {
        if (typeof item === "string" && replacements.has(item))
          Reflect.set(value, key, replacements.get(item));
        else rewrite(item);
      }
    };
    rewrite([
      purchases,
      expenses,
      transactions,
      allocations,
      parcels,
      packages,
      observations,
      captureMemberships,
      mails,
      emails,
      sourceOrders,
      claims,
      receipts,
      attachments,
      refs,
      audits,
    ]);
  };
  await withTransaction(db, async (tx) => {
    await enterWriteTransaction(tx, { lane: "money", mode: "member" });
    // A full corpus exceeds Postgres's bind limit with three binds per row.
    // One JSON input preserves the bulk write and its ordinary FK/unique checks.
    await tx.execute(sql`
      INSERT INTO "Entity" ("id", "kind", "shortcode")
      SELECT "id"::uuid, "kind", "shortcode"
      FROM jsonb_to_recordset(${JSON.stringify(identities.filter((row) => !["purchase", "expense", "financialTransaction", "shipment", "email"].includes(row.kind)))}::jsonb)
        AS identities("id" text, "kind" text, "shortcode" text)
    `);
    await tx.insert(vendor).values(suppliers);
    await tx.insert(vendorAccount).values(sourceAccounts);
    await tx.insert(financialAccount).values(tenders);
    await tx.insert(spendingCategory).values(spending);
    await tx.insert(productCategory).values(parentCategory);
    await tx.insert(productCategory).values(childCategory);
    await batches(extraCategories, (rows) =>
      tx.insert(productCategory).values(rows),
    );
    await tx.insert(location).values(shelf);
    await batches(extraVendors, (rows) => tx.insert(vendor).values(rows));
    const { splitFieldsValues } =
      await import("~/server/ai/fields/repo/field-decisions");
    const { fieldsPlanOf } = await import("~/server/ai/fields/repo/plan");
    const { append, decide, reconcileNow } =
      await import("~/server/kernel/api");
    const { evidenceRow, recordIdentity } =
      await import("~/server/kernel/declare");
    const preparedProducts = products.map((row) => ({
      row,
      fields: splitFieldsValues(fieldsPlanOf("product"), row),
    }));
    await batches(
      preparedProducts.map(({ fields }) => fields.authored),
      (rows) => tx.insert(product).values(rows),
    );
    await decide(
      databaseForTransaction(tx),
      context.actorContext,
      preparedProducts.flatMap(({ row, fields }) =>
        Object.entries(fields.owned).map(([field, value]) => ({
          channel: "assignment" as const,
          kind: value == null ? ("none" as const) : ("set" as const),
          subject: `product:${row.id}`,
          field,
          value: z.json().parse(value),
        })),
      ),
    );
    for (let offset = 0; offset < products.length; offset += 50) {
      const outcomes = await reconcileNow(
        databaseForTransaction(tx),
        products
          .slice(offset, offset + 50)
          .map((row) => ({ kind: "fields", key: `product:${row.id}` })),
      );
      const failed = outcomes.find((outcome) => outcome.status === "failed");
      if (failed) throw failed.cause ?? new Error(failed.error);
    }
    await batches(links, (rows) => tx.insert(entityLink).values(rows));
    await batches(inventory, (rows) => tx.insert(inventoryEntry).values(rows));
    // Run-routed Purchases reference their Run.
    await batches(runs, (rows) => tx.insert(run).values(rows));
    await batches(purchases, async (rows) => {
      const saved = await createPurchaseEventRecords(
        databaseForTransaction(tx),
        "purchase",
        rows,
        context.actorContext,
      );
      remapRecords(rows, saved);
    });
    await batches(parcels, async (rows) => {
      const headers = rows.map((row) => {
        if (!row.id) throw new Error("Synthetic parcel identity missing");
        return { key: `synthetic-volume:${row.id}`, row };
      });
      await append(
        databaseForTransaction(tx),
        headers.map(({ key, row }) =>
          evidenceRow(shipmentPackageEvidence, {
            id: recordIdentity(
              { kind: "shipment", key },
              "ShipmentPackageObservation",
              key,
            ),
            scopeKey: key,
            sourceKey: "manual",
            packageKey: key,
            actorUserId: userId,
            values: jsonSnapshot.parse({
              name: row.name,
              purchaseId: row.purchaseId,
              trackingNumber: row.trackingNumber,
              purpose: row.purpose,
            }),
            manual: true,
          }),
        ),
      );
      const outcomes = await reconcileNow(
        databaseForTransaction(tx),
        headers.map(({ key }) => ({ kind: "shipment", key })),
      );
      const failed = outcomes.find((outcome) => outcome.status === "failed");
      if (failed) throw failed.cause ?? new Error(failed.error);
      const published = await tx
        .select({ row: shipment, key: recordKey.scopeKey })
        .from(recordKey)
        .innerJoin(shipment, eq(shipment.id, recordKey.entityId))
        .where(
          and(
            eq(recordKey.entity, "shipment"),
            eq(recordKey.scopeKind, "shipment"),
            inArray(
              recordKey.scopeKey,
              headers.map(({ key }) => key),
            ),
          ),
        );
      const saved = headers.map(({ key }) => {
        const found = published.find((entry) => entry.key === key);
        if (!found) throw new Error("Synthetic parcel was not published");
        return found.row;
      });
      remapRecords(rows, saved);
    });
    await tx.insert(shipmentSourceCapture).values(trackingCapture);
    await batches(packages, (rows) =>
      tx.insert(shipmentSourcePackage).values(rows),
    );
    await batches(observations, (rows) =>
      tx.insert(shipmentObservation).values(rows),
    );
    await batches(captureMemberships, (rows) =>
      tx.insert(shipmentObservationCapture).values(rows),
    );

    await batches(expenses, async (rows) => {
      const saved = await createPurchaseEventRecords(
        databaseForTransaction(tx),
        "expense",
        rows,
        context.actorContext,
      );
      remapRecords(rows, saved);
    });
    await batches(images, (rows) => tx.insert(image).values(rows));
    await batches(attachments, (rows) =>
      tx.insert(entityAttachment).values(rows),
    );
    await batches(mails, (rows) => tx.insert(orderMail).values(rows));
    await batches(emails, async (rows) => {
      await append(
        databaseForTransaction(tx),
        rows.map((row) => {
          const {
            classification: _classification,
            classificationStage: _stage,
            classificationReason: _reason,
            classificationVersion: _version,
            ...source
          } = row;
          return evidenceRow(emailEvidence, source);
        }),
      );
      await append(
        databaseForTransaction(tx),
        rows.map((row) => {
          if (!row.id) throw new Error("Synthetic Email identity missing");
          if (!row.classification)
            throw new Error("Synthetic Email classification missing");
          return evidenceRow(emailPredictionEvidence, {
            emailId: row.id,
            checksum: row.checksum,
            classification: row.classification,
            stage: row.classificationStage ?? null,
            reason: row.classificationReason ?? null,
            classificationVersion: row.classificationVersion ?? null,
            application: "applied",
          });
        }),
      );
    });
    await batches(transactions, async (rows) => {
      const inputs = rows.map((row) => {
        const account = tenders.find((account) => account.id === row.accountId);
        if (!account) throw new Error("Synthetic payment account is missing");
        const { accountId: _accountCode, ...data } = buildEntity(
          "financialTransaction",
          {
            accountId: account.shortcode,
            kind: row.kind,
            status: row.status,
            amount: minorToMoney(row.amount),
            transactionDate: row.transactionDate,
            postedDate: row.postedDate,
            merchant: row.merchant,
            sourceRefs: [],
            allocations: [],
          },
        );
        return { data, accountId: row.accountId };
      });
      remapRecords(
        rows,
        await createBankTransactions(
          databaseForTransaction(tx),
          inputs,
          context.actorContext,
        ),
      );
    });
    await batches(allocations, (rows) =>
      createPurchaseEventRecords(
        databaseForTransaction(tx),
        "FinancialTransactionAllocation",
        rows,
        context.actorContext,
      ),
    );
    await batches(claims, (rows) => tx.insert(importSourceClaim).values(rows));
    await batches(sourceOrders, (rows) =>
      tx.insert(importSourceOrder).values(rows),
    );
    await batches(receipts, (rows) =>
      writeOutcomeReceipts(databaseForTransaction(tx), rows),
    );
    await batches(audits, (rows) =>
      logAuditEntries(tx, context.actorContext, rows),
    );
    await batches(emails, (rows) =>
      reconcileNow(
        databaseForTransaction(tx),
        rows.map((row) => ({ kind: "emailState", key: row.id! })),
      ),
    );
    // Immediate reads must see the new volume, rather than waiting for autoanalyze.
    await tx.execute(
      sql`ANALYZE ${vendor}, ${product}, ${productCategory}, ${image}, ${entityAttachment}, ${entityLink}, ${inventoryEntry}, ${purchase}, ${expense}, ${orderMail}, ${run}, ${email}, ${entityIdentity}, ${financialTransaction}, ${financialTransactionAllocation}, ${importSourceClaim}, ${importSourceOrder}, ${shipment}, ${shipmentObservation}`,
    );
    await batches(refs, (rows) => refreshSearchDocuments(tx, rows));
  });
}
