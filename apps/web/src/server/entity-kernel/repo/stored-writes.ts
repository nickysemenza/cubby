import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import type { EntityId } from "@cubby/schemas/identifiers";
import type { ShortcodeFor } from "@cubby/schemas/values/shortcode";
import type { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import type { ShortcodeInsertValues } from "~/server/generic/shortcode/repo/shortcode-utils";

type StoredWriteFieldSpec = Readonly<{
  key: string;
  reference: ShortcodeEntity | null;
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

type ResolvedStoredValues<
  S extends z.ZodType,
  Fields extends readonly StoredWriteFieldSpec[],
> = {
  [F in Fields[number] as F["key"]]: ResolvedStoredValue<
    z.output<S>[F["key"] & keyof z.output<S>],
    F["reference"]
  >;
};

type ValidatedStoredWriteSpecs<Specs extends StoredWriteSpecMap> = {
  [E in keyof Specs]: E extends ShortcodeEntity
    ? Specs[E] extends EntityStoredWriteSpec
      ? {
          readonly create?: Specs[E]["create"] extends StoredWriteOperationSpec
            ? ResolvedStoredValues<
                Specs[E]["create"]["schema"],
                Specs[E]["create"]["fields"]
              > extends ShortcodeInsertValues<E>
              ? Specs[E]["create"]
              : never
            : undefined;
          readonly update?: Specs[E]["update"] extends StoredWriteOperationSpec
            ? ResolvedStoredValues<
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

const prepareStoredWriteValues = async (
  db: Database | DrizzleTransaction,
  spec: StoredWriteOperationSpec,
  input: unknown,
): Promise<Record<string, unknown>> => {
  // SAFETY: generated specs bind object write schemas whose parsed output is a record.
  const data = spec.schema.parse(input) as Record<string, unknown>;
  const values: Record<string, unknown> = {};
  for (const field of spec.fields) {
    const value = data[field.key];
    values[field.key] =
      field.reference === null || value === undefined || value === null
        ? value
        : await resolveOrThrow(db, field.reference, String(value));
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
