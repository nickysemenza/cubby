import { entitySchema, type Entity } from "@cubby/schemas/entity";
import { entityManifest } from "@cubby/schemas/entity-manifest";
import { parseEntityId, type PurchaseId } from "@cubby/schemas/identifiers";
import { mailResolveInput } from "@cubby/schemas/mailbox-research";
import { eq, getColumnTable } from "drizzle-orm";
import { getTableColumns, getTableName, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { resolveMail } from "~/domains/purchase-import/server/operations/mail-tool";
import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { syncShipmentTrackingKeys } from "~/domains/shipment/server/repo/shipment-identity-writer";
import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import { diagnosticWorkSources } from "~/domains/work/server/service/work-diagnostics";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { ENTITY_EDGE_SEMANTICS } from "~/server/db/entity-edge-semantics";
import { INCOMING_EDGES } from "~/server/db/entity-incoming-edges";
import { getDb } from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import {
  email,
  emailPurchaseLink,
  emailTrackingRef,
  entityAttachment,
  entityExternalId,
  entityLink,
  imageDerivative,
  recipeSection,
  recipeSectionIngredient,
  recipeSectionIngredientOption,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { ensureExternalSources } from "~/server/generic/entity-links/repo/entity-external-ids";
import { linkValues } from "~/server/generic/entity-links/repo/entity-links";
import { executeProblem } from "~/server/generic/problems/service/problem-execution.service";
import { readWorkQueueFixtureWith } from "~/server/testing/work-queue.fixtures";

import {
  countDependencyCycles,
  countReferentialLivenessViolations,
  findDependencyCycles,
  findReferentialLivenessViolations,
  sampleReferentialLivenessViolations,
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

type Source = {
  id: string;
  /** The owning entity's shortcode, when the edge names one. */
  sourceHandle?: string;
  identifier?: { source: string; kind: string; externalId: string };
};

type EdgeCase = {
  edgeKey: string;
  target: Entity;
  makeTarget: (db: Database) => Promise<{ id: string; shortcode: string }>;
  makeSource: (db: Database, targetId: string) => Promise<Source>;
};

const selfSource = ({ id, shortcode }: { id: string; shortcode: string }) => ({
  id,
  sourceHandle: shortcode,
});

const EDGE_CASES: EdgeCase[] = [
  {
    edgeKey: "Task.projectId",
    target: "project",
    makeTarget: mkProject,
    makeSource: async (db, targetId) =>
      selfSource(
        await insertWithShortcode(db, "task", {
          name: uniq("Task"),
          trade: "other",
          projectId: parseEntityId("project", targetId),
        }),
      ),
  },
  {
    edgeKey: "Location.parentId",
    target: "location",
    makeTarget: mkLocation,
    makeSource: async (db, targetId) =>
      selfSource(
        await insertWithShortcode(db, "location", {
          name: uniq("Location"),
          type: "box",
          parentId: parseEntityId("location", targetId),
        }),
      ),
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
    // A child row names its owner: the attachment's entity, not the image.
    edgeKey: "EntityAttachment.imageId",
    target: "image",
    makeTarget: mkImage,
    makeSource: async (db, targetId) => {
      const owner = await mkProduct(db);
      const row = await insertAndReturn(db, entityAttachment, {
        entityId: owner.id,
        entityKind: "product",
        imageId: parseEntityId("image", targetId),
        purpose: "item",
      });
      return { id: row.id, sourceHandle: owner.shortcode };
    },
  },
  {
    // An outside identifier reports the identifier itself as evidence.
    edgeKey: "EntityExternalId.entityId",
    target: "product",
    makeTarget: mkProduct,
    makeSource: async (db, targetId) => {
      const identifier = {
        source: "liveness-test",
        kind: "asin" as const,
        externalId: uniq("B0LIVE"),
      };
      await ensureExternalSources(db, [identifier.source]);
      const row = await insertAndReturn(db, entityExternalId, {
        ...identifier,
        entityId: targetId,
        entityKind: "product",
        isPrimary: true,
      });
      return { id: row.id, identifier };
    },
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
      targetHandle: target.shortcode,
      sourceTable: audited.sourceTable,
      sourceId: source.id,
      sourceHandle: source.sourceHandle ?? null,
      identifier: source.identifier ?? null,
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

  it("caps each edge's sample while reporting its exact total", async () => {
    const project = await mkProject(ctx.db);
    const tasks = [];
    for (let i = 0; i < 53; i++)
      tasks.push(
        await insertWithShortcode(ctx.db, "task", {
          name: uniq("Task"),
          trade: "other",
          projectId: parseEntityId("project", project.id),
        }),
      );
    await softDelete(ctx.db, "Project", project.id);

    const violations = await findReferentialLivenessViolations(ctx.db);
    expect(violations).toHaveLength(50);
    expect(new Set(violations.map((v) => v.edgeKey))).toEqual(
      new Set(["Task.projectId"]),
    );
    const ids = new Set<string>(tasks.map((task) => task.id));
    for (const violation of violations) {
      expect(ids.has(violation.sourceId)).toBe(true);
      expect(violation.description).toContain(
        "Showing 50 of 53 total violations",
      );
    }
    expect(new Set(violations.map((v) => v.sourceId)).size).toBe(50);
    expect(await countReferentialLivenessViolations(ctx.db)).toBe(53);
    const sample = await sampleReferentialLivenessViolations(ctx.db, 52);
    expect(sample.count).toBe(53);
    expect(new Set(sample.items.map((item) => item.sourceId)).size).toBe(52);
  });

  it("separates live and deleted sources and link kinds that share one deleted target", async () => {
    const project = await mkProject(ctx.db);
    const projectId = parseEntityId("project", project.id);
    const liveTask = await insertWithShortcode(ctx.db, "task", {
      name: uniq("Task"),
      trade: "other",
      projectId,
    });
    const deletedTask = await insertWithShortcode(ctx.db, "task", {
      name: uniq("Task"),
      trade: "other",
      projectId,
    });
    const liveLink = await insertAndReturn(
      ctx.db,
      entityLink,
      linkValues("projectDependency", projectId, (await mkProject(ctx.db)).id),
    );
    const deletedLink = await insertAndReturn(
      ctx.db,
      entityLink,
      linkValues("projectDependency", projectId, (await mkProject(ctx.db)).id),
    );
    await softDelete(ctx.db, "Task", deletedTask.id);
    await softDelete(ctx.db, "EntityLink", deletedLink.id);
    await softDelete(ctx.db, "Project", project.id);

    const violations = await findReferentialLivenessViolations(ctx.db);
    expect(
      violations
        .map((v) => [v.edgeKey, v.sourceId, v.targetId])
        .sort(([a], [b]) => String(a).localeCompare(String(b))),
    ).toEqual([
      ["EntityLink[projectDependency].from", liveLink.id, project.id],
      ["Task.projectId", liveTask.id, project.id],
    ]);
    expect(await countReferentialLivenessViolations(ctx.db)).toBe(2);
  });

  it("exempts lines and options that use a deleted sub-recipe", async () => {
    const parent = await insertWithShortcode(ctx.db, "recipe", {
      name: uniq("Recipe"),
    });
    const subRecipe = await insertWithShortcode(ctx.db, "recipe", {
      name: uniq("Recipe"),
    });
    const ingredient = await insertWithShortcode(ctx.db, "ingredient", {
      name: uniq("Ingredient"),
    });
    const section = await insertAndReturn(ctx.db, recipeSection, {
      recipeId: parseEntityId("recipe", parent.id),
    });
    await insertAndReturn(ctx.db, recipeSectionIngredient, {
      recipeSectionId: section.id,
      subRecipeId: parseEntityId("recipe", subRecipe.id),
      amounts: [],
    });
    const ingredientLine = await insertAndReturn(
      ctx.db,
      recipeSectionIngredient,
      {
        recipeSectionId: section.id,
        ingredientId: parseEntityId("ingredient", ingredient.id),
        amounts: [],
      },
    );
    await insertAndReturn(ctx.db, recipeSectionIngredientOption, {
      recipeSectionIngredientId: ingredientLine.id,
      sortOrder: 0,
      subRecipeId: parseEntityId("recipe", subRecipe.id),
      amounts: [],
    });
    await softDelete(ctx.db, "Recipe", subRecipe.id);

    expect(await findReferentialLivenessViolations(ctx.db)).toEqual([]);
    expect(await countReferentialLivenessViolations(ctx.db)).toBe(0);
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

describe("shipment evidence pages", () => {
  const ctx = withTestDb();
  async function addParcel(
    purchaseId: PurchaseId,
    trackingNumber: string | null,
  ) {
    const db = ctx.db;
    const ship = await insertWithShortcode(db, "shipment", {
      name: "Synthetic parcel",
      purpose: "incoming",
      purchaseId,
    });
    if (!trackingNumber) return ship;
    const sourceKey = uniq("source");
    await getDb(db).execute(sql`
      WITH cap AS (
        INSERT INTO "ShipmentSourceCapture" ("sourceKey", source, checksum, "actorUserId")
        VALUES (
          ${sourceKey},
          '{"kind":"tracking_page","url":"https://example.com/track","capturedAt":"2026-07-11T12:00:00Z"}'::jsonb,
          'syn-parity-chk',
          ${ctx.actor.userId}
        )
        RETURNING id
      ),
      pkg AS (
        INSERT INTO "ShipmentSourcePackage" ("sourceKey", "packageKey", "shipmentId")
        VALUES (${sourceKey}, 'pkg-1', ${ship.id})
        RETURNING id
      ),
      obs AS (
        INSERT INTO "ShipmentObservation" (
          "shipmentId", "sourceCaptureId", "sourceKey", "sourcePackageId", "occurrenceKey", fingerprint, event, "firstSeenAt", "lastSeenAt"
        )
        SELECT
          ${ship.id},
          cap.id,
          ${sourceKey},
          pkg.id,
          'syn-occ-1',
          'syn-fp-1',
          '{"kind":"in_transit","time":{"kind":"date","value":"2026-07-11"},"timeBasis":"carrier_event"}'::jsonb,
          now(),
          now()
        FROM cap, pkg
      )
      UPDATE "Shipment" SET "trackingNumber" = ${trackingNumber} WHERE id = ${ship.id}
    `);
    await syncShipmentTrackingKeys(getDb(db), [ship.id]);
    return ship;
  }
  it("keeps a recorded delivery scoped to the tracking number in the email", async () => {
    const db = ctx.db;
    const party = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const purchase = await insertWithShortcode(db, "purchase", {
      vendorId: await findOrCreateVendor(db, "Synthetic vendor"),
      date: "2026-06-01",
      orderId: "SYN12345",
      purchaserOverrideId: party.id,
    });
    const mailboxId = "synthetic-box";
    const trackingNumber = "1Z999AA10123456784";
    const original = await retainedMailFixture(db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "delivered",
      checksum: "b".repeat(64),
      subject: "Your order was delivered",
      bodyText: "Order SYN12345 was delivered.",
    });
    await resolveMail(
      db,
      mailResolveInput.parse({
        mailboxId,
        messageId: original.messageId,
        checksum: original.rawChecksum,
        disposition: {
          kind: "linked",
          event: "delivered",
          purchaseIds: [purchase.shortcode],
        },
      }),
      ctx.actor,
    );
    const parcel = await addParcel(purchase.id, trackingNumber);
    await addParcel(purchase.id, "PKG000000000002");
    const items = async () =>
      (
        await executeProblem(db, "shipmentFulfillmentAnomalies", {
          pageIndex: 0,
          sampleSize: 25,
        })
      ).items;
    expect(await items()).toMatchObject([
      { shipmentIds: expect.arrayContaining([parcel.shortcode]) },
    ]);
    const [mail] = await getDb(db)
      .select({ id: email.id })
      .from(email)
      .where(eq(email.orderMailId, original.id));
    await getDb(db)
      .insert(emailTrackingRef)
      .values({ emailId: mail!.id, normalizedNumber: trackingNumber });
    expect(await items()).toMatchObject([{ shipmentIds: [parcel.shortcode] }]);
  });
  it("surfaces a linked delivery notice without a mail event only for its exact parcel", async () => {
    const db = ctx.db;
    const party = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic recipient",
      kind: "member",
    });
    const purchase = await insertWithShortcode(db, "purchase", {
      vendorId: await findOrCreateVendor(db, "Synthetic parcel store"),
      date: "2026-06-01",
      orderId: "SYN12345",
      purchaserOverrideId: party.id,
    });
    const trackingNumber = "PKG000000000001";
    const parcel = await addParcel(purchase.id, trackingNumber);
    await addParcel(purchase.id, "PKG000000000002");
    const checksum = "a".repeat(64);
    const q = getDb(db);
    const delivered = "Your order has been delivered!";
    async function addMail(
      subject: string,
      mailKeysChecksum: string | null,
      numbers: string[],
      ownerEligible = true,
      order = "SYN12345",
    ) {
      const mail = await insertWithShortcode(db, "email", {
        ledgerPartyId: party.id,
        mailboxId: "synthetic",
        messageId: uniq("delivery"),
        status: "completed",
        classification: "related",
        checksum,
        subject,
        orderKeys: [order],
        mailKeysChecksum,
      });

      await q.insert(emailPurchaseLink).values({
        emailId: mail.id,
        purchaseId: purchase.id,
        kind: "linked",
        source: "heuristic",
        ownerEligible,
      });
      for (const normalizedNumber of numbers) {
        await q
          .insert(emailTrackingRef)
          .values({ emailId: mail.id, normalizedNumber });
      }
      return mail;
    }
    const key = "shipmentFulfillmentAnomalies";
    const count = async () =>
      (await executeProblem(db, key, { mode: "count" })).count;
    await addMail("Your order will be delivered", checksum, [trackingNumber]);
    await addMail(delivered, null, [trackingNumber]);
    await addMail(delivered, checksum, [trackingNumber], false);
    await addMail(delivered, checksum, [trackingNumber], true, "OTHER");
    await addMail(delivered, checksum, [trackingNumber, "PKG000000000002"]);
    await addMail(delivered, checksum, []);
    expect(await count()).toBe(0);
    const mail = await addMail(delivered, checksum, [trackingNumber]);
    expect(await count()).toBe(1);
    expect(
      (await executeProblem(db, key, { pageIndex: 0, sampleSize: 25 })).items,
    ).toMatchObject([
      {
        kind: "delivered_email_open_shipment",
        purchaseId: purchase.shortcode,
        emailId: mail.shortcode,
        shipmentIds: [parcel.shortcode],
      },
    ]);
  });
  it("counts the full population and keeps evidence beyond the first sample reachable", async () => {
    const db = ctx.db;
    const vendorId = await findOrCreateVendor(db, "Synthetic parcel store");
    const codes = [];
    for (let i = 0; i < 51; i++) {
      const p = await insertWithShortcode(db, "purchase", {
        vendorId,
        date: "2026-06-01",
      });
      codes.push(p.shortcode);
      for (const trackingNumber of [
        null,
        "PKG" + String(i).padStart(12, "0"),
      ]) {
        await addParcel(p.id, trackingNumber);
      }
    }
    const key = "shipmentFulfillmentAnomalies";
    expect((await executeProblem(db, key, { mode: "count" })).count).toBe(51);
    const page = await executeProblem(db, key, {
      pageIndex: 2,
      sampleSize: 25,
    });
    expect(page.count).toBe(51);
    expect(page.items).toMatchObject([
      { kind: "phantom_untracked_shipment", purchaseId: codes.sort().at(-1) },
    ]);
  });
});

describe("conflicting order line decisions", () => {
  const ctx = withTestDb();
  it("reports both tie outcomes until a later decision resolves each slot", async () => {
    const db = ctx.db;
    const vendorId = await findOrCreateVendor(db, "Synthetic line store");
    const owner = await insertWithShortcode(db, "ledgerParty", {
      name: "Order owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const account = await insertWithShortcode(db, "vendorAccount", {
      vendorId,
      ledgerPartyId: owner.id,
    });
    const purchase = await insertWithShortcode(db, "purchase", {
      vendorId,
      vendorAccountId: account.id,
    });
    const expense = await insertWithShortcode(db, "expense", {
      purchaseId: purchase.id,
      name: "Synthetic item",
      cost: 450n,
      date: "2026-03-14",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      future: false,
    });
    const at = new Date("2026-03-15T00:00:00Z");
    const subject = "purchaseEvent:order:source:synthetic";
    const choice = (line: number, kind: "set" | "none", time = at) => ({
      channel: "assignment" as const,
      subject,
      field: `line-record:${line}`,
      slot: `line-record:${line}`,
      kind,
      at: time,
      value: kind === "set" ? expense.id : null,
      actorKind: "system" as const,
    });
    const later = new Date(at.getTime() + 1000);
    const key = "conflictingOrderLineDecisions";
    const work = (memberPartyId: typeof owner.id | null) =>
      readWorkQueueFixtureWith(
        db,
        { ...diagnosticWorkSources(), deferrals: [] },
        { input: { reason: key }, memberPartyId, memberOnly: true },
      );
    await getDb(db)
      .insert(decision)
      .values([
        { ...choice(1, "set"), id: "00000000-0000-4000-8000-000000000001" },
        { ...choice(1, "none"), id: "00000000-0000-4000-8000-000000000002" },
        { ...choice(2, "none"), id: "00000000-0000-4000-8000-000000000003" },
        { ...choice(2, "set"), id: "00000000-0000-4000-8000-000000000004" },
        choice(3, "set"),
        choice(3, "none", later),
        choice(4, "set"),
        choice(4, "set"),
        // The same Expense and outcome need only one Work item.
        choice(5, "set"),
        choice(5, "none"),
      ]);
    expect((await executeProblem(db, key, { mode: "count" })).count).toBe(2);
    expect((await work(null)).items).toHaveLength(0);
    const other = await insertWithShortcode(db, "ledgerParty", {
      name: "Different member",
      kind: "member",
    });
    expect((await work(other.id)).items).toHaveLength(0);
    const owned = await work(owner.id);
    expect(owned.items).toHaveLength(2);
    expect(JSON.stringify(owned.items)).toContain(expense.shortcode);
    expect((await executeProblem(db, key, {})).items).toMatchObject([
      {
        purchaseId: purchase.shortcode,
        expenseId: expense.shortcode,
        currentKind: "none",
      },
      {
        purchaseId: purchase.shortcode,
        expenseId: expense.shortcode,
        currentKind: "set",
      },
    ]);
    await getDb(db)
      .insert(decision)
      .values([
        choice(1, "set", later),
        choice(2, "none", later),
        choice(5, "set", later),
      ]);
    expect((await executeProblem(db, key, { mode: "count" })).count).toBe(0);
  });
});
