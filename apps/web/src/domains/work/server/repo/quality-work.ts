import {
  dataCheckMessage,
  dataChecksByEntity,
  scoredEntities,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { entitySummary } from "@cubby/schemas/entity-summary";
import { and, getTableColumns, sql, type SQL } from "drizzle-orm";

import { workAcceptedOrderOwners } from "~/domains/purchase/server/repo/work-owners";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { liveQualityRow } from "~/server/generic/data-quality/repo/registry";
import {
  qualityPublicationRead,
  recordScope,
  selectWorkGapCandidates,
} from "~/server/generic/work-queue/repo/work-declarations";
import type { WorkSource } from "~/server/generic/work-queue/repo/work-source";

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
  ledgerTransfer: "parties",
} as const satisfies Record<
  ScoredEntity,
  "shared" | "self" | "owner" | "parties" | keyof typeof workRecordOwners
>;

function qualityRouting(entity: ScoredEntity, id: SQL) {
  const authority = visibility[entity];
  if (authority === "shared")
    return { shared: true, owners: sql`ARRAY[]::uuid[]` };
  if (authority === "self") return { owners: sql`ARRAY[${id}]` };
  if (authority === "owner")
    return { owners: sql`ARRAY["Device"."ledgerPartyId"]` };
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
    if (!checks.length) return [];
    const { table } = storedEntryFor(entity);
    const columns = getTableColumns(table);
    const label = entitySummary[entity].singular;
    const name =
      columns.name ?? columns.title ?? columns.displayLabel ?? columns.merchant;
    const id = sql`${table.shortcode}`;
    const facts =
      entity === "expense" ||
      entity === "purchase" ||
      entity === "financialTransaction" ||
      entity === "run"
        ? recordFacts[entity]
        : undefined;
    const authority = visibility[entity];
    const source: WorkSource = {
      id: "quality:" + entity,
      family: "research",
      executor: "agent",
      entity,
      link: { kind: "record" },
      inputLabel: label + " quality checks",
      carriesGaps: true,
      setBased: true,
      reasons: checks.map((check) => ({
        key: check,
        check,
        label: dataCheckMessage[check],
      })),
      candidates: async (db, scope) => {
        const readGap = qualityPublicationRead(scope, entity, checks);
        return selectWorkGapCandidates(db, source, {
          table,
          readGap,
          where: and(liveQualityRow(table), recordScope(scope, id)),
          ctes:
            authority === "purchase" ||
            authority === "expense" ||
            authority === "image"
              ? [workAcceptedOrderOwners]
              : undefined,
          columns: {
            entity,
            id,
            name: name
              ? sql`coalesce(nullif(${name}::text,''),${label})`
              : sql`${label}::text`,
            ...qualityRouting(entity, sql`${table.id}`),
            amount: facts?.amount,
            date: facts?.date,
          },
        });
      },
    };
    return [source];
  });
}
