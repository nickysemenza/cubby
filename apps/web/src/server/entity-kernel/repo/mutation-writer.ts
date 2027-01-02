import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import type { EntityId } from "@cubby/schemas/identifiers";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { selectListReadFields } from "~/server/generic/list/repo/list-read-schema";
import { lookupEntityReferences } from "~/server/generic/shortcode/repo/shortcode-resolver";

type ReaderDb = Database | DrizzleTransaction;

// Keep mutation construction independent of repository lifecycle imports: image writers
// are also reached while those lifecycle dependencies initialize during corpus startup.
/** A mutation's authoritative identity and non-response effects survive every output demand. */
export type MutationReceipt<E extends ShortcodeEntity> = {
  entityId: EntityId<E>;
  shortcode?: string;
  beforeColumns?: Readonly<Record<string, unknown>>;
  savedColumns?: Readonly<Record<string, unknown>>;
  detachedImageKeys?: string[];
  warnings?: readonly string[];
};

/** Publish the standard write result through the entity's existing ID reader. */
export async function readMutationById<
  Db extends ReaderDb,
  Id extends string,
  Output,
>(
  getById: (db: Db, id: Id) => Promise<Output>,
  db: Db,
  entityId: Id,
): Promise<{ output: Output; entityId: Id }> {
  return { output: await getById(db, entityId), entityId };
}

/** Only columns written by this statement can be echoed from RETURNING.
 * Omitted and scope-owned fields can change later in the transaction. */
export function savedAuthoredColumns(
  row: object,
  authored: object,
): Record<string, unknown> {
  const values: Readonly<Record<string, unknown>> = { ...row };
  return Object.fromEntries(
    Object.entries(authored)
      .filter(([key, value]) => value !== undefined && key in values)
      .map(([key]) => [key, values[key]]),
  );
}

type MutationWriteFn<
  E extends ShortcodeEntity,
  Args extends [ReaderDb, ...unknown[]],
  Full,
  Receipt extends MutationReceipt<E>,
> = <Output>(
  readOutput: (
    receipt: NoInfer<Receipt>,
    readFull?: () => Promise<NoInfer<Full>>,
  ) => Promise<Output>,
  ...args: Args
) => Promise<Output>;

type MutationWriter<
  E extends ShortcodeEntity,
  Args extends [ReaderDb, ...unknown[]],
  Full,
  Receipt extends MutationReceipt<E>,
> = ((...args: Args) => Promise<Full>) & {
  read: (
    fields: readonly string[],
    ...args: Args
  ) => Promise<Receipt & { output: ReturnType<typeof selectListReadFields> }>;
  withOutput: MutationWriteFn<E, Args, Full, Receipt>;
};

/** One mutation body; only its final output reader varies between full and requested fields. */
export function defineMutationWriter<
  const E extends ShortcodeEntity,
  Db extends ReaderDb,
  Rest extends unknown[],
  Output,
  Receipt extends MutationReceipt<E> = MutationReceipt<E>,
>(config: {
  entity: E;
  readById: (db: Db, id: EntityId<E>) => Promise<Output>;
  write: MutationWriteFn<
    E,
    [db: Db, ...rest: Rest],
    { output: Output; entityId: EntityId<E> },
    Receipt
  >;
  item?: (full: { output: NoInfer<Output>; entityId: EntityId<E> }) => object;
}): MutationWriter<
  E,
  [db: Db, ...rest: Rest],
  { output: Output; entityId: EntityId<E> },
  Receipt
>;
export function defineMutationWriter<
  const E extends ShortcodeEntity,
  Args extends [ReaderDb, ...unknown[]],
  Full,
  Receipt extends MutationReceipt<E> = MutationReceipt<E>,
>(config: {
  entity: E;
  write: MutationWriteFn<E, Args, Full, Receipt>;
  read: (receipt: Receipt, ...args: Args) => Promise<Full>;
  item?: (full: NoInfer<Full>) => object;
}): MutationWriter<E, Args, Full, Receipt>;
export function defineMutationWriter<
  const E extends ShortcodeEntity,
  Args extends [ReaderDb, ...unknown[]],
  Full,
  Receipt extends MutationReceipt<E> = MutationReceipt<E>,
>(config: {
  entity: E;
  write: MutationWriteFn<E, Args, Full, Receipt>;
  read?: (receipt: Receipt, ...args: Args) => Promise<Full>;
  readById?: (db: Args[0], id: EntityId<E>) => Promise<unknown>;
  item?: (full: NoInfer<Full>) => object;
}): MutationWriter<E, Args, Full, Receipt> {
  const readReceipt = (receipt: Receipt, ...args: Args): Promise<Full> => {
    if (config.read) return config.read(receipt, ...args);
    if (config.readById) {
      // SAFETY: the `readById` overload constrains `Full` to `{ output: Output; entityId: EntityId<E> }`.
      return readMutationById(
        config.readById,
        args[0],
        receipt.entityId,
      ) as Promise<Full>;
    }
    throw new Error(`Missing reader for ${config.entity} mutation writer`);
  };
  // Methods, not arrow constants: the dev SSR transform wraps named arrow
  // constants in `__name(...)`, which is undefined during Worker startup.
  const writer = {
    run(...args: Args): Promise<Full> {
      return config.write(
        (receipt, readFull) =>
          readFull ? readFull() : readReceipt(receipt, ...args),
        ...args,
      );
    },
    read(fields: readonly string[], ...args: Args) {
      return config.write(
        async (receipt, readFull) => {
          if (fields.every((field) => field === "id")) {
            const code =
              receipt.shortcode ??
              (
                await lookupEntityReferences(args[0], config.entity, [
                  receipt.entityId,
                ])
              ).get(receipt.entityId)?.id;
            if (!code)
              throw new Error(`Missing ${config.entity} mutation identity`);
            return { ...receipt, output: { id: code } };
          }
          const full = await (readFull
            ? readFull()
            : readReceipt(receipt, ...args));
          let item = config.item?.(full);
          if (item === undefined) {
            const envelope = z
              .object({ output: z.looseObject({}) })
              .safeParse(full);
            item = envelope.success
              ? envelope.data.output
              : z.looseObject({}).parse(full);
          }
          return {
            ...receipt,
            output: selectListReadFields(
              z.looseObject({ id: z.string() }).parse(item),
              fields,
            ),
          };
        },
        ...args,
      );
    },
  };
  return Object.assign(writer.run, {
    read: writer.read,
    withOutput: config.write,
  });
}
