import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import type { EntityId } from "@cubby/schemas/identifiers";
import type { ShortcodeFor } from "@cubby/schemas/values/shortcode";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import {
  resolveAllOrThrow,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import type { ShortcodeInsertValues } from "~/server/generic/shortcode/repo/shortcode-utils";

type StoredWriteFieldSpec = Readonly<{
  key: string;
  reference: ShortcodeEntity | null;
  /** The two date columns a range field stores. */
  range?: Readonly<{ start: string; end: string }>;
  /** Not a column: a link set resolved to ids, for the entity's `relations`. */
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
    | LinkSet<EntityId<NonNullable<F["reference"]>>[]>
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

const rangeValue = z
  .object({ start: z.string().nullish(), end: z.string().nullish() })
  .nullable();

const prepareStoredWriteValues = async (
  db: Database | DrizzleTransaction,
  spec: StoredWriteOperationSpec,
  input: unknown,
): Promise<Record<string, unknown>> => {
  // SAFETY: generated specs bind object write schemas whose parsed output is a record.
  const data = spec.schema.parse(input) as Record<string, unknown>;
  const values: Record<string, unknown> = {};
  for (const { key, reference, range, links } of spec.fields) {
    const value = data[key];
    if (range) {
      const dates = value === undefined ? undefined : rangeValue.parse(value);
      values[range.start] =
        dates === undefined ? value : (dates?.start ?? null);
      values[range.end] = dates === undefined ? value : (dates?.end ?? null);
    } else if (reference === null || value === undefined || value === null) {
      values[key] = value;
    } else {
      values[key] = links
        ? await resolveAllOrThrow(
            db,
            reference,
            z.array(z.string()).parse(value),
          )
        : await resolveOrThrow(db, reference, String(value));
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
          prepareStoredWriteValues(db, createSpec, input),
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
          data: await prepareStoredWriteValues(db, updateSpec, input),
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
          data: await prepareStoredWriteValues(db, updateSpec, input),
        }),
        gallery,
      );
    }
    result[entity] = entry;
  }
  // SAFETY: every entity's entry matches `EntityStoredWriteEntry<E, Specs[E]>`.
  return result as EntityStoredWrites<Specs>;
}
