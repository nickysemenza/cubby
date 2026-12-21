import type { Entity } from "@cubby/schemas/entity";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { entityManifest } from "@cubby/schemas/entity-manifest";
import type { GeneratedEntityFieldModel } from "@cubby/schemas/entity-projection-types";
import { fieldResult, fieldSource } from "@cubby/schemas/field-envelope";
import { fieldResolutionSchema } from "@cubby/schemas/field-resolution";
import { expenseId, parseEntityId } from "@cubby/schemas/identifiers";
import { inventoryOwnershipMode } from "@cubby/schemas/inventory-ownership";
import { rawExpenseOut } from "@cubby/schemas/work-raw-read";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { loadResetSourceDomainHooks } from "~/server/entity-kernel/plugins";
import { explanationReferenceValues } from "~/server/generic/field-explanation/repo/explanation-reference-values";

const resultSchema = fieldResult(z.json());
type Resolution = NonNullable<
  GeneratedEntityFieldModel["fields"][number]["resolution"]
>;
type ResetPatch = NonNullable<Resolution["reset"]>;
/** The resolution facts a preview presents. */
const previewFacts = fieldResolutionSchema.pick({
  value: true,
  emptyReason: true,
  sourceEntity: true,
});
type PreviewFacts = z.output<typeof previewFacts>;
type ResetResolver = (
  db: Database,
  field: string,
  internalId: string,
  patch: ResetPatch,
) => Promise<PreviewFacts>;

const expenseInheritanceReset: ResetResolver = async (
  db,
  field,
  internalId,
  patch,
) => {
  const { readExpenseById, resolveDraftExpenseFields } =
    await loadResetSourceDomainHooks();
  const row = await readExpenseById(db, expenseId.parse(internalId));
  const draft = rawExpenseOut
    .pick({
      name: true,
      lineKind: true,
      projectId: true,
      productId: true,
      purchaseId: true,
      trade: true,
      costType: true,
    })
    .parse({
      ...row,
      projectId: row.fieldResolutions?.projectId?.storedValue ?? null,
      trade: row.fieldResolutions?.trade?.storedValue ?? null,
      ...patch,
    });
  const resolution = (await resolveDraftExpenseFields(db, draft))[field];
  if (!resolution) throw new Error("Expense reset resolution was not found");
  return resolution;
};

const inventoryOwnershipReset: ResetResolver = async (
  db,
  _field,
  internalId,
  patch,
) => {
  const { inventoryOwnerResetResolution } = await loadResetSourceDomainHooks();
  return inventoryOwnerResetResolution(
    db,
    parseEntityId("inventory", internalId),
    z
      .object({
        ownershipMode: inventoryOwnershipMode,
        ownerLedgerPartyId: z.null(),
      })
      .parse(patch),
  );
};

/** These ports reuse ordinary resolution; declarations choose the source. */
const sources = {
  vendorEvidence: {
    resolution: async (alias: string, field: string) => {
      const { vendorEvidenceFieldResolutionsSql } =
        await loadResetSourceDomainHooks();
      return sql`${vendorEvidenceFieldResolutionsSql(alias)} -> ${field}`;
    },
    mechanism: "computed",
  },
  purchaseEvidence: {
    resolution: async (alias: string, field: string) => {
      const { purchaseEvidenceFieldResolutionsSql } =
        await loadResetSourceDomainHooks();
      return sql`${purchaseEvidenceFieldResolutionsSql(alias)} -> ${field}`;
    },
    mechanism: "default",
  },
  transactionEvidence: {
    resolution: async (alias: string, field: string) => {
      const { financialTransactionEvidenceFieldResolutionsSql } =
        await loadResetSourceDomainHooks();
      return sql`${financialTransactionEvidenceFieldResolutionsSql(alias)} -> ${field}`;
    },
    mechanism: "default",
  },
  expenseInheritance: {
    resolve: expenseInheritanceReset,
    mechanism: "default",
  },
  expenseCategory: {
    resolution: async (alias: string, _field: string) => {
      const { expenseSpendingCategoryResolutionSql } =
        await loadResetSourceDomainHooks();
      // A suggestion is not a fallback: an accepted one must not read as a
      // redundant override of itself.
      return expenseSpendingCategoryResolutionSql(alias, {
        withoutSuggestions: true,
      });
    },
    mechanism: "default",
  },
  inventoryOwnership: {
    resolve: inventoryOwnershipReset,
    mechanism: "default",
  },
  inventoryAcquisitionPurchase: {
    resolve: async (db, _field, internalId) => {
      const { inventoryAcquisitionPurchaseResetResolution } =
        await loadResetSourceDomainHooks();
      return inventoryAcquisitionPurchaseResetResolution(
        db,
        parseEntityId("inventory", internalId),
      );
    },
    mechanism: "default",
  },
  // Live Expense and kit history; services have no reset to preview.
  productPrice: {
    value: async (alias: string) => {
      const { effectiveProductPriceSql } = await loadResetSourceDomainHooks();
      return sql.raw(effectiveProductPriceSql(alias));
    },
    mechanism: "computed",
  },
  recipeYield: {
    value: async (alias: string) => {
      const { effectiveRecipeServingsSql } = await loadResetSourceDomainHooks();
      return effectiveRecipeServingsSql(alias);
    },
    mechanism: "computed",
  },
} as const satisfies Record<
  NonNullable<Resolution["resetSource"]>,
  { mechanism: "computed" | "default" } & (
    | { resolution: (alias: string, field: string) => Promise<SQL> }
    | { value: (alias: string) => Promise<SQL> }
    | { resolve: ResetResolver }
  )
>;

/** A SQL port's resolution facts over the reset row. */
async function sqlPreviewFacts(
  source: (typeof sources)[keyof typeof sources],
  field: string,
): Promise<SQL> {
  if ("resolution" in source) return source.resolution("reset_row", field);
  if ("value" in source)
    return sql`jsonb_build_object('value', to_jsonb(${await source.value("reset_row")}), 'sourceEntity', NULL)`;
  throw new Error("Reset source has no SQL resolution");
}

/** Apply the ordinary reset patch to a typed row without writing any data. */
export async function declaredResetPreview(
  db: Database,
  entity: Entity,
  field: string,
  internalId: string,
): Promise<z.output<typeof resultSchema> | null> {
  const declaration: Resolution | null | undefined = entityFieldModels[
    entity
  ].fields.find((entry) => entry.key === field)?.resolution;
  if (!declaration?.resetSource) return null;
  const source = sources[declaration.resetSource];
  const { dbTable, softDelete } = entityManifest[entity];
  if (!dbTable) throw new Error("Reset source requires a stored entity");
  const table = sql.identifier(dbTable);
  const resolution =
    "resolve" in source
      ? await source.resolve(db, field, internalId, declaration.reset ?? {})
      : await (async () => {
          const rows = await repositoryQueries(db).execute(
            sql`SELECT
    ${await sqlPreviewFacts(source, field)} AS resolution
    FROM ${table} AS reset_original
    CROSS JOIN LATERAL jsonb_populate_record(NULL::${table},
      to_jsonb(reset_original) || ${JSON.stringify(declaration.reset)}::jsonb) AS reset_row
    WHERE reset_original.id = ${internalId}::uuid
      ${softDelete ? sql`AND ${notDeleted("reset_original")}` : sql``}`,
            "objects",
          );
          if (!rows[0]) throw new Error("Reset preview record was not found");
          return previewFacts.parse(rows[0].resolution);
        })();
  const [publicValue] = await explanationReferenceValues(db, [
    { value: resolution.value, source: resolution.sourceEntity },
  ]);
  const current = z
    .object({
      value: z.json(),
      source: fieldSource.nullable(),
    })
    .parse(publicValue);
  return resultSchema.parse({
    kind: "live",
    decision: {
      outcome:
        current.value === null
          ? { kind: "empty", reason: resolution.emptyReason ?? "unset" }
          : { kind: "value", value: current.value },
      provenance: current.source
        ? { kind: "inherited", source: current.source }
        : current.value === null
          ? null
          : source.mechanism === "computed"
            ? { kind: "computed" }
            : { kind: "default", source: null },
    },
  });
}
