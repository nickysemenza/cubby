/**
 * `entity_read` get/list field selection and the compact preset, and the same
 * selection over any other paged read's published row schema. Both are
 * generic over published output schemas and list-read declarations, so no
 * entity or tool carries a hand-curated field list.
 */
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import { z } from "zod";

import { entitySummaryFields } from "~/contracts/mcp-projections";
import { listEntities, type ListEntity } from "~/entity/model/list-contracts";
import {
  listReadRowSchema,
  type ListReadRow,
} from "~/entity/model/list-read-fields";
import { createAppError } from "~/server/errors/app-error";
import { ENTITY_SCHEMA_BINDINGS } from "~/server/generated/entity-bindings.gen";
import { ENTITY_REPOSITORY_READ_SCHEMAS } from "~/server/generated/entity-bindings.gen";

export type ReadSelection =
  | { kind: "fields"; paths: string[][] }
  | { kind: "compact"; keys: readonly string[] };

/** Image payloads and counters stay out of compact MCP field selections. */
const imagePayloadFields = new Set([
  "displayCover",
  "displayImages",
  "images",
  "labelImages",
  "itemImageCount",
  "labelImageCount",
  "logo",
  "vendorLogo",
]);

/** Closest declared keys, ordered by edit distance and then name. */
function closestKeys(key: string, keys: readonly string[]): string[] {
  const distance = (candidate: string) => {
    let row = Array.from({ length: candidate.length + 1 }, (_, index) => index);
    for (let i = 0; i < key.length; i++) {
      const next = [i + 1];
      for (let j = 0; j < candidate.length; j++)
        next.push(
          Math.min(
            next[j]! + 1,
            row[j + 1]! + 1,
            row[j]! + (key[i] === candidate[j] ? 0 : 1),
          ),
        );
      row = next;
    }
    return row[candidate.length]!;
  };
  return [...new Set(keys)]
    .sort((a, b) => distance(a) - distance(b) || a.localeCompare(b))
    .slice(0, 5);
}

const selectedItem = z.object({ id: z.string() }).passthrough();
/** A get/list result narrowed by `fields` or the compact preset. */
export const entitySelectedResultSchema = z
  .object({
    action: z.enum(["get", "list"]),
    entity: z.string(),
    item: selectedItem.nullable().optional(),
    items: z.array(selectedItem).optional(),
  })
  .passthrough();

const listEntityOf = (entity: string) =>
  listEntities.find((candidate) => candidate === entity);

const boundEntity = (
  entity: string,
): entity is keyof typeof ENTITY_SCHEMA_BINDINGS =>
  Object.hasOwn(ENTITY_SCHEMA_BINDINGS, entity);

/** The published MCP read schema a get/list item is projected through. */
function publishedSchema(entity: string, action: "get" | "list") {
  if (!boundEntity(entity)) return null;
  const binding = ENTITY_SCHEMA_BINDINGS[entity];
  const schema: z.core.$ZodType =
    action === "list" ? binding.mcpList : binding.mcpDetail;
  return schema instanceof z.ZodObject ? schema : null;
}

/** Peel wrappers that do not change the shape of a value. */
function peel(schema: z.core.$ZodType): z.core.$ZodType {
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodReadonly ||
    schema instanceof z.ZodCatch
  )
    return peel(schema.def.innerType);
  if (schema instanceof z.ZodPipe) return peel(schema.def.in);
  if (schema instanceof z.ZodLazy) return peel(schema.def.getter());
  return schema;
}

/** Peel wrappers that do not change which keys a value can carry. */
function unwrap(schema: z.core.$ZodType): z.core.$ZodType {
  const node = peel(schema);
  // A path through an array addresses every element.
  return node instanceof z.ZodArray ? unwrap(node.def.element) : node;
}

const objectLike = (schema: z.core.$ZodType): boolean => {
  const node = peel(schema);
  if (node instanceof z.ZodUnion) return node.options.some(objectLike);
  return (
    node instanceof z.ZodObject ||
    node instanceof z.ZodRecord ||
    node instanceof z.ZodIntersection
  );
};

/**
 * Whether a read may omit the key, looking through wrappers: Location detail
 * declares `parent` as `z.lazy(() => location.optional())`. A default fills
 * the key, so it is not omittable.
 */
const declaredOptional = (schema: z.core.$ZodType): boolean => {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodUndefined)
    return true;
  if (
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodReadonly ||
    schema instanceof z.ZodCatch
  )
    return declaredOptional(schema.def.innerType);
  if (schema instanceof z.ZodLazy) return declaredOptional(schema.def.getter());
  if (schema instanceof z.ZodPipe)
    return declaredOptional(
      schema.def.out instanceof z.ZodTransform ? schema.def.in : schema.def.out,
    );
  if (schema instanceof z.ZodUnion)
    return schema.options.some(declaredOptional);
  return false;
};

/** An array or record of objects: a child collection, empty or not. */
const objectCollection = (schema: z.core.$ZodType): boolean => {
  const node = peel(schema);
  if (node instanceof z.ZodUnion) return node.options.some(objectCollection);
  if (node instanceof z.ZodArray) return objectLike(node.def.element);
  if (node instanceof z.ZodRecord) return objectLike(node.def.valueType);
  return false;
};

/** The schemas published at `key` beneath an object-like schema. */
function childSchemas(schema: z.core.$ZodType, key: string): z.core.$ZodType[] {
  const node = unwrap(schema);
  if (node instanceof z.ZodObject)
    return Object.hasOwn(node.shape, key) ? [node.shape[key]] : [];
  if (node instanceof z.ZodRecord)
    return z.safeParse(node.def.keyType, key).success
      ? [node.def.valueType]
      : [];
  if (node instanceof z.ZodUnion)
    return node.options.flatMap((option) => childSchemas(option, key));
  if (node instanceof z.ZodIntersection)
    return [
      ...childSchemas(node.def.left, key),
      ...childSchemas(node.def.right, key),
    ];
  return [];
}

/** Keys an object-like Zod schema publishes. */
function schemaKeys(schema: z.core.$ZodType): string[] {
  const node = unwrap(schema);
  if (node instanceof z.ZodObject) return Object.keys(node.shape);
  if (node instanceof z.ZodUnion)
    return [...new Set(node.options.flatMap(schemaKeys))];
  if (node instanceof z.ZodIntersection)
    return [
      ...new Set([...schemaKeys(node.def.left), ...schemaKeys(node.def.right)]),
    ];
  return [];
}

/** The first segment of `path` the schema does not publish, with the keys it does. */
function unknownSegment(schema: z.core.$ZodType, path: string[]) {
  let level = [schema];
  for (const [index, key] of path.entries()) {
    const next = level.flatMap((node) => childSchemas(node, key));
    if (next.length === 0)
      return {
        path: path.slice(0, index + 1).join("."),
        expected: [...new Set(level.flatMap(schemaKeys))],
      };
    level = next;
  }
  return null;
}

const fieldModelEntity = (
  entity: string,
): entity is keyof typeof entityFieldModels =>
  Object.hasOwn(entityFieldModels, entity);

/** Declared long free text (notes, markdown): a `textarea` control. */
function longText(entity: string, key: string) {
  if (!fieldModelEntity(entity)) return false;
  const fields: readonly {
    key: string;
    readKey: string | null;
    control: { kind: string } | null;
  }[] = entityFieldModels[entity].fields;
  return fields.some(
    (field) =>
      (field.readKey ?? field.key) === key &&
      field.control?.kind === "textarea",
  );
}

/** A governed field is selected as one complete envelope, including its controls. */
function envelopeSchema(schema: z.core.$ZodType): boolean {
  const node = peel(schema);
  return (
    node instanceof z.ZodObject &&
    ["current", "result", "work"].every((key) => Object.hasOwn(node.shape, key))
  );
}

/** An atomic envelope cannot drop child collections without changing its contract. */
function containsObjectCollection(
  schema: z.core.$ZodType,
  seen = new Set<z.core.$ZodType>(),
): boolean {
  const node = peel(schema);
  if (seen.has(node)) return false;
  seen.add(node);
  if (objectCollection(node)) return true;
  if (node instanceof z.ZodUnion)
    return node.options.some((option) =>
      containsObjectCollection(option, seen),
    );
  return schemaKeys(node).some((key) =>
    childSchemas(node, key).some((child) =>
      containsObjectCollection(child, seen),
    ),
  );
}

/** The canonical public path for a flat repository loading key. */
function publishedPath(schema: z.ZodObject, key: string): string[] | null {
  if (Object.hasOwn(schema.shape, key)) return [key];
  return childSchemas(schema, "fields").some(
    (fields) => childSchemas(fields, key).length > 0,
  )
    ? ["fields", key]
    : null;
}

const compactKeysCache = new Map<string, readonly string[]>();

/** Compact shares declared scalar reads across list and detail, retaining whole envelopes. */
function compactKeys(entity: string): readonly string[] {
  const cached = compactKeysCache.get(entity);
  if (cached) return cached;
  const list = publishedSchema(entity, "list");
  const detail = publishedSchema(entity, "get");
  if (!list || !detail) return [];
  const listEntity = listEntityOf(entity);
  const declared = listEntity
    ? Object.keys(ENTITY_REPOSITORY_READ_SCHEMAS[listEntity].schema.shape)
    : schemaKeys(list);
  const keys = declared.flatMap((key) => {
    if (imagePayloadFields.has(key) || longText(entity, key)) return [];
    const path = publishedPath(list, key);
    if (!path || path.join(".") !== publishedPath(detail, key)?.join("."))
      return [];
    const schemas = [list, detail].flatMap((schema) =>
      path.reduce<z.core.$ZodType[]>(
        (nodes, segment) =>
          nodes.flatMap((node) => childSchemas(node, segment)),
        [schema],
      ),
    );
    return schemas.every(
      (schema) =>
        !declaredOptional(schema) &&
        !objectCollection(schema) &&
        (!envelopeSchema(schema) || !containsObjectCollection(schema)),
    )
      ? [path.join(".")]
      : [];
  });
  compactKeysCache.set(entity, keys);
  return keys;
}

const unknownFieldMessage = (
  label: string,
  miss: { path: string; expected: string[] },
) =>
  `Unknown ${label} field "${miss.path}"; expected one of ${closestKeys(miss.path.split(".").at(-1) ?? miss.path, miss.expected).join(", ")}`;

/** The selection a read command asked for, validated against the entity's published schema. */
export function readSelection(command: {
  action: string;
  entity: string;
  resultDetail?: string;
  fields?: string[];
}): ReadSelection | null {
  if (command.action !== "get" && command.action !== "list") return null;
  const published = publishedSchema(command.entity, command.action);
  if (command.fields) {
    const paths = command.fields.map((field) => field.split("."));
    const unknown = paths.flatMap((path) => {
      const miss = published
        ? unknownSegment(published, path)
        : { path: path.join("."), expected: [] };
      if (!miss) return [];
      // Field-envelope values are addressed under `fields.`, unlike filters.
      const enveloped =
        published &&
        path[0] !== "fields" &&
        !unknownSegment(published, ["fields", ...path]);
      return [{ ...miss, enveloped }];
    });
    if (unknown.length > 0)
      throw createAppError(
        "MCP_FIELD_UNKNOWN",
        unknown
          .map((miss) =>
            miss.enveloped
              ? `Unknown ${command.entity} field "${miss.path}"; select it as "fields.${miss.path}"`
              : unknownFieldMessage(command.entity, miss),
          )
          .join("; "),
      );
    return { kind: "fields", paths };
  }
  if (command.resultDetail !== "compact") return null;
  return { kind: "compact", keys: compactKeys(command.entity) };
}

/** Repository read keys needed for a selection, when the entity's read schema covers all of them. */
export function selectionReadFields(
  entity: string,
  action: "get" | "list",
  selection: ReadSelection,
): string[] | null {
  if (!Object.hasOwn(ENTITY_REPOSITORY_READ_SCHEMAS, entity)) return null;
  // SAFETY: Object.hasOwn proves entity is a declared key of ENTITY_REPOSITORY_READ_SCHEMAS.
  const readSchema =
    ENTITY_REPOSITORY_READ_SCHEMAS[
      entity as keyof typeof ENTITY_REPOSITORY_READ_SCHEMAS
    ].schema;
  const declared = new Set(Object.keys(readSchema.shape));
  const paths =
    selection.kind === "compact"
      ? selection.keys.map((key) => key.split("."))
      : selection.paths;
  const keys = [
    ...new Set(
      paths.flatMap(([head = "", field]) => {
        if (head === "id") return [];
        if (head !== "fields") return [head];
        if (field) return [field];
        const published = publishedSchema(entity, action);
        return published
          ? childSchemas(published, "fields").flatMap(schemaKeys)
          : [];
      }),
    ),
  ];
  return keys.every((key) => declared.has(key)) ? keys : null;
}

/** List fields to read for a selection, when the progressive list reader can serve it. */
export function selectionListFields(
  entity: ListEntity,
  selection: ReadSelection,
): string[] | null {
  return selectionReadFields(entity, "list", selection);
}

/** Repository read keys needed for a summary get/list, when the entity's read schema covers them. */
export function summaryReadFields(
  entity: Parameters<typeof entitySummaryFields>[0],
): string[] | null {
  if (!Object.hasOwn(ENTITY_REPOSITORY_READ_SCHEMAS, entity)) return null;
  // SAFETY: Object.hasOwn proves entity is a declared key of ENTITY_REPOSITORY_READ_SCHEMAS.
  const readSchema =
    ENTITY_REPOSITORY_READ_SCHEMAS[
      entity as keyof typeof ENTITY_REPOSITORY_READ_SCHEMAS
    ].schema;
  const declared = new Set(Object.keys(readSchema.shape));
  const fields = entitySummaryFields(entity).filter((field) => field !== "id");
  return fields.every((field) => declared.has(field)) ? fields : null;
}

/** A value in a projected read row: JSON plus the dates read schemas emit. */
type SelectedValue =
  | null
  | undefined
  | string
  | number
  | boolean
  | Date
  | SelectedValue[]
  | { [key: string]: SelectedValue };
type SelectedObject = { [key: string]: SelectedValue };

/**
 * Zero-allocation plain-object check for already schema-validated read rows.
 * Avoids recursive `z.lazy` re-parsing and deep-cloning on every selected path.
 */
export function isSelectableRow(value: unknown): value is SelectedObject {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value instanceof Date
  )
    return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * The part of `value` a path selects, shaped like `value`: an array maps the
 * rest of the path over its elements in order (an element without it reads
 * `{}`), and a null parent reads null. Undefined when the path is absent.
 */
function pick(value: SelectedValue, path: readonly string[]): SelectedValue {
  const [key, ...rest] = path;
  if (key === undefined) return value;
  if (Array.isArray(value))
    return value.map((element) => pick(element, path) ?? {});
  if (value === null) return null;
  if (!isSelectableRow(value) || !Object.hasOwn(value, key)) return undefined;
  const selected = pick(value[key], rest);
  return selected === undefined ? undefined : { [key]: selected };
}

/** Combine two selections without mutating input rows or cloning untouched subtrees. */
function mergeSelection(
  target: SelectedValue,
  right: SelectedValue,
): SelectedValue {
  if (Array.isArray(target) && Array.isArray(right)) {
    const length = Math.max(target.length, right.length);
    const merged: SelectedValue[] = [];
    for (let i = 0; i < length; i++) {
      merged.push(
        i < target.length && i < right.length
          ? mergeSelection(target[i], right[i])
          : i < right.length
            ? right[i]
            : target[i],
      );
    }
    return merged;
  }
  if (!isSelectableRow(target) || !isSelectableRow(right)) return right;
  const merged: SelectedObject = { ...target };
  for (const [key, value] of Object.entries(right))
    merged[key] = Object.hasOwn(merged, key)
      ? mergeSelection(merged[key], value)
      : value;
  return merged;
}

/** Merge `right` into a fresh root accumulator without mutating input-row subtrees. */
function mergeIntoRoot(output: SelectedObject, right: SelectedValue): void {
  if (!isSelectableRow(right)) return;
  for (const [key, value] of Object.entries(right))
    output[key] = Object.hasOwn(output, key)
      ? mergeSelection(output[key], value)
      : value;
}

type CompactNode =
  | { kind: "drop" }
  | { kind: "keep" }
  | {
      kind: "object";
      children: Map<string, CompactNode>;
      schemas: z.core.$ZodType[];
    };

const compactNodeCache = new WeakMap<z.core.$ZodType, CompactNode>();

function compileCompactNode(schemas: z.core.$ZodType[]): CompactNode {
  if (schemas.length === 0 || schemas.some(objectCollection))
    return { kind: "drop" };
  if (schemas.some(envelopeSchema) || !schemas.some(objectLike))
    return { kind: "keep" };
  return { kind: "object", children: new Map(), schemas };
}

function rootCompactNode(schema: z.core.$ZodType): CompactNode {
  let node = compactNodeCache.get(schema);
  if (!node) {
    node = compileCompactNode([schema]);
    compactNodeCache.set(schema, node);
  }
  return node;
}

/**
 * A compact value: nested objects keep only what the schema publishes beneath
 * them, minus child collections, so a nested `dataQuality` reads as its
 * status and score. Undefined when every candidate schema is a collection.
 */
function applyCompactNode(
  node: CompactNode,
  value: SelectedValue,
): SelectedValue {
  if (node.kind === "drop") return undefined;
  if (node.kind === "keep" || !isSelectableRow(value)) return value;
  const output: SelectedObject = {};
  for (const [key, child] of Object.entries(value)) {
    let childNode = node.children.get(key);
    if (!childNode) {
      childNode = compileCompactNode(
        node.schemas.flatMap((schema) => childSchemas(schema, key)),
      );
      node.children.set(key, childNode);
    }
    const compact = applyCompactNode(childNode, child);
    if (compact !== undefined) output[key] = compact;
  }
  return output;
}

function selectItem(
  row: ListReadRow,
  selection: ReadSelection,
  published: z.ZodObject,
): ListReadRow {
  // SAFETY: `row` was just validated by the published row schema + `listReadRowSchema`.
  const source = row as SelectedObject;
  const output: SelectedObject = { id: row.id };
  if (selection.kind === "compact") {
    const root = rootCompactNode(published);
    for (const key of selection.keys) {
      const selected = pick(source, key.split("."));
      if (selected === undefined) continue;
      const compact = applyCompactNode(root, selected);
      if (compact !== undefined) mergeIntoRoot(output, compact);
    }
    // SAFETY: `output` starts with validated `id: string` and copies validated fields from `source`.
    return output as ListReadRow;
  }
  for (const path of selection.paths) {
    const selected = pick(source, path);
    if (selected !== undefined) mergeIntoRoot(output, selected);
  }
  // SAFETY: `output` starts with validated `id: string` and copies validated fields from `source`.
  return output as ListReadRow;
}

const projectable = z
  .object({
    action: z.enum(["get", "list"]),
    entity: z.string(),
    item: z.unknown().optional(),
    items: z.array(z.unknown()).optional(),
  })
  .passthrough();

const partialPublishedRowSchemas = new WeakMap<
  z.ZodObject,
  ParseableSchema<ListReadRow>
>();

function partialPublishedRowSchema(
  published: z.ZodObject,
): ParseableSchema<ListReadRow> {
  const cached = partialPublishedRowSchemas.get(published);
  if (cached) return cached;
  // Field-selected list reads load only the selected columns, so every key is
  // optional, including the governed-field roster; each present envelope stays
  // complete. Rebuild from the shape: `.partial()` throws on refined objects,
  // and object-level refinements check whole records, not selections.
  const built = z
    .object(
      Object.fromEntries(
        Object.entries(published.shape).map(([key, value]) => [
          key,
          key === "fields" && value instanceof z.ZodObject
            ? z
                .object(
                  Object.fromEntries(
                    Object.entries(value.shape).map(([field, envelope]) => [
                      field,
                      envelope.optional(),
                    ]),
                  ),
                )
                .optional()
            : value.optional(),
        ]),
      ),
    )
    .pipe(listReadRowSchema);
  partialPublishedRowSchemas.set(published, built);
  return built;
}

/**
 * Project a get/list kernel result to the selection. Rows pass through the
 * published MCP read schema first (the projection `resultDetail: "full"`
 * returns), so a selection never exposes storage-only keys that schema strips.
 */
export function projectSelection(result: unknown, selection: ReadSelection) {
  const parsed = projectable.parse(result);
  const published = publishedSchema(parsed.entity, parsed.action);
  if (!published)
    throw new Error(
      `${parsed.entity} publishes no MCP ${parsed.action} schema to select from`,
    );
  const row = partialPublishedRowSchema(published);
  const select = (raw: unknown) =>
    selectItem(row.parse(raw), selection, published);
  return {
    ...parsed,
    ...(parsed.items ? { items: parsed.items.map(select) } : {}),
    ...(parsed.item ? { item: select(parsed.item) } : {}),
  };
}

/**
 * The row selection a paged operation read asked for, validated against its
 * published row schema; null returns complete rows.
 */
export function rowSelection(
  label: string,
  row: z.core.$ZodType,
  request: { fields?: string[]; resultDetail?: "compact" | "full" },
): ReadSelection | null {
  if (request.fields) {
    const paths = request.fields.map((field) => field.split("."));
    const unknown = paths.flatMap((path) => {
      const miss = unknownSegment(row, path);
      return miss ? [unknownFieldMessage(label, miss)] : [];
    });
    if (unknown.length > 0)
      throw createAppError("MCP_FIELD_UNKNOWN", unknown.join("; "));
    return { kind: "fields", paths };
  }
  return request.resultDetail === "full" ? null : { kind: "compact", keys: [] };
}

/**
 * One paged row narrowed to its selection: selected paths keep the row's
 * `id`; compact keeps what `compactValue` keeps, minus image payloads.
 */
export function selectRow(
  source: SelectedObject,
  row: z.core.$ZodType,
  selection: ReadSelection,
): SelectedObject {
  if (selection.kind === "compact") {
    const compact = applyCompactNode(rootCompactNode(row), source);
    if (!isSelectableRow(compact)) return source;
    return Object.fromEntries(
      Object.entries(compact).filter(([key]) => !imagePayloadFields.has(key)),
    );
  }
  const output: SelectedObject = Object.hasOwn(source, "id")
    ? { id: source.id }
    : {};
  for (const path of selection.paths) {
    const selected = pick(source, path);
    if (selected !== undefined) mergeIntoRoot(output, selected);
  }
  return output;
}
