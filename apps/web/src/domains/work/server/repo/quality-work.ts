import {
  dataCheckMessage,
  dataCheckFacet,
  dataChecksByEntity,
  scoredEntities,
  type DataCheck,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { entitySummary } from "@cubby/schemas/entity-summary";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { workExecutor } from "@cubby/schemas/work-queue";
import { and, getTableColumns, sql, type SQL } from "drizzle-orm";

import { memberHoldsProductLink } from "~/domains/expense/server/repo/product-link-hold";
import { isPlannedPurchase } from "~/domains/purchase/server/repo/work-deferral";
import { workAcceptedOrderOwners } from "~/domains/purchase/server/repo/work-owners";
import { statementWorkOwners } from "~/domains/transaction-import/server/repo/work-sources";
import { vendorAccountLabelSql } from "~/server/db/computed/vendor-account-label";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, expense, qualitySnapshot, vendor } from "~/server/db/schema";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import {
  canWaitForEvidence,
  waitingQualitySql,
} from "~/server/generic/data-quality/repo/exception-reasons";
import { liveQualityRow } from "~/server/generic/data-quality/repo/registry";
import { currentQualityException } from "~/server/generic/data-quality/repo/sql";
import {
  qualityPublicationRead,
  waitingRecordChecks,
  recordScope,
  selectWorkGapCandidates,
} from "~/server/generic/work-queue/repo/work-declarations";
import {
  selectWorkCandidates,
  type WorkSource,
} from "~/server/generic/work-queue/repo/work-source";

import { recordFacts } from "./record-facts";
import { workRecordOwners } from "./record-owners";

// Never infer household access just because a new table has a quality score.
const visibility = {
  product: "shared",
  recipe: "shared",
  ingredient: "shared",
  cookbook: "shared",
  location: "shared",
  inventory: "shared",
  meal: "shared",
  project: "shared",
  task: "shared",
  vendor: "shared",
  vendorAccount: "vendorAccount",
  planting: "shared",
  gardenEntry: "shared",
  productCategory: "shared",
  plant: "shared",
  spendingCategory: "shared",
  purchase: "purchase",
  expense: "expense",
  financialAccount: "financialAccount",
  financialTransaction: "financialTransaction",
  image: "image",
  run: "run",
  email: "email",
  imageJob: "image",
  shipment: "purchase",
  ledgerParty: "self",
  device: "owner",
  transactionImport: "statement",
  sourceTransactionRecord: "statement",
  deviceInstall: "install",
  shopOrder: "owner",
  ledgerTransfer: "parties",
  wishlistItem: "shared",
  price: "shared",
  artist: "shared",
  place: "shared",
  outing: "shared",
  inventorySet: "inventorySet",
} as const satisfies Record<
  ScoredEntity,
  | "shared"
  | "statement"
  | "install"
  | "self"
  | "owner"
  | "parties"
  | keyof typeof workRecordOwners
>;

// Catalog rows are shared, but some checks apply only after a private
// purchase. Only explain independent facts alongside another open check.
// The research views already restrict their details to the same predicate.
const sharedCatalogDetails: Partial<
  Record<ScoredEntity, readonly DataCheck[]>
> = {
  product: [
    "product_name",
    "product_image",
    "product_cutout",
    "product_display_image",
  ],
  vendor: ["vendor_display_image", "vendor_order_evidence_conflict"],
};

/** Household scores can include another member's private source or tender. */
export const canShowResearchScore = (entity: ScoredEntity) =>
  visibility[entity] === "shared" && !sharedCatalogDetails[entity];

function qualityRouting(entity: ScoredEntity, id: SQL) {
  const authority = visibility[entity];
  if (authority === "shared")
    return { shared: true, owners: sql`ARRAY[]::uuid[]` };
  if (authority === "self") return { owners: sql`ARRAY[${id}]` };
  if (authority === "statement")
    return {
      owners: statementWorkOwners(
        entity === "transactionImport"
          ? "transactionImport"
          : "sourceTransactionRecord",
        id,
      ),
    };
  if (authority === "install")
    return {
      owners: sql`ARRAY[(SELECT d."ledgerPartyId" FROM "Device" d WHERE d.id="DeviceInstall"."deviceId" AND ${notDeleted("d")})]`,
    };
  if (authority === "owner")
    return {
      owners:
        entity === "shopOrder"
          ? sql`ARRAY["ShopOrder"."ledgerPartyId"]`
          : sql`ARRAY["Device"."ledgerPartyId"]`,
    };
  if (authority === "parties")
    return {
      owners: sql`ARRAY["LedgerTransfer"."fromPartyId","LedgerTransfer"."toPartyId"]`,
    };
  const subject =
    entity === "imageJob"
      ? sql`"ImageProcessingJob"."imageId"`
      : entity === "shipment"
        ? sql`"Shipment"."purchaseId"`
        : id;
  const policy = workRecordOwners[authority];
  const owners = policy.source(subject);
  if (authority === "image")
    return {
      // Only an explicitly shared representative may have no source owner.
      owners: sql`coalesce(nullif(${owners}, ARRAY[]::uuid[]),ARRAY[NULL::uuid])`,
      shared: workRecordOwners.image.shared(subject),
    };
  return { owners };
}

function qualityRecordName(entity: ScoredEntity) {
  const columns = getTableColumns(storedEntryFor(entity).table);
  const label = entitySummary[entity].singular;
  if (entity === "purchase")
    return sql`coalesce(nullif(${purchase.displayLabel}, ''),
      (SELECT ${vendor.name} FROM ${vendor}
       WHERE ${vendor.id} = ${purchase.vendorId} AND ${notDeleted(vendor)}), ${label})`;
  const name =
    columns.name ??
    columns.title ??
    columns.displayLabel ??
    columns.displayName ??
    columns.merchant;
  return entity === "vendorAccount"
    ? vendorAccountLabelSql
    : name
      ? sql`coalesce(nullif(${name}::text,''),${label})`
      : sql`${label}::text`;
}

/** History still needs this member's current record authority. */
export function researchHistoryRecords(
  party: LedgerPartyId,
  entityFilter?: string,
) {
  const queries = scoredEntities
    .filter((entity) => !entityFilter || entity === entityFilter)
    .map((entity) => {
      const { table, rulesVersion } = storedEntryFor(entity);
      const id = sql`${table.id}`;
      const { shared, owners } = qualityRouting(entity, id);
      const visible = sql`${shared ?? false} OR
        (cardinality(${owners}) > 0 AND (${party}::uuid = ALL(${owners})))`;
      return sql`SELECT ${entity}::text AS entity, ${table.shortcode} AS id,
        ${qualityRecordName(entity)} AS name, targets.last_attempt
        FROM research_targets targets JOIN ${table} ON ${table.id} = targets."entityId"
        WHERE targets.entity = ${entity} AND ${liveQualityRow(table)} AND (${visible})
          AND EXISTS (SELECT FROM ${qualitySnapshot}
            WHERE ${qualitySnapshot.entityId} = ${table.id}
              AND ${qualitySnapshot.kind} = ${entity}
              AND ${qualitySnapshot.rulesVersion} = ${rulesVersion})`;
    });
  return queries.length
    ? sql`WITH ${sql.identifier(workAcceptedOrderOwners.name)}
    AS MATERIALIZED (${workAcceptedOrderOwners.sql})
    ${sql.join(queries, sql` UNION ALL `)}`
    : sql`SELECT NULL::text AS entity, NULL::text AS id, NULL::text AS name,
      NULL::timestamp AS last_attempt WHERE false`;
}

const productLinkCheck = (check: DataCheck) =>
  check === "expense_product_resolution" || check === "expense_quantity";
const expenseHolds: NonNullable<WorkSource["assessmentHolds"]> = async (
  db,
  ids,
) => {
  const held = await repositoryQueries(db)
    .select({ code: expense.shortcode })
    .from(expense)
    .where(
      and(
        notDeleted(expense),
        sql`${expense.id}=ANY(${uuidArrayParam(ids)})`,
        memberHoldsProductLink,
      ),
    );
  const codes = new Set<string>(held.map((row) => row.code));
  return (code, check) => codes.has(code) && productLinkCheck(check);
};

/** Each assessment belongs to one Work reason. Preserve existing specialist
 * routing and derive the remaining memberships directly from the evaluator. */
export function qualityWorkSources(
  existing: readonly WorkSource[],
): WorkSource[] {
  return scoredEntities.flatMap((entity): WorkSource[] => {
    const routed = new Set(
      existing
        .filter((source) => source.entity === entity)
        .flatMap((source) => source.reasons.map((reason) => reason.check)),
    );
    const checks = dataChecksByEntity[entity].options.filter(
      (check) => !routed.has(check),
    );
    const parked = dataChecksByEntity[entity].options.filter((check) =>
      canWaitForEvidence(check),
    );
    if (!checks.length && !parked.length) return [];
    const entry = storedEntryFor(entity);
    const { table } = entry;
    const label = entitySummary[entity].singular;
    const id = sql`${table.shortcode}`;
    const facts =
      entity === "expense" ||
      entity === "purchase" ||
      entity === "financialTransaction" ||
      entity === "run"
        ? recordFacts[entity]
        : undefined;
    const authority = visibility[entity];
    const common = {
      entity,
      family: "research",
      link: { kind: "record" },
      carriesGaps: true,
      setBased: true,
      ...(entity === "expense" && { assessmentHolds: expenseHolds }),
    } as const;
    const ctes =
      authority === "purchase" ||
      authority === "expense" ||
      authority === "image"
        ? [workAcceptedOrderOwners]
        : undefined;
    const fields = {
      entity,
      id,
      name: qualityRecordName(entity),
      ...qualityRouting(entity, sql`${table.id}`),
      amount: facts?.amount,
      date: facts?.date,
    };
    // A source owner can research their receipt. Reconciling the payment
    // also requires authority over every account funding that order.
    const scopedFields = (tender: boolean) =>
      tender
        ? {
            ...fields,
            owners: workRecordOwners.purchase.tender(sql`${table.id}`),
          }
        : fields;
    // Paperwork reconciles against posted refunds as well as invoice totals.
    const requiresTender = (check: (typeof checks)[number]) =>
      entity === "purchase" &&
      (check === "paperwork_mismatch" ||
        dataCheckFacet[check] === "settlement");
    // Explanations inherit the same authority boundary as candidate selection.
    const assessmentChecks = (tender: boolean) =>
      sharedCatalogDetails[entity] ??
      dataChecksByEntity[entity].options.filter(
        (check) => requiresTender(check) === tender,
      );
    const scopedSource = (
      keys: typeof checks,
      tender: boolean,
      held = false,
    ): WorkSource[] => {
      if (!keys.length) return [];
      const planned =
        entity === "purchase" ? isPlannedPurchase(purchase) : undefined;
      const source: WorkSource = {
        ...common,
        assessmentChecks: assessmentChecks(tender),
        id: held
          ? "waiting:expense-product"
          : (tender ? "quality-settlement:" : "quality:") + entity,
        preserveReason: held,
        executor: planned
          ? "dynamic"
          : entity === "inventorySet"
            ? "human"
            : held || entity === "deviceInstall"
              ? "external"
              : "agent",
        ...(planned && { executors: ["agent", "external"] as const }),
        inputLabel: label + " quality checks",
        reasons: keys.map((check) => ({
          key: check,
          check,
          label: dataCheckMessage[check],
        })),
        candidates: async (db, scope) => {
          const readGap = qualityPublicationRead(
            scope,
            entity,
            keys,
            keys,
            entity === "expense" && !held
              ? (check) =>
                  productLinkCheck(check)
                    ? sql`NOT ${memberHoldsProductLink}`
                    : undefined
              : undefined,
          );
          return selectWorkGapCandidates(db, source, {
            table,
            readGap,
            where: and(
              liveQualityRow(table),
              recordScope(scope, id),
              held ? memberHoldsProductLink : undefined,
            ),
            ctes,
            columns: {
              ...scopedFields(tender),
              ...(held &&
                scope.memberPartyId && {
                  shared: sql`cardinality(${fields.owners}) = 0`,
                }),
              // An empty roster admits household work. A broken binding
              // contains NULL instead, and payment still needs an owner.
              ...(planned &&
                !tender &&
                scope.memberPartyId && {
                  shared: sql`CASE WHEN ${planned} THEN cardinality(${fields.owners}) = 0 ELSE false END`,
                }),
              ...(planned && {
                executor: sql`CASE WHEN ${planned} THEN ${workExecutor.enum.external} ELSE ${workExecutor.enum.agent} END`,
              }),
            },
            ...(held && {
              reason: sql`'A member left the Product unlinked. Linking can resume when that decision is released. ' || ${readGap.columns.reason}`,
            }),
            ...(planned && {
              reason: sql`CASE WHEN ${planned} THEN 'This purchase is still planned. ' ELSE '' END || ${readGap.columns.reason}`,
            }),
          });
        },
      };
      return [source];
    };
    // Group waits only within one authority. A source owner may see
    // the itemization wait without seeing a different payer's evidence.
    const waitingSource = (
      keys: typeof parked,
      tender: boolean,
    ): WorkSource[] => {
      if (!keys.length) return [];
      const waiting: WorkSource = {
        ...common,
        assessmentChecks: assessmentChecks(tender),
        id: (tender ? "waiting:settlement:" : "waiting:") + entity,
        executor: "external",
        preserveReason: true,
        inputLabel: label + " awaiting evidence",
        reasons: keys.map((check) => ({
          key: check,
          check,
          label: dataCheckMessage[check],
        })),
        candidates: async (db, scope) => {
          if (scope.memberWorkOnly) return null;
          const active = waitingRecordChecks(scope);
          const live =
            scope.record?.quality && !scope.visiblePurchase
              ? keys.filter((check) => active.has(check))
              : undefined;
          if (live && !live.length) return null;
          // Live checks can reopen before the derived publisher runs. Use their
          // evidence fence here too or the same check appears in both states.
          const predicates = entry.liveChecks?.(table, scope.visiblePurchase);
          const cases = keys.flatMap((check) => {
            const verdict = predicates?.[check];
            return verdict
              ? [
                  sql`WHEN ${check} THEN (${verdict})=${entityQualityCheckState.enum.gap}`,
                ]
              : [];
          });
          const published = sql`q."rulesVersion"=${entry.rulesVersion} AND q.checks->>"DataException"."check"=${entityQualityCheckState.enum.waived}`;
          const waitingNow = cases.length
            ? sql`CASE WHEN "DataException"."check"=ANY(${textArrayParam(keys.filter((check) => predicates?.[check]))})
            THEN ${currentQualityException(scope.visiblePurchase)} AND CASE "DataException"."check" ${sql.join(cases, sql` `)} ELSE false END
            ELSE ${published} END`
            : published;
          const receipts = sql`(
          SELECT "DataException"."entityId", array_agg("DataException"."check" ORDER BY "DataException"."check") AS checks
          FROM "DataException"
          ${!live && cases.length ? sql`JOIN ${table} ON ${table.id}="DataException"."entityId"` : sql``}
          ${live ? sql`` : sql`LEFT JOIN "QualitySnapshot" q ON q."entityId"="DataException"."entityId" AND q.kind="DataException"."entityKind"`}
          WHERE "DataException"."entityKind"=${entity} AND ${waitingQualitySql(sql`"DataException"`)}
          AND "DataException"."check"=ANY(${textArrayParam(live ?? keys)})
          AND ${live ? sql`"DataException"."entityId"=${scope.record?.entityId}::uuid` : waitingNow}
          GROUP BY "DataException"."entityId"
        ) AS parked`;
          return {
            ctes,
            query: selectWorkCandidates(db, waiting, {
              ...scopedFields(tender),
              reason:
                "Waiting for new evidence or a decision before researching again.",
              reasonKeys: sql`parked.checks`,
            })
              .from(table)
              .innerJoin(receipts, sql`parked."entityId"=${table.id}`)
              .where(and(liveQualityRow(table), recordScope(scope, id))),
          };
        },
      };
      return [waiting];
    };
    return [
      ...scopedSource(
        checks.filter((check) => !requiresTender(check)),
        false,
      ),
      ...scopedSource(checks.filter(requiresTender), true),
      ...scopedSource(checks.filter(productLinkCheck), false, true),
      ...waitingSource(
        parked.filter((check) => !requiresTender(check)),
        false,
      ),
      ...waitingSource(parked.filter(requiresTender), true),
    ];
  });
}
