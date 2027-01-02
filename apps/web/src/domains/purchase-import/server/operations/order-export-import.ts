import type { ActorContext } from "@cubby/schemas/context";
import { cardLastFoursOn } from "@cubby/schemas/financial-account";
import {
  parseShortcodeFor,
  type LedgerPartyId,
  type RunId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  ORDER_EXPORT_MAX_BYTES,
  ORDER_EXPORT_MAX_LABEL,
  ORDER_EXPORT_PAGE_SIZE,
  orderExportCommitOut,
  type OrderExportCommitInput,
  type OrderExportInput,
  type OrderExportPreview,
} from "@cubby/schemas/order-export";
import {
  preparePurchaseImportOut,
  type PreparePurchaseImportInput,
} from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";

import {
  POSTING_WINDOW_DAYS,
  withinPostingDateWindow,
} from "~/domains/financial-transaction/server/policy/settlement-window";
import { canRefineOrderPrincipals } from "~/domains/purchase-money/server/policy/order-source-descriptors";
import { statementOrderReference } from "~/domains/purchase-money/server/policy/partial-settlement";
import { reviewOrderTarget } from "~/domains/purchase-money/server/repo/order-purchase-review";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import {
  insertOperation,
  readOperation,
} from "~/domains/run/server/repo/run-operation";
import { shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryTransactionDatabase } from "~/server/db/repository-access.boundary";
import {
  expense,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  run,
  runOperation,
  vendor,
} from "~/server/db/schema";
import { AppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";

import { commitPurchaseImport, preparePurchaseImport } from "./import-orders";
import {
  csvError as refuse,
  parseOrderExport,
  type ParsedOrderExportRow,
} from "./order-export-csv";

type ImportMember = { actor: ActorContext; partyId: LedgerPartyId };
type ImportOrder = PreparePurchaseImportInput["orders"][number];
type Inspection = {
  entry: ParsedOrderExportRow;
  amazon?: { order: ImportOrder };
  ebay?: Awaited<ReturnType<typeof ebayEvidence>>;
};

function readExport(csv: string) {
  if (new TextEncoder().encode(csv).length > ORDER_EXPORT_MAX_BYTES)
    refuse(
      `The CSV exceeds ${ORDER_EXPORT_MAX_LABEL}. Export a shorter date range or split the file at complete orders.`,
    );
  return parseOrderExport(csv);
}

async function amazonVendor(
  db: Database,
  requested: OrderExportInput["vendorId"],
) {
  const vendors = await getDb(db)
    .select({ id: vendor.id, shortcode: vendor.shortcode })
    .from(vendor)
    .where(
      and(
        inArray(sql<string>`lower(trim(${vendor.name}))`, [
          "amazon",
          "amazon.com",
        ]),
        requested ? eq(vendor.shortcode, requested) : undefined,
        notDeleted(vendor),
      ),
    )
    .limit(2);
  return vendors.length === 1 ? vendors[0]! : null;
}

async function appendShipmentReview(
  db: Database,
  partyId: LedgerPartyId,
  vendorId: VendorId,
  page: Inspection[],
  exportRows: ParsedOrderExportRow[],
) {
  const visible = page
    .filter(({ entry }) => ["matched", "duplicate"].includes(entry.row.status))
    .flatMap(({ entry }) => entry.amazonShipments ?? []);
  if (!visible.length) return;
  const dates = visible.map(({ shipDate }) => shipDate).sort();
  const start = shiftPlainDate(dates[0]!, -POSTING_WINDOW_DAYS);
  const end = shiftPlainDate(dates.at(-1)!, POSTING_WINDOW_DAYS);
  const date = sql<string>`coalesce(${financialTransaction.transactionDate}, ${financialTransaction.postedDate})::text`;
  const charges = await getDb(db)
    .selectDistinct({
      code: financialTransaction.shortcode,
      amountMinor: financialTransaction.amount,
      date,
      description: financialTransaction.rawDescription,
      merchant: financialTransaction.merchant,
      bookedOrder: purchase.orderId,
      cardNumbers: financialAccount.cardNumbers,
    })
    .from(financialTransaction)
    .innerJoin(
      financialAccount,
      eq(financialAccount.id, financialTransaction.accountId),
    )
    .innerJoin(
      financialTransactionAllocation,
      and(
        eq(
          financialTransactionAllocation.transactionId,
          financialTransaction.id,
        ),
        eq(
          financialTransactionAllocation.amountMinor,
          financialTransaction.amount,
        ),
        notDeleted(financialTransactionAllocation),
      ),
    )
    .innerJoin(
      purchase,
      eq(purchase.id, financialTransactionAllocation.purchaseId),
    )
    .where(
      and(
        eq(financialAccount.ledgerPartyId, partyId),
        eq(purchase.vendorId, vendorId),
        eq(purchase.lifecycleDisposition, "active"),
        inArray(financialTransaction.status, ["posted", "observed"]),
        eq(financialTransaction.kind, "purchase"),
        isNull(financialTransaction.ledgerTransferId),
        notDeleted(purchase),
        notDeleted(financialAccount),
        notDeleted(financialTransaction),
        inArray(financialTransaction.amount, [
          ...new Set(visible.map(({ amountMinor }) => amountMinor)),
        ]),
        sql`${date} between ${start} and ${end}`,
      ),
    )
    .orderBy(financialTransaction.shortcode);

  // Compare against every shipment in the input, including those on other pages.
  const ownersByAmount = new Map<
    bigint,
    { key: string; shipment: (typeof visible)[number] }[]
  >();
  for (const { row, amazonShipments } of exportRows) {
    for (const shipment of amazonShipments ?? []) {
      const owners = ownersByAmount.get(shipment.amountMinor) ?? [];
      owners.push({ key: row.key, shipment });
      ownersByAmount.set(shipment.amountMinor, owners);
    }
  }
  const candidates = charges.flatMap(
    ({
      code,
      amountMinor,
      date,
      cardNumbers,
      description,
      merchant,
      bookedOrder,
    }) => {
      if (
        /\b(?:prime|tip|tips|audible|digital)\b/iu.test(
          `${merchant ?? ""} ${description ?? ""}`,
        )
      )
        return [];
      const namedOrder = statementOrderReference(description);
      const cards = cardLastFoursOn(cardNumbers, date);
      const owners = (ownersByAmount.get(amountMinor) ?? []).filter(
        ({ key, shipment }) =>
          (!namedOrder || key === namedOrder) &&
          withinPostingDateWindow(date, shipment.shipDate) &&
          cards.includes(shipment.cardLastFour),
      );
      return owners.length === 1 ? [{ ...owners[0]!, code, bookedOrder }] : [];
    },
  );
  const matchCount = new Map<(typeof visible)[number], number>();
  for (const { shipment } of candidates)
    matchCount.set(shipment, (matchCount.get(shipment) ?? 0) + 1);
  for (const { entry } of page) {
    if (!["matched", "duplicate"].includes(entry.row.status)) continue;
    const matches = candidates.flatMap(({ key, shipment, code, bookedOrder }) =>
      key === entry.row.key &&
      bookedOrder === null &&
      matchCount.get(shipment) === 1
        ? [parseShortcodeFor("financialTransaction", code)]
        : [],
    );
    if (matches.length) entry.row.possibleShipmentCharges = matches;
  }
}

async function inspectAmazon(
  db: Database,
  partyId: LedgerPartyId,
  entry: ParsedOrderExportRow,
  seller: { id: VendorId; shortcode: string } | null,
): Promise<Inspection> {
  const { candidate, row } = entry;
  if (!candidate) return { entry };
  if (!seller) {
    row.detail = "Cubby needs one live Amazon Vendor to identify the order.";
    return { entry };
  }
  // Canonicalize line order independently of CSV sort and page boundaries.
  const lines = candidate.lines.toSorted((left, right) => {
    const a = JSON.stringify(left);
    const b = JSON.stringify(right);
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const extraction = {
    status: "ready",
    candidate: { ...candidate, lines },
  } as const;
  const revision = "amazon-order-history-v1";
  const checksum = await sha256Hex(JSON.stringify([revision, extraction]));
  const externalKey = `amazon-order-history:${row.key}`;
  let target: Awaited<ReturnType<typeof reviewOrderTarget>>;
  try {
    target = await reviewOrderTarget(db, {
      phase: "prepare",
      ledgerPartyId: partyId,
      vendorId: seller.id,
      sourceKind: "vendor_export",
      sourceExternalKey: externalKey,
      candidate,
      mail: null,
      distinctFrom: [],
    });
  } catch (error) {
    if (
      !(error instanceof AppError) ||
      error.reason !== "ORDER_IDENTITY_CANDIDATE"
    )
      throw error;
    row.status = "conflict";
    row.detail = error.message;
    return { entry };
  }
  row.purchaseId = target.targetPurchaseCode;
  if (!target.targetPurchaseId) {
    row.detail = "No existing Amazon Purchase matches this order ID and date.";
    return { entry };
  }
  const binding = target.retained?.association;
  if (binding) {
    row.status = binding.checksum === checksum ? "duplicate" : "conflict";
    row.detail =
      binding.checksum === checksum
        ? "Cubby already holds this export evidence."
        : "Cubby holds a different export for this order. Review it before replacing evidence.";
    return { entry };
  }

  const query = getDb(db);
  const [current] = await query
    .select({
      total: purchase.statedTotal,
      sourceCurrency: purchase.sourceCurrency,
    })
    .from(purchase)
    .where(eq(purchase.id, target.targetPurchaseId))
    .limit(1);
  const existing = await query
    .select({
      lineKind: expense.lineKind,
      title: expense.name,
      amountMinor: expense.cost,
      quantity: expense.productQuantity,
    })
    .from(expense)
    .where(
      and(eq(expense.purchaseId, target.targetPurchaseId), notDeleted(expense)),
    );
  const total =
    current?.total ??
    (existing.length && existing.every((line) => line.amountMinor !== null)
      ? existing.reduce((sum, line) => sum + line.amountMinor!, 0n)
      : null);
  if (
    !current ||
    current.sourceCurrency ||
    total === null ||
    total !== moneyToMinor(candidate.printedGrandTotal!)
  ) {
    row.status = "conflict";
    row.detail =
      "The export total or currency differs from the recorded Purchase.";
    return { entry };
  }
  const proposed = lines.map((line) => ({
    ...line,
    amountMinor: line.amount === null ? null : moneyToMinor(line.amount),
  }));
  if (
    !canRefineOrderPrincipals(existing, proposed) &&
    !canRefineOrderPrincipals(proposed, existing)
  ) {
    row.status = "conflict";
    row.detail =
      "Recorded principal lines and the export disagree. Review the itemization.";
    return { entry };
  }
  row.status = "matched";
  row.selectable = true;
  row.targetFingerprint = target.targetFingerprint;
  row.detail =
    "Import item evidence for this Purchase. The normal reconciliation review still applies.";
  return {
    entry,
    amazon: {
      order: {
        vendorId: parseShortcodeFor("vendor", seller.shortcode),
        stableOrderId: row.key,
        itemOperationId: row.key,
        source: { kind: "vendor_export", externalKey, checksum },
        evidenceChecksum: checksum,
        extractionRevision: revision,
        extraction,
        lineIds: lines.map((_, index) => `line-${index + 1}`),
        primaryDocumentImageId: null,
        screenshotImageId: null,
      },
    },
  };
}

const ebayRunKey = (member: ImportMember) =>
  `order-export:ebay:${member.actor.userId}:${member.partyId}`;
const ebayOperation = "ebay_settlement_evidence";

async function ebayEvidence(entry: ParsedOrderExportRow) {
  const result = {
    provider: "ebay",
    reference: entry.row.reference,
    date: entry.row.date,
    amounts: entry.row.amounts,
    details: entry.settlementDetails,
  };
  return {
    operationId: `ebay:${await sha256Hex(entry.settlementKey!)}`,
    inputFingerprint: await sha256Hex(JSON.stringify(result)),
    result,
  };
}

async function inspectEbay(
  db: Database,
  member: ImportMember,
  entries: ParsedOrderExportRow[],
): Promise<Inspection[]> {
  const inspected = await Promise.all(
    entries.map(async (entry) => ({
      entry,
      ebay:
        entry.settlementKey &&
        (entry.row.status === "unmatched" || entry.row.status === "adjustment")
          ? await ebayEvidence(entry)
          : undefined,
    })),
  );
  const keys = inspected.flatMap(({ ebay }) =>
    ebay ? [ebay.operationId] : [],
  );
  const query = getDb(db);
  const recorded = keys.length
    ? await query
        .select({
          operationId: runOperation.operationId,
          inputFingerprint: runOperation.inputFingerprint,
        })
        .from(runOperation)
        .innerJoin(run, eq(runOperation.runId, run.id))
        .where(
          and(
            eq(run.clientKey, ebayRunKey(member)),
            eq(runOperation.kind, ebayOperation),
            inArray(runOperation.operationId, keys),
          ),
        )
    : [];
  const byKey = new Map(
    recorded.map((row) => [row.operationId, row.inputFingerprint]),
  );
  for (const {
    entry: { row },
    ebay,
  } of inspected) {
    if (!ebay) continue;
    const fingerprint = byKey.get(ebay.operationId);
    if (!fingerprint) row.selectable = true;
    else if (fingerprint === ebay.inputFingerprint) {
      row.status = "duplicate";
      row.detail = "Cubby already holds this seller-side evidence.";
    } else {
      row.status = "conflict";
      row.detail = "The same settlement event already has different evidence.";
    }
  }
  return inspected;
}

async function inspectPage(
  db: Database,
  member: ImportMember,
  input: OrderExportInput,
  parsed = readExport(input.csv),
) {
  const offset = input.page * ORDER_EXPORT_PAGE_SIZE;
  const page = parsed.rows
    .slice(offset, offset + ORDER_EXPORT_PAGE_SIZE)
    .map((entry) => ({
      ...entry,
      row: { ...entry.row },
    }));
  if (!page.length) refuse("This page has no export rows.");
  let inspected: Inspection[];
  if (parsed.provider === "amazon") {
    const seller = await amazonVendor(db, input.vendorId);
    // Limit concurrent database work to avoid exhausting the connection pool on preview.
    inspected = [];
    for (const entry of page)
      inspected.push(await inspectAmazon(db, member.partyId, entry, seller));
    if (seller)
      await appendShipmentReview(
        db,
        member.partyId,
        seller.id,
        inspected,
        parsed.rows,
      );
  } else {
    inspected = await inspectEbay(db, member, page);
  }
  const rows = inspected.map(({ entry }) => entry.row);
  const fingerprint = await sha256Hex(
    JSON.stringify([
      member.partyId,
      parsed.provider,
      input.page,
      await sha256Hex(input.csv),
      input.vendorId ?? null,
      inspected.map(({ entry, amazon, ebay }) => [
        entry.row,
        amazon ? entry.row.targetFingerprint : undefined,
        ebay?.inputFingerprint,
      ]),
    ]),
  );
  const preview: OrderExportPreview = {
    provider: parsed.provider,
    page: input.page,
    total: parsed.rows.length,
    rows,
    fingerprint,
  };
  return { preview, inspected };
}

export async function previewOrderExport(
  db: Database,
  member: ImportMember,
  input: OrderExportInput,
) {
  return (await inspectPage(db, member, input)).preview;
}

async function preparedOperation(
  db: Database,
  member: ImportMember,
  operationId: string,
) {
  const [found] = await getDb(db)
    .select({ id: run.id })
    .from(run)
    .where(
      and(
        eq(
          run.clientKey,
          `purchase-import:${member.actor.userId}:${operationId}`,
        ),
        notDeleted(run),
      ),
    )
    .limit(1);
  if (!found) return null;
  const receipt = await readOperation(getDb(db), {
    runId: found.id,
    operationId,
  });
  return receipt?.state === "completed"
    ? preparePurchaseImportOut.parse(receipt.result)
    : null;
}

function selectedPage(
  input: OrderExportCommitInput,
  page: Awaited<ReturnType<typeof inspectPage>>,
) {
  if (page.preview.fingerprint !== input.fingerprint)
    refuse(
      "The preview changed. Preview the current rows again before committing.",
    );
  return input.selected.map(({ key, targetFingerprint }) => {
    const row = page.inspected.find(({ entry }) => entry.row.key === key);
    if (
      !row?.entry.row.selectable ||
      row.entry.row.targetFingerprint !== targetFingerprint
    )
      return refuse("A selected row is no longer eligible. Preview again.");
    return row;
  });
}

async function commitAmazon(
  db: Database,
  member: ImportMember,
  input: OrderExportCommitInput,
  parsed: ReturnType<typeof readExport>,
) {
  const operation = await sha256Hex(
    JSON.stringify([
      input.fingerprint,
      await sha256Hex(input.csv),
      input.page,
      input.vendorId ?? null,
      input.selected,
    ]),
  );
  const operationId = `order-export:${operation}`;
  let prepared = await preparedOperation(db, member, operationId);
  if (!prepared) {
    const selected = selectedPage(
      input,
      await inspectPage(db, member, input, parsed),
    );
    const inspected = selected.map(
      ({ amazon }) =>
        amazon ?? refuse("Select Amazon rows with matching Purchases."),
    );
    prepared = await preparePurchaseImport(
      db,
      {
        _runExecution: { operationId },
        orders: inspected.map(({ order }) => order),
      },
      member.actor,
    );
  }
  if (
    prepared.orders.length !== input.selected.length ||
    prepared.orders.some(
      (row, index) =>
        row.stableOrderId !== input.selected[index]?.key ||
        row.targetFingerprint !== input.selected[index]?.targetFingerprint,
    )
  )
    refuse("A selected Purchase changed during preparation. Preview again.");
  const committed = await commitPurchaseImport(
    db,
    {
      _runExecution: {
        run: prepared.runId,
        operationId: `commit:${operationId}`,
      },
      prepareOperationId: prepared.operationId,
      resolutions: prepared.orders.flatMap((order) =>
        order.lines
          .filter((line) => line.requiresProductResolution)
          .map((line) => ({
            stableOrderId: order.stableOrderId,
            stableLineId: line.stableLineId,
            resolution: {
              kind: "unresolved",
              reason: "CSV item identity has not been reviewed.",
            } as const,
          })),
      ),
    },
    member.actor,
    undefined,
    { route: "order_export" },
  );
  return {
    runId: committed.runId,
    items: committed.items.map(({ stableOrderId, ...item }) => ({
      key: stableOrderId,
      ...item,
    })),
  };
}

async function getEbayReceipt(
  db: Database,
  runId: RunId,
  code: string,
  operationId: string,
) {
  const found = await readOperation(getDb(db), { runId, operationId });
  return found?.state === "completed"
    ? orderExportCommitOut.parse({
        runId: code,
        items: found.result,
      })
    : null;
}

async function commitEbay(
  db: Database,
  member: ImportMember,
  input: OrderExportCommitInput,
  parsed: ReturnType<typeof readExport>,
) {
  const operationId = `report:${await sha256Hex(JSON.stringify([input.fingerprint, await sha256Hex(input.csv), input.page, input.selected]))}`;
  return repositoryTransactionDatabase(db, async (tx) => {
    const query = getDb(tx);
    async function lockScopeOrReplay(
      where: SQL,
      retiredMessage: string,
      requireRow: true,
    ): Promise<
      | {
          kind: "replay";
          replay: NonNullable<Awaited<ReturnType<typeof getEbayReceipt>>>;
        }
      | {
          kind: "scope";
          scope: { id: RunId; shortcode: string; retiredAt: Date | null };
        }
    >;
    async function lockScopeOrReplay(
      where: SQL,
      retiredMessage: string,
      requireRow?: false,
    ): Promise<
      | {
          kind: "replay";
          replay: NonNullable<Awaited<ReturnType<typeof getEbayReceipt>>>;
        }
      | {
          kind: "scope";
          scope: { id: RunId; shortcode: string; retiredAt: Date | null };
        }
      | null
    >;
    async function lockScopeOrReplay(
      where: SQL,
      retiredMessage: string,
      requireRow = false,
    ) {
      const [found] = await query
        .select({
          id: run.id,
          shortcode: run.shortcode,
          retiredAt: run.retiredAt,
        })
        .from(run)
        .where(where)
        .for("no key update");
      if ((requireRow && !found) || found?.retiredAt) refuse(retiredMessage);
      if (!found) return null;
      const replay = await getEbayReceipt(
        tx,
        found.id,
        found.shortcode,
        operationId,
      );
      return replay
        ? { kind: "replay" as const, replay }
        : { kind: "scope" as const, scope: found };
    }
    const existing = await lockScopeOrReplay(
      eq(run.clientKey, ebayRunKey(member)),
      "The settlement evidence Run is retired.",
    );
    if (existing?.kind === "replay") return existing.replay;
    let scope = existing?.scope;
    const selected = selectedPage(
      input,
      await inspectPage(tx, member, input, parsed),
    );
    if (!scope) {
      const id = await ensureRun(tx, member.actor, {
        purpose: "file_import",
        trigger: "manual",
        status: "completed",
        clientKey: ebayRunKey(member),
        notes: "eBay transaction report evidence",
      });
      const created = await lockScopeOrReplay(
        eq(run.id, id),
        "The settlement evidence Run is unavailable.",
        true,
      );
      if (created.kind === "replay") return created.replay;
      scope = created.scope;
      // Another report can establish the evidence run between the preview and the unique run insert.
      selectedPage(input, await inspectPage(tx, member, input, parsed));
    }
    const items = [];
    for (const {
      entry: { row },
      ebay,
    } of selected) {
      if (!ebay)
        return refuse("Select a report row with an exact settlement event.");
      await insertOperation(query, {
        runId: scope.id,
        kind: ebayOperation,
        state: "completed",
        ...ebay,
      });
      items.push({
        key: row.key,
        outcome: "retained" as const,
        purchaseId: null,
        findingCount: 0,
      });
    }
    await insertOperation(query, {
      runId: scope.id,
      operationId,
      kind: "order_export_commit",
      inputFingerprint: input.fingerprint,
      state: "completed",
      result: items,
    });
    await query
      .update(run)
      .set({
        ordersSeen: sql`${run.ordersSeen} + ${items.length}`,
        updatedAt: new Date(),
      })
      .where(eq(run.id, scope.id));
    await recordChange(tx, { kind: "source", categories: ["run"] });
    return { runId: parseShortcodeFor("run", scope.shortcode), items };
  });
}

export async function commitOrderExport(
  db: Database,
  member: ImportMember,
  input: OrderExportCommitInput,
) {
  const parsed = readExport(input.csv);
  return parsed.provider === "amazon"
    ? commitAmazon(db, member, input, parsed)
    : commitEbay(db, member, input, parsed);
}
