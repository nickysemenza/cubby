/**
 * The `fields` reconciler (ADR 0029 section 2): one implementation for every
 * entity whose manifest declares AI fill-in. A scope is one record, keyed
 * `entity:id`. Its load reads the record's basis and field columns, the
 * field's earlier values and its precedents; its reconcile reads the
 * assignment and veto decisions and the field Asks' Answers, applies ADR
 * 0028's rules ({@link decideField}) and patches the `apply: "auto"` columns,
 * including a person's assignment, which only this scope may write.
 *
 * Asked: open or Cubby-held `auto` and `review` fields with a usable basis,
 * except a value Cubby held at cutover whose basis and value are unchanged
 * and that no person has since ruled out on another record. A blank field's
 * ask is a fill when it supplies an unaccepted blank.
 * `offer` fields only read an existing answer for the picker. A person-held
 * field and a `fillOnly` field Cubby already filled are not asked here; declared prune reviews may propose removals from a person-held
 * array and always wait for a decision.
 */
import { auditLogActionSchema } from "@cubby/schemas/audit";
import { entitySchema, type Entity } from "@cubby/schemas/entity";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import {
  generatedEntityListFields,
  type GeneratedInherit,
} from "@cubby/schemas/entity-list-fields";
import {
  entityManifest,
  type ShortcodeEntity,
} from "@cubby/schemas/entity-manifest";
import { undecidedFieldValue } from "@cubby/schemas/field-suggestion-policy";
import { FIELDS_SCOPE } from "@cubby/schemas/kernel/capability";
import type { MachineryCapability } from "@cubby/schemas/kernel/capability";
import { getTableColumns, getTableName, sql, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { groupBy } from "es-toolkit";
import { z } from "zod";

import { prepareFieldQuestions } from "~/server/ai/fields/produce";
import { liveReferenceValue } from "~/server/ai/fields/reference-value";
import { productBrandAliases } from "~/server/ai/fields/repo/product-brand-aliases";
import type { ModelInput } from "~/server/ai/model-asks";
import {
  decideField,
  fieldJson,
  valueKey,
  type FieldValue,
} from "~/server/ai/policy/field-rules";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { decision } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { auditLog } from "~/server/db/retained-tables";
import { product, productCategory, spendingCategory } from "~/server/db/schema";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import { publishBrandResearchCollision } from "~/server/generic/data-quality/repo/exceptions";
import { queryEmbeddingAsk } from "~/server/generic/embedding/module";
import {
  defineReadIndex,
  defineReconciler,
  recordSubject,
  source,
  writes,
  indexKey,
  isKnownScope,
  rowKey,
  noScopes,
  rowRule,
  type AskKind,
  type ColumnRef,
  type DependentRule,
  type Dependents,
  type Reads,
  type ScopeReads,
  type Pure,
  type Reconciler,
} from "~/server/kernel/declare";
import { decisionKey } from "~/server/kernel/keys";
import { WorkPausedError } from "~/server/kernel/work-errors";

import { analysisSources, analysisAsk, loadAnalysis } from "./analysis";
import { fieldAsk, fieldBaselineAsk, type FieldAskInput } from "./ask";
import type { PreparedFieldQuestions } from "./produce";
import type { FieldAnswer } from "./repo/field-answer";
import {
  fieldLabelIndexName,
  fieldsPlanOf,
  fieldsPlans,
  type EntityFieldsPlan,
  type FieldPlan,
  type FieldsRow,
} from "./repo/plan";
import {
  correctedSql,
  PRECEDENT_LIMIT,
  personHeldAtSql,
  type Precedent,
} from "./repo/precedents";
import {
  fieldResearchAsk,
  fieldResearchQuestion,
  inheritedFillFields,
  loadInheritedFields,
} from "./research";

/**
 * The version of the rules below and of the plan's reads; a change is swept,
 * never re-asked (ADR 0029 section 11). Raise it when a question stops
 * reading something: scopes keep the old dependency and Answer until they
 * rerun, and only a scope on older rules defers the changed question.
 */
const FIELDS_VERSION = 6;

type Row = FieldsRow;

type FieldsInput = {
  entity: ShortcodeEntity;
  id: string;
  row: Row | null;
  analysis: ModelInput | null;
  /** Values each field held before a later write replaced them. */
  replaced: ReadonlyMap<string, readonly string[]>;
  precedents: ReadonlyMap<string, readonly Precedent[]>;
  /** Values a person ruled out on another record of the entity since this record's last assignment. */
  ruledOutSince: ReadonlyMap<string, readonly string[]>;
  /** Fill fields whose value another record decides; research never overrides them. */
  inherited: ReadonlySet<string>;
  preparations?: ReadonlyMap<string, PreparedFieldQuestions>;
  productIdentityPeers: readonly {
    id: string;
    shortcode: string;
    brandId: string | null;
  }[];
};

// Product_name_brandId_key compares exact names and excludes deleted Products.
// Peer changes must wake a blocked inference without retrying its paid Answer.
const productIdentityNames = defineReadIndex(product, {
  name: "product.fieldIdentityName",
  values: (row) => (row.deletedAt ? [] : [row.name]),
  where: (names) =>
    sql`${product.deletedAt} IS NULL AND ${product.name} = ANY(${textArrayParam(names)})`,
});

function fieldIdentityConflict(
  input: FieldsInput,
  field: FieldPlan,
  value: FieldValue,
) {
  if (input.entity !== "product" || field.key !== "brandId" || value === null)
    return undefined;
  return input.productIdentityPeers.find(
    (peer) => peer.id !== input.id && peer.brandId === value,
  );
}

// Catalog membership, reference labels and inherited contexts used by field preparation.
const fieldSourceTables = [...new Set(Object.values(SHORTCODE_TABLE))];
const moneyHistoryTables = new Set<PgTable>([
  SHORTCODE_TABLE.purchase,
  SHORTCODE_TABLE.expense,
  SHORTCODE_TABLE.financialTransaction,
  SHORTCODE_TABLE.ledgerTransfer,
  SHORTCODE_TABLE.email,
  SHORTCODE_TABLE.shipment,
]);
const parentColumns = ["parentId", "parentProjectId", "parentTaskId"] as const;
const inheritedLabelColumns = new Map<string, Set<string>>();
function addInheritedColumns(
  entity: Entity,
  ...columns: (string | undefined)[]
) {
  const table = entityManifest[entity].dbTable;
  if (!table) return;
  const existing = inheritedLabelColumns.get(table) ?? new Set<string>();
  for (const column of columns) if (column) existing.add(column);
  inheritedLabelColumns.set(table, existing);
}

// Use the same declarations as loadInheritedFields, including modes and
// effective values that are stored on another table.
for (const entity of entitySchema.options) {
  const chains: GeneratedInherit[] = Object.values(
    generatedEntityListFields[entity].inherit,
  );
  for (const chain of chains) {
    addInheritedColumns(entity, chain.column, chain.mode?.column);
    for (const source of chain.from) {
      let sourceEntity = entity;
      if (source.kind === "hierarchy") {
        addInheritedColumns(
          sourceEntity,
          source.parentColumn,
          source.whileSame?.column,
        );
        continue;
      }
      for (const hop of source.hops) {
        addInheritedColumns(sourceEntity, hop.column);
        sourceEntity = hop.target;
      }
      addInheritedColumns(sourceEntity, source.column, source.when?.column);
    }
  }
}

// Category options also show routing values independent of inheritance.
const categoryQuestionColumns = [
  "defaultProjectId",
  "defaultTaskId",
  "defaultTrade",
  "commodity",
];
const labelIndexes = new Map(
  fieldSourceTables.map((table) => {
    const name = getTableName(table);
    const names = new Set([
      "name",
      "title",
      "shortcode",
      "deletedAt",
      ...parentColumns,
      ...(inheritedLabelColumns.get(name) ?? []),
      ...(table === productCategory || table === spendingCategory
        ? categoryQuestionColumns
        : []),
    ]);
    return [
      table,
      defineReadIndex(table, {
        name: fieldLabelIndexName(table),
        values: (row) => [String(row.id)],
        where: (ids) => sql`${table.id} = ANY(${uuidArrayParam(ids)})`,
        related: {
          tables: [table],
          async load(_db, changes) {
            return changes.flatMap(
              ({ table: changed, id, before, after, columns }) =>
                changed === name &&
                (!columns || columns.some((column) => names.has(column))) &&
                (!before ||
                  !after ||
                  [...names].some(
                    (column) =>
                      valueKey(before[column]) !== valueKey(after[column]),
                  ))
                  ? [{ id, values: [id], matches: !!after }]
                  : [],
            );
          },
        },
      }),
    ];
  }),
);

/**
 * Fence projected labels and inherited values along the complete parent
 * chain before loading effective fields or preparing a candidate roster.
 */
async function trackFieldReferences(
  scoped: ScopeReads,
  plan: EntityFieldsPlan,
  input: FieldsInput,
  row: Row,
) {
  const byTable = new Map<(typeof fieldSourceTables)[number], Set<string>>();
  const add = (entity: ShortcodeEntity, value: unknown) => {
    const ids = byTable.get(SHORTCODE_TABLE[entity]) ?? new Set<string>();
    for (const id of Array.isArray(value) ? value : [value])
      if (typeof id === "string" && z.uuid().safeParse(id).success) ids.add(id);
    if (ids.size) byTable.set(SHORTCODE_TABLE[entity], ids);
  };
  for (const field of entityFieldModels[plan.entity].fields) {
    const ref = "reference" in field ? field.reference : null;
    if (
      ref &&
      "entity" in ref &&
      typeof ref.entity === "string" &&
      Object.hasOwn(SHORTCODE_TABLE, ref.entity)
    ) {
      // SAFETY: the generated table map proves this reference points at a shortcode entity.
      add(ref.entity as ShortcodeEntity, row[field.key]);
    }
  }
  for (const field of plan.fields)
    if (field.reference)
      for (const precedent of input.precedents.get(field.key) ?? [])
        add(field.reference, precedent.value);

  await Promise.all(
    [...byTable].map(async ([table, ids]) => {
      const index = labelIndexes.get(table)!;
      const columns = getTableColumns(table);
      const parent = parentColumns.find((column) =>
        Object.hasOwn(columns, column),
      );
      let keys = [...ids];
      const seen = new Set<string>();
      while (keys.length) {
        for (const id of keys) seen.add(id);
        if (!parent) {
          await scoped.prepare([{ index, values: keys }], async () => {});
          break;
        }
        const rows = await scoped.prepare([{ index, values: keys }], (db) =>
          repositoryQueries(db)
            .select({ parent: sql<string | null>`${sql.identifier(parent)}` })
            .from(table)
            .where(sql`${table.id} = ANY(${uuidArrayParam(keys)})`),
        );
        keys = [
          ...new Set(
            rows.flatMap(({ parent }) =>
              typeof parent === "string" && !seen.has(parent) ? [parent] : [],
            ),
          ),
        ];
      }
    }),
  );
}
function fieldInput(input: FieldsInput, field: FieldPlan): FieldAskInput {
  return {
    entity: input.entity,
    field: field.key,
    recordId: input.id,
    row: Object.fromEntries(
      [...new Set([...field.basis, field.key])].map((key) => [
        key,
        fieldJson(input.row![key]),
      ]),
    ),
    precedents: [...(input.precedents.get(field.key) ?? [])],
  };
}
const SCOPE_KEY = /^([A-Za-z][\w-]*):([0-9a-f-]{36})$/u;

/** The record a `fields` scope key names. */
function fieldsScopeRecord(
  key: string,
): { entity: ShortcodeEntity; id: string } | null {
  const match = SCOPE_KEY.exec(key);
  const plan = match ? fieldsPlanOf(match[1]!) : undefined;
  return match && plan ? { entity: plan.entity, id: match[2]! } : null;
}

const columnOf = (plan: EntityFieldsPlan, key: string): SQL => {
  const column = getTableColumns(plan.table)[key];
  if (!column) throw new Error(`${plan.tableName} has no column ${key}`);
  return sql`${sql.identifier(column.name)}`;
};

const labelOf = (value: unknown) => (typeof value === "string" ? value : null);

const auditChanges = z.record(
  z.string(),
  z.object({ from: z.unknown().optional() }).passthrough(),
);

/** One statement per entity: the values each field held before a write replaced them. */
async function loadReplaced(
  reads: Reads,
  plan: EntityFieldsPlan,
  items: readonly { key: string; id: string }[],
): Promise<Map<string, Map<string, string[]>>> {
  const fields = plan.fields.map((field) => field.key);
  if (!fields.length) return new Map();
  const ids = items.map(({ id }) => id);
  const rows = await reads.selectEach(
    auditLog,
    new Map(items.map(({ key, id }) => [key, [rowKey(plan.tableName, id)]])),
    sql`${auditLog.entityKind} = ${plan.entity} AND ${auditLog.entityId} = ANY(${uuidArrayParam(ids)})
      AND ${auditLog.action} = ${auditLogActionSchema.enum.update} AND ${auditLog.changes} ?| ${sql`ARRAY[${sql.join(
        fields.map((field) => sql`${field}`),
        sql`, `,
      )}]::text[]`}`,
  );
  const byRecord = new Map<string, Map<string, string[]>>();
  for (const row of rows) {
    const changes = auditChanges.safeParse(row.changes);
    if (!changes.success) continue;
    const record = byRecord.get(row.entityId) ?? new Map<string, string[]>();
    for (const field of fields) {
      const from = changes.data[field]?.from;
      if (from === undefined || from === null || from === "") continue;
      record.set(field, [...(record.get(field) ?? []), valueKey(from)]);
    }
    byRecord.set(row.entityId, record);
  }
  return byRecord;
}

/**
 * Two statements per entity: per record and field, the values a person vetoed
 * on another record of the entity after this record's newest assignment. A
 * correction rechecks the records where Cubby holds the corrected value; this
 * is the newer member evidence that releases the cutover's hold on them.
 */
const fieldVetoKey = (entity: string, field: string, value: unknown) =>
  JSON.stringify([entity, field, valueKey(value)]);

const fieldVetoes = defineReadIndex(decision, {
  name: "decision.fieldVeto",
  values: (row) =>
    row.channel === "veto" && row.kind === "veto" && row.field
      ? [fieldVetoKey(row.subject.split(":")[0]!, row.field, row.value)]
      : [],
  where: (values) =>
    sql`${decision.channel} = ${"veto"} AND ${decision.kind} = ${"veto"}
      AND split_part(${decision.subject}, ':', 1) = ANY(${textArrayParam(
        values.map(
          (value) =>
            z
              .tuple([z.string(), z.string(), z.string()])
              .parse(JSON.parse(value))[0],
        ),
      )})`,
});

async function loadRuledOutSince(
  reads: Reads,
  plan: EntityFieldsPlan,
  items: readonly { key: string; id: string; row: Row | null }[],
): Promise<Map<string, Map<string, string[]>>> {
  const fields = plan.fields.map((field) => field.key);
  const byRecord = new Map<string, Map<string, string[]>>();
  if (!fields.length || !items.length) return byRecord;
  const ids = items.map(({ id }) => id);
  const subjects = ids.map((id) => recordSubject(plan.entity, id));
  const [vetoes, assignments] = await Promise.all([
    reads.selectEach(
      decision,
      new Map(
        items.map(({ key, row }) => [
          key,
          row
            ? fields.flatMap((field) =>
                blank(row[field])
                  ? []
                  : [
                      indexKey(
                        fieldVetoes.name,
                        fieldVetoKey(plan.entity, field, fieldJson(row[field])),
                      ),
                    ],
              )
            : [],
        ]),
      ),
      sql`${decision.channel} = ${"veto"} AND ${decision.kind} = ${"veto"}
        AND ${decision.field} = ANY(${textArrayParam(fields)})
        AND starts_with(${decision.subject}, ${`${plan.entity}:`})`,
    ),
    reads.selectEach(
      decision,
      new Map(
        items.map(({ key }, index) => [key, [decisionKey(subjects[index]!)]]),
      ),
      sql`${decision.channel} = ${"assignment"} AND ${decision.subject} = ANY(${textArrayParam(subjects)})`,
    ),
  ]);
  if (!vetoes.length) return byRecord;
  const assigned = new Map<string, number>();
  for (const row of assignments) {
    const slot = `${row.subject}\u0000${row.slot}`;
    assigned.set(slot, Math.max(assigned.get(slot) ?? 0, row.at.getTime()));
  }
  for (const [index, id] of ids.entries()) {
    const subject = subjects[index]!;
    const record = new Map<string, string[]>();
    for (const veto of vetoes)
      if (
        veto.subject !== subject &&
        veto.field &&
        veto.at.getTime() > (assigned.get(`${subject}\u0000${veto.field}`) ?? 0)
      )
        record.set(veto.field, [
          ...(record.get(veto.field) ?? []),
          valueKey(veto.value),
        ]);
    if (record.size) byRecord.set(id, record);
  }
  return byRecord;
}

function fieldAssignmentKeys(
  plan: EntityFieldsPlan,
  field: FieldPlan,
  row: Row,
) {
  return field.parents.flatMap((parent) => {
    const value = row[parent];
    return typeof value === "string"
      ? [JSON.stringify([plan.entity, field.key, parent, value])]
      : [];
  });
}

const fieldAssignments = defineReadIndex(decision, {
  name: "decision.fieldAssignment",
  values: () => [],
  // The joined predicate is fenced with prepare; precedent selection uses
  // the parent columns of both rows in its own query.
  where: () => sql`false`,
  related: {
    tables: [decision],
    async load(db, changes) {
      const assignments = changes.flatMap(({ table, after, id }) => {
        if (
          table !== "Decision" ||
          after?.channel !== "assignment" ||
          typeof after.subject !== "string"
        )
          return [];
        const [entity, recordId] = after.subject.split(":");
        const plan = entity ? fieldsPlanOf(entity) : undefined;
        const field = plan?.fields.find(({ key }) => key === after.slot);
        if (
          !plan ||
          !field?.parents.length ||
          !recordId ||
          !z.uuid().safeParse(recordId).success
        )
          return [];
        return [{ id, plan, field, recordId }];
      });
      const byEntity = groupBy(assignments, ({ plan }) => plan.entity);
      return (
        await Promise.all(
          Object.values(byEntity).map(async (entries) => {
            const { plan } = entries[0]!;
            const rows = await repositoryQueries(db)
              .select()
              .from(plan.table)
              .where(
                sql`${plan.table.id} = ANY(${uuidArrayParam(entries.map(({ recordId }) => recordId))})`,
              );
            const byId = new Map(rows.map((row) => [row.id, row]));
            return entries.flatMap(({ id, field, recordId }) => {
              const row = byId.get(recordId);
              return row && !row.deletedAt
                ? [
                    {
                      id,
                      matches: true,
                      values: fieldAssignmentKeys(plan, field, row),
                    },
                  ]
                : [];
            });
          }),
        )
      ).flat();
    },
  },
});

const candidateRow = z.object({
  subject: z.string(),
  field: z.string(),
  corrected: z.boolean(),
  id: z.string(),
  heldAt: z.coerce.date(),
});

/**
 * Each subject's corrected and ordinary precedent candidates. A subject's
 * scope depends on assignments to siblings that share a parent value and on
 * the precedent rows it shows. Sibling assignments can change the roster
 * without reopening accepted inference.
 */
export async function loadFieldPrecedents(
  reads: Reads,
  plan: EntityFieldsPlan,
  subjects: readonly { key: string; row: Row }[],
): Promise<Map<string, Map<string, Precedent[]>>> {
  const fields = plan.fields.filter((field) => field.parents.length);
  if (!fields.length || !subjects.length) return new Map();
  const ids = subjects.map((subject) => String(subject.row.id));
  const live = plan.hasDeletedAt
    ? sql`AND c.${columnOf(plan, "deletedAt")} IS NULL`
    : sql``;
  const candidates = sql.join(
    fields.flatMap((field) => {
      const sameParent = sql.join(
        field.parents.map(
          (key) => sql`c.${columnOf(plan, key)} = s.${columnOf(plan, key)}`,
        ),
        sql` OR `,
      );
      const target = columnOf(plan, field.key);
      return [true, false].map(
        (corrected) => sql`
        SELECT s.id::text AS subject, ${field.key}::text AS field, ${corrected}::boolean AS corrected, p.id::text AS id, p."heldAt"
        FROM ${plan.table} s
        CROSS JOIN LATERAL (
          SELECT c.id, h."heldAt" FROM ${plan.table} c
          CROSS JOIN LATERAL (SELECT ${personHeldAtSql(plan.entity, field.key, sql`c.id`)} AS "heldAt") h
          WHERE c.id <> s.id AND (${sameParent}) ${live}
            AND c.${target} IS NOT NULL
            AND h."heldAt" IS NOT NULL
            ${corrected ? sql`AND ${correctedSql(plan.entity, field.key, sql`c.id`)}` : sql``}
          ORDER BY h."heldAt" DESC, c.id
          LIMIT ${PRECEDENT_LIMIT}
        ) p
        WHERE s.id = ANY(${uuidArrayParam(ids)})`,
      );
    }),
    sql` UNION ALL `,
  );
  await Promise.all(
    subjects.map(({ key, row }) =>
      reads.for(key).prepare(
        [
          {
            index: fieldAssignments,
            values: fields.flatMap((field) =>
              fieldAssignmentKeys(plan, field, row),
            ),
          },
        ],
        async () => {},
      ),
    ),
  );
  const found = z
    .array(candidateRow)
    .parse(
      await reads
        .for(subjects.map(({ key }) => key))
        .prepare(
          [],
          async (db) =>
            (
              await repositoryQueries(db).execute<z.input<typeof candidateRow>>(
                candidates,
              )
            ).rows,
        ),
    );
  const byField = new Map(
    fields.map((field) => [field.key, new Map<string, Precedent[]>()]),
  );
  await Promise.all(
    subjects.map(async ({ key, row: subject }) => {
      const own = found.filter((entry) => entry.subject === String(subject.id));
      // Rows read by identity: only a write to a shown precedent dirties this scope.
      const shown = await reads
        .for(key)
        .rows(plan.table, [...new Set(own.map((entry) => entry.id))]);
      for (const field of fields)
        byField.get(field.key)!.set(
          String(subject.id),
          precedentsOf(
            plan,
            field,
            subject,
            own.filter((entry) => entry.field === field.key),
            shown,
          ),
        );
    }),
  );
  return byField;
}

function precedentsOf(
  plan: EntityFieldsPlan,
  field: FieldPlan,
  subject: Row,
  candidates: readonly z.infer<typeof candidateRow>[],
  shown: ReadonlyMap<string, Row>,
): Precedent[] {
  const correctedIds = new Set(
    candidates.filter((entry) => entry.corrected).map((entry) => entry.id),
  );
  // Match SQL's millisecond precision and identity tie-break.
  const newestFirst = (entries: readonly z.infer<typeof candidateRow>[]) =>
    [...entries].sort(
      (a, b) =>
        b.heldAt.getTime() - a.heldAt.getTime() || a.id.localeCompare(b.id),
    );
  const ordered = [
    ...newestFirst(candidates.filter((entry) => entry.corrected)),
    ...newestFirst(
      candidates.filter(
        (entry) => !entry.corrected && !correctedIds.has(entry.id),
      ),
    ),
  ];
  return ordered
    .flatMap((entry) => {
      const row = shown.get(entry.id);
      return row &&
        !(plan.hasDeletedAt && row.deletedAt) &&
        !blank(row[field.key]) &&
        field.parents.some(
          (key) =>
            subject[key] !== null &&
            subject[key] !== undefined &&
            valueKey(row[key]) === valueKey(subject[key]),
        )
        ? [row]
        : [];
    })
    .slice(0, PRECEDENT_LIMIT)
    .map((row) => ({
      label: plan.label ? labelOf(row[plan.label]) : null,
      value: fieldJson(row[field.key]),
      corrected: correctedIds.has(String(row.id)),
    }));
}

async function load(
  reads: Reads,
  keys: readonly string[],
  prepare = false,
): Promise<Map<string, FieldsInput>> {
  const inputs = new Map<string, FieldsInput>();
  const groups = new Map<ShortcodeEntity, { key: string; id: string }[]>();
  for (const key of keys) {
    const record = fieldsScopeRecord(key);
    if (!record) continue;
    groups.set(record.entity, [
      ...(groups.get(record.entity) ?? []),
      { key, id: record.id },
    ]);
  }
  await Promise.all(
    [...groups].map(async ([entity, items]) => {
      const plan = fieldsPlans().get(entity)!;
      const ids = items.map((item) => item.id);
      // Reads about this entity's records record only for this entity's
      // scopes: a batch mixes entities, and another entity's scope never
      // shows these rows.
      const group = reads.for(items.map((item) => item.key));
      const held = prepare
        ? await reads.selectEach(
            decision,
            new Map(
              items.map(({ key, id }) => [
                key,
                [decisionKey(recordSubject(entity, id))],
              ]),
            ),
            sql`${decision.channel}=${"assignment"} AND ${decision.subject}=ANY(${textArrayParam(items.map((item) => `${entity}:${item.id}`))})`,
          )
        : [];
      held.sort(
        (a, b) => b.at.getTime() - a.at.getTime() || b.id.localeCompare(a.id),
      );
      const assignments = new Map<string, string>();
      for (const row of held)
        if (!assignments.has(`${row.subject}:${row.field}`))
          assignments.set(`${row.subject}:${row.field}`, row.kind);
      const [rows, replaced] = await Promise.all([
        Promise.all(
          items.map(
            async (item): Promise<Row | null> =>
              (await reads.for(item.key).rows(plan.table, [item.id])).get(
                item.id,
              ) ?? null,
          ),
        ),
        loadReplaced(reads, plan, items),
      ]);
      const ruledOutSince = await loadRuledOutSince(
        reads,
        plan,
        items.map((item, index) => ({ ...item, row: rows[index] ?? null })),
      );
      const live: Row[] = rows.flatMap((row) =>
        row && !(plan.hasDeletedAt && row.deletedAt) ? [row] : [],
      );
      const identityItems = items.flatMap((item, index) => {
        const row = rows[index];
        return entity === "product" && row && live.includes(row)
          ? [{ ...item, name: String(row.name) }]
          : [];
      });
      // Capture each keyed revision before one shared, narrow peer read.
      await Promise.all(
        identityItems.map((item) =>
          reads
            .for(item.key)
            .prepare(
              [{ index: productIdentityNames, values: [item.name] }],
              async () => {},
            ),
        ),
      );
      const identityPeers = identityItems.length
        ? await group.prepare([], (db) =>
            repositoryQueries(db)
              .select({
                id: product.id,
                shortcode: product.shortcode,
                name: product.name,
                brandId: product.brandId,
              })
              .from(product)
              .where(
                productIdentityNames.where([
                  ...new Set(identityItems.map((item) => item.name)),
                ]),
              ),
          )
        : [];
      const precedentsByField = await loadFieldPrecedents(
        reads,
        plan,
        items.flatMap((item, index) => {
          const row = rows[index];
          return row && live.includes(row) ? [{ key: item.key, row }] : [];
        }),
      );
      for (const [index, item] of items.entries()) {
        const row = rows[index] ?? null;
        inputs.set(item.key, {
          entity,
          id: item.id,
          row: row && live.includes(row) ? row : null,
          replaced: replaced.get(item.id) ?? new Map(),
          ruledOutSince: ruledOutSince.get(item.id) ?? new Map(),
          inherited: new Set(),
          analysis: row
            ? await loadAnalysis(
                reads.for(item.key),
                entity,
                item.id,
                String(row.name ?? "this location"),
              )
            : null,
          precedents: new Map(
            [...precedentsByField].map(([field, bySubject]) => [
              field,
              bySubject.get(item.id) ?? [],
            ]),
          ),
          productIdentityPeers: identityPeers.filter(
            (peer) => peer.name === row?.name,
          ),
        });
      }
      await Promise.all(
        items.map(async (item) => {
          const loaded = inputs.get(item.key)!;
          if (loaded.row)
            await trackFieldReferences(
              reads.for(item.key),
              plan,
              loaded,
              loaded.row,
            );
        }),
      );
      if (inheritedFillFields(plan).length) {
        const inherited = await group.prepare([], (db) =>
          loadInheritedFields(db, plan, ids),
        );
        for (const item of items)
          inputs.get(item.key)!.inherited = inherited.get(item.id) ?? new Set();
      }
      if (!prepare || entity === "run") return;
      const requests: {
        field: string;
        scopeKey: string;
        input: FieldAskInput;
        preparations: Map<string, PreparedFieldQuestions>;
      }[] = [];
      await Promise.all(
        items.map(async (item) => {
          const loaded = inputs.get(item.key)!;
          if (!loaded.row) return;
          const preparations = new Map<string, PreparedFieldQuestions>();
          loaded.preparations = preparations;
          const fields = plan.fields.filter(
            (field) =>
              (field.mode !== "prune" || !blank(loaded.row![field.key])) &&
              (field.mode === "prune" ||
                !assignments.has(`${entity}:${item.id}:${field.key}`) ||
                assignments.get(`${entity}:${item.id}:${field.key}`) ===
                  "release") &&
              (blank(loaded.row![field.key]) || !field.fillOnly) &&
              field.basis.some((key) => !blank(loaded.row![key])),
          );
          const scoped = reads.for(item.key);
          if (
            entity === "product" &&
            fields.some((field) => field.key === "brandId")
          )
            await scoped.prepare(
              [{ index: productBrandAliases, values: [item.id] }],
              async () => {},
            );
          for (const field of fields)
            requests.push({
              field: field.key,
              scopeKey: item.key,
              input: fieldInput(loaded, field),
              preparations,
            });
        }),
      );
      // Capture each scope's reference revisions before the shared data read.
      // A source write during preparation then fails the publication fence.
      if (!requests.length) return;
      const scopedReads = new Map(
        requests.map((request) => [request.input, reads.for(request.scopeKey)]),
      );
      const prepared = await reads.prepare([], async (db) =>
        prepareFieldQuestions(
          db,
          requests.map((request) => request.input),
          {
            readQueryEmbedding: async (input, text) => {
              const reader = scopedReads.get(input);
              if (!reader)
                throw new Error("A field query must have a scoped reader");
              const [vector] = await reader.answers([
                {
                  kind: queryEmbeddingAsk,
                  input: { text, interactive: false },
                },
              ]);
              return vector === null
                ? null
                : queryEmbeddingAsk.output.parse(vector);
            },
          },
        ),
      );
      // Preparation preserves request order and each field's missing dependencies.
      for (const [index, request] of requests.entries())
        request.preparations.set(request.field, prepared[index]!);
    }),
  );
  return inputs;
}

const blank = (value: unknown) =>
  value === null ||
  value === undefined ||
  value === "" ||
  (Array.isArray(value) && value.length === 0);

/**
 * The `fields` reconciler and its column declarations, built from the
 * manifest; `ask` is the field Ask (a test binds a stand-in producer).
 */
function fieldDependenciesReady(
  c: Pure,
  preparation: PreparedFieldQuestions | undefined,
  held: boolean,
  options: { request: boolean; fill: boolean; optional: boolean },
): boolean {
  if (held) return false;
  let ready = true;
  for (const text of preparation?.queryEmbeddings ?? []) {
    const vector = c.answer(
      queryEmbeddingAsk,
      { text, interactive: false },
      options,
    );
    if (vector.status !== "answered") ready = false;
  }
  if (ready && preparation?.incomplete) {
    if (c.storedAnswersOnly) return false;
    if (options.request)
      throw new WorkPausedError(
        "The field's semantic search candidates are not ready",
      );
  }
  return ready;
}

/**
 * A Member session's research over this basis comes before the decision
 * model, which is then not asked (ADR 0031); it never overrides a value
 * another record decides.
 */
function researchAnswer(
  c: Pure,
  input: FieldsInput,
  field: FieldPlan,
  row: Row,
) {
  if (field.mode !== "fill" || input.inherited.has(field.key)) return null;
  return c.answer(
    fieldResearchAsk,
    fieldResearchQuestion(input.entity, input.id, field, row),
    { request: false },
  );
}

/** `<entity>:` || id, the scope key of a record of `plan`. */
const scopeKeyOf = (plan: EntityFieldsPlan, id: SQL) =>
  sql`${`${plan.entity}:`} || (${id})::text`;

/** `column IN (ids)`, matching a uuid, text or array reference column. */
function referencesAny(column: SQL, type: string, ids: SQL): SQL {
  if (type.endsWith("[]"))
    return sql`${column} && ARRAY(SELECT id::${sql.raw(type.slice(0, -2))} FROM (${ids}) AS referenced(id))`;
  return type === "uuid"
    ? sql`${column} IN (${ids})`
    : sql`${column} IN (SELECT id::text FROM (${ids}) AS referenced(id))`;
}

/**
 * Scopes reading the label of a `table` record (a `SELECT` of uuid) or of
 * one of its ancestors: records referencing it or a descendant, and the
 * siblings that show such a record as a precedent.
 */
function labelReaders(table: PgTable, ids: SQL): SQL {
  const columns = getTableColumns(table);
  const parent = parentColumns.find((column) => Object.hasOwn(columns, column));
  const labelled = parent
    ? sql`WITH RECURSIVE labelled(id) AS (
        ${ids}
        UNION
        SELECT child.id FROM ${table} child
        JOIN labelled ON child.${sql.identifier(columns[parent]!.name)} = labelled.id
      ) SELECT id FROM labelled`
    : ids;
  const parts = [...fieldsPlans().values()].flatMap((plan) => {
    const own = getTableColumns(plan.table);
    return entityFieldModels[plan.entity].fields.flatMap((field) => {
      const ref = "reference" in field ? field.reference : null;
      const column = own[field.key];
      if (
        !ref ||
        !("entity" in ref) ||
        typeof ref.entity !== "string" ||
        !Object.hasOwn(SHORTCODE_TABLE, ref.entity) ||
        // SAFETY: checked against the generated table map above.
        SHORTCODE_TABLE[ref.entity as ShortcodeEntity] !== table ||
        !column
      )
        return [];
      const references = (alias: string) =>
        referencesAny(
          sql`${sql.identifier(alias)}.${sql.identifier(column.name)}`,
          column.getSQLType(),
          labelled,
        );
      const parents =
        plan.fields.find((candidate) => candidate.key === field.key)?.parents ??
        [];
      return [
        sql`SELECT ${scopeKeyOf(plan, sql`r.id`)} AS key FROM ${plan.table} r WHERE ${references("r")}`,
        ...(parents.length
          ? [
              sql`SELECT ${scopeKeyOf(plan, sql`s.id`)} FROM ${plan.table} c
                  JOIN ${plan.table} s ON ${sql.join(
                    parents.map(
                      (key) =>
                        sql`s.${columnOf(plan, key)} = c.${columnOf(plan, key)}`,
                    ),
                    sql` OR `,
                  )}
                  WHERE ${references("c")}`,
            ]
          : []),
      ];
    });
  });
  return parts.length
    ? sql.join(
        parts.map((part) => sql`(${part})`),
        sql` UNION `,
      )
    : noScopes;
}

/**
 * Scopes showing a record of `plan` (uuid `ids`) as a precedent: records
 * sharing a parent value it holds or held (by its audit history).
 */
function precedentReaders(plan: EntityFieldsPlan, ids: readonly string[]): SQL {
  const parents = [...new Set(plan.fields.flatMap((field) => field.parents))];
  if (!parents.length) return noScopes;
  return sql.join(
    parents.map((key) => {
      const column = columnOf(plan, key);
      return sql`(SELECT ${scopeKeyOf(plan, sql`s.id`)} AS key FROM ${plan.table} s
        WHERE s.${column} IN (
          SELECT c.${column} FROM ${plan.table} c WHERE c.id = ANY(${uuidArrayParam(ids)})
          UNION
          SELECT CASE WHEN history.changes->${key}->>'from' ~* '^[0-9a-f-]{36}$'
            THEN (history.changes->${key}->>'from')::uuid END
          FROM "AuditLog" history
          WHERE history."entityKind" = ${plan.entity} AND history."entityId" = ANY(${uuidArrayParam(ids)})
            AND history.changes ? ${key}))`;
    }),
    sql` UNION `,
  );
}

const JSON_TUPLE = z.array(z.string());

/** Parsed JSON tuple index values of at least `length` strings. */
const tuples = (values: readonly string[], length: number) =>
  values.flatMap((value) => {
    try {
      const parsed = JSON_TUPLE.safeParse(JSON.parse(value));
      return parsed.success && parsed.data.length >= length
        ? [parsed.data]
        : [];
    } catch {
      return [];
    }
  });

/**
 * A fields scope `<entity>:<id>` reads its own row, decisions and audit
 * history; labels along the parent chains of the records it references;
 * precedents among records sharing a parent value; vetoes of its values on
 * other records; and the analysis rows of a Location or Run.
 */
function fieldsDependents(plans: readonly EntityFieldsPlan[]): Dependents {
  const planTables = new Set(plans.map((plan) => plan.tableName));
  const analysisTables = new Set(["EntityAttachment", "Image", "RunStep"]);
  return {
    rules: [
      ...plans.flatMap((plan): DependentRule[] => {
        const own = (ids: readonly string[]) => sql`
          SELECT ${`${plan.entity}:`} || id AS key FROM unnest(${textArrayParam(ids)}) AS id
          WHERE ${isKnownScope(FIELDS_SCOPE, sql`${`${plan.entity}:`} || id`)}`;
        return [
          rowRule(
            `row:${plan.tableName}:`,
            (ids) => sql`(${own(ids)}) UNION (${precedentReaders(plan, ids)})`,
          ),
          rowRule(`decision:${plan.entity}:`, own),
        ];
      }),
      ...fieldSourceTables.map((table): DependentRule =>
        rowRule(`index:${labelIndexes.get(table)!.name}:`, (ids) =>
          labelReaders(table, sql`SELECT unnest(${uuidArrayParam(ids)})`),
        ),
      ),
      // Another record's veto rechecks records holding the vetoed value.
      {
        family: `index:${fieldVetoes.name}:`,
        scopes: (values) => {
          const parts = tuples(values, 3).flatMap(([entity, field, value]) => {
            const plan = plans.find((candidate) => candidate.entity === entity);
            const column = plan && getTableColumns(plan.table)[field!];
            if (!plan || !column) return [];
            const type = column.getSQLType();
            const exact = !(
              type.endsWith("[]") ||
              type.startsWith("json") ||
              type.startsWith("timestamp")
            );
            return [
              sql`(SELECT ${scopeKeyOf(plan, sql`id`)} AS key FROM ${plan.table}
                ${exact ? sql`WHERE ${sql.identifier(column.name)}::text = ${value}` : sql``})`,
            ];
          });
          return parts.length ? sql.join(parts, sql` UNION `) : noScopes;
        },
      },
      // An assignment to a sibling changes the precedent roster of every
      // record sharing the parent value.
      {
        family: `index:${fieldAssignments.name}:`,
        scopes: (values) => {
          const parts = tuples(values, 4).flatMap(
            ([entity, , parent, value]) => {
              const plan = plans.find(
                (candidate) => candidate.entity === entity,
              );
              if (!plan || !Object.hasOwn(getTableColumns(plan.table), parent!))
                return [];
              return [
                sql`(SELECT ${scopeKeyOf(plan, sql`id`)} AS key FROM ${plan.table}
                WHERE ${columnOf(plan, parent!)}::text = ${value})`,
              ];
            },
          );
          return parts.length ? sql.join(parts, sql` UNION `) : noScopes;
        },
      },
      {
        family: `index:${productIdentityNames.name}:`,
        scopes: (names) =>
          sql`SELECT 'product:' || id::text AS key FROM ${product} WHERE ${product.name} = ANY(${textArrayParam(names)})`,
      },
      rowRule(
        `index:${productBrandAliases.name}:`,
        (ids) =>
          sql`SELECT 'product:' || id AS key FROM unnest(${textArrayParam(ids)}) AS id`,
      ),
      rowRule(
        "row:EntityAttachment:",
        (ids) => sql`
          SELECT attached."entityKind" || ':' || attached."entityId"::text AS key
          FROM "EntityAttachment" attached
          WHERE attached.id = ANY(${uuidArrayParam(ids)}) AND attached."entityKind" = ${"location"}`,
      ),
      rowRule(
        "row:Image:",
        (ids) => sql`
          SELECT attached."entityKind" || ':' || attached."entityId"::text AS key
          FROM "EntityAttachment" attached
          WHERE attached."imageId" = ANY(${uuidArrayParam(ids)}) AND attached."entityKind" = ${"location"}`,
      ),
      rowRule(
        "row:RunStep:",
        (ids) => sql`
          SELECT 'run:' || step."runId"::text AS key FROM "RunStep" step
          WHERE step.id = ANY(${uuidArrayParam(ids)})`,
      ),
    ],
    // Audit history and decisions are read by the record's row and subject
    // keys; predicate reads by the index keys above. Label lookups name the
    // referenced records' tables only through their label index.
    unread: [
      "table:",
      "column:",
      "row:AuditLog:",
      "row:Decision:",
      ...fieldSourceTables.flatMap((table) => {
        const name = getTableName(table);
        return planTables.has(name) || analysisTables.has(name)
          ? []
          : [`row:${name}:`];
      }),
    ],
  };
}

export function fieldsReconciler(
  ask: AskKind<FieldAskInput, FieldAnswer> = fieldAsk,
): Reconciler<FieldsInput> {
  const plans = [...fieldsPlans().values()];
  const writeRefs = new Map<ShortcodeEntity, ColumnRef>(
    plans.flatMap((plan) =>
      plan.writes.length
        ? [
            [
              plan.entity,
              // SAFETY: the plan lists only columns of this table.
              writes(plan.table, plan.writes as never[], {
                entity: plan.entity,
              }),
            ] as const,
          ]
        : [],
    ),
  );
  return defineReconciler<FieldsInput>({
    scope: FIELDS_SCOPE,
    lane: "catalog",
    version: FIELDS_VERSION,
    reads: [
      // SAFETY: as above.
      ...fieldSourceTables.map((table) =>
        (moneyHistoryTables.has(table) ? source.history : source.table)(
          table,
          Object.keys(getTableColumns(table)) as never[],
          [
            labelIndexes.get(table)!,
            ...(table === product
              ? [productIdentityNames, productBrandAliases]
              : []),
          ],
        ),
      ),
      source.table(auditLog, ["changes"], undefined, ["entityId"]),
      source.table(
        decision,
        ["subject", "slot", "field", "channel", "kind", "at", "value"],
        [fieldAssignments, fieldVetoes],
      ),
      ...analysisSources,
    ],
    writes: [...writeRefs.values()],
    dependents: fieldsDependents(plans),
    asks: [
      ask,
      fieldBaselineAsk,
      fieldResearchAsk,
      queryEmbeddingAsk,
      analysisAsk("location"),
      analysisAsk("run"),
    ],
    load: (reads, keys) => load(reads, keys, ask === fieldAsk),
    async publishGaps(tx, scope, gaps) {
      if (gaps.some((gap) => gap.cohort === "brand_collision")) {
        for (const gap of gaps)
          if (gap.cohort === "brand_collision" && gap.relatedSubjects?.[0])
            await publishBrandResearchCollision(
              tx,
              scope.key,
              gap.relatedSubjects[0],
            );
      }
      return gaps.filter((gap) => gap.cohort !== "brand_collision");
    },
    // oxlint-disable-next-line complexity -- the value, current authority and evidence share a single field decision.
    reconcile(input, c) {
      const plan = fieldsPlans().get(input.entity)!;
      // Fields patch an authored identity; imported legacy keys remain accepted
      // even when the field has no answer or the payload was soft-deleted.
      const target = writeRefs.get(input.entity);
      if (target)
        for (const key of c.existing(target)) c.retire(target, key, "keep");
      const row = input.row;
      if (!row) return c.done();
      const subject = recordSubject(input.entity, input.id);
      const cacheOnly =
        c.storedAnswersOnly ||
        c.changedSinceAcceptance([
          rowKey(plan.tableName, input.id),
          decisionKey(subject),
        ]) === false;
      if (input.analysis)
        c.answer(analysisAsk(input.entity), input.analysis, {
          optional: true,
          request: !cacheOnly,
        });
      const changedFields = new Set<string>();
      for (const field of plan.fields) {
        if (field.mode === "prune" && blank(row[field.key])) continue;
        const assignment = c.decision("assignment", subject, field.key);
        const vetoed = (
          c.decision("veto", subject, field.key)?.values ?? []
        ).map(valueKey);
        const raw = row[field.key];
        // SAFETY: fill fields are scalar columns (enums, references, text).
        const current = fieldJson(raw) as FieldValue;
        const currentUndecided = undecidedFieldValue(
          input.entity,
          field.key,
          raw,
        );
        const ruledOut =
          !currentUndecided && vetoed.includes(valueKey(current));
        const prune = field.mode === "prune";
        const asked =
          (assignment === null || prune) &&
          (prune || currentUndecided || ruledOut || !field.fillOnly) &&
          field.basis.some((key) => !blank(row[key]));
        let proposal = null;
        let sourced = false;
        if (asked) {
          const askInput: FieldAskInput = {
            entity: input.entity,
            field: field.key,
            recordId: input.id,
            row: Object.fromEntries(
              [...new Set([...field.basis, field.key])].map((key) => [
                key,
                fieldJson(row[key]),
              ]),
            ),
            precedents: [...(input.precedents.get(field.key) ?? [])],
            questions: input.preparations?.get(field.key)?.questions,
          };
          // The cutover's value stands while its basis and value are unchanged
          // and no person has since ruled that value out on another record.
          const baseline = c.answer(
            fieldBaselineAsk,
            { entity: input.entity, recordId: input.id, field: field.key },
            { request: false },
          );
          const held =
            baseline.status === "answered" &&
            !(input.ruledOutSince.get(field.key) ?? []).includes(
              valueKey(current),
            ) &&
            Object.entries(askInput.row).every(
              ([key, value]) =>
                valueKey(fieldJson(baseline.output.record[key])) ===
                valueKey(value),
            );
          // Asking for a blank field changes no accepted record.
          const options = {
            request: !cacheOnly && field.apply !== "offer",
            fill: currentUndecided && !prune,
            optional: !prune,
          };
          const research = researchAnswer(c, input, field, row);
          const answer =
            research?.status === "answered"
              ? research
              : fieldDependenciesReady(
                    c,
                    input.preparations?.get(field.key),
                    held,
                    options,
                  )
                ? c.answer(ask, askInput, options)
                : null;
          if (answer?.status === "answered") {
            proposal = answer.output.proposal;
            sourced = research?.status === "answered";
          }
        }
        // A person's decision on a column this scope owns is applied here;
        // the entity's writer applies only authored columns (decide).
        const authored =
          assignment && target && field.apply === "auto" ? assignment : null;
        if (!authored && cacheOnly && !currentUndecided) continue;
        const verdict = authored
          ? {
              kind: "write" as const,
              // SAFETY: an assignment's value is the field's scalar JSON.
              value:
                authored.kind === "set"
                  ? (authored.value as FieldValue)
                  : field.undecided,
            }
          : decideField({
              apply: field.apply,
              fillOnly: field.fillOnly,
              current,
              currentUndecided,
              personHolds: !prune && assignment !== null,
              vetoed,
              replaced: (input.replaced.get(field.key) ?? []).filter(
                (value) => value !== valueKey(current),
              ),
              proposal,
            });
        if (verdict.kind === "write" && target) {
          // A reference names its live record: follow merges, and never write
          // a record that no longer exists (the column's foreign key refuses it).
          const value = field.reference
            ? liveReferenceValue(
                verdict.value,
                field.reference,
                (entity, ref) => c.reference(entity, ref),
                field.undecided,
              )
            : verdict.value;
          if (value === undefined) continue;
          if (authored && valueKey(value) === valueKey(current)) continue;
          const collision = fieldIdentityConflict(input, field, value);
          if (collision) {
            c.gap.agent("Proposed brand matches another Product.", {
              cause: "fields.proposed-brand-matches-another-product",
              cohort: "brand_collision",
              relatedSubjects: [recordSubject("product", collision.id)],
            });
            continue;
          }
          const supportedFill =
            sourced &&
            currentUndecided &&
            !assignment &&
            proposal?.runnerUp === null &&
            valueKey(proposal.value) === valueKey(value);
          c.patch(
            target,
            input.id,
            { [field.key]: value },
            supportedFill
              ? { provenance: { [field.key]: "supported-field-fill" } }
              : undefined,
          );

          changedFields.add(field.key);
        } else if (verdict.kind === "review")
          c.gap.agent(
            `Review ${entityFieldModels[plan.entity].fields.find((candidate) => candidate.key === field.key)?.label ?? "this value"}`,
            {
              cause: "fields.review",
              actions: [
                {
                  channel: "assignment",
                  kind: "set",
                  subject,
                  field: field.key,
                  value: verdict.proposal.value,
                  label: "Use this value",
                },
                {
                  channel: "veto",
                  kind: "veto",
                  subject,
                  field: field.key,
                  value: verdict.proposal.value,
                  label: "Wrong",
                },
              ],
            },
          );
      }
      if (
        plan.fields.some((field) =>
          field.basis.some(
            (key) => key !== field.key && changedFields.has(key),
          ),
        )
      )
        c.emit({ kind: FIELDS_SCOPE, key: `${input.entity}:${input.id}` });
      return c.done();
    },
  });
}

/** The machinery capability of every authored entity with a `fields` scope. */
export function fieldsCapabilities(): MachineryCapability[] {
  return [...fieldsPlans().keys()].map((entity) => ({
    entity,
    owning: null,
    fields: true,
    quality: false,
  }));
}
