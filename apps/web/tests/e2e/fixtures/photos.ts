import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ImageShortcode } from "@cubby/schemas/identifiers";
import type { PhotoGroupProposalGroup } from "@cubby/schemas/photo-import-run";
import type { Page } from "@playwright/test";
import {
  createFixtureGraph,
  openFixtureDb,
  fixtureUserId,
  ensureMemberParty,
  createEvidenceHarnessContext,
} from "./core";

/** A verified Image record over real, servable synthetic bytes. */
const uploadSyntheticImage = async (name: string, objectStorageUrl: string) => {
  const [db, { createUploadedImageRecord }] = await Promise.all([
    openFixtureDb(),
    import("~/domains/image/server/repo/image"),
  ]);
  const bytes = readFileSync(
    new URL("./synthetic-wardrobe-shirt.png", import.meta.url),
  );
  const key = `e2e/images/${name}-${crypto.randomUUID()}`;
  const upload = await fetch(
    `${objectStorageUrl}/e2e-bucket/${encodeURIComponent(key)}`,
    { method: "PUT", headers: { "Content-Type": "image/png" }, body: bytes },
  );
  if (!upload.ok)
    throw new Error(`Synthetic image upload failed: ${upload.status}`);
  const created = await createUploadedImageRecord(db, {
    key,
    filename: `${name}.png`,
    contentType: "image/png",
    size: bytes.length,
    width: 640,
    height: 640,
    detectedContentType: "image/png",
    sha256: createHash("sha256").update(bytes).digest("hex"),
    renderStatus: "verified",
    storageStatus: "available",
    verifiedAt: new Date(),
  });
  return created;
};

export const seedImagePrerequisite = async (
  name: string,
  objectStorageUrl: string,
) => {
  const [created, { parseShortcodeFor }] = await Promise.all([
    uploadSyntheticImage(name, objectStorageUrl),
    import("@cubby/schemas/identifiers"),
  ]);
  return { id: parseShortcodeFor("image", created.shortcode) };
};

/** Attach a synthetic uploaded image through the same existing-image workflow. */
export const attachProductImagePrerequisite = async (
  page: Page,
  imageId: ImageShortcode,
  productId: string,
  purpose: "item" | "label",
) => {
  const [
    db,
    userId,
    { attachExistingImageToEntity },
    { requireActor },
    { createTestRequestContext },
  ] = await Promise.all([
    openFixtureDb(),
    fixtureUserId(page),
    import("~/domains/image/server/repo/image"),
    import("~/server/http/request-context"),
    import("~/server/testing/request-context"),
  ]);
  return attachExistingImageToEntity(
    db,
    { imageId, targetId: productId, purpose },
    requireActor(createTestRequestContext(db, { auth: { userId } }))
      .actorContext,
  );
};

/** Durable failed history only; this fixture never dispatches or calls AI. */
export async function seedActiveResearchHistory(
  page: Page,
  name: string,
  childTrigger: "discovery" | "ephemeral" = "discovery",
) {
  const [
    db,
    { actor },
    party,
    { eq },
    schema,
    { getDb },
    { ensureRun },
    { insertWithShortcode },
  ] = await Promise.all([
    openFixtureDb(),
    createEvidenceHarnessContext(page),
    ensureMemberParty(page, name),
    import("drizzle-orm"),
    import("~/server/db/schema"),
    import("~/server/db/helpers/core"),
    import("~/domains/run/server/repo/ensure-run"),
    import("~/server/generic/shortcode/repo/shortcode-utils"),
  ]);
  const vendor = await insertWithShortcode(db, "vendor", { name });
  const values = {
    ledgerPartyId: party.id,
    actorUserId: actor.userId,
    actorName: "Synthetic member",
    actorEmail: "synthetic@example.test",
    actorLedgerPartyShortcode: party.shortcode,
    actorLedgerPartyName: party.name,
    actorLedgerPartyKind: party.kind,
    vendorId: vendor.id,
    startedAt: new Date(),
  };
  const rootId = await ensureRun(db, actor, {
    purpose: "mail_discovery",
    trigger: "manual",
    execution: false,
  });
  const [root] = await getDb(db)
    .update(schema.run)
    .set({
      ...values,
      purpose: "mail_discovery",
      trigger: "manual",
      status: "completed",
      endedAt: new Date(),
    })
    .where(eq(schema.run.id, rootId))
    .returning();
  if (!root) throw new Error("Expected synthetic research root");
  const childId = await ensureRun(db, actor, {
    purpose: "mail_import",
    trigger: childTrigger,
    parentRunId: rootId,
    execution: false,
  });
  const [child] = await getDb(db)
    .update(schema.run)
    .set({
      ...values,
      purpose: "mail_import",
      trigger: childTrigger,
      status: "running",
      parentRunId: root.id,
      // Ephemeral admission completes the Run; this history needs active work.
      endedAt: null,
    })
    .where(eq(schema.run.id, childId))
    .returning();
  if (!child) throw new Error("Expected synthetic research child");
  return {
    rootId: root.shortcode,
    childId: child.shortcode,
    vendorId: vendor.shortcode,
    name,
  };
}

export async function setResearchHistoryStatus(
  code: string,
  status: "running" | "completed" | "failed",
  dispatchError?: string,
) {
  const [db, { eq }, schema, { getDb }, { parseShortcodeFor }] =
    await Promise.all([
      openFixtureDb(),
      import("drizzle-orm"),
      import("~/server/db/schema"),
      import("~/server/db/helpers/core"),
      import("@cubby/schemas/identifiers"),
    ]);
  await getDb(db)
    .update(schema.run)
    .set({
      status,
      dispatchError,
      endedAt: status === "running" ? null : new Date(),
    })
    .where(eq(schema.run.shortcode, parseShortcodeFor("run", code)));
}

export async function seedActivityHistory(
  page: Page,
  name: string,
  objectStorageUrl: string,
) {
  const [
    db,
    _party,
    { actor },
    source,
    { eq },
    schema,
    { getDb },
    { ensureRun },
    { insertEntityFixtures },
    { seedImageExecutionReceipts },
    { generateShortcode },
    { parseEntityId },
  ] = await Promise.all([
    openFixtureDb(),
    ensureMemberParty(page, name),
    createEvidenceHarnessContext(page),
    uploadSyntheticImage(name, objectStorageUrl),
    import("drizzle-orm"),
    import("~/server/db/schema"),
    import("~/server/db/helpers/core"),
    import("~/domains/run/server/repo/ensure-run"),
    import("~/server/testing/repo.fixtures"),
    import("~/domains/image-processing/server/repo/image-execution.fixtures"),
    import("@cubby/schemas/values/shortcode"),
    import("@cubby/schemas/identifiers"),
  ]);
  const database = getDb(db);
  const parentId = await ensureRun(db, actor, {
    purpose: "background",
    trigger: "manual",
    execution: false,
  });
  const [parent] = await database
    .update(schema.run)
    .set({
      actorName: "Synthetic member",
      actorEmail: "synthetic@example.test",
      purpose: "background",
      trigger: "manual",
      status: "completed",
      startedAt: new Date(),
      endedAt: new Date(),
    })
    .where(eq(schema.run.id, parentId))
    .returning();
  if (!parent) throw new Error("Activity fixture parent not created");
  const [job] = await insertEntityFixtures(
    db,
    schema.imageProcessingJob,
    "imageJob",
    [
      {
        lane: "cloud",
        supersededAt: new Date(),
        shortcode: generateShortcode("imageJob"),
        imageId: parseEntityId("image", source.id),
        kind: "describe_image",
        sourceContentHash: "a".repeat(64),
        processorRevision: 1,
        state: "failed",
        attempts: 1,
        lastError: "Synthetic provider failure",
        runId: parent.id,
      },
    ],
  );
  if (!job) throw new Error("Activity fixture job not created");
  const [standalone] = await insertEntityFixtures(
    db,
    schema.imageProcessingJob,
    "imageJob",
    [
      {
        lane: "device",
        supersededAt: new Date(),
        shortcode: generateShortcode("imageJob"),
        imageId: parseEntityId("image", source.id),
        kind: "subject_lift",
        sourceContentHash: "a".repeat(64),
        processorRevision: 1,
        state: "failed",
        attempts: 0,
        lastError: "Synthetic standalone failure",
      },
    ],
  );
  if (!standalone)
    throw new Error("Activity fixture standalone job not created");
  await seedImageExecutionReceipts(db, {
    id: crypto.randomUUID(),
    jobId: job.id,
    number: 1,
    state: "failed",
    executor: {
      kind: "cloud",
      deviceId: null,
      name: "Test provider",
      platform: "cloud",
      appVersion: null,
      osVersion: null,
    },
    diagnostics: {
      provider: "test",
      model: "synthetic-vision",
      inputAvailability: "historical input unavailable",
    },
    result: { status: "failed", reason: "Synthetic provider failure" },
    completedAt: new Date(),
  });
  await database.insert(schema.imageProcessingEvent).values({
    jobId: job.id,
    eventKey: "test-completed",
    event: "attempt.completed",
    details: { status: "failed" },
  });
  return {
    imageId: source.shortcode,
    runId: parent.shortcode,
    jobId: job.shortcode,
    standaloneJobId: standalone.shortcode,
    filename: source.filename,
  };
}

/**
 * More image jobs, attempts, and events than one cursor page (20) holds, all
 * in one synthetic submission so `/image-jobs?submissionId=` lists only them. Job
 * `NN` is `NN` minutes old: newest-first lists `01` first and leaves the
 * oldest on the second page. The newest job also carries `count` attempts
 * and `count` events for the detail's own cursors.
 */
export async function seedPagedActivityHistory(name: string, count: number) {
  const [
    db,
    schema,
    { getDb },
    { createUploadedImageRecord },
    { insertEntityFixtures },
    { seedImageExecutionReceipts },
    { generateShortcode },
    { parseEntityId },
  ] = await Promise.all([
    openFixtureDb(),
    import("~/server/db/schema"),
    import("~/server/db/helpers/core"),
    import("~/domains/image/server/repo/image"),
    import("~/server/testing/repo.fixtures"),
    import("~/domains/image-processing/server/repo/image-execution.fixtures"),
    import("@cubby/schemas/values/shortcode"),
    import("@cubby/schemas/identifiers"),
  ]);
  const database = getDb(db);
  const [submission] = await database
    .insert(schema.imageProcessingSubmission)
    .values({})
    .returning();
  if (!submission) throw new Error("Paged activity submission not created");
  const label = (index: number) => String(index + 1).padStart(2, "0");
  const minutesAgo = (minutes: number) =>
    new Date(Date.now() - minutes * 60_000);
  const jobs = [];
  for (let index = 0; index < count; index += 1) {
    const image = await createUploadedImageRecord(db, {
      key: `tests/${crypto.randomUUID()}.png`,
      filename: `${name} ${label(index)}.png`,
      contentType: "image/png",
      size: 100,
    });
    const [job] = await insertEntityFixtures(
      db,
      schema.imageProcessingJob,
      "imageJob",
      [
        {
          lane: "cloud",
          shortcode: generateShortcode("imageJob"),
          imageId: parseEntityId("image", image.id),
          kind: "describe_image",
          sourceContentHash: "b".repeat(64),
          processorRevision: 1,
          state: "failed",
          attempts: index === 0 ? count : 0,
          lastError: "Synthetic paged failure",
          submissionId: submission.id,
          createdAt: minutesAgo(index + 1),
        },
      ],
    );
    if (!job) throw new Error("Paged activity job not created");
    jobs.push(job);
  }
  await database.insert(schema.imageProcessingSubmissionJob).values(
    jobs.map((job) => ({
      submissionId: submission.id,
      jobId: job.id,
      disposition: "new",
      baselineAttempts: 0,
    })),
  );
  const newest = jobs[0];
  if (!newest) throw new Error("Paged activity needs at least one job");
  await seedImageExecutionReceipts(
    db,
    Array.from({ length: count }, (_, index) => ({
      id: crypto.randomUUID(),
      jobId: newest.id,
      number: index + 1,
      state: "failed",
      startedAt: minutesAgo(count - index),
      completedAt: minutesAgo(count - index),
    })),
  );
  await database.insert(schema.imageProcessingEvent).values(
    Array.from({ length: count }, (_, index) => ({
      jobId: newest.id,
      eventKey: `paged-${label(index)}`,
      event: `synthetic.step.${label(index)}`,
      occurredAt: minutesAgo(count - index),
    })),
  );
  return {
    submissionId: submission.publicId,
    newestJobId: newest.shortcode,
  };
}

/**
 * A running photo-inventory Run with three synthetic photos, seeded
 * two suggested groups (a two-photo item/label pair and a single-photo item),
 * and the Location the item group's inventory targets. There is no browser
 * flow to create a photo-inventory run with real uploaded photos, so this
 * mirrors `proposals.integration.test.ts`'s `seedRun`: an RunTarget row
 * is inserted directly per image rather than through the byte-verifying
 * `finalizePhotoRun` upload path. The browser test submits proposals
 * through the same authenticated review route an agent can use.
 */
export async function seedPhotoGroupReviewRun(
  page: Page,
  name: string,
  objectStorageUrl: string,
) {
  const [
    db,
    userId,
    { and, eq, inArray, isNull },
    schema,
    { getDb },
    { createUploadedImageRecord },
    { startPhotoInventoryRun },
    { parseEntityId, parseShortcodeFor },
  ] = await Promise.all([
    openFixtureDb(),
    fixtureUserId(page),
    import("drizzle-orm"),
    import("~/server/db/schema"),
    import("~/server/db/helpers/core"),
    import("~/domains/image/server/repo/image"),
    import("~/domains/photo-import/server/repo/run/photo-run"),
    import("@cubby/schemas/identifiers"),
  ]);

  await ensureMemberParty(page, name);

  const { location, category } = await createFixtureGraph(
    page,
    async (create) => {
      const location = await create("location", {
        name: `${name} location`,
        type: "room",
        parentId: null,
      });
      const category = await create("productCategory", {
        name: `${name} apparel`,
        aliases: [],
        description: null,
        parentId: null,
        sortOrder: 0,
        feature: null,
      });
      return { location, category };
    },
  );

  const seedRunImage = async (label: "shirt" | "label" | "boots") => {
    const bytes = readFileSync(
      new URL(`./synthetic-wardrobe-${label}.png`, import.meta.url),
    );
    const key = `e2e/photos/${name}-${label}-${crypto.randomUUID()}`;
    const upload = await fetch(
      `${objectStorageUrl}/e2e-bucket/${encodeURIComponent(key)}`,
      { method: "PUT", headers: { "Content-Type": "image/png" }, body: bytes },
    );
    if (!upload.ok)
      throw new Error(`Synthetic photo upload failed: ${upload.status}`);
    const row = await createUploadedImageRecord(db, {
      key,
      filename: `4K7M-${label}.png`,
      contentType: "image/png",
      size: bytes.length,
      width: 640,
      height: 640,
      detectedContentType: "image/png",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      renderStatus: "verified",
      storageStatus: "available",
      verifiedAt: new Date(),
    });
    return {
      uuid: parseEntityId("image", row.id),
      shortcode: parseShortcodeFor("image", row.shortcode),
    };
  };
  const [itemImage, labelImage, soloImage] = await Promise.all([
    seedRunImage("shirt"),
    seedRunImage("label"),
    seedRunImage("boots"),
  ]);

  // This fixture opens review after cloud description has settled.
  await getDb(db)
    .update(schema.imageProcessingJob)
    .set({ state: "ready", completedAt: new Date() })
    .where(
      and(
        inArray(schema.imageProcessingJob.imageId, [
          itemImage.uuid,
          labelImage.uuid,
          soloImage.uuid,
        ]),
        eq(schema.imageProcessingJob.kind, "describe_image"),
        isNull(schema.imageProcessingJob.supersededAt),
      ),
    );

  const run = await startPhotoInventoryRun(db, { actorUserId: userId });

  await getDb(db)
    .insert(schema.photoRunImage)
    .values(
      [itemImage, labelImage, soloImage].map((image, index) => ({
        runId: run.id,
        imageId: image.uuid,
        workKey: image.uuid,
        position: index,
        state: "pending" as const,
        targetFingerprint: `e2e-${name}-${index}`,
      })),
    );

  const groups: PhotoGroupProposalGroup[] = [
    {
      groupKey: "g1",
      review: {
        observedName: `Gray crew t-shirt — M ${name}`,
        unresolvedReason: null,
        stockIntent: "receive",
      },
      images: [{ id: itemImage.shortcode, purpose: "item" }],
      skip: [{ id: labelImage.shortcode, reason: "Tag photo needs review" }],
      product: {
        kind: "create",
        create: { name: `Gray crew t-shirt — M ${name}` },
      },
      inventory: {
        locationId: parseShortcodeFor("location", location.id),
        quantity: 2,
      },
    },
    {
      groupKey: "g2",
      review: {
        observedName: `${name} solo find`,
        unresolvedReason: null,
        stockIntent: "evidence",
      },
      images: [{ id: soloImage.shortcode, purpose: "item" }],
      product: { kind: "create", create: { name: `${name} solo find` } },
    },
  ];

  return {
    runId: run.publicId,
    groups,
    location,
    category,
    itemImage,
    labelImage,
    soloImage,
  };
}

/**
 * One member-started Run and one ephemeral AI-grouping Run, each naming its own
 * vendor so the history table can tell them apart.
 */
export async function seedRunHistoryDefaults(page: Page, name: string) {
  const [
    db,
    _party,
    { actor },
    { eq },
    schema,
    { getDb },
    { ensureRun },
    { insertWithShortcode },
  ] = await Promise.all([
    openFixtureDb(),
    ensureMemberParty(page, name),
    createEvidenceHarnessContext(page),
    import("drizzle-orm"),
    import("~/server/db/schema"),
    import("~/server/db/helpers/core"),
    import("~/domains/run/server/repo/ensure-run"),
    import("~/server/generic/shortcode/repo/shortcode-utils"),
  ]);
  const database = getDb(db);
  const insertRun = async (
    label: string,
    purpose: "file_import" | "ai_suggest",
    trigger: "manual" | "ephemeral",
  ) => {
    const vendor = await insertWithShortcode(db, "vendor", {
      name: label,
      website: "https://example.test",
    });
    const id = await ensureRun(db, actor, {
      purpose,
      trigger,
      execution: false,
    });
    await database
      .update(schema.run)
      .set({
        actorName: "Synthetic member",
        actorEmail: "synthetic@example.test",
        purpose,
        trigger,
        vendorId: vendor.id,
        status: "completed",
        startedAt: new Date(),
        endedAt: new Date(),
      })
      .where(eq(schema.run.id, id));
    return label;
  };
  return {
    visibleName: await insertRun(`${name} manual`, "file_import", "manual"),
    hiddenName: await insertRun(`${name} ephemeral`, "ai_suggest", "ephemeral"),
  };
}

/** Retained mail-import report state only; no dispatch, inference or domain writes. */
export async function seedMailImportReportRun(page: Page, name: string) {
  const [
    db,
    member,
    { eq },
    schema,
    { getDb },
    { ensureRun },
    { insertWithShortcode },
  ] = await Promise.all([
    openFixtureDb(),
    ensureMemberParty(page, name),
    import("drizzle-orm"),
    import("~/server/db/schema"),
    import("~/server/db/helpers/core"),
    import("~/domains/run/server/repo/ensure-run"),
    import("~/server/generic/shortcode/repo/shortcode-utils"),
  ]);
  const checksum = createHash("sha256").update(name).digest("hex");
  const [original] = await getDb(db)
    .insert(schema.orderMail)
    .values({ ledgerPartyId: member.id, rawChecksum: checksum })
    .returning({ id: schema.orderMail.id });
  if (!original) throw new Error("Synthetic retained Email was not created");
  await insertWithShortcode(db, "email", {
    ledgerPartyId: member.id,
    mailboxId: "synthetic-report-mailbox",
    messageId: original.id,
    checksum,
    status: "completed",
    orderMailId: original.id,
  });
  const { actor } = await createEvidenceHarnessContext(page);
  const id = await ensureRun(db, actor, {
    purpose: "mail_import",
    trigger: "manual",
    execution: false,
  });
  await getDb(db)
    .update(schema.email)
    .set({ runId: id })
    .where(eq(schema.email.orderMailId, original.id));
  const [run] = await getDb(db)
    .update(schema.run)
    .set({
      actorName: "Synthetic member",
      actorEmail: "synthetic@example.test",
      ledgerPartyId: member.id,
      actorLedgerPartyShortcode: member.shortcode,
      actorLedgerPartyName: member.name,
      purpose: "mail_import",
      trigger: "manual",
      status: "completed",
      startedAt: new Date(),
      endedAt: new Date(),
      // Report reads validate this frozen roster against its retained original
      // and Email; a null input fails source validation first.
      input: {
        kind: "mail_research",
        sources: [{ orderMailId: original.id, checksum }],
      },
      ordersSeen: 3,
      imported: 1,
      updated: 1,
      skipped: 1,
    })
    .where(eq(schema.run.id, id))
    .returning({ shortcode: schema.run.shortcode });
  if (!run) throw new Error("Synthetic mail-import report Run was not created");
  return run.shortcode;
}
