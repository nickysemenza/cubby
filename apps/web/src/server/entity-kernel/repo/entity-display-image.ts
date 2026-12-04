import {
  displayImagesField,
  type DisplayCover,
  type DisplayImageSummary,
} from "@cubby/schemas/display-images";
import {
  type Entity,
  type EntityRef as PublicEntityRef,
  entityRefKey,
  entitySchema,
} from "@cubby/schemas/entity";
import type { RelationshipPathStep } from "@cubby/schemas/entity-integrity";
import {
  allEntities,
  entityManifest,
  imageDisplayBindings,
  imageDisplayPolicy,
  localRelationshipByKey,
  shortcodeEntities,
} from "@cubby/schemas/entity-manifest";
import type { RawEntityAttachmentRead } from "@cubby/schemas/entity-media-raw-read";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { fieldResolutionsSchema } from "@cubby/schemas/field-resolution";
import { imageShortcode } from "@cubby/schemas/identifiers";
import {
  imageDerivativePurpose,
  imageDerivativeStatus,
} from "@cubby/schemas/image-processing";
import type {
  ImageRepresentations,
  ImageUrlSummary,
} from "@cubby/schemas/image-summary";
import { productImagePurpose } from "@cubby/schemas/image-summary";
import { HOUSEHOLD_PROJECT_SHORTCODE } from "@cubby/schemas/project";
import { parseShortcode } from "@cubby/shared";
import {
  and,
  asc,
  eq,
  getTableColumns,
  inArray,
  sql,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";

import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import type { Database, DrizzleTransaction } from "~/server/db";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { mapImages } from "~/server/db/helpers/transform";
import { entityAttachment, image } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { effectiveExpenseProjectSql } from "~/server/domains/expense/repo/expense-inheritance";
import { loadImageRepresentations } from "~/server/domains/image-processing/repo/image-processing";
import {
  imageRepresentationRow,
  imageRepresentationRowsSql,
  imageRepresentationsFromRows,
} from "~/server/domains/image-processing/repo/image-representations";
import {
  compatibleSubjectLiftOutputs,
  IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
} from "~/server/domains/image-processing/repo/processor-policy";
import { displayableImageSql } from "~/server/domains/image/repo/image-displayability";
import { hydrateImageReadProjection } from "~/server/domains/image/repo/image-read-projection";
import { sourceTransactionDisplayImages } from "~/server/domains/transaction-import/repo/display-image-source";
import type { PageFieldReadContexts } from "~/server/generic/derived/repo/read-context";
import {
  compileTraversal,
  renderJoins,
  inheritedRelationSql,
  type InheritedRelation,
} from "~/server/generic/relatedness/repo/traversal";
import { resolveLiveShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { withRecordEmoji } from "./entity-emoji";

const imageEntity = sqlEnumConstant(entitySchema, entitySchema.enum.image);
const principalLine = sqlEnumConstant(
  expenseLineKindSchema,
  expenseLineKindSchema.enum.principal,
);
const readyDerivative = sqlEnumConstant(
  imageDerivativeStatus,
  imageDerivativeStatus.enum.ready,
);
const transparentDerivative = sqlEnumConstant(
  imageDerivativePurpose,
  imageDerivativePurpose.enum.transparent,
);

/** A private database identity used only while hydrating public read models. */
export interface EntityDisplayImageRef {
  entityKind: Entity;
  entityId: string;
}

type DisplaySource = Readonly<{
  entity: Entity;
  target: Entity;
  priority: number;
  groups: readonly Readonly<{
    hopIndex: number;
    ordering: "declared" | "newest" | "oldest";
  }>[];
  path: readonly RelationshipPathStep[];
}>;

type DisplayPath = Readonly<{
  target: Entity;
  steps: readonly RelationshipPathStep[];
}>;

type DisplayBranch = Readonly<{
  entity: Entity;
  branch: SQL;
  expenseProjectRefs: SQL | null;
  inheritedRelations: readonly InheritedRelation[];
  sharedProject?: Readonly<{
    key: string;
    anchors: SQL;
    candidates: SQL;
    read: SQL;
  }>;
}>;

/** One statement-local relation per inherited field a borrowed path follows. */
const inheritedRelationName = (entity: Entity, field: string) =>
  `display_inherited_${sourceAlias(entity)}_${sourceAlias(field)}`;

/** Each inherited relation the selected branches use, once. */
const inheritedRelationsSql = (branches: readonly DisplayBranch[]): SQL => {
  const relations = new Map(
    branches
      .flatMap((branch) => branch.inheritedRelations)
      .map((relation) => [relation.name, relation]),
  );
  return relations.size
    ? sql`, ${sql.join([...relations.values()].map(inheritedRelationSql), sql`, `)}`
    : sql``;
};

const EXPENSE_PROJECT_RELATION = "display_expense_project";

/** Borrowed media follows declared paths; only direct Image relationships own files. */
const imageRelationshipSteps = (
  entity: Entity,
): readonly RelationshipPathStep[] => {
  const imageRelation = entityManifest[entity].relationships.filter(
    (relation) => relation.target === "image",
  );
  if (imageRelation.length !== 1) {
    throw new Error(
      `Image-owning ${entity} must declare exactly one direct image relationship`,
    );
  }
  return localRelationshipByKey(entity, imageRelation[0]!.key).provenance.steps;
};

const displayPathSteps = (
  entity: Entity,
  relationPath: readonly string[],
): DisplayPath => {
  let current = entity;
  const steps: RelationshipPathStep[] = [];
  for (const key of relationPath) {
    const relation = localRelationshipByKey(current, key);
    steps.push(...relation.provenance.steps);
    current = relation.target;
  }
  return { target: current, steps };
};

/**
 * Expand declared fallbacks breadth first: directly related photos precede
 * deeper logos. Each path visits a subject kind once, keeping reciprocal
 * Recipe/Meal and Task/Project declarations finite without runtime recursion.
 */
const DISPLAY_SOURCES: readonly DisplaySource[] = allEntities.flatMap(
  (entity) => {
    const sources: DisplaySource[] = [];
    const sourcePaths = new Set<string>();
    let priority = 0;
    const pending: Array<{
      target: Entity;
      path: readonly RelationshipPathStep[];
      groups: DisplaySource["groups"];
      visited: ReadonlySet<Entity>;
    }> = [{ target: entity, path: [], groups: [], visited: new Set([entity]) }];
    for (let cursor = 0; cursor < pending.length; cursor++) {
      const parent = pending[cursor]!;
      for (const binding of imageDisplayBindings[parent.target]) {
        const relationship = displayPathSteps(
          parent.target,
          binding.relationPath,
        );
        if (relationship.target !== binding.targetEntity) {
          throw new Error(
            `Image display binding ${parent.target}.${binding.relationPath.join(".")} targets ${binding.targetEntity}, not ${relationship.target}`,
          );
        }
        if (parent.visited.has(relationship.target)) continue;
        const path = [...parent.path, ...relationship.steps];
        const groups = [
          ...parent.groups,
          { hopIndex: path.length - 1, ordering: binding.ordering },
        ];
        if (
          relationship.target === "image" ||
          entityManifest[relationship.target].images.storage !== false
        ) {
          const imagePath =
            relationship.target === "image"
              ? path
              : [...path, ...imageRelationshipSteps(relationship.target)];
          const key = JSON.stringify([relationship.target, imagePath]);
          priority += 1;
          // Earlier identical paths always win image deduplication; keep their priority positions.
          if (!sourcePaths.has(key)) {
            sourcePaths.add(key);
            sources.push({
              entity,
              target: relationship.target,
              priority,
              groups,
              path: imagePath,
            });
          }
        }
        pending.push({
          target: relationship.target,
          path,
          groups,
          visited: new Set([...parent.visited, relationship.target]),
        });
      }
    }
    return sources;
  },
);

/** Keep every relationship group's ordering before its nested groups and files. */
const DISPLAY_GROUP_COUNT = Math.max(
  1,
  ...DISPLAY_SOURCES.map((source) => source.groups.length),
);
const displayGroupColumns = (
  groups: readonly { createdAt: SQL; id: SQL }[],
): SQL =>
  sql.join(
    Array.from({ length: DISPLAY_GROUP_COUNT }, (_, index) => {
      const group = groups[index];
      return sql`${group?.createdAt ?? sql`NULL::timestamptz`} AS ${sql.identifier(`group${index}CreatedAt`)}, ${group?.id ?? sql`NULL::uuid`} AS ${sql.identifier(`group${index}Id`)}`;
    }),
    sql`, `,
  );
const displayGroupOrder = (alias: string): SQL =>
  sql.join(
    Array.from(
      { length: DISPLAY_GROUP_COUNT },
      (_, index) =>
        sql`${sql.identifier(alias)}.${sql.identifier(`group${index}CreatedAt`)}, ${sql.identifier(alias)}.${sql.identifier(`group${index}Id`)}`,
    ),
    sql`, `,
  );

const displayCandidateColumns = (alias: string): SQL =>
  sql.join(
    [
      "key",
      "shortcode",
      "priority",
      ...Array.from({ length: DISPLAY_GROUP_COUNT }, (_, index) => [
        `group${index}CreatedAt`,
        `group${index}Id`,
      ]),
      "sortOrder",
      "createdAt",
      "imageId",
    ]
      .flat()
      .map((key) => sql`${sql.identifier(alias)}.${sql.identifier(key)}`),
    sql`, `,
  );

const projectMediaRelation = (key: string, kind: "anchors" | "media") =>
  sql.identifier(`display_${sourceAlias(key)}_project_${kind}`);

const sourceAlias = (value: string) => value.replaceAll(/[^A-Za-z0-9]/g, "_");

const rootLiveCondition = (entity: Entity, alias: string): SQL =>
  entityManifest[entity].softDelete
    ? sql`${sql.raw(`${alias}."deletedAt"`)} IS NULL`
    : sql`TRUE`;

const aliasColumn = (alias: string, column: string): SQL =>
  sql.raw(`${alias}."${column}"`);

const displayAttachmentCondition = (target: Entity, alias: string): SQL => {
  const purpose = imageDisplayPolicy[target].excludedDisplayPurpose;
  return purpose === null
    ? sql`TRUE`
    : sql`${aliasColumn(alias, "purpose")} <> ${sqlEnumConstant(productImagePurpose, purpose)}`;
};

/** Binds a branch's root rows `s` to the requested `refs` row. */
type BranchRoot = (entity: Entity) => SQL;

const requestedRoot: BranchRoot = (entity) => sql`refs."entityKind" = ${entity}
          AND s.id = refs."entityId"`;

/**
 * Direct storage is also resolved through its manifest relationship. Gallery
 * ordering remains the join row's sortOrder/createdAt; covers and logos have
 * no join row and use the owner creation time as their stable tie breaker.
 */
const directStorageBranch = (
  entity: Entity,
  root: BranchRoot = requestedRoot,
): SQL | null => {
  const storage = entityManifest[entity].images.storage;
  if (storage === false) return null;
  const traversal = compileTraversal(
    entity,
    imageRelationshipSteps(entity),
    `display_direct_${sourceAlias(entity)}`,
    { root: "s", leaf: "i" },
  );
  const attachmentHop = traversal.hops.at(-2);
  const gallery = storage === "gallery";
  if (gallery && attachmentHop === undefined) {
    throw new Error(`Gallery ${entity} has no image attachment hop`);
  }
  const sortOrder = gallery
    ? aliasColumn(attachmentHop!.alias, "sortOrder")
    : sql`0`;
  const createdAt = gallery
    ? aliasColumn(attachmentHop!.alias, "createdAt")
    : aliasColumn("s", "createdAt");
  return sql`
        SELECT i.key, i.shortcode, 0 AS priority,
               ${displayGroupColumns([])},
               ${sortOrder} AS "sortOrder", ${createdAt} AS "createdAt", i.id AS "imageId"
        FROM ${sql.raw(`"${traversal.rootTable}"`)} s
        ${traversal.joins}
        WHERE ${root(entity)}
          AND ${rootLiveCondition(entity, "s")}
          AND ${displayAttachmentCondition(entity, attachmentHop?.alias ?? "")}
          AND ${displayableImageSql("i")}`;
};

/**
 * Each expanded source ends at a direct attachment. Preserve ordering at every
 * borrowed hop so a deeper fallback retains its parent relationship order.
 */
const displaySourceBranch = (
  source: DisplaySource,
  index: number,
  root: BranchRoot = requestedRoot,
): Pick<
  DisplayBranch,
  "branch" | "expenseProjectRefs" | "inheritedRelations" | "sharedProject"
> => {
  const traversal = compileTraversal(
    source.entity,
    source.path,
    `display_source_${index}_${sourceAlias(source.entity)}`,
    {
      root: "s",
      leaf: "i",
      expenseProjectRelation: EXPENSE_PROJECT_RELATION,
      inheritedRelation: inheritedRelationName,
    },
  );
  const groups = source.groups.map((group) => {
    const alias = traversal.hops[group.hopIndex]?.alias ?? "s";
    return {
      createdAt:
        group.ordering === "newest"
          ? sql`to_timestamp(-EXTRACT(EPOCH FROM ${aliasColumn(alias, "createdAt")}))`
          : aliasColumn(alias, "createdAt"),
      id: aliasColumn(alias, "id"),
    };
  });
  const groupAlias =
    traversal.hops[source.groups.at(-1)!.hopIndex]?.alias ?? "s";
  const attachmentHop = traversal.hops.at(-2);
  const targetStorage = entityManifest[source.target].images.storage;
  const targetGallery = targetStorage === "gallery";
  if (targetGallery && attachmentHop === undefined) {
    throw new Error(
      `Gallery display source ${source.target} has no attachment hop`,
    );
  }
  const sortOrder = targetGallery
    ? aliasColumn(attachmentHop!.alias, "sortOrder")
    : sql`0`;
  const createdAt = targetGallery
    ? aliasColumn(attachmentHop!.alias, "createdAt")
    : aliasColumn(groupAlias, "createdAt");
  const expenseHopIndex = traversal.hops.findIndex(
    (hop) => hop.relation === EXPENSE_PROJECT_RELATION,
  );
  const expenseHop = traversal.hops[expenseHopIndex];
  const projection = sql`i.key, i.shortcode, ${source.priority}::integer AS priority,
    ${displayGroupColumns(groups)}, ${sortOrder} AS "sortOrder",
    ${createdAt} AS "createdAt", i.id AS "imageId"`;
  const visible = sql`${displayAttachmentCondition(source.target, attachmentHop?.alias ?? "")}
    AND ${displayableImageSql("i")}`;
  const firstHop = traversal.hops[0];
  const firstStep = source.path[0];
  const anchorKey = String(
    DISPLAY_SOURCES.findIndex(
      (candidate) =>
        candidate.entity === source.entity &&
        candidate.path[0]?.edge === firstStep?.edge &&
        candidate.path[0]?.direction === firstStep?.direction &&
        candidate.groups[0]?.hopIndex === 0 &&
        candidate.groups[0]?.ordering === source.groups[0]?.ordering,
    ),
  );
  // Only admitted first-hop prefixes share a scope key. These branches depend
  // only on the reached Project, including their first ordering group.
  // Enumerate its borrowed images once across repeated roots.
  const sharedProject =
    firstHop?.table === "Project" &&
    firstStep !== undefined &&
    source.groups[0]?.hopIndex === 0
      ? {
          key: anchorKey,
          anchors: sql`SELECT ${aliasColumn(firstHop.alias, "id")} AS id
          FROM ${sql.raw(`"${traversal.rootTable}"`)} s
          ${renderJoins({ hops: [firstHop] })}
          WHERE refs."entityKind" = ${source.entity} AND s.id = refs."entityId"
            AND ${rootLiveCondition(source.entity, "s")}`,
          candidates: sql`SELECT ${aliasColumn(firstHop.alias, "id")} AS "anchorId", ${projection}
          FROM ${sql.identifier(firstHop.table)} ${sql.raw(firstHop.alias)}
          JOIN ${projectMediaRelation(anchorKey, "anchors")} anchors
            ON anchors.id = ${aliasColumn(firstHop.alias, "id")}
          ${renderJoins({ hops: traversal.hops.slice(1) })}
          WHERE ${firstHop.softDelete ? rootLiveCondition("project", firstHop.alias) : sql`TRUE`} AND ${visible}`,
          read: sql`SELECT ${displayCandidateColumns("media")}
          FROM ${sql.raw(`"${traversal.rootTable}"`)} s
          ${renderJoins({ hops: [firstHop] })}
          JOIN ${projectMediaRelation(anchorKey, "media")} media
            ON media."anchorId" = ${aliasColumn(firstHop.alias, "id")}
          WHERE refs."entityKind" = ${source.entity} AND s.id = refs."entityId"
            AND ${rootLiveCondition(source.entity, "s")}`,
        }
      : undefined;
  return {
    sharedProject,
    // The same path prefix admits Project dependencies even when only Tasks are requested.
    expenseProjectRefs:
      expenseHop === undefined
        ? null
        : sql`
      SELECT ${aliasColumn(expenseHop.fromAlias, "id")} AS "projectId"
      FROM ${sql.raw(`"${traversal.rootTable}"`)} s
      ${renderJoins({ hops: traversal.hops.slice(0, expenseHopIndex) })}
      WHERE ${root(source.entity)} AND ${rootLiveCondition(source.entity, "s")}`,
    inheritedRelations: traversal.inheritedRelations,
    branch: sql`
        SELECT ${projection}
        FROM ${sql.raw(`"${traversal.rootTable}"`)} s
        ${traversal.joins}
        WHERE ${root(source.entity)}
          AND ${rootLiveCondition(source.entity, "s")}
          AND ${visible}`,
  };
};

let compiledDisplayBranches: readonly DisplayBranch[] | undefined;

/** Compile SQL after the module graph initializes: traversal and list filters
 * can import each other while repository declarations are being constructed. */
function displayBranches(): readonly DisplayBranch[] {
  return (compiledDisplayBranches ??= compileDisplayBranches());
}

/** Declared branches of the selected entities, bound through `root`. */
const declaredBranches = (
  include: (entity: Entity) => boolean,
  root: BranchRoot,
): DisplayBranch[] => [
  ...allEntities.filter(include).flatMap((entity) => {
    const branch = directStorageBranch(entity, root);
    return branch === null
      ? []
      : [
          {
            entity,
            branch,
            expenseProjectRefs: null,
            inheritedRelations: [],
          },
        ];
  }),
  // The source index names the branch's aliases; filter after numbering.
  ...DISPLAY_SOURCES.flatMap((source, index) =>
    include(source.entity)
      ? [{ entity: source.entity, ...displaySourceBranch(source, index, root) }]
      : [],
  ),
];

function compileDisplayBranches(): readonly DisplayBranch[] {
  return [
    ...declaredBranches(() => true, requestedRoot),
    ...supplementalSources.flatMap((source) => [
      ...declaredBranches(
        (entity) => entity === source.borrowFrom,
        source.borrowRoot,
      ).map((branch): DisplayBranch => ({
        ...branch,
        entity: source.entity,
        sharedProject: undefined,
      })),
      {
        entity: source.entity,
        expenseProjectRefs: null,
        inheritedRelations: [],
        branch: source.fallback(
          DISPLAY_SOURCES.length + 1,
          displayGroupColumns([]),
          directStorageBranch,
        ),
      },
    ]),
  ];
}

/** Per-Project minima preserve the final per-record minimum and image count. */
const sharedProjectMediaSql = (selected: readonly DisplayBranch[]) => {
  const groups = new Map<
    string,
    NonNullable<DisplayBranch["sharedProject"]>[]
  >();
  for (const branch of selected) {
    if (!branch.sharedProject) continue;
    const group = groups.get(branch.sharedProject.key) ?? [];
    group.push(branch.sharedProject);
    groups.set(branch.sharedProject.key, group);
  }
  const ctes: SQL[] = [];
  const branches = selected
    .filter((branch) => !branch.sharedProject)
    .map(({ branch }) => branch);
  for (const [key, group] of groups) {
    const first = group[0];
    if (!first) continue;
    ctes.push(sql`${projectMediaRelation(key, "anchors")} AS MATERIALIZED (
      SELECT DISTINCT anchor.id FROM refs JOIN LATERAL (${first.anchors}) anchor ON true
    ), ${projectMediaRelation(key, "media")} AS MATERIALIZED (
      SELECT DISTINCT ON (shared."anchorId", shared."imageId") shared.*
      FROM (${sql.join(
        group.map(({ candidates }) => candidates),
        sql` UNION ALL `,
      )}) shared
      ORDER BY shared."anchorId", shared."imageId", shared.priority,
        ${displayGroupOrder("shared")}, shared."sortOrder", shared."createdAt"
    )`);
    branches.push(first.read);
  }
  return {
    ctes: ctes.length ? sql`, ${sql.join(ctes, sql`, `)}` : sql``,
    branches,
  };
};

const supplementalSources = [sourceTransactionDisplayImages];

const supplementalDisplayCtes = (include: (entity: Entity) => boolean): SQL =>
  sql.join(
    supplementalSources
      .filter((source) => include(source.entity))
      .map((source) => source.dependencies()),
    sql``,
  );

/** Filter/order mixed lists by the same direct and borrowed media as thumbnails. */
export const entityDisplayImagePresenceSql = (entity: Entity, id: SQL): SQL => {
  const selected = displayBranches().filter(
    (branch) => branch.entity === entity,
  );
  const expenseRelation = selected.some(
    (branch) => branch.expenseProjectRefs !== null,
  )
    ? sql`, "${sql.raw(EXPENSE_PROJECT_RELATION)}" AS (
        SELECT e.*, ${effectiveExpenseProjectSql("e")} AS "effectiveProjectId"
        FROM "Expense" e WHERE ${notDeleted("e")}
          AND e."lineKind" = ${principalLine} AND e."productId" IS NOT NULL
      )`
    : sql``;
  const inheritedRelations = inheritedRelationsSql(selected);
  const branches = selected.map(({ branch }) => branch);
  if (entity === "image")
    branches.push(sql`
    SELECT i.key, i.shortcode, 0 AS priority, ${displayGroupColumns([])}, 0 AS "sortOrder", i."createdAt", i.id AS "imageId"
    FROM "Image" i WHERE i.id = refs."entityId" AND ${notDeleted("i")}
      AND ${displayableImageSql("i")}`);
  if (branches.length === 0) return sql`false`;
  return sql`EXISTS (
    WITH refs AS (SELECT ${entity}::text AS "entityKind", ${id} AS "entityId")
    ${supplementalDisplayCtes((owner) => owner === entity)}
    ${expenseRelation}
    ${inheritedRelations}
    SELECT 1 FROM refs JOIN LATERAL (
      ${sql.join(branches, sql` UNION ALL `)}
    ) candidates ON true
  )`;
};

const rankedImageSchema = z.object({
  id: imageShortcode,
  key: z.string(),
  useOriginal: z.boolean(),
  derivativeKey: z.string().nullable(),
  priority: z.number(),
  sourceId: z.string().nullable(),
});
const displayImageRowSchema = z.object({
  entityKind: entitySchema,
  entityId: z.string(),
  refKey: z.string(),
  representations: z.array(imageRepresentationRow).optional(),
  images: z.array(rankedImageSchema),
});
const displayImageRowsSchema = z.array(displayImageRowSchema);
const coverRowsSchema = z.array(
  displayImageRowSchema.omit({ images: true }).extend({
    cover: z.object({
      image: rankedImageSchema.nullable(),
      count: z.number().int().nonnegative(),
    }),
  }),
);

/**
 * Resolve every displayable image, in display order, for a mixed batch of
 * private entity refs.
 *
 * This is THE display-image policy: list rows' `displayImages`, search hits,
 * entity-link hover cards and the audit log all read it, and no client derives
 * a cover itself. An entity's own gallery/cover comes first (priority 0),
 * mechanically for every image-owning entity.
 * Direct storage always wins. Explicit relationship arms then supply truthful
 * fallback imagery through finite, cycle-guarded paths. All candidates are
 * selected in this one query rather than recursively loading related records.
 * Callers keep UUIDs private, map the returned summaries onto public DTOs, and
 * use a semantic entity mark when a ref resolves to nothing.
 */
async function resolveDisplayImageListsFromSqlRefs(
  db: Database | DrizzleTransaction,
  refsSql: SQL,
  sourceTypes: ReadonlySet<Entity>,
): Promise<Map<string, DisplayImageSummary[]>> {
  const { ranked } = await resolveRankedDisplayMedia(db, refsSql, sourceTypes);
  return new Map(
    [...ranked].map(([key, images]) => [key, images.map(({ image }) => image)]),
  );
}

/** One displayable image with its precedence level and the record it comes from. */
export interface RankedDisplayImage {
  readonly image: DisplayImageSummary;
  /** 0 for the record's own images; borrowed sources follow in declared order. */
  readonly priority: number;
  /** The record the image is attached to, when borrowed; null for its own. */
  readonly sourceId: string | null;
}

/** The display-image chain of one record (ADR 0021 image explanation). */
export async function resolveEntityDisplayImageChain(
  db: Database | DrizzleTransaction,
  ref: EntityDisplayImageRef,
): Promise<RankedDisplayImage[]> {
  const key = entityRefKey(ref.entityKind, ref.entityId);
  const { ranked } = await resolveRankedDisplayMedia(
    db,
    sql`refs("entityKind", "entityId", "refKey") AS (VALUES (${ref.entityKind}::text, ${ref.entityId}::uuid, ${key}::text))`,
    new Set([ref.entityKind]),
  );
  return ranked.get(key) ?? [];
}

/** Public refs of the records a chain borrows from, keyed by internal id. */
export async function loadDisplayImageSources(
  db: Database | DrizzleTransaction,
  chain: readonly RankedDisplayImage[],
): Promise<Map<string, PublicEntityRef>> {
  const ids = [
    ...new Set(chain.flatMap(({ sourceId }) => (sourceId ? [sourceId] : []))),
  ];
  if (ids.length === 0) return new Map();
  const rows = await unwrapDb(db)
    .select({
      id: entityIdentity.id,
      kind: entityIdentity.kind,
      shortcode: entityIdentity.shortcode,
    })
    .from(entityIdentity)
    .where(inArray(entityIdentity.id, ids));
  return new Map(
    rows.map((row) => [
      row.id,
      { entityKind: row.kind, entityId: row.shortcode ?? row.id },
    ]),
  );
}

async function resolveRankedDisplayMedia(
  db: Database | DrizzleTransaction,
  refsSql: SQL,
  sourceTypes: ReadonlySet<Entity>,
  includeAttachments = false,
  mode: "full" | "cover" = "full",
): Promise<{
  ranked: Map<string, RankedDisplayImage[]>;
  counts: Map<string, number>;
  representations: Map<string, ImageRepresentations>;
}> {
  // Unrelated entity arms still incur planner/JIT costs even when their WHERE
  // clauses can never match. Compile only the source types in this batch.
  const selectedBranches = displayBranches().filter(({ entity }) =>
    sourceTypes.has(entity),
  );
  const sharedProjectMedia = sharedProjectMediaSql(selectedBranches);
  const branchSql = sharedProjectMedia.branches;
  // Explicit and purchase assignments identify page candidates through their
  // indexes. The effective-project expression still decides precedence; food
  // fallback requires the wider set only when the household project is in refs.
  // Expense is a connector here; Product and Vendor own source ordering.
  const projectDependencies = selectedBranches.flatMap(
    ({ expenseProjectRefs }) =>
      expenseProjectRefs === null ? [] : [expenseProjectRefs],
  );
  const expenseProjectRelation = projectDependencies.length
    ? sql`, display_expense_project_refs AS MATERIALIZED (
        SELECT DISTINCT dependency."projectId"
        FROM refs JOIN LATERAL (
          ${sql.join(projectDependencies, sql` UNION ALL `)}
        ) dependency ON true
      ), "${sql.raw(EXPENSE_PROJECT_RELATION)}" AS MATERIALIZED (
        SELECT DISTINCT effective."effectiveProjectId", effective."productId", effective."deletedAt"
        FROM (SELECT e."productId", e."deletedAt", ${effectiveExpenseProjectSql("e")} AS "effectiveProjectId"
        FROM "Expense" e
        WHERE ${notDeleted("e")}
          AND e."lineKind" = ${principalLine}
          AND e."productId" IS NOT NULL
          AND (
            e."projectId" IN (
              SELECT "projectId" FROM display_expense_project_refs
            )
            OR e."purchaseId" IN (
              SELECT purchase.id
              FROM "Purchase" purchase
              JOIN display_expense_project_refs r ON r."projectId" = purchase."defaultProjectId"
              WHERE ${notDeleted("purchase")}
            )
            OR EXISTS (
              SELECT 1
              FROM display_expense_project_refs r JOIN "Project" household ON household.id = r."projectId"
              WHERE household."shortcode" = ${HOUSEHOLD_PROJECT_SHORTCODE}
                AND ${notDeleted("household")}
            )
          )
        ) effective
      )`
    : sql``;
  const borrowedImages = branchSql.length
    ? sql`UNION ALL ${sql.join(branchSql, sql` UNION ALL `)}`
    : sql``;
  const candidates = sql`
        SELECT DISTINCT ON (raw_candidates."imageId") raw_candidates.*
        FROM (
        SELECT i.key, i.shortcode, 0 AS priority, ${displayGroupColumns([])}, 0 AS "sortOrder", i."createdAt", i.id AS "imageId"
        FROM "Image" i
        WHERE refs."entityKind" = ${imageEntity} AND i.id = refs."entityId"
          AND ${notDeleted("i")} AND ${displayableImageSql("i")}
        ${borrowedImages}
        ) raw_candidates
        ORDER BY raw_candidates."imageId", raw_candidates.priority,
                 ${displayGroupOrder("raw_candidates")},
                 raw_candidates."sortOrder", raw_candidates."createdAt"
  `;
  const order = sql`candidates.priority, ${displayGroupOrder("candidates")},
                    candidates."sortOrder", candidates."createdAt", candidates."imageId"`;
  const image = sql`json_build_object(
            'id', candidates.shortcode,
            'key', candidates.key,
            'useOriginal', selected_image."useOriginal",
            'derivativeKey', derivative.key,
            'priority', candidates.priority,
            'sourceId', candidates."group0Id"
          )`;
  const joins = sql`      JOIN "Image" selected_image ON selected_image.id = candidates."imageId"
      LEFT JOIN "ImageDerivative" derivative
        ON derivative."imageId" = selected_image.id
       AND derivative.purpose = ${transparentDerivative}
       AND derivative."sourceContentHash" = selected_image.sha256
       AND derivative."processorRevision" = ${IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION}
       AND derivative.status = ${readyDerivative}`;
  // Count after image deduplication; the unique derivative join cannot add rows.
  const selectedMedia =
    mode === "cover"
      ? sql`COALESCE((
        SELECT json_build_object(${"image"}::text, ${image}, ${"count"}::text, candidates.total)
        FROM (
          SELECT candidates.*, count(*) OVER () AS total
          FROM (${candidates}) candidates ORDER BY ${order} LIMIT 1
        ) candidates ${joins}
      ), json_build_object(${"image"}::text, NULL, ${"count"}::text, 0)) AS cover`
      : sql`(
        SELECT COALESCE(json_agg(${image} ORDER BY ${order}), '[]'::json)
        FROM (${candidates}) candidates ${joins}
      ) AS images`;
  const result = await unwrapDb(db).execute(
    sql`
    WITH ${refsSql}
    ${supplementalDisplayCtes((owner) => sourceTypes.has(owner))}
    ${inheritedRelationsSql(selectedBranches)}
    ${expenseProjectRelation}
    ${sharedProjectMedia.ctes}
    SELECT refs."entityKind", refs."entityId"::text AS "entityId", refs."refKey",
    ${selectedMedia} ${
      includeAttachments
        ? sql`, (
      SELECT COALESCE(json_agg(attachment), '[]'::json)
      FROM (${imageRepresentationRowsSql({ attachedTo: sql`refs."entityId"` }, compatibleSubjectLiftOutputs)}) attachment
    ) AS representations`
        : sql``
    }
    FROM refs
  `,
    "objects",
  );
  const counts = new Map<string, number>();
  const normalized =
    mode === "cover"
      ? coverRowsSchema.parse(result).map(({ cover, ...row }) => {
          counts.set(row.refKey, cover.count);
          return { ...row, images: cover.image ? [cover.image] : [] };
        })
      : result;
  const rows = displayImageRowsSchema.parse(normalized);
  const ranked = new Map(
    rows.map((row) => [
      row.refKey,
      row.images.map((img) => {
        const original = getR2PublicUrl(img.key);
        const transparent = img.derivativeKey
          ? getR2PublicUrl(img.derivativeKey)
          : null;
        const preferTransparent = !img.useOriginal && transparent !== null;
        return {
          priority: img.priority,
          sourceId: img.sourceId === row.entityId ? null : img.sourceId,
          image: {
            id: img.id,
            url: original,
            representations: {
              original,
              transparent,
              preferred: preferTransparent ? transparent : original,
              preferredKind: preferTransparent
                ? ("transparent" as const)
                : ("original" as const),
            },
          },
        };
      }),
    ]),
  );
  return {
    ranked,
    counts,
    representations: imageRepresentationsFromRows(
      rows.flatMap((row) => row.representations ?? []),
    ),
  };
}

export interface EntityDisplayMedia {
  readonly displayImages: ReadonlyMap<string, DisplayImageSummary[]>;
  readonly representations: ReadonlyMap<string, ImageRepresentations>;
}

function displayMediaRefs(refs: readonly EntityDisplayImageRef[]) {
  const supported = [
    ...new Map(
      refs.map((ref) => [entityRefKey(ref.entityKind, ref.entityId), ref]),
    ).values(),
  ];
  if (supported.length === 0) return null;
  const values = sql.join(
    supported.map(
      (ref) =>
        sql`(${ref.entityKind}::text, ${ref.entityId}::uuid, ${entityRefKey(ref.entityKind, ref.entityId)}::text)`,
    ),
    sql`, `,
  );
  return {
    refsSql: sql`refs("entityKind", "entityId", "refKey") AS (VALUES ${values})`,
    sourceTypes: new Set(supported.map((ref) => ref.entityKind)),
  };
}

/** Resolve canonical display images and requested attachment representations in one query. */
export async function resolveEntityDisplayMedia(
  db: Database | DrizzleTransaction,
  refs: readonly EntityDisplayImageRef[],
  options: { attachments?: boolean } = {},
): Promise<EntityDisplayMedia> {
  const scope = displayMediaRefs(refs);
  if (scope === null)
    return { displayImages: new Map(), representations: new Map() };
  const resolved = await resolveRankedDisplayMedia(
    db,
    scope.refsSql,
    scope.sourceTypes,
    options.attachments === true,
  );
  return {
    displayImages: new Map(
      [...resolved.ranked].map(([key, images]) => [
        key,
        images.map(({ image }) => image),
      ]),
    ),
    representations: resolved.representations,
  };
}

export interface EntityDisplayCovers {
  readonly displayCovers: ReadonlyMap<string, DisplayCover>;
  readonly representations: ReadonlyMap<string, ImageRepresentations>;
}

/** The same ranked policy, returning only its first image and complete count. */
export async function resolveEntityDisplayCovers(
  db: Database | DrizzleTransaction,
  refs: readonly EntityDisplayImageRef[],
): Promise<EntityDisplayCovers> {
  const scope = displayMediaRefs(refs);
  if (scope === null)
    return { displayCovers: new Map(), representations: new Map() };
  const resolved = await resolveRankedDisplayMedia(
    db,
    scope.refsSql,
    scope.sourceTypes,
    false,
    "cover",
  );
  const displayCovers = new Map(
    [...resolved.ranked].map(([key, images]) => [
      key,
      {
        image: images[0]?.image ?? null,
        count: resolved.counts.get(key) ?? 0,
      },
    ]),
  );
  const representations = new Map<string, ImageRepresentations>();
  for (const { image } of displayCovers.values())
    if (image?.representations)
      representations.set(image.id, image.representations);
  return { displayCovers, representations };
}

/** Public shortcodes join durable identities inside the image query. */
function publicDisplayMediaRefs(refs: readonly PublicEntityRef[]) {
  const supported = [
    ...new Map(
      refs.flatMap((ref) => {
        if (!shortcodeEntities.some((entity) => entity === ref.entityKind))
          return [];
        const parsed = parseShortcode(ref.entityId);
        if (!parsed || parsed.type !== ref.entityKind) return [];
        const refKey = entityRefKey(ref.entityKind, ref.entityId);
        return [
          [refKey, { ...ref, shortcode: parsed.shortcode, refKey }] as const,
        ];
      }),
    ).values(),
  ];
  if (supported.length === 0) return null;
  const values = sql.join(
    supported.map(
      (ref) =>
        sql`(${ref.entityKind}::text, ${ref.shortcode}::text, ${ref.refKey}::text)`,
    ),
    sql`, `,
  );
  return {
    refsSql: sql`input_refs("entityKind", "shortcode", "refKey") AS (VALUES ${values}),
        refs("entityKind", "entityId", "refKey") AS (
          SELECT input_refs."entityKind", identity.id, input_refs."refKey"
          FROM input_refs
          JOIN "Entity" identity ON identity.shortcode = input_refs.shortcode
            AND identity.kind = input_refs."entityKind"
            AND ${notDeleted("identity")}
            AND identity."mergedIntoId" IS NULL
        )`,
    sourceTypes: new Set(supported.map((ref) => ref.entityKind)),
  };
}

export async function resolvePublicEntityDisplayImageLists(
  db: Database | DrizzleTransaction,
  refs: readonly PublicEntityRef[],
): Promise<Map<string, DisplayImageSummary[]>> {
  const scope = publicDisplayMediaRefs(refs);
  if (scope === null) return new Map();
  return resolveDisplayImageListsFromSqlRefs(
    db,
    scope.refsSql,
    scope.sourceTypes,
  );
}

/** The first image of each public ref, from the cover query. */
export async function resolvePublicEntityDisplayCovers(
  db: Database | DrizzleTransaction,
  refs: readonly PublicEntityRef[],
): Promise<Map<string, DisplayImageSummary>> {
  const scope = publicDisplayMediaRefs(refs);
  if (scope === null) return new Map();
  const { ranked } = await resolveRankedDisplayMedia(
    db,
    scope.refsSql,
    scope.sourceTypes,
    false,
    "cover",
  );
  return new Map(
    [...ranked].flatMap(([key, images]) =>
      images[0] ? [[key, images[0].image] as const] : [],
    ),
  );
}

/** The cover of each public ref, for surfaces that show one thumbnail. */
export async function resolvePublicEntityDisplayImages(
  db: Database | DrizzleTransaction,
  refs: readonly PublicEntityRef[],
): Promise<Map<string, ImageUrlSummary>> {
  const covers = await resolvePublicEntityDisplayCovers(db, refs);
  return new Map(
    [...covers].map(([key, image]) => [
      key,
      {
        url: image.representations?.preferred ?? image.url,
        representations: image.representations,
      },
    ]),
  );
}

export async function resolveEntityDisplayImageLists(
  db: Database | DrizzleTransaction,
  refs: readonly EntityDisplayImageRef[],
): Promise<Map<string, DisplayImageSummary[]>> {
  return new Map((await resolveEntityDisplayMedia(db, refs)).displayImages);
}

const publicEntityRowSchema = z.looseObject({
  id: z.string(),
  fieldResolutions: fieldResolutionsSchema.nullish(),
});
const resolvedListMediaSchema = z.object({ displayImages: displayImagesField });
type PublicEntityRow = z.output<typeof publicEntityRowSchema>;

/** Reuse only the authoritative media resolved for this read batch. */
const resolvedImageRepresentations = (
  lists: ReadonlyMap<string, readonly DisplayImageSummary[]>,
  attachments?: ReadonlyMap<string, readonly RawEntityAttachmentRead[]>,
): Map<string, ImageRepresentations> => {
  const representations = new Map<string, ImageRepresentations>();
  for (const group of [lists, attachments]) {
    if (!group) continue;
    for (const images of group.values()) {
      for (const image of images) {
        if (image.representations) {
          representations.set(image.id, image.representations);
        }
      }
    }
  }
  return representations;
};

/** Every live direct attachment row of the given subjects, in display order. */
const directAttachmentRows = (
  db: Database | DrizzleTransaction,
  entityIds: readonly string[],
) =>
  unwrapDb(db)
    .select({
      entityId: entityAttachment.entityId,
      attachmentRole: entityAttachment.role,
      ...getTableColumns(image),
    })
    .from(entityAttachment)
    .innerJoin(image, eq(image.id, entityAttachment.imageId))
    .where(
      and(
        inArray(entityAttachment.entityId, [...entityIds]),
        notDeleted(entityAttachment),
        notDeleted(image),
      ),
    )
    .orderBy(
      asc(entityAttachment.entityId),
      asc(entityAttachment.sortOrder),
      asc(entityAttachment.createdAt),
      asc(image.id),
    );

const groupAttachments = (
  rows: Awaited<ReturnType<typeof directAttachmentRows>>,
  representations: ReadonlyMap<string, ImageRepresentations>,
): Map<string, RawEntityAttachmentRead[]> => {
  const attachments = new Map<string, RawEntityAttachmentRead[]>();
  mapImages(rows).forEach((item, index) => {
    const row = rows[index];
    if (!row) return;
    const list = attachments.get(row.entityId) ?? [];
    list.push({
      ...item,
      representations: representations.get(item.id),
      role: row.attachmentRole,
      position: list.length,
    });
    attachments.set(row.entityId, list);
  });
  return attachments;
};

/** Every direct attachment of the given subjects, in display order. */
const directAttachments = async (
  db: Database | DrizzleTransaction,
  entityIds: readonly string[],
): Promise<Map<string, RawEntityAttachmentRead[]>> => {
  if (entityIds.length === 0) return new Map();
  const rows = await directAttachmentRows(db, entityIds);
  return groupAttachments(
    rows,
    await loadImageRepresentations(
      db,
      rows.map((row) => row.shortcode),
    ),
  );
};

/** Resolve directly owned files from the storage declared by the manifest. */
export const resolveEntityAttachments = async (
  db: Database | DrizzleTransaction,
  entityKind: Entity,
  entityIds: readonly string[],
): Promise<Map<string, RawEntityAttachmentRead[]>> =>
  entityManifest[entityKind].imageStorage === false
    ? new Map()
    : directAttachments(db, entityIds);

const storageId = z.string();

/** Storage ids of rows that a live repository read of `entityKind` returned
 * with field contexts; null when any row lacks one. That read applies the same
 * not-deleted filter as the shortcode lookup it replaces. */
const contextStorageIds = (
  entityKind: Entity,
  rows: readonly PublicEntityRow[],
  contexts: PageFieldReadContexts,
): Map<string, string> | null => {
  const ids = new Map<string, string>();
  for (const row of rows) {
    const code = parseShortcode(row.id);
    const id = storageId.safeParse(
      code?.type === entityKind
        ? contexts.get(code.shortcode)?.raw.id
        : undefined,
    );
    if (!id.success) return null;
    ids.set(row.id, id.data);
  }
  return ids;
};

/**
 * Universal public read projection: one image query per batch, plus one
 * shortcode lookup unless `contexts` from this entity's live repository read
 * already carry every row's storage id. Detail reads load attachment rows
 * beside the image query, which also returns their representations.
 */
export async function withUniversalEntityMedia<
  E extends Exclude<Entity, "usda-food">,
>(
  db: Database | DrizzleTransaction,
  entityKind: E,
  rows: readonly unknown[],
  detail: boolean,
  contexts?: PageFieldReadContexts,
): Promise<
  Array<
    PublicEntityRow & {
      displayImages: DisplayImageSummary[];
      attachments?: RawEntityAttachmentRead[];
    }
  >
> {
  const parsed = rows.map((row) => publicEntityRowSchema.parse(row));
  const known = contexts
    ? contextStorageIds(entityKind, parsed, contexts)
    : null;
  // Independent reads: the emoji and any shortcode lookup share a round trip.
  const [publicRows, resolved] = await Promise.all([
    withRecordEmoji(db, entityKind, parsed),
    known ??
      resolveLiveShortcodes(
        db,
        parsed.map((row) => row.id),
        entityKind,
      ),
  ]);
  const refs = publicRows.flatMap((row) => {
    const entityId = resolved.get(row.id);
    return entityId === undefined ? [] : [{ entityKind, entityId }];
  });
  const entityIds = refs.map((ref) => ref.entityId);
  const attach =
    detail &&
    entityManifest[entityKind].imageStorage !== false &&
    entityIds.length > 0;
  const [media, attachmentRows] = await Promise.all([
    resolveEntityDisplayMedia(db, refs, { attachments: attach }),
    attach ? directAttachmentRows(db, entityIds) : Promise.resolve([]),
  ]);
  const lists = media.displayImages;
  const attachments = groupAttachments(attachmentRows, media.representations);
  return hydrateImageReadProjection(
    db,
    publicRows.map((row) => {
      const entityId = resolved.get(row.id);
      const displayImages = entityId
        ? (lists.get(entityRefKey(entityKind, entityId)) ?? [])
        : [];
      if (!detail) return { ...row, displayImages };
      const projected = {
        ...row,
        displayImages,
        attachments: entityId ? (attachments.get(entityId) ?? []) : [],
      };
      // Purchase documents and Product item/label galleries retain attachment
      // metadata in their specialized projections. Generic attachments still
      // expose every file without replacing those domain-shaped galleries.
      return !imageDisplayPolicy[entityKind].preserveGalleryProjection &&
        "images" in row
        ? { ...projected, images: projected.attachments }
        : projected;
    }),
    resolvedImageRepresentations(lists, attachments),
  );
}

/** Repository list projections that already carry resolved images need no
 * shortcode lookup or second display-image query at the kernel boundary. */
export async function withListEntityMedia<
  E extends Exclude<Entity, "usda-food">,
  Row,
>(
  db: Database | DrizzleTransaction,
  entityKind: E,
  rows: Row[],
): Promise<Row[] | Awaited<ReturnType<typeof withUniversalEntityMedia>>> {
  if (rows.every((row) => resolvedListMediaSchema.safeParse(row).success)) {
    return withRecordEmoji(db, entityKind, rows);
  }
  return withUniversalEntityMedia(db, entityKind, rows, false);
}

/**
 * The canonical cover from {@link resolveEntityDisplayCovers}, for
 * callers that render a single mark (search hits, hover cards, audit rows).
 * Refs that resolve to no image are absent from the map.
 */
export async function resolveEntityDisplayImages(
  db: Database | DrizzleTransaction,
  refs: readonly EntityDisplayImageRef[],
): Promise<Map<string, ImageUrlSummary>> {
  const { displayCovers } = await resolveEntityDisplayCovers(db, refs);
  return new Map(
    [...displayCovers].flatMap(([key, { image }]) =>
      image
        ? [
            [
              key,
              {
                url: image.representations?.preferred ?? image.url,
                representations: image.representations,
              },
            ],
          ]
        : [],
    ),
  );
}

/**
 * Attach `displayImages` to a page of list rows: one resolver call for the
 * page, rows keyed by private id, mapped to their public shape by `toOut`.
 * Every `displayImages` manifest entity's list function goes through this,
 * so the list contract (web thumbnails, native rows) has exactly one source.
 */
export async function withDisplayImages<Row extends { id: string }, Out>(
  db: Database | DrizzleTransaction,
  entityKind: Entity,
  rows: readonly Row[],
  // Mappers that parse their row against the list schema take the images as
  // an argument so the parse sees them; the spread below covers the rest.
  toOut: (row: Row, displayImages: DisplayImageSummary[]) => Out,
  // Only the authoritative resolver's result from this read may be reused.
  preloaded?: EntityDisplayMedia,
): Promise<Array<Out & { displayImages: DisplayImageSummary[] }>> {
  const lists =
    preloaded?.displayImages ??
    (await resolveEntityDisplayImageLists(
      db,
      rows.map((row) => ({ entityKind, entityId: row.id })),
    ));
  const representations = new Map(preloaded?.representations);
  // Preserve the display resolver's precedence for images it already resolved.
  // Extra attachment representations cover only references missing from that set.
  for (const [code, value] of resolvedImageRepresentations(lists))
    representations.set(code, value);
  return hydrateImageReadProjection(
    db,
    rows.map((row) => {
      const displayImages = lists.get(entityRefKey(entityKind, row.id)) ?? [];
      return { ...toOut(row, displayImages), displayImages };
    }),
    representations,
  );
}
