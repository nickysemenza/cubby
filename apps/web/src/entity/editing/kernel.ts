import type { EntityFieldModel } from "@cubby/schemas/entity-fields";
import type { QueryClient } from "@tanstack/react-query";

import type { EntityEditValueBag } from "~/entity/editing/value-schema";
import { entityMetadata } from "~/entity/metadata";

import { collectionDraft, collectionEditSchema } from "./collection-edit";
import { getEntityEditDefinition } from "./definitions";
import type {
  EditableEntity,
  EntityEditAccess,
  EntityEditBuildResult,
  EntityEditContext,
  EntityEditDefinition,
  EntityEditIntentDefinition,
  EntityEditIssue,
  EntityEditOperationDefinition,
  EntityEditRecord,
  EntityEditValueSource,
  RuntimeEntityEditRequest,
} from "./types";
import { entityEditValueBagSchema } from "./value-schema";

const EMPTY_CONTEXT: EntityEditContext = {};
type EntityEditDefaultsFactory = (
  context: EntityEditContext,
) => Readonly<EntityEditValueBag>;
const isDefaultsFactory = (
  value: EntityEditIntentDefinition<
    EditableEntity,
    EntityEditRecord
  >["defaults"],
): value is EntityEditDefaultsFactory => typeof value === "function";

interface ResolvedEntityEdit<E extends EditableEntity = EditableEntity> {
  definition: EntityEditDefinition<E, EntityEditRecord>;
  fieldModel: EntityFieldModel;
  operation: EntityEditOperationDefinition<E, EntityEditRecord>;
  intentDefinition: EntityEditIntentDefinition<E, EntityEditRecord>;
  intent: string;
  fields: EntityEditDefinition<E, EntityEditRecord>["fields"];
  context: EntityEditContext;
}

const issue = (message: string): EntityEditIssue => ({
  message,
  source: "client",
});

const denied = (
  access: Exclude<EntityEditAccess, { mode: "editable" }>,
): EntityEditIssue => issue(access.reason);

/** Resolve all declarative choices before draft creation or mutation work. */
export function resolveEntityEdit<E extends EditableEntity>(
  queryClient: QueryClient,
  request: RuntimeEntityEditRequest<E>,
): ResolvedEntityEdit<E> | { issues: readonly EntityEditIssue[] } {
  const definition = getEntityEditDefinition(queryClient, request.entity);
  const operation = definition.operations[request.operation];
  if (!operation) {
    return {
      issues: [
        issue(`${request.entity} does not support ${request.operation}.`),
      ],
    };
  }

  const intent = request.intent ?? operation.defaultIntent;
  const intentDefinition = operation.intents[intent];
  if (!intentDefinition) {
    return {
      issues: [
        issue(
          `${request.entity} does not support the ${intent} ${request.operation} intent.`,
        ),
      ],
    };
  }

  const presented = request.presentedIntents;
  const intentFields = presented
    ? Object.hasOwn(presented, intent)
      ? presented[intent]
      : undefined
    : intentDefinition.fields;
  if (!intentFields) {
    return {
      issues: [issue("This edit is unavailable for the current record.")],
    };
  }
  const unsupported = presented
    ? intentFields.filter((field) => !intentDefinition.fields.includes(field))
    : [];
  if (unsupported.length > 0) {
    return {
      issues: [
        issue(
          `This version of Cubby cannot edit these fields: ${unsupported.join(", ")}.`,
        ),
      ],
    };
  }
  const scopedFields = request.fieldScope
    ? intentFields.filter((field) => field === request.fieldScope)
    : intentFields;
  const fieldModel = entityMetadata(queryClient, request.entity).fields;
  const byId = new Map(definition.fields.map((field) => [field.id, field]));
  const modelFieldsByKey = new Map(
    fieldModel?.fields.map((field) => [field.key, field]) ?? [],
  );
  const hasCollectionControl = scopedFields.some(
    (key) =>
      byId.has(key) && Boolean(modelFieldsByKey.get(key)?.collection?.primary),
  );
  const requestedFields =
    request.operation === "update" && hasCollectionControl
      ? scopedFields.filter(
          (key) =>
            modelFieldsByKey.get(key)?.control?.renderer !== "upc-lookup",
        )
      : scopedFields;
  if (request.fieldScope && requestedFields.length === 0) {
    return {
      issues: [
        issue(
          `${request.entity} does not expose ${request.fieldScope} in the ${intent} ${request.operation} intent.`,
        ),
      ],
    };
  }
  const fields = requestedFields.map((fieldId) => byId.get(fieldId));
  const missing = requestedFields.filter((_, index) => !fields[index]);
  if (missing.length > 0) {
    return {
      issues: [
        issue(
          `${request.entity}'s ${request.surface} surface references missing fields: ${missing.join(", ")}.`,
        ),
      ],
    };
  }

  return {
    definition,
    fieldModel,
    operation,
    intentDefinition,
    intent,
    fields: fields.filter(
      (
        field,
      ): field is EntityEditDefinition<E, EntityEditRecord>["fields"][number] =>
        field !== undefined,
    ),
    context: request.context ?? EMPTY_CONTEXT,
  };
}

export function isResolvedEntityEdit<E extends EditableEntity>(
  value: ResolvedEntityEdit<E> | { issues: readonly EntityEditIssue[] },
): value is ResolvedEntityEdit<E> {
  return "definition" in value;
}

/** Build one stable initial-value bag for a selected semantic surface. */
export function initialEntityEditValues<E extends EditableEntity>(
  resolved: ResolvedEntityEdit<E>,
  request: RuntimeEntityEditRequest<E>,
): EntityEditValueBag {
  const intent = resolved.intentDefinition;
  const defaults = isDefaultsFactory(intent.defaults)
    ? intent.defaults(resolved.context)
    : (intent.defaults ?? {});
  const values: EntityEditValueBag = {
    ...Object.fromEntries(
      resolved.fields.map((field) => [
        field.id,
        field.initial({
          operation: request.operation,
          intent: resolved.intent,
          surface: request.surface,
          record: request.record,
          context: resolved.context,
        }),
      ]),
    ),
    ...defaults,
  };
  // A seed only exists when a caller explicitly supplied one, so every
  // operation merges it unconditionally rather than requiring per-intent
  // opt-in.
  Object.assign(values, request.seed);
  return values;
}

/**
 * Normalize and validate all selected semantic fields, then let the entity
 * intent build its server command. A reviewed rebase can restrict which
 * fields contribute patches while still validating against the entire form.
 */
export async function buildEntityEdit<E extends EditableEntity>(
  resolved: ResolvedEntityEdit<E>,
  request: RuntimeEntityEditRequest<E>,
  values: EntityEditValueSource<E>,
  patchFields?: ReadonlySet<string>,
): Promise<EntityEditBuildResult<E>> {
  const parsedValues = entityEditValueBagSchema.parse(values);
  const intent = resolved.intentDefinition;
  const operationAccess = intent.access({
    surface: request.surface,
    record: request.record,
    context: resolved.context,
  });
  if (operationAccess.mode !== "editable") {
    return { ok: false, issues: [denied(operationAccess)] };
  }

  const normalized: EntityEditValueBag = {};
  const issues: EntityEditIssue[] = [];
  const patches: object[] = [];
  const patchKeys = new Set<string>();

  for (const field of resolved.fields) {
    const fieldAccess = field.access({
      operation: request.operation,
      intent: resolved.intent,
      surface: request.surface,
      record: request.record,
      context: resolved.context,
    });
    if (fieldAccess.mode !== "editable") {
      issues.push({ ...denied(fieldAccess), field: field.id });
      continue;
    }
    try {
      let value = parsedValues[field.id];
      const model = resolved.fieldModel?.fields.find(
        (model) => model.key === field.id,
      );
      const collection =
        model && "collection" in model ? model.collection : undefined;
      if (collection && "primary" in collection && collection.primary) {
        const local = collectionEditSchema.safeParse(value);
        if (
          local.success &&
          local.data.collectionEdit.creating !==
            (request.operation === "create")
        )
          throw new Error("Collection draft mode does not match this edit.");
        if (!local.success && Array.isArray(value)) {
          if (request.operation === "update")
            throw new Error(
              "Use explicit collection row actions to update identifiers.",
            );
          value = collectionDraft(value, true);
        }
      }
      normalized[field.id] = field.normalize(value);
    } catch (error) {
      issues.push({
        field: field.id,
        message: error instanceof Error ? error.message : String(error),
        source: "client",
      });
    }
  }

  for (const field of resolved.fields) {
    if (!(field.id in normalized)) continue;
    issues.push(
      ...field.validate({
        value: normalized[field.id],
        values: normalized,
        record: request.record,
        context: resolved.context,
      }),
    );
  }
  issues.push(
    ...(intent.validate?.({
      values: normalized,
      record: request.record,
      context: resolved.context,
      surface: request.surface,
    }) ?? []),
  );
  if (issues.length > 0) return { ok: false, issues };

  for (const field of resolved.fields) {
    if (patchFields && !patchFields.has(field.id)) continue;
    const patch = field.toPatch({
      value: normalized[field.id],
      operation: request.operation,
      intent: resolved.intent,
      surface: request.surface,
      record: request.record,
      context: resolved.context,
    });
    if (!patch) continue;
    for (const key of Object.keys(patch)) {
      if (patchKeys.has(key)) {
        return {
          ok: false,
          issues: [
            issue(
              `${request.entity}'s ${resolved.intent} intent has conflicting patch contributors for ${key}.`,
            ),
          ],
        };
      }
      patchKeys.add(key);
    }
    patches.push(patch);
  }

  const patch = Object.assign({}, ...patches);
  if (
    request.operation === "create" &&
    request.entity === "financialTransaction" &&
    typeof parsedValues.expectedPurchaseRevision === "string" &&
    parsedValues.expectedPurchaseRevision.trim().length > 0
  ) {
    patch.expectedPurchaseRevision =
      parsedValues.expectedPurchaseRevision.trim();
  }
  const result = await intent.build({
    record: request.record,
    patch,
    context: resolved.context,
  });
  if (
    result.ok &&
    result.command.operation === "update" &&
    request.expectedRevision !== undefined
  ) {
    return {
      ...result,
      command: {
        ...result.command,
        expectedRevision: request.expectedRevision,
      },
    };
  }
  return result;
}
