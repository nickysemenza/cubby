import type { Entity } from "@cubby/schemas/entity";
import { entityFieldModels } from "@cubby/schemas/entity-fields";

import { entityMetadataLoaders } from "~/server/entity-kernel/metadata/loaders";

// The installed full native editor also owns these controls and their inputs.
// Browser intents can omit them or place them in a separate form. The native
// catalog still decides how to render each key, including existing web handoffs.
const sharedNativeFields: Partial<Record<Entity, readonly string[]>> = {
  expense: ["purchaseId"],
  financialAccount: ["ledgerPartyId"],
  financialTransaction: ["allocations"],
  inventory: ["sourcePurchaseId"],
  ledgerTransfer: ["evidenceTransactionIds"],
  purchase: ["pendingImageIds"],
  recipe: ["meta", "yield", "servings", "pendingImageIds"],
  task: ["parentTaskId"],
};

const nativeCreateFields: Partial<Record<Entity, readonly string[]>> = {
  meal: ["recipes"],
  productCategory: ["parentId", "spendingCategoryMode", "spendingCategoryId"],
  vendor: ["spendingProfile", "defaultSpendingCategoryId"],
};

const nativeUpdateFields: Partial<Record<Entity, readonly string[]>> = {
  purchase: ["removeImageIds", "imageOrder"],
  recipe: ["removeImageIds", "imageOrder"],
  task: ["blockedByIds"],
};

// These installed update forms have no browser edit intent.
const nativeOnlyUpdateFields: Partial<Record<Entity, readonly string[]>> = {
  cookbook: ["name", "author", "subjects"],
  image: [
    "filename",
    "useOriginal",
    "source",
    "sourcePageUrl",
    "sourceAssetUrl",
    "sourceName",
    "capturedAt",
    "capturedByPartyId",
  ],
};

export async function nativeEditorFields(
  entity: Entity,
  operation: "create" | "update",
): Promise<string[] | undefined> {
  const { editIntents, summary } = await entityMetadataLoaders[entity]();
  const intent = editIntents?.[operation].includes("full") ? "full" : operation;
  const declared = editIntents?.[operation].includes(intent)
    ? editIntents.fields[intent]
    : operation === "update"
      ? nativeOnlyUpdateFields[entity]
      : undefined;
  if (!declared) return undefined;
  const additions =
    operation === "create" ? nativeCreateFields : nativeUpdateFields;
  const writable = entityFieldModels[entity][operation];
  const keys = [
    ...new Set([
      ...declared,
      ...(sharedNativeFields[entity] ?? []),
      ...(additions[entity] ?? []),
    ]),
  ].filter((key) => writable.includes(key));

  // Native renders consecutive fields as one section. Keep first appearance
  // and within-section order, including controls added only on Apple.
  const sections = new Map<string, string[]>();
  for (const key of keys) {
    const id =
      summary.edit.sections.find((section) => section.fields.includes(key))
        ?.id ?? "main";
    const fields = sections.get(id);
    if (fields) fields.push(key);
    else sections.set(id, [key]);
  }
  return [...sections.values()].flat();
}
