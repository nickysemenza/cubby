import {
  displayImagesField,
  entityImageCoverMode,
  imageDisplaySourceClass,
  type DisplayCover,
  type DisplayImageSummary,
  type EntityImageCoverMode,
} from "@cubby/schemas/display-images";
import {
  type Entity,
  type EntityRef as PublicEntityRef,
  entityRefKey,
  entitySchema,
} from "@cubby/schemas/entity";
import {
  entityAttachmentRoleValues,
  type EntityAttachmentRole,
} from "@cubby/schemas/entity-attachment";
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
  BorrowedImageDisplaySourceClass,
  ImageDisplaySourceClass,
  ImageRepresentations,
  ImageUrlSummary,
} from "@cubby/schemas/image-summary";
import { productImagePurpose } from "@cubby/schemas/image-summary";
import { HOUSEHOLD_PROJECT_SHORTCODE } from "@cubby/schemas/project";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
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
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { mapImages } from "~/server/db/helpers/transform";
import { entityAttachment, image } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { loadDisplayImageDomainHooks } from "~/server/entity-kernel/plugins";
import {
  compatibleSubjectLiftOutputs,
  displayableImageSql,
  imageRepresentationRow,
  imageRepresentationRowsSql,
  imageRepresentationsFromRows,
} from "~/server/entity-kernel/repo/image-media-sql";
import type { PageFieldReadContexts } from "~/server/generic/derived/repo/read-context";
import {
  compileTraversal,
  renderJoins,
  inheritedRelationSql,
  type InheritedRelation,
} from "~/server/generic/relatedness/repo/traversal";
import { resolveLiveShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { withRecordEmoji } from "./entity-emoji";

const packagingPurpose = sqlEnumConstant(
  productImagePurpose,
  productImagePurpose.enum.packaging,
);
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
const compatibleRevisionsSql = sql.join(
  compatibleSubjectLiftOutputs.map((revision) => sql`${revision}`),
  sql`, `,
);

/** A private database identity used only while hydrating public read models. */
export interface EntityDisplayImageRef {
  entityKind: Entity;
  entityId: string;
}

type DisplaySource = Readonly<{
  entity: Entity;
  target: Entity;
  ruleId: string;
  sourceClass: BorrowedImageDisplaySourceClass;
  galleryEligible: boolean;
  priority: number;
  orderByField: string | null;
  relationPath: readonly string[];
  groups: readonly Readonly<{
    hopIndex: number;
    ordering: "declared" | "newest" | "oldest";
    orderByField: string | null;
    entity: Entity;
  }>[];
  path: readonly RelationshipPathStep[];
}>;

type DisplayPath = Readonly<{
  target: Entity;
  steps: readonly RelationshipPathStep[];
  entityHops: readonly Readonly<{ hopIndex: number; entity: Entity }>[];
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

const sourceAlias = (value: string) => value.replaceAll(/[^A-Za-z0-9]/g, "_");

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

/** Direct Image relationships own files. */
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
  const entityHops: Array<{ hopIndex: number; entity: Entity }> = [];
  for (const key of relationPath) {
    const relation = localRelationshipByKey(current, key);
    steps.push(...relation.provenance.steps);
    current = relation.target;
    entityHops.push({ hopIndex: steps.length - 1, entity: current });
  }
  return { target: current, steps, entityHops };
};

/**
 * Compile ONLY each entity's explicitly declared non-transitive displaySources.
 * Reaching a related target never inherits that target's own displaySources.
 */
const DISPLAY_SOURCES: readonly DisplaySource[] = allEntities.flatMap(
  (entity) => {
    const sources: DisplaySource[] = [];
    const sourcePaths = new Set<string>();
    for (const binding of imageDisplayBindings[entity]) {
      const relationship = displayPathSteps(entity, binding.relationPath);
      if (relationship.target !== binding.targetEntity) {
        throw new Error(
          `Image display binding ${entity}.${binding.relationPath.join(".")} targets ${binding.targetEntity}, not ${relationship.target}`,
        );
      }
      if (
        relationship.target !== "image" &&
        entityManifest[relationship.target].images.storage === false
      ) {
        throw new Error(
          `Image display binding ${entity}.${binding.relationPath.join(".")} targets non-storage entity ${relationship.target}`,
        );
      }
      const imagePath =
        relationship.target === "image"
          ? relationship.steps
          : [
              ...relationship.steps,
              ...imageRelationshipSteps(relationship.target),
            ];
      const key = JSON.stringify([relationship.target, imagePath]);
      if (sourcePaths.has(key)) continue;
      sourcePaths.add(key);
      const terminalIndex = relationship.entityHops.length - 1;
      const groups = relationship.entityHops.map((hop, idx) => ({
        hopIndex: hop.hopIndex,
        entity: hop.entity,
        ordering:
          idx === terminalIndex ? binding.ordering : ("declared" as const),
        orderByField: idx === terminalIndex ? binding.orderByField : null,
      }));
      // Shipment reserves priority 1 for parcel-scoped ShipmentItem products.
      const priorityOffset = entity === "shipment" ? 1 : 0;
      sources.push({
        entity,
        target: relationship.target,
        ruleId: binding.ruleId,
        sourceClass: binding.sourceClass,
        galleryEligible: binding.galleryEligible,
        priority: binding.priority + priorityOffset,
        orderByField: binding.orderByField,
        relationPath: binding.relationPath,
        groups,
        path: imagePath,
      });
    }
    return sources;
  },
);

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
      "subjectMatchRank",
      "purposeRank",
      "sortOrder",
      "createdAt",
      "imageId",
      "ownerKind",
      "ownerId",
      "ownerLabel",
      "viaKind",
      "viaId",
      "hopIds",
      "sourceClass",
      "ruleId",
      "galleryEligible",
      "observedAt",
      "caption",
    ]
      .flat()
      .map((key) => sql`${sql.identifier(alias)}.${sql.identifier(key)}`),
    sql`, `,
  );

const projectMediaRelation = (key: string, kind: "anchors" | "media") =>
  sql.identifier(`display_${sourceAlias(key)}_project_${kind}`);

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

/** Packaging photos stay in the gallery but sort after every item photo. */
const displayAttachmentPurposeRank = (target: Entity, alias: string): SQL =>
  target === "product"
    ? sql`CASE WHEN ${aliasColumn(alias, "purpose")} = ${packagingPurpose} THEN 1 ELSE 0 END`
    : sql`0::integer`;

/** Human-readable label, domain date, and short caption projected from the terminal image owner. */
const ownerMetadataSql = (
  entity: Entity,
  alias: string,
  imageAlias: string,
): { ownerLabel: SQL; observedAt: SQL; caption: SQL } => {
  switch (entity) {
    case "gardenEntry":
      return {
        ownerLabel: sql`(initcap(${aliasColumn(alias, "kind")}::text) || ' · ' || ${aliasColumn(alias, "observedOn")}::text)`,
        observedAt: sql`${aliasColumn(alias, "observedOn")}::text`,
        caption: sql`NULLIF(${aliasColumn(alias, "notes")}, '')`,
      };
    case "meal":
      return {
        ownerLabel: sql`COALESCE(NULLIF(${aliasColumn(alias, "name")}, ''), 'Meal · ' || ${aliasColumn(alias, "date")}::text)`,
        observedAt: sql`${aliasColumn(alias, "date")}::text`,
        caption: sql`NULLIF(${aliasColumn(alias, "name")}, '')`,
      };
    case "purchase":
      return {
        ownerLabel: sql`COALESCE(NULLIF(${aliasColumn(alias, "orderId")}, ''), 'Purchase · ' || ${aliasColumn(alias, "date")}::text)`,
        observedAt: sql`${aliasColumn(alias, "date")}::text`,
        caption: sql`NULLIF(${aliasColumn(alias, "notes")}, '')`,
      };
    case "task":
      return {
        ownerLabel: sql`${aliasColumn(alias, "name")}::text`,
        observedAt: sql`COALESCE(${aliasColumn(alias, "dueDate")}::text, ${aliasColumn(imageAlias, "capturedAt")}::text)`,
        caption: sql`NULLIF(${aliasColumn(alias, "name")}, '')`,
      };
    case "project":
      return {
        ownerLabel: sql`${aliasColumn(alias, "name")}::text`,
        observedAt: sql`COALESCE(${aliasColumn(alias, "startDate")}::text, ${aliasColumn(imageAlias, "capturedAt")}::text)`,
        caption: sql`COALESCE(NULLIF(${aliasColumn(alias, "notes")}, ''), ${aliasColumn(alias, "name")})`,
      };
    case "location":
      return {
        ownerLabel: sql`${aliasColumn(alias, "name")}::text`,
        observedAt: sql`${aliasColumn(imageAlias, "capturedAt")}::text`,
        caption: sql`COALESCE(NULLIF(${aliasColumn(alias, "notes")}, ''), ${aliasColumn(alias, "name")})`,
      };
    case "product":
    case "recipe":
    case "cookbook":
    case "vendor":
      return {
        ownerLabel: sql`${aliasColumn(alias, "name")}::text`,
        observedAt: sql`${aliasColumn(imageAlias, "capturedAt")}::text`,
        caption: sql`NULLIF(${aliasColumn(alias, "name")}, '')`,
      };
    case "image":
      return {
        ownerLabel: sql`${aliasColumn(imageAlias, "filename")}::text`,
        observedAt: sql`${aliasColumn(imageAlias, "capturedAt")}::text`,
        caption: sql`NULL::text`,
      };
    default:
      return {
        ownerLabel: sql`NULL::text`,
        observedAt: sql`${aliasColumn(imageAlias, "capturedAt")}::text`,
        caption: sql`NULL::text`,
      };
  }
};

/** Binds a branch's root rows `s` to the requested `refs` row. */
type BranchRoot = (entity: Entity) => SQL;

const requestedRoot: BranchRoot = (entity) => sql`refs."entityKind" = ${entity}
          AND s.id = refs."entityId"`;

/**
 * Direct storage is resolved through its manifest relationship. Gallery
 * ordering uses the join row's sortOrder/createdAt; covers and logos have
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
  const meta = ownerMetadataSql(entity, "s", "i");
  return sql`
        SELECT i.key, i.shortcode, 0 AS priority,
               ${displayGroupColumns([])},
               0::integer AS "subjectMatchRank",
               ${displayAttachmentPurposeRank(entity, attachmentHop?.alias ?? "")} AS "purposeRank",
               ${sortOrder} AS "sortOrder", ${createdAt} AS "createdAt", i.id AS "imageId",
               ${entity}::text AS "ownerKind",
               s.id AS "ownerId",
               ${meta.ownerLabel} AS "ownerLabel",
               NULL::text AS "viaKind",
               NULL::uuid AS "viaId",
               ARRAY[]::uuid[] AS "hopIds",
               ${sqlEnumConstant(imageDisplaySourceClass, "own")}::text AS "sourceClass",
               ${sqlEnumConstant(imageDisplaySourceClass, "own")}::text AS "ruleId",
               true AS "galleryEligible",
               ${meta.observedAt} AS "observedAt",
               ${meta.caption} AS caption
        FROM ${sql.raw(`"${traversal.rootTable}"`)} s
        ${traversal.joins}
        WHERE ${root(entity)}
          AND ${rootLiveCondition(entity, "s")}
          AND ${displayAttachmentCondition(entity, attachmentHop?.alias ?? "")}
          AND ${displayableImageSql("i")}`;
};

/** Parcel-level product branch for Shipments via ShipmentItem. */
const shipmentParcelItemsBranch = (root: BranchRoot = requestedRoot): SQL => {
  const meta = ownerMetadataSql("product", "p", "i");
  return sql`
        SELECT i.key, i.shortcode, 1::integer AS priority,
               ${displayGroupColumns([{ createdAt: sql`si."createdAt"`, id: sql`p.id` }])},
               0::integer AS "subjectMatchRank",
               ${displayAttachmentPurposeRank("product", "ea")} AS "purposeRank",
               ea."sortOrder" AS "sortOrder", ea."createdAt" AS "createdAt", i.id AS "imageId",
               ${sqlEnumConstant(entitySchema, "product")}::text AS "ownerKind",
               p.id AS "ownerId",
               ${meta.ownerLabel} AS "ownerLabel",
               NULL::text AS "viaKind",
               NULL::uuid AS "viaId",
               ARRAY[p.id]::uuid[] AS "hopIds",
               ${sqlEnumConstant(imageDisplaySourceClass, "catalog-reference")}::text AS "sourceClass",
               'shipment.items'::text AS "ruleId",
               false AS "galleryEligible",
               ${meta.observedAt} AS "observedAt",
               ${meta.caption} AS caption
        FROM "Shipment" s
        JOIN "ShipmentItem" si ON si."shipmentId" = s.id
        JOIN "Product" p ON p.id = si."productId" AND ${notDeleted("p")}
        JOIN "EntityAttachment" ea
          ON ea."entityId" = p.id
         AND ea."entityKind" = ${sqlEnumConstant(entitySchema, "product")}
         AND ${notDeleted("ea")}
         AND ${displayAttachmentCondition("product", "ea")}
        JOIN "Image" i ON i.id = ea."imageId" AND ${notDeleted("i")}
        WHERE ${root("shipment")}
          AND ${rootLiveCondition("shipment", "s")}
          AND ${displayableImageSql("i")}`;
};

/**
 * Each declared source ends at the named target's own media.
 * Preserves domain-date ordering, terminal ownership, hop path, per-image
 * subject scoping, and split-shipment guards.
 */
const displaySourceBranch = (
  source: DisplaySource,
  index: number,
  root: BranchRoot = requestedRoot,
  viaOverride?: { kind: Entity; alias: string },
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
    const dateExpr = group.orderByField
      ? sql`COALESCE(${aliasColumn(alias, group.orderByField)}::timestamptz, ${aliasColumn(alias, "createdAt")})`
      : aliasColumn(alias, "createdAt");
    return {
      createdAt:
        group.ordering === "newest"
          ? sql`to_timestamp(-EXTRACT(EPOCH FROM ${dateExpr}))`
          : dateExpr,
      id: aliasColumn(alias, "id"),
    };
  });
  const terminalGroup = source.groups.at(-1)!;
  const terminalAlias = traversal.hops[terminalGroup.hopIndex]?.alias ?? "s";
  const firstGroup = source.groups[0]!;
  const firstEntityAlias = traversal.hops[firstGroup.hopIndex]?.alias ?? "s";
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
    : aliasColumn(terminalAlias, "createdAt");
  const expenseHopIndex = traversal.hops.findIndex(
    (hop) => hop.relation === EXPENSE_PROJECT_RELATION,
  );
  const expenseHop = traversal.hops[expenseHopIndex];

  // Per-image subject scoping for multi-subject events (Planting/Plant -> GardenEntry, Recipe -> Meal).
  let subjectScope: { kind: Entity; subjectIdSql: SQL } | null = null;
  if (source.entity === "planting" && source.target === "gardenEntry") {
    subjectScope = { kind: "planting", subjectIdSql: sql`s.id` };
  } else if (source.entity === "recipe" && source.target === "meal") {
    subjectScope = { kind: "recipe", subjectIdSql: sql`s.id` };
  } else if (
    source.entity === "plant" &&
    source.target === "gardenEntry" &&
    source.groups.length >= 2
  ) {
    const plantingAlias = traversal.hops[source.groups[0]!.hopIndex]?.alias;
    if (plantingAlias) {
      subjectScope = {
        kind: "planting",
        subjectIdSql: aliasColumn(plantingAlias, "id"),
      };
    }
  }

  const subjectScopeFilter = subjectScope
    ? sql`AND (
        NOT EXISTS (
          SELECT 1 FROM "ImageSubject" img_sub
          WHERE img_sub."imageId" = i.id
            AND img_sub."subjectEntityKind" = ${subjectScope.kind}
        )
        OR EXISTS (
          SELECT 1 FROM "ImageSubject" img_sub
          WHERE img_sub."imageId" = i.id
            AND img_sub."subjectEntityKind" = ${subjectScope.kind}
            AND img_sub."subjectEntityId" = ${subjectScope.subjectIdSql}
        )
      )`
    : sql``;

  const subjectMatchRank = subjectScope
    ? sql`CASE WHEN EXISTS (
        SELECT 1 FROM "ImageSubject" img_sub
        WHERE img_sub."imageId" = i.id
          AND img_sub."subjectEntityKind" = ${subjectScope.kind}
          AND img_sub."subjectEntityId" = ${subjectScope.subjectIdSql}
      ) THEN 0 ELSE 1 END`
    : sql`1::integer`;

  // Split-shipment guard: only fall back to purchase.products when the shipment
  // has no parcel-level ShipmentItem rows AND is the sole live shipment on its Purchase.
  const splitShipmentGuard =
    source.entity === "shipment" &&
    source.ruleId === "shipment.purchase.products"
      ? sql`AND NOT EXISTS (
            SELECT 1 FROM "ShipmentItem" si WHERE si."shipmentId" = s.id
          )
          AND (
            SELECT count(*) FROM "Shipment" sibling
            WHERE sibling."purchaseId" = s."purchaseId"
              AND ${notDeleted("sibling")}
          ) <= 1`
      : sql``;

  const ownerKind = source.target;
  const ownerId =
    source.target === "image" ? sql`i.id` : aliasColumn(terminalAlias, "id");
  const hasDistinctVia = source.groups.length > 1;
  const viaKind = viaOverride
    ? sql`${viaOverride.kind}::text`
    : hasDistinctVia
      ? sql`${firstGroup.entity}::text`
      : sql`NULL::text`;
  const viaId = viaOverride
    ? aliasColumn(viaOverride.alias, "id")
    : hasDistinctVia
      ? aliasColumn(firstEntityAlias, "id")
      : sql`NULL::uuid`;
  const hopIdExprs: SQL[] = [
    ...(viaOverride ? [aliasColumn(viaOverride.alias, "id")] : []),
    ...source.groups.map((group) => {
      const alias = traversal.hops[group.hopIndex]?.alias ?? "s";
      return group.entity === "image" ? sql`i.id` : aliasColumn(alias, "id");
    }),
  ];
  const hopIdsSql =
    hopIdExprs.length > 0
      ? sql`ARRAY[${sql.join(hopIdExprs, sql`, `)}]::uuid[]`
      : sql`ARRAY[]::uuid[]`;
  const meta = ownerMetadataSql(source.target, terminalAlias, "i");

  const projection = sql`i.key, i.shortcode, ${source.priority}::integer AS priority,
    ${displayGroupColumns(groups)},
    ${subjectMatchRank} AS "subjectMatchRank",
    ${displayAttachmentPurposeRank(source.target, attachmentHop?.alias ?? "")} AS "purposeRank",
    ${sortOrder} AS "sortOrder",
    ${createdAt} AS "createdAt", i.id AS "imageId",
    ${ownerKind}::text AS "ownerKind",
    ${ownerId} AS "ownerId",
    ${meta.ownerLabel} AS "ownerLabel",
    ${viaKind} AS "viaKind",
    ${viaId} AS "viaId",
    ${hopIdsSql} AS "hopIds",
    ${source.sourceClass}::text AS "sourceClass",
    ${source.ruleId}::text AS "ruleId",
    ${source.galleryEligible}::boolean AS "galleryEligible",
    ${meta.observedAt} AS "observedAt",
    ${meta.caption} AS caption`;

  const visible = sql`${displayAttachmentCondition(source.target, attachmentHop?.alias ?? "")}
    AND ${displayableImageSql("i")}
    ${subjectScopeFilter}
    ${splitShipmentGuard}`;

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
  const sharedProject =
    viaOverride === undefined &&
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

let compiledDisplayBranches: Promise<readonly DisplayBranch[]> | undefined;

async function displayBranches(): Promise<readonly DisplayBranch[]> {
  if (!compiledDisplayBranches) {
    compiledDisplayBranches = loadDisplayImageDomainHooks()
      .then(({ sourceTransactionDisplayImages }) =>
        compileDisplayBranches([sourceTransactionDisplayImages]),
      )
      .catch((error) => {
        compiledDisplayBranches = undefined;
        throw error;
      });
  }
  return compiledDisplayBranches;
}

const declaredBranches = (
  include: (entity: Entity) => boolean,
  root: BranchRoot,
  viaOverride?: { kind: Entity; alias: string },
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
  ...(include("shipment")
    ? [
        {
          entity: "shipment" as const,
          branch: shipmentParcelItemsBranch(root),
          expenseProjectRefs: null,
          inheritedRelations: [],
        },
      ]
    : []),
  ...DISPLAY_SOURCES.flatMap((source, index) =>
    include(source.entity)
      ? [
          {
            entity: source.entity,
            ...displaySourceBranch(source, index, root, viaOverride),
          },
        ]
      : [],
  ),
];

type SupplementalDisplaySource = Awaited<
  ReturnType<typeof loadDisplayImageDomainHooks>
>["sourceTransactionDisplayImages"];

function compileDisplayBranches(
  supplementalSources: readonly SupplementalDisplaySource[],
): readonly DisplayBranch[] {
  return [
    ...declaredBranches(() => true, requestedRoot),
    ...supplementalSources.flatMap((source) => [
      ...declaredBranches(
        (entity) => entity === source.borrowFrom,
        source.borrowRoot,
        { kind: source.borrowFrom, alias: "s" },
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
          DISPLAY_SOURCES.length + 10,
          displayGroupColumns([]),
          directStorageBranch,
        ),
      },
    ]),
  ];
}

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
        ${displayGroupOrder("shared")}, shared."subjectMatchRank", shared."purposeRank", shared."sortOrder", shared."createdAt"
    )`);
    branches.push(first.read);
  }
  return {
    ctes: ctes.length ? sql`, ${sql.join(ctes, sql`, `)}` : sql``,
    branches,
  };
};

const supplementalDisplayCtes = (
  supplementalSources: readonly SupplementalDisplaySource[],
  include: (entity: Entity) => boolean,
): SQL =>
  sql.join(
    supplementalSources
      .filter((source) => include(source.entity))
      .map((source) => source.dependencies()),
    sql``,
  );

/** Filter/order mixed lists by the same direct and borrowed media as thumbnails. */
export const entityDisplayImagePresenceSql = async (
  entity: Entity,
  id: SQL,
): Promise<SQL> => {
  const [
    branchesList,
    { effectiveExpenseProjectSql, sourceTransactionDisplayImages },
  ] = await Promise.all([displayBranches(), loadDisplayImageDomainHooks()]);
  const selected = branchesList.filter((branch) => branch.entity === entity);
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
    SELECT i.key, i.shortcode, 0 AS priority, ${displayGroupColumns([])}, 0::integer AS "subjectMatchRank", 0::integer AS "purposeRank", 0 AS "sortOrder", i."createdAt", i.id AS "imageId",
           ${sqlEnumConstant(entitySchema, "image")}::text AS "ownerKind", i.id AS "ownerId", i.filename::text AS "ownerLabel",
           NULL::text AS "viaKind", NULL::uuid AS "viaId", ARRAY[]::uuid[] AS "hopIds",
           ${sqlEnumConstant(imageDisplaySourceClass, "own")}::text AS "sourceClass", ${sqlEnumConstant(imageDisplaySourceClass, "own")}::text AS "ruleId", true AS "galleryEligible",
           i."capturedAt"::text AS "observedAt", NULL::text AS caption
    FROM "Image" i WHERE i.id = refs."entityId" AND ${notDeleted("i")}
      AND ${displayableImageSql("i")}`);
  if (branches.length === 0) return sql`false`;
  return sql`EXISTS (
    WITH refs AS (SELECT ${entity}::text AS "entityKind", ${id} AS "entityId")
    ${supplementalDisplayCtes([sourceTransactionDisplayImages], (owner) => owner === entity)}
    ${expenseRelation}
    ${inheritedRelations}
    SELECT 1 FROM refs
    LEFT JOIN "EntityImagePreference" pref ON pref."entityId" = refs."entityId"
    JOIN LATERAL (
      ${sql.join(branches, sql` UNION ALL `)}
    ) candidates ON true
    WHERE COALESCE(pref."coverMode", ${sqlEnumConstant(entityImageCoverMode, "auto")}) <> ${sqlEnumConstant(entityImageCoverMode, "none")}
      AND NOT EXISTS (
        SELECT 1 FROM "EntityHiddenImage" hidden
        WHERE hidden."entityId" = refs."entityId"
          AND hidden."imageId" = candidates."imageId"
      )
  )`;
};

const rankedImageSchema = z.object({
  id: imageShortcode,
  key: z.string(),
  useOriginal: z.boolean(),
  derivativeKey: z.string().nullable(),
  priority: z.number(),
  ownerKind: entitySchema.nullable(),
  ownerId: z.string().nullable(),
  ownerShortcode: z.string().nullable(),
  ownerLabel: z.string().nullable(),
  viaKind: entitySchema.nullable(),
  viaId: z.string().nullable(),
  viaShortcode: z.string().nullable(),
  hopIds: z.array(z.string()),
  sourceClass: imageDisplaySourceClass,
  ruleId: z.string(),
  galleryEligible: z.boolean(),
  observedAt: z.string().nullable(),
  caption: z.string().nullable(),
  captureDeviceLabel: z.string().nullable(),
  pinned: z.boolean(),
  hidden: z.boolean(),
});

const utcTimestampSchema = z.string().transform((value) => new Date(value));
const nullableUtcTimestampSchema = utcTimestampSchema.nullable();

const directAttachmentJsonRowSchema = z.object({
  attachmentRole: z.enum(entityAttachmentRoleValues),
  derivativeKey: z.string().nullable(),
  shortcode: z.string(),
  key: z.string(),
  filename: z.string(),
  size: z.number(),
  contentType: z.string(),
  status: z.enum(["PENDING", "UPLOADED", "FAILED"]),
  width: z.number().nullable(),
  height: z.number().nullable(),
  detectedContentType: z.string().nullable(),
  sha256: z.string().nullable(),
  renderStatus: z.enum(["unverified", "verified", "failed"]).nullable(),
  storageStatus: z
    .enum(["unverified", "available", "missing", "metadata_mismatch"])
    .nullable(),
  verifiedAt: nullableUtcTimestampSchema,
  source: z.enum(["own", "catalog", "unknown", "screenshot"]).nullable(),
  sourcePageUrl: z.string().nullable(),
  sourceAssetUrl: z.string().nullable(),
  sourceName: z.string().nullable(),
  useOriginal: z.boolean(),
  capturedAt: nullableUtcTimestampSchema,
  capturedAtOffsetMinutes: z.number().nullable(),
  captureLocation: z
    .object({
      lat: z.number(),
      lng: z.number(),
      altitude: z.number().optional(),
      horizontalAccuracy: z.number().optional(),
    })
    .nullable(),
  capturePlaceName: z.string().nullable(),
  captureDeviceLabel: z.string().nullable(),
  capturedByPartyId: z.string().nullable(),
  captureAttribution: z
    .enum(["none", "derived", "ambiguous", "confirmed"])
    .nullable(),
  provenanceEvidence: z
    .object({
      basis: z.enum([
        "manual",
        "sighting",
        "import-url",
        "exif",
        "analysis",
        "filename",
      ]),
      ruleId: z.string().optional(),
      detail: z.string().optional(),
    })
    .nullable(),
  sourceEvidence: z.unknown(),
  createdAt: utcTimestampSchema,
  updatedAt: utcTimestampSchema,
});

const displayImageRowSchema = z.object({
  entityKind: entitySchema,
  entityId: z.string(),
  refKey: z.string(),
  coverMode: entityImageCoverMode,
  representations: z.array(imageRepresentationRow).optional(),
  attachmentRows: z.array(directAttachmentJsonRowSchema).optional(),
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

/** One displayable image with full provenance, evidence class, and curation flags. */
export interface RankedDisplayImage {
  readonly image: DisplayImageSummary;
  /** 0 for the record's own images; explicit non-transitive rules follow in declared order. */
  readonly priority: number;
  /** Terminal record owning the image attachment, when borrowed; null for own images. */
  readonly sourceId: string | null;
  readonly ownerRef: PublicEntityRef | null;
  readonly ownerLabel: string | null;
  readonly viaRef: PublicEntityRef | null;
  readonly hopIds: readonly string[];
  readonly sourceClass: ImageDisplaySourceClass;
  readonly ruleId: string;
  readonly galleryEligible: boolean;
  readonly observedAt: string | null;
  readonly caption: string | null;
  readonly captureDeviceLabel: string | null;
  readonly pinned: boolean;
  readonly hidden: boolean;
}

export interface EntityDisplayImageChainResult {
  readonly coverMode: EntityImageCoverMode;
  readonly images: readonly RankedDisplayImage[];
}

/** The display-image chain of one record (including hidden items for explanation UI). */
export async function resolveEntityDisplayImageChainDetailed(
  db: Database | DrizzleTransaction,
  ref: EntityDisplayImageRef,
): Promise<EntityDisplayImageChainResult> {
  const key = entityRefKey(ref.entityKind, ref.entityId);
  const { ranked, coverModes } = await resolveRankedDisplayMedia(
    db,
    sql`refs("entityKind", "entityId", "refKey") AS (VALUES (${ref.entityKind}::text, ${ref.entityId}::uuid, ${key}::text))`,
    new Set([ref.entityKind]),
    false,
    "chain",
  );
  return {
    coverMode: coverModes.get(key) ?? "auto",
    images: ranked.get(key) ?? [],
  };
}

/** Public refs of the records a chain borrows from, keyed by internal id. */
export async function loadDisplayImageSources(
  db: Database | DrizzleTransaction,
  chain: readonly RankedDisplayImage[],
): Promise<Map<string, PublicEntityRef>> {
  const ids = [
    ...new Set(
      chain.flatMap((entry) => [
        ...(entry.sourceId ? [entry.sourceId] : []),
        ...entry.hopIds,
      ]),
    ),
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

/** Project ranked candidate rows into gallery (own + subject-evidence), fallbacks, and cover. */
function partitionRankedMedia(
  entries: readonly RankedDisplayImage[],
  coverMode: EntityImageCoverMode,
): {
  gallery: DisplayImageSummary[];
  fallbacks: DisplayImageSummary[];
  displayImages: DisplayImageSummary[];
  cover: DisplayCover;
} {
  const visible = entries.filter((entry) => !entry.hidden);
  const galleryEntries = visible.filter((entry) => entry.galleryEligible);
  const fallbackEntries = visible.filter((entry) => !entry.galleryEligible);
  const pinnedEntry = visible.find((entry) => entry.pinned) ?? null;

  const chosenCoverEntry =
    coverMode === "none"
      ? null
      : (pinnedEntry ?? galleryEntries[0] ?? fallbackEntries[0] ?? null);
  const chosenCover = chosenCoverEntry?.image ?? null;

  const gallery = galleryEntries.map((entry) => entry.image);
  const fallbacks = fallbackEntries.map((entry) => entry.image);

  // If the user pinned a non-gallery fallback as cover while gallery photos exist,
  // place it first in displayImages only as cover; otherwise never mix fallbacks after gallery photos.
  // When no gallery photos exist, multi-item catalog-reference rules keep their catalog entries
  // while context and brand-mark fallbacks stay strictly cover-only.
  let displayImages: DisplayImageSummary[];
  if (coverMode === "none") {
    displayImages = gallery;
  } else if (gallery.length > 0) {
    displayImages =
      pinnedEntry && !pinnedEntry.galleryEligible
        ? [pinnedEntry.image, ...gallery]
        : gallery;
  } else if (chosenCoverEntry?.sourceClass === "catalog-reference") {
    const catalogEntries = fallbackEntries.filter(
      (entry) => entry.sourceClass === "catalog-reference",
    );
    displayImages = catalogEntries.map((entry) => entry.image);
  } else {
    displayImages = chosenCover ? [chosenCover] : [];
  }

  return {
    gallery,
    fallbacks,
    displayImages,
    cover: {
      image: chosenCover,
      count: gallery.length,
      coverMode,
    },
  };
}

async function resolveDisplayImageListsFromSqlRefs(
  db: Database | DrizzleTransaction,
  refsSql: SQL,
  sourceTypes: ReadonlySet<Entity>,
): Promise<Map<string, DisplayImageSummary[]>> {
  const { ranked, coverModes } = await resolveRankedDisplayMedia(
    db,
    refsSql,
    sourceTypes,
  );
  return new Map(
    [...ranked].map(([key, images]) => [
      key,
      partitionRankedMedia(images, coverModes.get(key) ?? "auto").displayImages,
    ]),
  );
}

async function resolveRankedDisplayMedia(
  db: Database | DrizzleTransaction,
  refsSql: SQL,
  sourceTypes: ReadonlySet<Entity>,
  includeAttachments: boolean | "rows" = false,
  mode: "full" | "cover" | "chain" = "full",
): Promise<{
  ranked: Map<string, RankedDisplayImage[]>;
  counts: Map<string, number>;
  coverModes: Map<string, EntityImageCoverMode>;
  representations: Map<string, ImageRepresentations>;
  attachments?: Map<string, RawEntityAttachmentRead[]>;
}> {
  const [
    branchesList,
    { effectiveExpenseProjectSql, sourceTransactionDisplayImages },
  ] = await Promise.all([displayBranches(), loadDisplayImageDomainHooks()]);
  const selectedBranches = branchesList.filter(({ entity }) =>
    sourceTypes.has(entity),
  );
  const sharedProjectMedia = sharedProjectMediaSql(selectedBranches);
  const branchSql = sharedProjectMedia.branches;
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
        SELECT i.key, i.shortcode, 0 AS priority, ${displayGroupColumns([])},
               0::integer AS "subjectMatchRank",
               0::integer AS "purposeRank",
               0 AS "sortOrder", i."createdAt", i.id AS "imageId",
               ${sqlEnumConstant(entitySchema, "image")}::text AS "ownerKind", i.id AS "ownerId", i.filename::text AS "ownerLabel",
               NULL::text AS "viaKind", NULL::uuid AS "viaId", ARRAY[]::uuid[] AS "hopIds",
               ${sqlEnumConstant(imageDisplaySourceClass, "own")}::text AS "sourceClass", ${sqlEnumConstant(imageDisplaySourceClass, "own")}::text AS "ruleId", true AS "galleryEligible",
               i."capturedAt"::text AS "observedAt", NULL::text AS caption
        FROM "Image" i
        WHERE refs."entityKind" = ${imageEntity} AND i.id = refs."entityId"
          AND ${notDeleted("i")} AND ${displayableImageSql("i")}
        ${borrowedImages}
        ) raw_candidates
        ORDER BY raw_candidates."imageId", raw_candidates.priority,
                 ${displayGroupOrder("raw_candidates")},
                 raw_candidates."subjectMatchRank",
                 raw_candidates."purposeRank",
                 raw_candidates."sortOrder", raw_candidates."createdAt"
  `;
  const isPinnedExpr = sql`(COALESCE(pref."coverMode", ${sqlEnumConstant(entityImageCoverMode, "auto")}) = ${sqlEnumConstant(entityImageCoverMode, "pinned")} AND pref."coverImageId" = candidates."imageId" AND hidden."imageId" IS NULL)`;
  const order = sql`CASE WHEN ${isPinnedExpr} THEN 0 ELSE 1 END,
                    CASE WHEN candidates."galleryEligible" THEN 0 ELSE 1 END,
                    candidates.priority, ${displayGroupOrder("candidates")},
                    candidates."subjectMatchRank",
                    candidates."purposeRank",
                    candidates."sortOrder", candidates."createdAt", candidates."imageId"`;
  const hiddenFilter =
    mode === "chain" ? sql`TRUE` : sql`hidden."imageId" IS NULL`;
  const imageJson = sql`json_build_object(
            'id', candidates.shortcode,
            'key', candidates.key,
            'useOriginal', selected_image."useOriginal",
            'derivativeKey', derivative.key,
            'priority', candidates.priority,
            'ownerKind', candidates."ownerKind",
            'ownerId', candidates."ownerId"::text,
            'ownerShortcode', owner_identity.shortcode,
            'ownerLabel', candidates."ownerLabel",
            'viaKind', candidates."viaKind",
            'viaId', candidates."viaId"::text,
            'viaShortcode', via_identity.shortcode,
            'hopIds', COALESCE(ARRAY(SELECT h::text FROM unnest(candidates."hopIds") h), ARRAY[]::text[]),
            'sourceClass', candidates."sourceClass",
            'ruleId', candidates."ruleId",
            'galleryEligible', candidates."galleryEligible",
            'observedAt', candidates."observedAt",
            'caption', candidates.caption,
            'captureDeviceLabel', selected_image."captureDeviceLabel",
            'pinned', ${isPinnedExpr},
            'hidden', (hidden."imageId" IS NOT NULL)
          )`;
  const joins = sql`      JOIN "Image" selected_image ON selected_image.id = candidates."imageId"
      LEFT JOIN "Entity" owner_identity ON owner_identity.id = candidates."ownerId"
      LEFT JOIN "Entity" via_identity ON via_identity.id = candidates."viaId"
      LEFT JOIN LATERAL (
        SELECT d.key
        FROM "ImageDerivative" d
        WHERE d."imageId" = selected_image.id
          AND d.purpose = ${transparentDerivative}
          AND d."sourceContentHash" = selected_image.sha256
          AND d."processorRevision" IN (${compatibleRevisionsSql})
          AND d.status = ${readyDerivative}
        ORDER BY d."processorRevision" DESC, d."createdAt" DESC
        LIMIT 1
      ) derivative ON true`;
  const selectedMedia =
    mode === "cover"
      ? sql`COALESCE((
        SELECT json_build_object(
          ${"image"}::text,
          CASE WHEN COALESCE(pref."coverMode", ${sqlEnumConstant(entityImageCoverMode, "auto")}) = ${sqlEnumConstant(entityImageCoverMode, "none")} THEN NULL ELSE ${imageJson} END,
          ${"count"}::text,
          candidates.gallery_total
        )
        FROM (
          SELECT candidates.*,
                 count(*) FILTER (WHERE candidates."galleryEligible") OVER () AS gallery_total
          FROM (${candidates}) candidates
          LEFT JOIN "EntityHiddenImage" hidden
            ON hidden."entityId" = refs."entityId"
           AND hidden."imageId" = candidates."imageId"
          WHERE ${hiddenFilter}
          ORDER BY ${order}
          LIMIT 1
        ) candidates
        LEFT JOIN "EntityHiddenImage" hidden
          ON hidden."entityId" = refs."entityId"
         AND hidden."imageId" = candidates."imageId"
        ${joins}
      ), json_build_object(${"image"}::text, NULL, ${"count"}::text, 0)) AS cover`
      : sql`(
        SELECT COALESCE(json_agg(${imageJson} ORDER BY ${order}), '[]'::json)
        FROM (${candidates}) candidates
        LEFT JOIN "EntityHiddenImage" hidden
          ON hidden."entityId" = refs."entityId"
         AND hidden."imageId" = candidates."imageId"
        ${joins}
        WHERE ${hiddenFilter}
      ) AS images`;
  const result = await unwrapDb(db).execute(
    sql`
    WITH ${refsSql}
    ${supplementalDisplayCtes([sourceTransactionDisplayImages], (owner) => sourceTypes.has(owner))}
    ${inheritedRelationsSql(selectedBranches)}
    ${expenseProjectRelation}
    ${sharedProjectMedia.ctes}
    SELECT refs."entityKind", refs."entityId"::text AS "entityId", refs."refKey",
           COALESCE(pref."coverMode", ${sqlEnumConstant(entityImageCoverMode, "auto")})::text AS "coverMode",
    ${selectedMedia} ${
      includeAttachments === "rows"
        ? sql`, (
      SELECT COALESCE(
        json_agg(
          json_build_object(
            'attachmentRole', ea."role",
            'derivativeKey', att_derivative.key,
            'shortcode', att_image."shortcode",
            'key', att_image."key",
            'filename', att_image."filename",
            'size', att_image."size",
            'contentType', att_image."contentType",
            'status', att_image."status",
            'width', att_image."width",
            'height', att_image."height",
            'detectedContentType', att_image."detectedContentType",
            'sha256', att_image."sha256",
            'renderStatus', att_image."renderStatus",
            'storageStatus', att_image."storageStatus",
            'verifiedAt', to_char(att_image."verifiedAt", 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
            'source', att_image."source",
            'sourcePageUrl', att_image."sourcePageUrl",
            'sourceAssetUrl', att_image."sourceAssetUrl",
            'sourceName', att_image."sourceName",
            'useOriginal', att_image."useOriginal",
            'capturedAt', to_char(att_image."capturedAt", 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
            'capturedAtOffsetMinutes', att_image."capturedAtOffsetMinutes",
            'captureLocation', att_image."captureLocation",
            'capturePlaceName', att_image."capturePlaceName",
            'captureDeviceLabel', att_image."captureDeviceLabel",
            'capturedByPartyId', att_image."capturedByPartyId"::text,
            'captureAttribution', att_image."captureAttribution",
            'provenanceEvidence', att_image."provenanceEvidence",
            'sourceEvidence', att_image."sourceEvidence",
            'createdAt', to_char(att_image."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
            'updatedAt', to_char(att_image."updatedAt", 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
          )
          ORDER BY ea."sortOrder" ASC, ea."createdAt" ASC, att_image.id ASC
        ),
        '[]'::json
      )
      FROM "EntityAttachment" ea
      JOIN "Image" att_image
        ON att_image.id = ea."imageId" AND ${notDeleted("att_image")}
      LEFT JOIN LATERAL (
        SELECT d.key
        FROM "ImageDerivative" d
        WHERE d."imageId" = att_image.id
          AND d.purpose = ${transparentDerivative}
          AND d."sourceContentHash" = att_image.sha256
          AND d."processorRevision" IN (${compatibleRevisionsSql})
          AND d.status = ${readyDerivative}
        ORDER BY d."processorRevision" DESC, d."createdAt" DESC
        LIMIT 1
      ) att_derivative ON true
      WHERE ea."entityId" = refs."entityId"
        AND ${notDeleted("ea")}
    ) AS "attachmentRows"`
        : includeAttachments
          ? sql`, (
      SELECT COALESCE(json_agg(attachment), '[]'::json)
      FROM (${imageRepresentationRowsSql({ attachedTo: sql`refs."entityId"` }, compatibleSubjectLiftOutputs)}) attachment
    ) AS representations`
          : sql``
    }
    FROM refs
    LEFT JOIN "EntityImagePreference" pref ON pref."entityId" = refs."entityId"
  `,
    "objects",
  );
  const counts = new Map<string, number>();
  const coverModes = new Map<string, EntityImageCoverMode>();
  const normalized =
    mode === "cover"
      ? coverRowsSchema.parse(result).map(({ cover, ...row }) => {
          counts.set(row.refKey, cover.count);
          coverModes.set(row.refKey, row.coverMode);
          return { ...row, images: cover.image ? [cover.image] : [] };
        })
      : result;
  const rows = displayImageRowsSchema.parse(normalized);
  const ranked = new Map(
    rows.map((row) => {
      coverModes.set(row.refKey, row.coverMode);
      return [
        row.refKey,
        row.images.map((img): RankedDisplayImage => {
          const original = getR2PublicUrl(img.key);
          const transparent = img.derivativeKey
            ? getR2PublicUrl(img.derivativeKey)
            : null;
          const preferTransparent = !img.useOriginal && transparent !== null;
          const isOwn = img.sourceClass === "own";
          const ownerRef: PublicEntityRef | null =
            img.ownerKind && (img.ownerShortcode || img.ownerId)
              ? {
                  entityKind: img.ownerKind,
                  entityId: img.ownerShortcode ?? img.ownerId!,
                }
              : null;
          const viaRef: PublicEntityRef | null =
            img.viaKind && (img.viaShortcode || img.viaId)
              ? {
                  entityKind: img.viaKind,
                  entityId: img.viaShortcode ?? img.viaId!,
                }
              : null;
          return {
            priority: img.priority,
            sourceId: isOwn ? null : img.ownerId,
            ownerRef: isOwn ? null : ownerRef,
            ownerLabel: img.ownerLabel,
            viaRef,
            hopIds: img.hopIds,
            sourceClass: img.sourceClass,
            ruleId: img.ruleId,
            galleryEligible: img.galleryEligible,
            observedAt: img.observedAt,
            caption: img.caption,
            captureDeviceLabel: img.captureDeviceLabel,
            pinned: img.pinned,
            hidden: img.hidden,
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
              sourceClass: img.sourceClass,
              ownerRef: isOwn ? null : ownerRef,
              ownerLabel: img.ownerLabel,
              viaRef,
              ruleId: img.ruleId,
              observedAt: img.observedAt,
              caption: img.caption,
              captureDeviceLabel: img.captureDeviceLabel,
              ...(img.pinned ? { pinned: true } : {}),
            },
          };
        }),
      ];
    }),
  );
  if (includeAttachments === "rows") {
    const flatAttachmentRows = rows.flatMap((row) =>
      (row.attachmentRows ?? []).map((attachment) => ({
        ...attachment,
        entityId: row.entityId,
      })),
    );
    const representations = imageRepresentationsFromRows(
      flatAttachmentRows.map((row) => ({
        shortcode: row.shortcode,
        key: row.key,
        useOriginal: row.useOriginal,
        derivativeKey: row.derivativeKey,
      })),
    );
    return {
      ranked,
      counts,
      coverModes,
      representations,
      attachments: groupAttachments(flatAttachmentRows, representations),
    };
  }
  return {
    ranked,
    counts,
    coverModes,
    representations: imageRepresentationsFromRows(
      rows.flatMap((row) => row.representations ?? []),
    ),
  };
}

export interface EntityDisplayMedia {
  readonly displayImages: ReadonlyMap<string, DisplayImageSummary[]>;
  readonly displayFallbacks: ReadonlyMap<string, DisplayImageSummary[]>;
  readonly displayCovers: ReadonlyMap<string, DisplayCover>;
  readonly representations: ReadonlyMap<string, ImageRepresentations>;
  readonly attachments?: ReadonlyMap<string, RawEntityAttachmentRead[]>;
}

const preloadedEntityDisplayMedia = new WeakMap<object, EntityDisplayMedia>();

/** Attach a page's already-resolved display media so detail-read avoids re-querying it. */
export function attachPreloadedEntityDisplayMedia(
  row: object,
  media: EntityDisplayMedia,
): void {
  preloadedEntityDisplayMedia.set(row, media);
}

/** Retrieve display media preloaded by the repository read plan for this row, if any. */
export function getPreloadedEntityDisplayMedia(
  row: object,
): EntityDisplayMedia | undefined {
  return preloadedEntityDisplayMedia.get(row);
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

/** Resolve canonical display images, fallbacks, covers, and requested attachment representations in one query. */
export async function resolveEntityDisplayMedia(
  db: Database | DrizzleTransaction,
  refs: readonly EntityDisplayImageRef[],
  options: { attachments?: boolean | "rows" } = {},
): Promise<EntityDisplayMedia> {
  const scope = displayMediaRefs(refs);
  if (scope === null)
    return {
      displayImages: new Map(),
      displayFallbacks: new Map(),
      displayCovers: new Map(),
      representations: new Map(),
      ...(options.attachments === "rows" ? { attachments: new Map() } : {}),
    };
  const resolved = await resolveRankedDisplayMedia(
    db,
    scope.refsSql,
    scope.sourceTypes,
    options.attachments ?? false,
  );
  const displayImages = new Map<string, DisplayImageSummary[]>();
  const displayFallbacks = new Map<string, DisplayImageSummary[]>();
  const displayCovers = new Map<string, DisplayCover>();
  for (const [key, entries] of resolved.ranked) {
    const partitioned = partitionRankedMedia(
      entries,
      resolved.coverModes.get(key) ?? "auto",
    );
    displayImages.set(key, partitioned.displayImages);
    displayFallbacks.set(key, partitioned.fallbacks);
    displayCovers.set(key, partitioned.cover);
  }
  return {
    displayImages,
    displayFallbacks,
    displayCovers,
    representations: resolved.representations,
    ...(resolved.attachments ? { attachments: resolved.attachments } : {}),
  };
}

export interface EntityDisplayCovers {
  readonly displayCovers: ReadonlyMap<string, DisplayCover>;
  readonly representations: ReadonlyMap<string, ImageRepresentations>;
}

/** The same ranked policy, returning only its first image and gallery count. */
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
        coverMode: resolved.coverModes.get(key) ?? "auto",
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
  fallbacks?: ReadonlyMap<string, readonly DisplayImageSummary[]>,
  attachments?: ReadonlyMap<string, readonly RawEntityAttachmentRead[]>,
): Map<string, ImageRepresentations> => {
  const representations = new Map<string, ImageRepresentations>();
  for (const group of [lists, fallbacks, attachments]) {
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

type DirectAttachmentRowInput = Parameters<typeof mapImages>[0] extends
  | Array<infer Row>
  | undefined
  | null
  ? Row & { entityId: string; attachmentRole: EntityAttachmentRole }
  : never;

const groupAttachments = (
  rows: DirectAttachmentRowInput[],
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
  const { loadImageRepresentations } = await loadDisplayImageDomainHooks();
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
 * already carry every row's storage id.
 */
export async function withUniversalEntityMedia<
  E extends Exclude<Entity, "usda-food">,
>(
  db: Database | DrizzleTransaction,
  entityKind: E,
  rows: readonly unknown[],
  detail: boolean,
  contexts?: PageFieldReadContexts,
  preloadedMedia?: EntityDisplayMedia,
): Promise<
  Array<
    PublicEntityRow & {
      displayImages: DisplayImageSummary[];
      displayCover?: DisplayCover;
      displayFallbacks?: DisplayImageSummary[];
      attachments?: RawEntityAttachmentRead[];
    }
  >
> {
  const parsed = rows.map((row) => publicEntityRowSchema.parse(row));
  const known = contexts
    ? contextStorageIds(entityKind, parsed, contexts)
    : null;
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
  const canReuseMedia =
    preloadedMedia !== undefined &&
    (!attach || preloadedMedia.attachments !== undefined) &&
    refs.every((ref) =>
      preloadedMedia.displayImages.has(
        entityRefKey(ref.entityKind, ref.entityId),
      ),
    );
  const [media, { hydrateImageReadProjection }] = await Promise.all([
    canReuseMedia
      ? Promise.resolve(preloadedMedia)
      : resolveEntityDisplayMedia(db, refs, {
          attachments: attach ? "rows" : false,
        }),
    loadDisplayImageDomainHooks(),
  ]);
  const lists = media.displayImages;
  const fallbacks = media.displayFallbacks;
  const covers = media.displayCovers;
  const attachments = attach
    ? (media.attachments ?? new Map<string, RawEntityAttachmentRead[]>())
    : new Map<string, RawEntityAttachmentRead[]>();
  const representations = new Map(media.representations);
  for (const [code, value] of resolvedImageRepresentations(
    lists,
    fallbacks,
    attachments,
  )) {
    representations.set(code, value);
  }
  return hydrateImageReadProjection(
    db,
    publicRows.map((row) => {
      const entityId = resolved.get(row.id);
      const refKey = entityId ? entityRefKey(entityKind, entityId) : null;
      const displayImages = refKey ? (lists.get(refKey) ?? []) : [];
      const displayCover = refKey
        ? (covers.get(refKey) ?? {
            image: null,
            count: 0,
            coverMode: "auto" as const,
          })
        : { image: null, count: 0, coverMode: "auto" as const };
      if (!detail) return { ...row, displayImages, displayCover };
      const projected = {
        ...row,
        displayImages,
        displayCover,
        displayFallbacks: refKey ? (fallbacks.get(refKey) ?? []) : [],
        attachments: entityId ? (attachments.get(entityId) ?? []) : [],
      };
      return !imageDisplayPolicy[entityKind].preserveGalleryProjection &&
        "images" in row
        ? { ...projected, images: projected.attachments }
        : projected;
    }),
    representations,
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

/** The Vendor paths a record borrows its logo from, in declared order. */
const LOGO_SOURCES = DISPLAY_SOURCES.filter(
  (source) =>
    source.sourceClass === "brand-mark" &&
    source.target === "vendor" &&
    entityManifest[source.entity].softDelete,
);

/**
 * Logos for deleted records in a history: each keeps the Vendor it was booked
 * under, through deleted steps too (a deleted Expense on its deleted
 * Purchase). The record's own link comes first; a path naming several Vendors picks none. Live records and those
 * without a live Vendor are absent.
 */
export async function resolveDeletedRecordLogos(
  db: Database | DrizzleTransaction,
  refs: readonly EntityDisplayImageRef[],
): Promise<Map<string, ImageUrlSummary>> {
  const idsByEntity = new Map<Entity, Set<string>>();
  for (const { entityKind, entityId } of refs)
    idsByEntity.set(
      entityKind,
      (idsByEntity.get(entityKind) ?? new Set()).add(entityId),
    );
  const branches = LOGO_SOURCES.flatMap((source, index) => {
    const ids = idsByEntity.get(source.entity);
    if (!ids) return [];
    const traversal = compileTraversal(
      source.entity,
      source.path,
      `deleted_logo_${index}_`,
      { root: "s", scopedRoots: true },
    );
    const vendorHop = source.groups.at(-1)!.hopIndex;
    const hops = traversal.hops
      .slice(0, vendorHop + 1)
      .map((hop) => ({ ...hop, softDelete: false }));
    return [
      sql`SELECT ${source.entity}::text AS "entityKind", s.id AS "entityId",
          ${aliasColumn(hops.at(-1)!.alias, "id")} AS "vendorId",
          ${hops.length}::integer AS distance, ${source.priority}::integer AS priority
        FROM ${sql.raw(`"${traversal.rootTable}"`)} s
        ${renderJoins({ hops })}
        WHERE s.id = ANY(${textArrayParam([...ids])}::uuid[])
          AND s."deletedAt" IS NOT NULL`,
    ];
  });
  if (!branches.length) return new Map();
  const { rows } = await unwrapDb(db).execute<{
    entityKind: Entity;
    entityId: string;
    vendorId: string;
  }>(sql`
    SELECT DISTINCT ON ("entityId") "entityKind", "entityId", "vendorId"
    FROM (
      SELECT "entityKind", "entityId", distance, priority, min("vendorId"::text) AS "vendorId"
      FROM (${sql.join(branches, sql` UNION ALL `)}) paths
      GROUP BY "entityKind", "entityId", distance, priority
      HAVING count(DISTINCT "vendorId") = 1
    ) logos
    ORDER BY "entityId", distance, priority`);
  const logos = await resolveEntityDisplayImages(
    db,
    rows.map((row) => ({ entityKind: "vendor", entityId: row.vendorId })),
  );
  return new Map(
    rows.flatMap((row) => {
      const logo = logos.get(entityRefKey("vendor", row.vendorId));
      return logo
        ? [[entityRefKey(row.entityKind, row.entityId), logo] as const]
        : [];
    }),
  );
}

/**
 * Attach `displayImages` to a page of list rows: one resolver call for the
 * page, rows keyed by private id, mapped to their public shape by `toOut`.
 */
export async function withDisplayImages<Row extends { id: string }, Out>(
  db: Database | DrizzleTransaction,
  entityKind: Entity,
  rows: readonly Row[],
  toOut: (row: Row, displayImages: DisplayImageSummary[]) => Out,
  preloaded?: EntityDisplayMedia,
): Promise<Array<Out & { displayImages: DisplayImageSummary[] }>> {
  const lists =
    preloaded?.displayImages ??
    (await resolveEntityDisplayImageLists(
      db,
      rows.map((row) => ({ entityKind, entityId: row.id })),
    ));
  const representations = new Map(preloaded?.representations);
  for (const [code, value] of resolvedImageRepresentations(lists))
    representations.set(code, value);
  const { hydrateImageReadProjection } = await loadDisplayImageDomainHooks();
  return hydrateImageReadProjection(
    db,
    rows.map((row) => {
      const displayImages = lists.get(entityRefKey(entityKind, row.id)) ?? [];
      return { ...toOut(row, displayImages), displayImages };
    }),
    representations,
  );
}
