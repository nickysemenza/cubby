import type { Entity } from "@cubby/schemas/entity";
import {
  isCollectionPatch,
  type ValueCollectionPatch,
  valueCollectionPatch,
} from "@cubby/schemas/entity-collection";
import {
  type EntityFieldModel,
  entityFieldModels,
} from "@cubby/schemas/entity-fields";
import { entityInspectorMetadata } from "@cubby/schemas/entity-manifest";
import type { StructuredValueSchema } from "@cubby/schemas/structured-value-schema";
import { structuredValueSchemas } from "@cubby/schemas/structured-value-schemas";
import { z } from "zod";

import { project, wireValue } from "~/entity/editing/structured-value";
import { readPathValue } from "~/entity/read-path";
import { isShortcodeEntity } from "~/server/entity-kernel/repo/entity-identity";
import { createAppError } from "~/server/errors/app-error";
import { selectedListProjection } from "~/server/generic/list/repo/list-projection";
import { validateListReadRows } from "~/server/generic/list/repo/list-read-schema";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

import type {
  EntityBindingSchemas,
  EntityKernelContext,
  EntityKernelCoreBinding,
} from "./adapter";
import type { EntityKernelEntity } from "./contracts";
import { readMutationReceiptFields } from "./repo/mutation-receipt";

/**
 * Apply `{op, key}` patch items to a value-keyed collection (a text array).
 * Every replace/remove must name a present value, checked before any change,
 * so a refused patch changes nothing. The result keeps order and drops
 * duplicates a rename would create.
 */
function applyValueCollectionPatch(
  entity: Entity,
  field: string,
  current: readonly string[],
  patch: ValueCollectionPatch,
): string[] {
  const present = new Set(current);
  for (const item of patch) {
    if (item.op === "add" || present.has(item.key)) continue;
    throw createAppError(
      "COLLECTION_PATCH_PRECONDITION_FAILED",
      `${entityInspectorMetadata[entity].singular} ${field} has no "${item.key}" to ${item.op}; it holds ${current.length ? current.map((value) => `"${value}"`).join(", ") : "nothing"}.`,
    );
  }
  let result = [...current];
  for (const item of patch) {
    if (item.op === "add") result.push(item.key);
    else if (item.op === "remove")
      result = result.filter((value) => value !== item.key);
    else
      result = result.map((value) => (value === item.key ? item.value : value));
  }
  return [...new Set(result)];
}

const record = z.record(z.string(), z.unknown());
const jsonRecord = z.record(z.string(), z.json());
const bulkPatchItems = z.array(
  z.discriminatedUnion("op", [
    z.strictObject({
      op: z.literal("add"),
      key: z.json(),
      value: z.json().optional(),
    }),
    z.strictObject({ op: z.literal("remove"), key: z.json() }),
  ]),
);

function applyBulkCollectionPatch(
  field: string,
  current: z.infer<ReturnType<typeof z.json>>[],
  identity: "value" | readonly string[],
  patch: z.infer<typeof bulkPatchItems>,
  itemSchema: StructuredValueSchema | undefined,
) {
  // Generated UUIDs and opaque read identities survive writes but do not make
  // the same shared item different on each selected record or on retry.
  const content = (item: z.infer<ReturnType<typeof z.json>>) =>
    itemSchema
      ? jsonSnapshot.parse(
          wireValue(
            project(item, itemSchema, { includeHidden: false }),
            itemSchema,
          ),
        )
      : item;
  const keyOf = (item: z.infer<ReturnType<typeof z.json>>) =>
    identity === "value"
      ? canonicalJson(content(item))
      : canonicalJson(
          Object.fromEntries(
            identity.map((key) => [key, jsonRecord.parse(item)[key] ?? null]),
          ),
        );
  let result = [...current];
  for (const operation of patch) {
    const key = keyOf(operation.key);
    if (operation.op === "remove") {
      result = result.filter((item) => keyOf(item) !== key);
      continue;
    }
    const next =
      identity === "value"
        ? operation.key
        : {
            ...jsonRecord.parse(operation.key),
            ...jsonRecord.parse(operation.value ?? {}),
          };
    const existing = result.find((item) => keyOf(item) === key);
    if (existing !== undefined) {
      const comparable =
        identity === "value"
          ? content(existing)
          : Object.fromEntries(
              Object.keys(jsonRecord.parse(next)).map((key) => [
                key,
                jsonRecord.parse(existing)[key] ?? null,
              ]),
            );
      if (
        canonicalJson(comparable) !==
        canonicalJson(identity === "value" ? content(next) : next)
      )
        throw createAppError(
          "COLLECTION_PATCH_PRECONDITION_FAILED",
          `${field} already holds this identity with different values; remove it before adding the changed item.`,
        );
      continue;
    }
    result.push(next);
  }
  return result;
}

type DeclaredField = EntityFieldModel["fields"][number];

const unreadableCollection = (entity: Entity, field: DeclaredField) =>
  createAppError(
    "CONSTRAINT_VIOLATION",
    `Cannot patch ${entity}.${field.key}: its authoritative collection read is unavailable.`,
  );

const collectionReadPath = (field: DeclaredField) =>
  field.collection?.readPath ??
  field.readKey ??
  field.display.readPath ??
  field.key;

/**
 * The authoritative current value of only the patched collections, so a
 * patch's read scales with the collections it names, not the record's whole
 * detail. Stored columns read their own SQL; other collections read the
 * repository projection of their read paths' root keys. A collection the
 * read schema does not publish (a write-only gallery input) is absent from
 * the full detail too, so it is refused before any read.
 */
async function readPatchedCollections<
  E extends EntityKernelEntity,
  S extends EntityBindingSchemas,
>(
  context: EntityKernelContext,
  binding: EntityKernelCoreBinding<E, S>,
  id: z.output<S["id"]>,
  fields: readonly DeclaredField[],
): Promise<unknown> {
  const stored = fields.every(
    (field) =>
      !field.reference?.multiple &&
      entityFieldModels[binding.entity].storage.some(
        (column) => column.key === field.key,
      ),
  );
  if (stored && isShortcodeEntity(binding.entity)) {
    const storedId = await resolveLiveShortcode(
      context.db,
      z.string().parse(id),
      binding.entity,
    );
    return storedId
      ? (
          await readMutationReceiptFields(
            context.db,
            binding.entity,
            storedId,
            fields.map((field) => field.key),
            { includeStoredCollections: true },
          )
        ).item
      : null;
  }
  const read = binding.repository.scaffold.readSchema;
  const roots = fields.map((field) => {
    const root = /^[A-Za-z_]\w*/u.exec(collectionReadPath(field))?.[0];
    if (root === undefined || !(root in read.schema.shape))
      throw unreadableCollection(binding.entity, field);
    return root;
  });
  const projection = selectedListProjection(read, roots);
  const [row] = (await binding.repository.read(context, [id], projection)).data;
  return row === undefined
    ? null
    : (validateListReadRows(read, [row], projection)[0] ?? null);
}

/**
 * Resolve bulk list patches and normal value-list patches from authoritative
 * reads in the write transaction. Structured reads project through the normal
 * input description before patching, retaining writable identities and links.
 */
export async function resolveCollectionPatches<
  E extends EntityKernelEntity,
  S extends EntityBindingSchemas,
>(
  context: EntityKernelContext,
  binding: EntityKernelCoreBinding<E, S>,
  id: z.output<S["id"]>,
  data: unknown,
  options: { bulk?: boolean } = {},
): Promise<Map<string, z.infer<ReturnType<typeof z.json>>[]>> {
  const input = record.parse(data);
  const declared: EntityFieldModel["fields"] =
    entityFieldModels[binding.entity].fields;
  const fields = declared.filter(
    (field) =>
      ((options.bulk && field.collection) ||
        field.collection?.key === "value" ||
        field.reference?.multiple === true) &&
      isCollectionPatch(input[field.key]),
  );
  const resolved = new Map<string, z.infer<ReturnType<typeof z.json>>[]>();
  if (fields.length === 0) return resolved;
  const found = await readPatchedCollections(context, binding, id, fields);
  // A missing record is the repository's refusal to report.
  if (found === null) return resolved;
  const detail = record.parse(found);
  for (const field of fields) {
    const value = readPathValue(detail, collectionReadPath(field));
    if (value === undefined) throw unreadableCollection(binding.entity, field);
    if (options.bulk) {
      const schema = Object.entries(structuredValueSchemas).find(
        ([key]) => key === `${binding.entity}.${field.key}`,
      )?.[1];
      const current = jsonSnapshot.parse(value ?? []);
      const projected = schema
        ? wireValue(project(current, schema), schema)
        : current;
      resolved.set(
        field.key,
        applyBulkCollectionPatch(
          field.key,
          z.array(z.json()).parse(projected),
          field.collection?.key ?? "value",
          bulkPatchItems.parse(input[field.key]),
          schema && "array" in schema.node ? schema.node.array.item : undefined,
        ),
      );
      continue;
    }
    resolved.set(
      field.key,
      applyValueCollectionPatch(
        binding.entity,
        field.key,
        z.array(z.string()).parse(value ?? []),
        valueCollectionPatch.parse(input[field.key]),
      ),
    );
  }
  return resolved;
}
