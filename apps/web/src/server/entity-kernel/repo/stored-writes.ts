import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { ENTITY_LABEL, type EntityId } from "@cubby/schemas/identifiers";
import type { ShortcodeFor } from "@cubby/schemas/values/shortcode";
import { and, eq, getTableColumns, inArray } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { createAppError } from "~/server/errors/app-error";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import {
  resolveAllOrThrow,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import type { ShortcodeInsertValues } from "~/server/generic/shortcode/repo/shortcode-utils";

type StoredWriteFieldSpec = Readonly<{
  key: string;
  reference: ShortcodeEntity | null;
  /** Stored values the referenced record must hold, e.g. a member party. */
  where?: readonly Readonly<{ field: string; values: readonly string[] }>[];
  /** The companion column recording whether the value is inherited. */
  inherit?: Readonly<{ mode: string; explicitIfSet: boolean; empty?: true }>;
  /** The two date columns a range field stores. */
  range?: Readonly<{ start: string; end: string }>;
  /** Not a column: a link set resolved to ids, or a value, for the entity's `relations`. */
  links?: true;
}>;

type StoredWriteOperationSpec = Readonly<{
  schema: z.ZodType;
  fields: readonly StoredWriteFieldSpec[];
  /** The entity stores its own gallery: image edits ride along, unwritten. */
  gallery?: true;
}>;

const GALLERY_WRITE = "gallery";

/** A generated stored writer whose entity syncs its own gallery after the write. */
export const isGalleryStoredWrite = (writer: unknown): boolean =>
  typeof writer === "function" &&
  GALLERY_WRITE in writer &&
  writer[GALLERY_WRITE] === true;

type EntityStoredWriteSpec = Readonly<{
  create?: StoredWriteOperationSpec;
  update?: StoredWriteOperationSpec;
}>;

type StoredWriteSpecMap = Readonly<
  Partial<Record<ShortcodeEntity, EntityStoredWriteSpec>>
>;

type ResolvedStoredValue<
  Value,
  Reference extends ShortcodeEntity | null,
> = Reference extends ShortcodeEntity
  ? Exclude<Value, string> | EntityId<Reference>
  : Value;

declare const LINK_SET: unique symbol;
/** A value no column stores; only the entity's `relations.write` saves it. */
type LinkSet<Value> = Value & { readonly [LINK_SET]?: true };

/** The link sets among a write's values that `Saved` does not cover. */
export type UnsavedLinks<Values, Saved> = {
  [K in keyof Values]-?: typeof LINK_SET extends keyof NonNullable<Values[K]>
    ? Exclude<K, Saved>
    : never;
}[keyof Values];

type ColumnField<F> = F extends { range: object } | { links: true } ? never : F;

/** The columns a write stores; link sets are separate. */
type ResolvedStoredColumns<
  S extends z.ZodType,
  Fields extends readonly StoredWriteFieldSpec[],
> = {
  [F in ColumnField<Fields[number]> as F["key"]]: ResolvedStoredValue<
    z.output<S>[F["key"] & keyof z.output<S>],
    F["reference"]
  >;
} & {
  [F in Extract<Fields[number], { inherit: object }> as F["inherit"]["mode"]]:
    | "inherit"
    | "explicit"
    | undefined;
} & {
  [
    F in Extract<Fields[number], { range: object }> as
      | F["range"]["start"]
      | F["range"]["end"]
  ]: string | null | undefined;
};

type ResolvedStoredValues<
  S extends z.ZodType,
  Fields extends readonly StoredWriteFieldSpec[],
> = ResolvedStoredColumns<S, Fields> & {
  [F in Extract<Fields[number], { links: true }> as F["key"]]:
    | LinkSet<
        F["reference"] extends ShortcodeEntity
          ? EntityId<F["reference"]>[]
          : NonNullable<z.output<S>[F["key"] & keyof z.output<S>]>
      >
    | (F["reference"] extends null ? null : never)
    | undefined;
};

type ValidatedStoredWriteSpecs<Specs extends StoredWriteSpecMap> = {
  [E in keyof Specs]: E extends ShortcodeEntity
    ? Specs[E] extends EntityStoredWriteSpec
      ? {
          readonly create?: Specs[E]["create"] extends StoredWriteOperationSpec
            ? ResolvedStoredColumns<
                Specs[E]["create"]["schema"],
                Specs[E]["create"]["fields"]
              > extends ShortcodeInsertValues<E>
              ? Specs[E]["create"]
              : never
            : undefined;
          readonly update?: Specs[E]["update"] extends StoredWriteOperationSpec
            ? ResolvedStoredColumns<
                Specs[E]["update"]["schema"],
                Specs[E]["update"]["fields"]
              > extends Partial<ShortcodeInsertValues<E>>
              ? Specs[E]["update"]
              : never
            : undefined;
        }
      : never
    : never;
};

type EntityStoredWriteEntry<
  E extends ShortcodeEntity,
  Spec extends EntityStoredWriteSpec,
> = (Spec["create"] extends StoredWriteOperationSpec
  ? {
      create: (
        db: Database | DrizzleTransaction,
        input: z.input<Spec["create"]["schema"]>,
      ) => Promise<
        ResolvedStoredValues<Spec["create"]["schema"], Spec["create"]["fields"]>
      >;
    }
  : Record<never, never>) &
  (Spec["update"] extends StoredWriteOperationSpec
    ? {
        update: (
          db: Database | DrizzleTransaction,
          code: ShortcodeFor<E>,
          input: z.input<Spec["update"]["schema"]>,
        ) => Promise<{
          id: EntityId<E>;
          data: ResolvedStoredValues<
            Spec["update"]["schema"],
            Spec["update"]["fields"]
          >;
        }>;
        updateById: (
          db: Database | DrizzleTransaction,
          id: EntityId<E>,
          input: z.input<Spec["update"]["schema"]>,
        ) => Promise<{
          id: EntityId<E>;
          data: ResolvedStoredValues<
            Spec["update"]["schema"],
            Spec["update"]["fields"]
          >;
        }>;
      }
    : Record<never, never>);

type EntityStoredWrites<Specs extends StoredWriteSpecMap> = {
  readonly [E in keyof Specs]: E extends ShortcodeEntity
    ? Specs[E] extends EntityStoredWriteSpec
      ? EntityStoredWriteEntry<E, Specs[E]>
      : never
    : never;
};

const inheritMode = z.enum(["inherit", "explicit"]).optional();
const rangeValue = z
  .object({ start: z.string().nullish(), end: z.string().nullish() })
  .nullable();

/**
 * What a write means for an inherited field. Naming a value decides it, and
 * leaving it out keeps (or, on create, starts) inheriting. `cleared` drops the
 * stored value, except that a create keeps one beside an `explicitIfSet` mode,
 * where the value itself decides.
 */
export function inheritedWrite(
  { explicitIfSet }: { explicitIfSet: boolean },
  value: unknown,
  sentMode: unknown,
  operation: "create" | "update",
) {
  const creating = operation === "create";
  const sent = inheritMode.parse(sentMode);
  const undecided =
    value === undefined ||
    (creating && explicitIfSet && value === null) ||
    // A create's default for a list setting is no decision.
    (creating && Array.isArray(value) && value.length === 0);
  return {
    cleared: sent === "inherit" && !(creating && explicitIfSet),
    mode:
      sent ??
      (undecided
        ? creating
          ? ("inherit" as const)
          : undefined
        : ("explicit" as const)),
  };
}

/** Resolve one reference, holding it to the stored values its field declares. */
const resolveReference = async (
  db: Database | DrizzleTransaction,
  { key, where }: StoredWriteFieldSpec,
  reference: ShortcodeEntity,
  code: string,
): Promise<unknown> => {
  const id = await resolveOrThrow(db, reference, code);
  if (!where?.length) return id;
  const table: PgTable & { id: AnyPgColumn; deletedAt: AnyPgColumn } =
    SHORTCODE_TABLE[reference];
  const columns = getTableColumns(table);
  const [held] = await unwrapDb(db)
    .select({ id: table.id })
    .from(table)
    .where(
      and(
        eq(table.id, id),
        // It can be deleted between the lookup above and this lock.
        notDeleted(table),
        ...where.map(({ field, values }) =>
          inArray(columns[field]!, [...values]),
        ),
      ),
    )
    .for("key share");
  if (!held)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `${key} must reference a live ${ENTITY_LABEL[reference].toLowerCase()} whose ${where
        .map(({ field, values }) => `${field} is ${values.join(" or ")}`)
        .join(" and ")}.`,
    );
  return id;
};

const prepareStoredWriteValues = async (
  db: Database | DrizzleTransaction,
  spec: StoredWriteOperationSpec,
  input: unknown,
  operation: "create" | "update",
): Promise<Record<string, unknown>> => {
  // SAFETY: generated specs bind object write schemas whose parsed output is a record.
  const data = spec.schema.parse(input) as Record<string, unknown>;
  const values: Record<string, unknown> = {};
  for (const field of spec.fields) {
    const { key, reference, range, links, inherit } = field;
    const value = data[key];
    const decided =
      inherit && inheritedWrite(inherit, value, data[inherit.mode], operation);
    if (inherit) values[inherit.mode] = decided?.mode;
    if (range) {
      const dates = value === undefined ? undefined : rangeValue.parse(value);
      values[range.start] =
        dates === undefined ? value : (dates?.start ?? null);
      values[range.end] = dates === undefined ? value : (dates?.end ?? null);
    } else if (decided?.cleared) {
      values[key] = inherit?.empty ? [] : null;
    } else if (reference === null || value === undefined || value === null) {
      values[key] = value;
    } else {
      values[key] = links
        ? await resolveAllOrThrow(
            db,
            reference,
            z.array(z.string()).parse(value),
          )
        : await resolveReference(db, field, reference, String(value));
    }
  }
  return values;
};

/** Build typed create/update/updateById stored writers from data-only generated specs. */
export function buildEntityStoredWrites<const Specs extends StoredWriteSpecMap>(
  specs: Specs & ValidatedStoredWriteSpecs<Specs>,
): EntityStoredWrites<Specs> {
  const result: Record<string, Record<string, unknown>> = {};
  // SAFETY: `specs` is keyed by `ShortcodeEntity` values per `StoredWriteSpecMap`.
  for (const [entity, spec] of Object.entries(specs) as [
    ShortcodeEntity,
    EntityStoredWriteSpec | undefined,
  ][]) {
    if (!spec) continue;
    const entry: Record<string, unknown> = {};
    const flagged = <F extends object>(writer: F, gallery: boolean): F =>
      gallery ? Object.assign(writer, { [GALLERY_WRITE]: true }) : writer;
    if (spec.create) {
      const createSpec = spec.create;
      entry.create = flagged(
        (db: Database | DrizzleTransaction, input: unknown) =>
          prepareStoredWriteValues(db, createSpec, input, "create"),
        createSpec.gallery === true,
      );
    }
    if (spec.update) {
      const updateSpec = spec.update;
      const gallery = updateSpec.gallery === true;
      entry.update = flagged(
        async (
          db: Database | DrizzleTransaction,
          code: string,
          input: unknown,
        ) => ({
          id: await resolveOrThrow(db, entity, code),
          data: await prepareStoredWriteValues(db, updateSpec, input, "update"),
        }),
        gallery,
      );
      entry.updateById = flagged(
        async (
          db: Database | DrizzleTransaction,
          id: EntityId<typeof entity>,
          input: unknown,
        ) => ({
          id,
          data: await prepareStoredWriteValues(db, updateSpec, input, "update"),
        }),
        gallery,
      );
    }
    result[entity] = entry;
  }
  // SAFETY: every entity's entry matches `EntityStoredWriteEntry<E, Specs[E]>`.
  return result as EntityStoredWrites<Specs>;
}
