import { entityFieldEnvelopeNested } from "@cubby/schemas/compiler/generated/entity-field-envelope-nested.gen";
import { dataQuality, scoredEntities } from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import {
  storedProjectionVersionsSchema,
  unwrapFieldEnvelope,
} from "@cubby/schemas/field-envelope";
import {
  fieldResolutionsSchema,
  type FieldResolution,
} from "@cubby/schemas/field-resolution";
import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { z } from "zod";

import { mapConcurrently } from "~/lib/concurrency-limiter";
import type { RepositoryQueryInput } from "~/server/db/repository-access.boundary";
import { repositoryReadBinding } from "~/server/entity-kernel/read.boundary";
import { entityFieldEnvelopeProjectors } from "~/server/generated/entity-field-envelope-projectors.gen";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import {
  presentPublishedQuality,
  unassessedPublishedQuality,
} from "~/server/generic/data-quality/repo/presentation";
import { buildFieldEnvelopeRow } from "~/server/generic/derived/repo/envelope";
import {
  projectStoredResult,
  projectStoredValue,
} from "~/server/generic/derived/repo/read";
import type {
  FieldReadContext,
  PageFieldReadContexts,
} from "~/server/generic/derived/repo/read-context";
import { compileReadDemand } from "~/server/generic/list/repo/read-demand";
const rowRecord = z.record(z.string(), z.unknown());
const rowArray = z.array(z.unknown());
type ReadRow = z.output<typeof rowRecord>;
type ReadContainer = ReadRow | z.output<typeof rowArray>;
const publicIdentity = z.object({ id: z.string() });
const publicationVersion = z.object({ rulesVersion: z.number().int() });
const scoredEntitySet = new Set<string>(scoredEntities);
const EMPTY_RESOLUTIONS: Readonly<Record<string, FieldResolution>> = {};
const canonicalCode = (code: string) => parseShortcode(code)?.shortcode ?? code;

const isScoredEntity = (
  entity: Entity,
): entity is (typeof scoredEntities)[number] => scoredEntitySet.has(entity);

function isPlainRecord(value: unknown): value is ReadRow {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asReadRow(value: unknown): ReadRow {
  return isPlainRecord(value) ? value : rowRecord.parse(value);
}

function readRowId(row: ReadRow): string {
  return typeof row.id === "string" ? row.id : publicIdentity.parse(row).id;
}

const readKeysByEntity = new Map<Entity, ReadonlyMap<string, string>>();
function readKeyMapFor(entity: Entity): ReadonlyMap<string, string> {
  let map = readKeysByEntity.get(entity);
  if (!map) {
    map = new Map(
      entityFieldModels[entity].fields.map((field) => [
        field.key,
        field.readKey ?? field.key,
      ]),
    );
    readKeysByEntity.set(entity, map);
  }
  return map;
}

function hasLiteralKind(option: unknown, expected: string): boolean {
  if (!(option instanceof z.ZodObject)) return false;
  const kind = option.shape.kind;
  if (kind instanceof z.ZodLiteral) return kind.values.has(expected);
  return kind instanceof z.ZodType && kind.safeParse(expected).success;
}

type EmbeddedBinding =
  (typeof entityFieldEnvelopeNested)[keyof typeof entityFieldEnvelopeNested][number];
const embeddedBindings = (
  entity: ShortcodeEntity,
): readonly EmbeddedBinding[] =>
  Object.entries(entityFieldEnvelopeNested).find(
    ([key]) => key === entity,
  )?.[1] ?? [];

/** A projection tree retains duplicate snapshots; only its fact reads deduplicate. */
type ReadNode<S extends z.ZodObject = z.ZodObject> = {
  entity: ShortcodeEntity;
  schema: S;
  row: ReadRow;
  children: { path: readonly (string | number)[]; node: ReadNode }[];
};

/** Overlapping declared paths must validate deepest descendants before their parent projection. */
function nestedReadChildren(
  children: ReadNode["children"],
): ReadNode["children"] {
  const direct: ReadNode["children"] = [];
  for (const child of [...children].sort(
    (a, b) => a.path.length - b.path.length,
  )) {
    const parent = direct.find((candidate) =>
      candidate.path.every((part, index) => child.path[index] === part),
    );
    if (!parent) {
      direct.push(child);
      continue;
    }
    if (parent.path.length === child.path.length) {
      if (parent.node.entity !== child.node.entity)
        throw new Error(
          "Nested field bindings disagree on an entity at the same path",
        );
      parent.node.children = nestedReadChildren([
        ...parent.node.children,
        ...child.node.children,
      ]);
    } else {
      parent.node.children = nestedReadChildren([
        ...parent.node.children,
        { path: child.path.slice(parent.path.length), node: child.node },
      ]);
    }
  }
  return direct;
}

const nestedReadSchemaCache = new WeakMap<
  z.ZodObject,
  Map<string, z.core.$ZodType | undefined>
>();

/** Explicit embedded paths address raw producer slots, including governed containers. */
function nestedReadSchema(
  schema: z.ZodObject,
  key: string,
): z.core.$ZodType | undefined {
  let byKey = nestedReadSchemaCache.get(schema);
  if (byKey?.has(key)) return byKey.get(key);
  let resolved: z.core.$ZodType | undefined;
  if (schema.shape[key]) {
    resolved = schema.shape[key];
  } else {
    const fields = schema.shape.fields;
    const envelope = unwrapFieldEnvelope(
      fields instanceof z.ZodObject ? fields.shape[key] : undefined,
    );
    if (envelope) {
      const result =
        envelope instanceof z.ZodObject ? envelope.shape.result : undefined;
      if (!(result instanceof z.ZodDiscriminatedUnion))
        throw new Error(`Nested ${key} requires a field result schema`);
      const live = result.options.find((option) =>
        hasLiteralKind(option, "live"),
      );
      const decision =
        live instanceof z.ZodObject ? live.shape.decision : undefined;
      const outcome =
        decision instanceof z.ZodObject ? decision.shape.outcome : undefined;
      if (!(outcome instanceof z.ZodDiscriminatedUnion))
        throw new Error(`Nested ${key} requires a field outcome schema`);
      const value = outcome.options.find((option) =>
        hasLiteralKind(option, "value"),
      );
      if (
        !(value instanceof z.ZodObject) ||
        !(value.shape.value instanceof z.ZodType)
      )
        throw new Error(`Nested ${key} requires an effective value schema`);
      resolved = value.shape.value;
    }
  }
  if (!byKey) {
    byKey = new Map();
    nestedReadSchemaCache.set(schema, byKey);
  }
  byKey.set(key, resolved);
  return resolved;
}

function prepareReadNode<S extends z.ZodObject>(
  entity: ShortcodeEntity,
  schema: S,
  value: unknown,
): ReadNode<S> {
  const row = asReadRow(value);
  const children: ReadNode["children"] = [];
  const visit = (
    target: ShortcodeEntity,
    childSchema: z.core.$ZodType,
    child: unknown,
    remaining: readonly string[],
    path: readonly (string | number)[],
  ): void => {
    if (child == null) return;
    if (
      childSchema instanceof z.ZodNullable ||
      childSchema instanceof z.ZodOptional ||
      childSchema instanceof z.ZodLazy
    ) {
      visit(target, childSchema.unwrap(), child, remaining, path);
      return;
    }
    if (childSchema instanceof z.ZodArray) {
      const items = Array.isArray(child) ? child : rowArray.parse(child);
      for (const [index, item] of items.entries())
        visit(target, childSchema.element, item, remaining, [...path, index]);
      return;
    }
    if (childSchema instanceof z.ZodDiscriminatedUnion) {
      const discriminator = childSchema.def.discriminator;
      const record = asReadRow(child);
      const option = childSchema.options.find(
        (candidate) =>
          candidate instanceof z.ZodObject &&
          candidate.shape[discriminator]?.safeParse(record[discriminator])
            .success,
      );
      if (!option)
        throw new Error(
          `Invalid nested union variant: ${entity}.${path.join(".")}`,
        );
      visit(target, option, child, remaining, path);
      return;
    }
    if (!(childSchema instanceof z.ZodObject))
      throw new Error(
        `Unsupported nested field projection: ${entity}.${path.join(".")}`,
      );
    const [key, ...rest] = remaining;
    if (key === undefined) {
      children.push({
        path,
        node: prepareReadNode(target, childSchema, child),
      });
      return;
    }
    const next = nestedReadSchema(childSchema, key);
    // Selected projections need not expose every declared embedded path.
    if (!next) return;
    const record = asReadRow(child);
    visit(target, next, record[key], rest, [...path, key]);
  };
  for (const binding of embeddedBindings(entity))
    visit(binding.entity, schema, row, binding.path, []);
  return { entity, schema, row, children: nestedReadChildren(children) };
}

function replaceNestedRead(
  value: unknown,
  path: readonly (string | number)[],
  replacement: ReadRow,
): ReadContainer {
  const [key, ...rest] = path;
  if (key === undefined) return replacement;
  if (typeof key === "number") {
    const values = Array.isArray(value) ? [...value] : rowArray.parse(value);
    values[key] = replaceNestedRead(values[key], rest, replacement);
    return values;
  }
  const record = asReadRow(value);
  return {
    ...record,
    [key]: replaceNestedRead(record[key], rest, replacement),
  };
}

/** Stored reference ids and modes are retained; outward ids use existing hydration. */
function currentAssignments(
  entity: Entity,
  resolutions: Readonly<Record<string, FieldResolution>>,
  raw: Readonly<ReadRow>,
) {
  const values = { ...raw };
  for (const field of entityFieldModels[entity].fields) {
    const key = field.readKey ?? field.key;
    if (Object.hasOwn(raw, field.key)) values[key] = raw[field.key];
  }
  const readKeys = readKeyMapFor(entity);
  for (const [key, resolution] of Object.entries(resolutions)) {
    const readKey = readKeys.get(key) ?? key;
    if (!Object.hasOwn(values, readKey))
      values[readKey] = resolution.storedValue;
  }
  return values;
}

/** The one outward value is constructed only after raw repository hydration. */
export function publicFieldEnvelopeRow<S extends z.ZodType>(
  schema: S,
  entity: Entity,
  value: ReadRow,
  context?: Omit<FieldReadContext, "covered">,
): z.output<S>;
export function publicFieldEnvelopeRow(
  schema: ParseableSchema,
  entity: Entity,
  value: ReadRow,
  context?: Omit<FieldReadContext, "covered">,
) {
  if (!(schema instanceof z.ZodObject))
    throw new Error("An entity field read requires an object schema");
  const row = asReadRow(value);
  const stored = new Map(context?.stored);
  const versions =
    row.storedProjectionVersions === undefined
      ? undefined
      : storedProjectionVersionsSchema.parse(row.storedProjectionVersions);
  for (const field of entityFieldModels[entity].fields) {
    const readKey = field.readKey ?? field.key;
    if (!field.storedKey) continue;
    const read = stored.get(field.storedKey);
    if (read)
      stored.set(
        readKey,
        "storedProjection" in field && field.storedProjection
          ? projectStoredValue(read, row[readKey], versions?.[readKey])
          : "storedPath" in field && field.storedPath
            ? projectStoredResult(read, field.storedPath)
            : read,
      );
  }
  const quality = stored.get("dataQuality");
  const fields = schema.shape.fields;
  if (
    quality?.resultExists &&
    isScoredEntity(entity) &&
    fields instanceof z.ZodObject &&
    Object.hasOwn(fields.shape, "dataQuality")
  ) {
    // A deploy can change the required checks without a source write. Never
    // re-score an older rulesVersion snapshot with current scoring rules
    // (matching SQL's rulesVersion gate so old checks cannot promote to 100).
    const revision = publicationVersion.safeParse(quality.value);
    const rulesVersionMatches =
      revision.success &&
      revision.data.rulesVersion === storedEntryFor(entity).rulesVersion;
    const contextQuality = dataQuality.parse(row.dataQuality);
    const presented = rulesVersionMatches
      ? presentPublishedQuality(
          entity,
          readRowId(row),
          quality.value,
          contextQuality,
        )
      : unassessedPublishedQuality(entity, contextQuality);
    stored.set("dataQuality", {
      ...quality,
      stale: quality.stale || !rulesVersionMatches,
      value: presented,
      ...(quality.decision?.outcome.kind === "value"
        ? {
            decision: {
              ...quality.decision,
              outcome: { kind: "value", value: presented },
            },
          }
        : {}),
    });
  }
  const resolutions =
    row.fieldResolutions === undefined
      ? EMPTY_RESOLUTIONS
      : fieldResolutionsSchema.parse(row.fieldResolutions);
  const input = {
    schema,
    entity,
    row,
    resolutions,
    stored,
    assignments: currentAssignments(entity, resolutions, context?.raw ?? {}),
  } satisfies Parameters<typeof buildFieldEnvelopeRow>[0];
  const project = entityFieldEnvelopeProjectors[entity];
  return buildFieldEnvelopeRow({
    ...input,
    project: project ? (built) => project({ ...input, built }) : undefined,
  });
}

/** Selected reads retain only the requested semantic fields, nested when governed. */
// Selections repeat per page request; constructing the schema is measurable
// Worker CPU. Bounded per entity schema: callers may request arbitrary subsets.
const selectedSchemas = new WeakMap<
  ParseableSchema,
  Map<string, ReturnType<typeof buildSelectedFieldEnvelopeSchema>>
>();
const SELECTED_SCHEMA_LIMIT = 64;

export function selectedFieldEnvelopeSchema(
  schema: ParseableSchema,
  requested: readonly string[],
) {
  let bySelection = selectedSchemas.get(schema);
  if (!bySelection) {
    bySelection = new Map();
    selectedSchemas.set(schema, bySelection);
  }
  const key = [...new Set(requested)].sort().join("\u0000");
  let selected = bySelection.get(key);
  if (!selected) {
    if (bySelection.size >= SELECTED_SCHEMA_LIMIT) bySelection.clear();
    selected = buildSelectedFieldEnvelopeSchema(schema, requested);
    bySelection.set(key, selected);
  }
  return selected;
}

function buildSelectedFieldEnvelopeSchema(
  schema: ParseableSchema,
  requested: readonly string[],
) {
  if (!(schema instanceof z.ZodObject))
    throw new Error("A selected entity read requires an object schema");
  const fields = schema.shape.fields;
  if (!(fields instanceof z.ZodObject))
    throw new Error("A selected entity read requires field envelopes");
  const wanted = new Set(requested);
  return z.object({
    ...Object.fromEntries(
      Object.entries(schema.shape).filter(
        ([key]) => key !== "fields" && wanted.has(key),
      ),
    ),
    id: z.string(),
    fields: z.object(
      Object.fromEntries(
        Object.entries(fields.shape).filter(([key]) => wanted.has(key)),
      ),
    ),
  });
}

/** One response may contain several selected projections of the same entity. */
export async function publicFieldEnvelopeBatch<
  R extends Pick<ReadNode, "entity" | "schema" | "row">,
>({
  db,
  reads,
  contexts,
}: {
  db: RepositoryQueryInput;
  reads: readonly R[];
  contexts?: ReadonlyMap<ShortcodeEntity, PageFieldReadContexts>;
}): Promise<Array<z.output<R["schema"]>>> {
  const roots = reads.map(({ entity, schema, row }) =>
    prepareReadNode<R["schema"]>(entity, schema, row),
  );
  const requested = new Map<ShortcodeEntity, Set<string>>();
  const requestedFields = new Map<ShortcodeEntity, Set<string>>();
  const needsFacts = new Set<ReadNode>();
  // Rows sharing a field schema have the same demand within this response.
  const demands = new Map<
    ShortcodeEntity,
    Map<z.ZodObject, ReturnType<typeof compileReadDemand>>
  >();
  const demandFor = (entity: ShortcodeEntity, fields: z.ZodObject) => {
    let schemas = demands.get(entity);
    if (!schemas) {
      schemas = new Map();
      demands.set(entity, schemas);
    }
    let demand = schemas.get(fields);
    if (!demand) {
      demand = compileReadDemand(entity, Object.keys(fields.shape));
      schemas.set(fields, demand);
    }
    return demand;
  };
  const collect = (node: ReadNode) => {
    const fields = node.schema.shape.fields;
    const demand =
      fields instanceof z.ZodObject ? demandFor(node.entity, fields) : null;
    // Synthesized media envelopes use already loaded row values, not field facts.
    if (demand?.facts) {
      needsFacts.add(node);
      const codes = requested.get(node.entity) ?? new Set<string>();
      codes.add(canonicalCode(readRowId(node.row)));
      requested.set(node.entity, codes);
      const keys = requestedFields.get(node.entity) ?? new Set<string>();
      for (const key of demand.envelope) keys.add(key);
      requestedFields.set(node.entity, keys);
    }
    for (const child of node.children) collect(child.node);
  };
  for (const root of roots) collect(root);
  const facts = new Map<ShortcodeEntity, PageFieldReadContexts>();
  // Each request role has two connections for independent reads.
  await mapConcurrently([...requested], 2, async ([kind, codes]) => {
    const existing = new Map(
      [...(contexts?.get(kind) ?? [])].map(([code, context]) => [
        canonicalCode(code),
        context,
      ]),
    );
    const keys = [...(requestedFields.get(kind) ?? [])];
    // A narrow root context cannot satisfy a wider embedded row of the same kind.
    const missing = [...codes].filter((code) => {
      const context = existing.get(code);
      return !context || keys.some((key) => !context.covered.includes(key));
    });
    let loaded: PageFieldReadContexts | undefined;
    if (missing.length) {
      const read = await repositoryReadBinding(kind);
      loaded = await read.fieldReads(db, missing, keys);
    }
    facts.set(kind, new Map([...existing, ...(loaded ?? [])]));
  });
  const serialize = <N extends z.ZodObject>(node: ReadNode<N>): z.output<N> => {
    let row = node.row;
    for (const child of node.children)
      row = asReadRow(
        replaceNestedRead(row, child.path, serialize(child.node)),
      );
    const current = facts.get(node.entity)?.get(canonicalCode(readRowId(row)));
    const fields = node.schema.shape.fields;
    // An explicitly compact identity projection has no governed values or action facts.
    // Validate that leaf as declared rather than inventing an empty field envelope.
    if (!(fields instanceof z.ZodObject)) return node.schema.parse(row);
    if (needsFacts.has(node) && !current)
      throw new Error(
        `Current field facts unavailable for ${node.entity} projection`,
      );
    return publicFieldEnvelopeRow(node.schema, node.entity, row, current);
  };
  return roots.map(serialize);
}

export async function publicFieldEnvelopeRows<S extends ParseableSchema>({
  db,
  entity,
  schema,
  rows,
  contexts,
}: {
  db: RepositoryQueryInput;
  entity: ShortcodeEntity;
  schema: S;
  rows: readonly unknown[];
  contexts?: PageFieldReadContexts;
}): Promise<Array<z.output<S>>> {
  if (!(schema instanceof z.ZodObject))
    throw new Error("An entity field read requires an object schema");
  const serialized = await publicFieldEnvelopeBatch({
    db,
    reads: rows.map((row) => ({ entity, schema, row: asReadRow(row) })),
    contexts: contexts ? new Map([[entity, contexts]]) : undefined,
  });
  // The batch validates each root with this schema after its envelope projector.
  return serialized;
}
