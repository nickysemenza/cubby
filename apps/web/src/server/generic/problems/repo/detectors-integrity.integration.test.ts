import { entitySchema, type Entity } from "@cubby/schemas/entity";
import { entityManifest } from "@cubby/schemas/entity-manifest";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { getColumnTable } from "drizzle-orm";
import { eq, getTableColumns, getTableName, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { ENTITY_EDGE_SEMANTICS } from "~/server/db/entity-edge-semantics";
import { INCOMING_EDGES } from "~/server/db/entity-incoming-edges";
import { getDb } from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import {
  entityAttachment,
  entityLink,
  imageDerivative,
  suggestionTable as suggestion,
} from "~/server/db/schema";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { findOrCreateVendor } from "~/server/domains/vendor/repo/vendor";
import { linkValues } from "~/server/generic/entity-links/repo/entity-links";
import { insertSuggestionFixture } from "~/server/testing/suggestion.fixtures";

import {
  countDependencyCycles,
  countReferentialLivenessViolations,
  findDependencyCycles,
  findReferentialLivenessViolations,
} from "./detectors-integrity";

/**
 * The liveness audit compiles one SQL branch per `must-target-live` edge from
 * `INCOMING_EDGES` × `ENTITY_EDGE_SEMANTICS`, so every branch runs on every
 * call. Fixtures cover each distinct branch shape rather than every edge: a
 * plain FK, a self-FK, a link-kind-scoped `EntityLink` end, one column audited
 * against several target entities, and a source table without `deletedAt`.
 * They insert straight into tables because the real delete paths refuse to
 * leave the dangling references this audit exists to catch.
 */

let seq = 0;
const uniq = (label: string) => `${label}-${(seq++).toString(36)}`;

const softDelete = (db: Database, tableName: string, id: string) =>
  getDb(db).execute(
    sql`UPDATE ${sql.identifier(tableName)} SET "deletedAt" = now() WHERE id = ${id}`,
  );

const mkProject = (db: Database) =>
  insertWithShortcode(db, "project", { name: uniq("Project") });
const mkLocation = (db: Database) =>
  insertWithShortcode(db, "location", { name: uniq("Location"), type: "room" });
const mkImage = (db: Database) =>
  insertWithShortcode(db, "image", {
    key: uniq("test/img"),
    filename: "img.png",
    size: 1,
    contentType: "image/png",
  });
const mkProduct = async (db: Database) =>
  insertWithShortcode(db, "product", {
    name: uniq("Product"),
    brandId: await findOrCreateVendor(db, "Test Mfr"),
  });
const mkTask = (db: Database) =>
  insertWithShortcode(db, "task", { name: uniq("Task"), trade: "other" });

const attachTo = async (db: Database, targetId: string, entity: Entity) =>
  insertAndReturn(db, entityAttachment, {
    entityId: targetId,
    entityKind: entity,
    imageId: (await mkImage(db)).id,
    purpose: entity === "product" ? "item" : null,
  });

type EdgeCase = {
  edgeKey: string;
  target: Entity;
  makeTarget: (db: Database) => Promise<{ id: string }>;
  makeSource: (db: Database, targetId: string) => Promise<{ id: string }>;
};

const EDGE_CASES: EdgeCase[] = [
  {
    edgeKey: "Task.projectId",
    target: "project",
    makeTarget: mkProject,
    makeSource: (db, targetId) =>
      insertWithShortcode(db, "task", {
        name: uniq("Task"),
        trade: "other",
        projectId: parseEntityId("project", targetId),
      }),
  },
  {
    edgeKey: "Location.parentId",
    target: "location",
    makeTarget: mkLocation,
    makeSource: (db, targetId) =>
      insertWithShortcode(db, "location", {
        name: uniq("Location"),
        type: "box",
        parentId: parseEntityId("location", targetId),
      }),
  },
  {
    // A link from a deleted Project must not also report other link kinds
    // that read the same end column.
    edgeKey: "EntityLink[projectDependency].from",
    target: "project",
    makeTarget: mkProject,
    makeSource: async (db, targetId) =>
      insertAndReturn(
        db,
        entityLink,
        linkValues(
          "projectDependency",
          parseEntityId("project", targetId),
          (await mkProject(db)).id,
        ),
      ),
  },
  {
    edgeKey: "EntityAttachment.entityId",
    target: "product",
    makeTarget: mkProduct,
    makeSource: (db, targetId) => attachTo(db, targetId, "product"),
  },
  {
    edgeKey: "EntityAttachment.entityId",
    target: "location",
    makeTarget: mkLocation,
    makeSource: (db, targetId) => attachTo(db, targetId, "location"),
  },
  {
    edgeKey: "ImageDerivative.imageId",
    target: "image",
    makeTarget: mkImage,
    makeSource: (db, targetId) =>
      insertAndReturn(db, imageDerivative, {
        imageId: parseEntityId("image", targetId),
        purpose: "transparent",
        status: "pending",
        key: uniq("test/derivative"),
        sourceContentHash: uniq("source-hash"),
        processorRevision: 1,
      }),
  },
];

/** The audited edge for a case, derived the same way the detector derives it. */
const auditedEdge = ({ edgeKey, target }: EdgeCase) => {
  const edge = Object.entries(INCOMING_EDGES[target]).find(
    ([key]) => key === edgeKey,
  )?.[1];
  const semantics = Object.entries(ENTITY_EDGE_SEMANTICS[target]).find(
    ([key]) => key === edgeKey,
  )?.[1];
  if (!edge || semantics?.liveness.kind !== "must-target-live")
    throw new Error(`${target} has no must-target-live edge ${edgeKey}`);
  const table = getColumnTable(edge.column);
  return {
    role: semantics.role,
    sourceTable: getTableName(table),
    sourceSoftDeletable: "deletedAt" in getTableColumns(table),
  };
};

const targetTable = (entity: Entity) => {
  const table = entityManifest[entitySchema.parse(entity)].dbTable;
  if (!table) throw new Error(`Entity ${entity} has no database table`);
  return table;
};

async function seedViolations(db: Database, deleteSources: boolean) {
  const expected = [];
  for (const edgeCase of EDGE_CASES) {
    const audited = auditedEdge(edgeCase);
    const target = await edgeCase.makeTarget(db);
    const source = await edgeCase.makeSource(db, target.id);
    await softDelete(db, targetTable(edgeCase.target), target.id);
    if (deleteSources && audited.sourceSoftDeletable)
      await softDelete(db, audited.sourceTable, source.id);
    expected.push({
      edgeKey: edgeCase.edgeKey,
      role: audited.role,
      targetEntity: edgeCase.target,
      targetId: target.id,
      sourceTable: audited.sourceTable,
      sourceId: source.id,
      sourceSoftDeletable: audited.sourceSoftDeletable,
    });
  }
  return expected;
}

describe("findReferentialLivenessViolations", () => {
  const ctx = withTestDb();

  it("reports each edge shape when a live source points at a soft-deleted target", async () => {
    const expected = await seedViolations(ctx.db, false);
    expect(expected.some((edge) => !edge.sourceSoftDeletable)).toBe(true);
    const violations = await findReferentialLivenessViolations(ctx.db);
    for (const violation of violations)
      expect(violation.description).toContain(violation.sourceTable);
    expect(
      violations.map(({ description: _description, ...identity }) => identity),
    ).toEqual(
      expect.arrayContaining(
        expected.map(
          ({ sourceSoftDeletable: _softDeletable, ...identity }) => identity,
        ),
      ),
    );
    expect(violations).toHaveLength(expected.length);
    expect(await countReferentialLivenessViolations(ctx.db)).toBe(
      expected.length,
    );
  });

  it("ignores soft-deleted sources even when their target is soft-deleted", async () => {
    const expected = await seedViolations(ctx.db, true);
    // A source table without `deletedAt` cannot be soft-deleted; it stays live.
    const live = expected.filter((edge) => !edge.sourceSoftDeletable);
    expect(
      (await findReferentialLivenessViolations(ctx.db)).map(
        (violation) => violation.sourceId,
      ),
    ).toEqual(live.map((edge) => edge.sourceId));
  });

  it("retains historical Suggestion execution provenance when its Run is soft-deleted", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "ai_suggest",
      trigger: "manual",
      execution: false,
    });
    const product = await mkProduct(ctx.db);
    const prediction = await insertSuggestionFixture(
      ctx.db,
      {
        publicationKey: uniq("historical-field"),
        family: "field",
        subject: {
          kind: "field",
          entity: "product",
          recordId: product.id,
          field: "categoryId",
        },
        judgment: { value: null },
        producer: null,
        fingerprint: null,
        evidence: null,
      },
      { runId },
    );
    await softDelete(ctx.db, "Run", runId);
    expect(await findReferentialLivenessViolations(ctx.db)).toEqual([]);
    expect(
      await getDb(ctx.db)
        .select()
        .from(suggestion)
        .where(eq(suggestion.id, prediction.id)),
    ).toMatchObject([{ runId }]);
  });
});

describe("findDependencyCycles", () => {
  const ctx = withTestDb();

  it("reports out-of-band Project and Task cycles by public shortcode", async () => {
    const projectA = await mkProject(ctx.db);
    const projectB = await mkProject(ctx.db);
    await insertAndReturn(
      ctx.db,
      entityLink,
      linkValues("projectDependency", projectA.id, projectB.id),
    );
    await insertAndReturn(
      ctx.db,
      entityLink,
      linkValues("projectDependency", projectB.id, projectA.id),
    );

    const taskA = await mkTask(ctx.db);
    const taskB = await mkTask(ctx.db);
    const taskC = await mkTask(ctx.db);
    await insertAndReturn(
      ctx.db,
      entityLink,
      linkValues("taskDependency", taskA.id, taskB.id),
    );
    await insertAndReturn(
      ctx.db,
      entityLink,
      linkValues("taskDependency", taskB.id, taskC.id),
    );
    await insertAndReturn(
      ctx.db,
      entityLink,
      linkValues("taskDependency", taskC.id, taskA.id),
    );

    const cycles = await findDependencyCycles(ctx.db);
    expect(cycles).toHaveLength(2);
    expect(await countDependencyCycles(ctx.db)).toBe(2);
    const projectCycle = cycles.find((cycle) => cycle.entity === "project");
    const taskCycle = cycles.find((cycle) => cycle.entity === "task");
    expect(projectCycle?.path[0]).toBe(projectCycle?.path.at(-1));
    expect(new Set(projectCycle?.path)).toEqual(
      new Set([projectA.shortcode, projectB.shortcode]),
    );
    expect(taskCycle?.path[0]).toBe(taskCycle?.path.at(-1));
    expect(new Set(taskCycle?.path)).toEqual(
      new Set([taskA.shortcode, taskB.shortcode, taskC.shortcode]),
    );
  });
});
