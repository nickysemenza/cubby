/** Manifest-owned typed results and ordering for the derived snapshot Pass. */
import { entitySchema, type Entity } from "@cubby/schemas/entity";
import { storedDerivedManifest } from "@cubby/schemas/entity-stored-derived";
import { z } from "zod";

/**
 * One `stored.inputs` path step as the manifest carries it (ADR 0021). Strict,
 * like every input field below: a manifest field this parse does not know
 * fails loudly instead of being stripped into a broad sweep.
 */
const storedPathStep = z.strictObject({
  table: z.string(),
  from: z.string(),
  to: z.string(),
  jsonKey: z.string().optional(),
  fromJsonKey: z.string().optional(),
  where: z.record(z.string(), z.string()).optional(),
  prefix: z.record(z.string(), z.string()).optional(),
  recursive: z
    .strictObject({ maxDepth: z.number().int().positive() })
    .optional(),
});

/** One `stored.inputs` row as the manifest carries it (ADR 0021). */
const storedInput = z.strictObject({
  table: z.string(),
  match: z.record(z.string(), z.string()),
  capture: z.literal(false).optional(),
  columns: z.array(z.string()).optional(),
  where: z.record(z.string(), z.string()).optional(),
  except: z.array(z.string()).optional(),
  path: z.array(storedPathStep).optional(),
  paths: z.array(z.array(storedPathStep)).optional(),
  json: z
    .union([
      z.strictObject({
        array: z.array(z.string()).optional(),
        key: z.string(),
      }),
      z.strictObject({ elements: z.literal(true) }),
    ])
    .optional(),
  targetWhere: z.record(z.string(), z.string().nullable()).optional(),
  peers: z.literal(true).optional(),
  onInsert: z
    .union([
      z.literal("none"),
      z.literal("all"),
      z.strictObject({ whenSet: z.array(z.string()).min(1) }),
    ])
    .optional(),
  selection: z
    .strictObject({
      key: z.string(),
      path: z.array(storedPathStep).optional(),
      retained: z.strictObject({ array: z.array(z.string()), key: z.string() }),
    })
    .optional(),
});
export type StoredPathStep = z.infer<typeof storedPathStep>;
export type StoredInput = z.infer<typeof storedInput>;

const storedEntry = z.object({
  entity: entitySchema,
  key: z.string(),
  table: z.string().nullable(),
  type: z.string(),
  publishes: z.enum(["derivedValue", "ownTable"]),
  stored: z.object({
    compute: z.string(),
    inputs: z.array(storedInput).optional(),
    reconciler: z.string().optional(),
    rebuildPhase: z
      .enum(["facts", "quality", "search", "diagnostics"])
      .optional(),
    snapshotSource: z
      .object({
        table: z.string(),
        value: z.union([z.string(), z.record(z.string(), z.string())]),
        computedAt: z.string(),
        decidedBy: z.string().optional(),
        sort: z.string().optional(),
        storage: z.enum(["json", "number", "text"]).optional(),
        view: z.boolean().optional(),
      })
      .optional(),
    recordSource: z
      .object({
        value: z.string(),
        computedAt: z.string(),
        freshAt: z.string().optional(),
      })
      .optional(),
    dependsOn: z
      .array(
        z.strictObject({
          entity: entitySchema,
          key: z.string(),
          /** Dependency-record column → this record's column; omitted means `{ id: "id" }`. */
          match: z.record(z.string(), z.string()).optional(),
          /** A link table from dependency records to this declaration's records. */
          through: z
            .strictObject({
              table: z.string(),
              source: z.string(),
              dependent: z.string(),
              where: z.record(z.string(), z.string()).optional(),
            })
            .optional(),
          /** Steps from dependency record IDs to this declaration's record IDs. */
          path: z.array(storedPathStep).optional(),
        }),
      )
      .optional(),
  }),
});

const sortTypeOf = (type: string): "number" | "date" | "text" | null =>
  type === "number"
    ? "number"
    : type === "date"
      ? "date"
      : type
        ? "text"
        : null;

type StoredEntry = z.infer<typeof storedEntry>;
export type EntityStoredDerivedDeclaration = Pick<
  StoredEntry,
  "entity" | "key" | "publishes"
> & {
  readonly target: string;
  readonly table: string;
  readonly compute: string;
  readonly reconciler?: string;
  readonly rebuildPhase: NonNullable<StoredEntry["stored"]["rebuildPhase"]>;
  readonly inputs: readonly StoredInput[];
  readonly snapshotSource: StoredEntry["stored"]["snapshotSource"];
  readonly recordSource: NonNullable<
    StoredEntry["stored"]["recordSource"]
  > | null;
  readonly sort: "number" | "date" | "text" | null;
  readonly dependsOn: Readonly<NonNullable<StoredEntry["stored"]["dependsOn"]>>;
};

const manifestDeclarations = (): EntityStoredDerivedDeclaration[] =>
  z
    .array(storedEntry)
    .parse(storedDerivedManifest)
    .flatMap((entry) =>
      entry.table
        ? [
            {
              entity: entry.entity,
              key: entry.key,
              target: `${entry.entity}.${entry.key}`,
              table: entry.table,
              compute: entry.stored.compute,
              reconciler: entry.stored.reconciler,
              rebuildPhase: entry.stored.rebuildPhase ?? "facts",
              publishes: entry.publishes,
              recordSource: entry.stored.recordSource ?? null,
              snapshotSource: entry.stored.snapshotSource,
              inputs: entry.stored.inputs ?? [],
              sort: sortTypeOf(entry.type),
              dependsOn: entry.stored.dependsOn ?? [],
            },
          ]
        : [],
    );

let cached: readonly EntityStoredDerivedDeclaration[] | null = null;

export function entityStoredDerivedDeclarations(): readonly EntityStoredDerivedDeclaration[] {
  cached ??= manifestDeclarations();
  return cached;
}

export function storedDerived(
  entity: Entity,
  key: string,
): EntityStoredDerivedDeclaration | null {
  return (
    entityStoredDerivedDeclarations().find(
      (entry) => entry.entity === entity && entry.key === key,
    ) ?? null
  );
}
