import { buildActorContext } from "@cubby/schemas/context";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import type { PhotoGroupProposalGroup } from "@cubby/schemas/photo-import-run";
import { testUserId } from "@cubby/schemas/testing";
import { generateShortcode } from "@cubby/schemas/values/shortcode";
import { and, desc, eq, ilike, sql } from "drizzle-orm";
import { buildEntity } from "tooling/factories/build";
import { createRepoEntity } from "tooling/factories/repo";
import { TEST_HOME_SHORTCODE, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { IMAGE_DESCRIPTION_PROCESSOR_REVISION } from "~/domains/image-processing/server/repo/processor-policy";
import { mergeLedgerParties } from "~/domains/ledger-party/server/repo/ledger-party";
import { mergeProducts } from "~/domains/product/server/repo/merge";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { kernelCtx } from "~/domains/run/server/service/suggestion-sweep.fixtures";
import {
  createVendor,
  mergeVendors,
} from "~/domains/vendor/server/repo/vendor";
import { withDirectAnswer } from "~/server/ai/direct-answer";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  aiAnalysis,
  image,
  imageProcessingJob,
  run as runTable,
  photoRunImage,
  inventoryEntry,
  photoGroupProposal,
  product,
  vendor,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { executeEntityAs } from "~/server/entity-kernel/execute";
import { findPgError } from "~/server/errors/db-errors";
import { buildCrudServices } from "~/server/http/request-context";
import { deleteThroughKernel } from "~/server/testing/entity-kernel";
import {
  createImageFixture,
  createLocationFixture,
  createProductFixture,
  createProductIdentityFixture,
  makeLocationInput,
  makeProductInput,
  insertEntityFixtures,
} from "~/server/testing/repo.fixtures";

import {
  rejectPhotoProductCandidate,
  loadRejectedPhotoProductCandidates,
  photoRunCandidates,
} from "../photo-group-candidates";
import { excludeFailedPhotoRunImages } from "./lifecycle";
import {
  readRemainingPhotoRunContext,
  approvePhotoGroupProposals,
  resolvePhotoGroupConcern,
  assertPhotoRunReviewer,
  chooseExistingProductForPhotoGroup,
  updatePhotoGroupProductDraft,
  discardPhotoGroupProposal,
  listPhotoGroupProposals,
  proposePhotoGroups,
  setPhotoRunDefaults,
} from "./proposals";
import { commitPhotoGroup } from "./writer";

describe("photo group proposals", () => {
  const ctx = withTestDb();

  /** A running photo-inventory run with `count` pending image targets. */
  const seedRun = async (count: number) => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Proposal Member",
      kind: "member" as const,
      userId: ctx.actor.userId,
    });
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "photo_inventory",
      trigger: "manual",
      execution: false,
    });
    const [run] = await getDb(ctx.db)
      .update(runTable)
      .set({
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: "Proposal Tester",
        actorEmail: "test@example.com",
        actorLedgerPartyShortcode: party.shortcode,
        actorLedgerPartyName: party.name,
        actorLedgerPartyKind: "member",
        agentSessionId: `photo-proposal-test:${id}`,
        dispatchEventId: crypto.randomUUID(),
        purpose: "photo_inventory",
        coordinatorModel: coordinatorModelFor("photo_inventory"),
        trigger: "manual",
        status: "running",
      })
      .where(eq(runTable.id, id))
      .returning();
    if (!run) throw new Error("fixture: run not created");
    const images = await Promise.all(
      Array.from({ length: count }, (_, index) =>
        createImageFixture(ctx.db, `proposal-${crypto.randomUUID()}-${index}`),
      ),
    );
    await getDb(ctx.db)
      .insert(photoRunImage)
      .values(
        images.map((image, index) => ({
          runId: run.id,
          imageId: parseEntityId("image", image.id),
          position: index,
          state: "pending" as const,
          targetFingerprint: `fixture-${crypto.randomUUID()}`,
        })),
      );
    return { run, codes: images.map((image) => image.shortcode) };
  };

  const createGroup = (
    groupKey: string,
    imageCodes: string[],
    name = `Synthetic Item ${groupKey}`,
    stockIntent: "evidence" | "receive" = "evidence",
  ): PhotoGroupProposalGroup => ({
    groupKey,
    images: imageCodes.map((id, index) => ({
      id: parseShortcodeFor("image", id),
      purpose: index === 0 ? "item" : "label",
    })),
    product: { kind: "create", create: { name } },
    review: { observedName: name, unresolvedReason: null, stockIntent },
  });

  /**
   * Holds the Run lock until the started writer is waiting on it, so `edit`
   * lands after that writer's first read with no timing assumption.
   */
  const editWhileWaiting = (
    runId: string,
    start: () => void,
    edit: (holder: typeof ctx.db) => Promise<unknown>,
  ) =>
    withTransactionDatabase(ctx.db, async (holder) => {
      const connection = await getDb(holder).execute<{ pid: number }>(
        sql`SELECT pg_backend_pid() AS pid`,
      );
      const pid = connection.rows[0]!.pid;
      await getDb(holder)
        .select({ id: runTable.id })
        .from(runTable)
        .where(eq(runTable.id, parseEntityId("run", runId)))
        .for("update");
      start();
      await expect
        .poll(
          async () => {
            const waiting = await getDb(ctx.db).execute<{ count: number }>(sql`
            SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname = current_database() AND ${pid} = ANY(pg_blocking_pids(pid))`);
            return waiting.rows[0]!.count;
          },
          { timeout: 5_000, interval: 20 },
        )
        .toBe(1);
      await edit(holder);
    });

  const readRow = async (runId: string, groupKey: string) => {
    const [row] = await getDb(ctx.db)
      .select()
      .from(photoGroupProposal)
      .where(
        and(
          eq(photoGroupProposal.runId, parseEntityId("run", runId)),
          eq(photoGroupProposal.groupKey, groupKey),
        ),
      );
    return row;
  };

  it("keeps a failed photo pending when a proposal claims it under the Run lock", async () => {
    const { run, codes } = await seedRun(1);
    const code = parseShortcodeFor("image", codes[0]!);
    const sha256 = "a".repeat(64);
    const [target] = await getDb(ctx.db)
      .update(image)
      .set({ sha256 })
      .where(eq(image.shortcode, code))
      .returning({ id: image.id });
    await insertEntityFixtures(ctx.db, imageProcessingJob, "imageJob", [
      {
        lane: "cloud",
        shortcode: generateShortcode("imageJob"),
        imageId: target!.id,
        kind: "describe_image",
        state: "failed",
        sourceContentHash: sha256,
        processorRevision: IMAGE_DESCRIPTION_PROCESSOR_REVISION,
        runId: run.id,
        lastError: "synthetic failure",
      },
    ]);
    let excluded: Promise<unknown> | undefined;
    await editWhileWaiting(
      run.id,
      () => {
        excluded = excludeFailedPhotoRunImages(ctx.db, {
          runId: run.shortcode,
          imageIds: [code],
        }).catch((error: unknown) => error);
      },
      (holder) =>
        getDb(holder)
          .insert(photoGroupProposal)
          .values({
            runId: run.id,
            groupKey: "claimed",
            productKind: "create",
            productCreate: { name: "Synthetic shirt" },
            images: [],
            skip: [{ imageId: target!.id, reason: "Member review" }],
            state: "proposed",
          }),
    );
    expect(await excluded).toMatchObject({
      message: expect.stringContaining("in proposed group claimed"),
    });
    const [member] = await getDb(ctx.db)
      .select({ state: photoRunImage.state })
      .from(photoRunImage)
      .where(eq(photoRunImage.runId, run.id));
    expect(member?.state).toBe("pending");
  });

  it("returns unresolved photos when a remaining-context read waits for a stop", async () => {
    const { run, codes } = await seedRun(1);
    let context: ReturnType<typeof readRemainingPhotoRunContext> | undefined;
    await editWhileWaiting(
      run.id,
      () => {
        context = readRemainingPhotoRunContext(ctx.db, run.shortcode);
      },
      async (holder) => {
        await getDb(holder)
          .update(photoRunImage)
          .set({ state: "unresolved" })
          .where(eq(photoRunImage.runId, run.id));
        await getDb(holder)
          .update(runTable)
          .set({ status: "needs_review" })
          .where(eq(runTable.id, run.id));
      },
    );
    expect((await context)?.images.map(({ id }) => id)).toEqual(codes);
  });

  it("checkpoints an unfinished item atomically and resumes without repeating member decisions", async () => {
    const { run, codes } = await seedRun(4);
    await proposePhotoGroups(
      ctx.db,
      buildCrudServices,
      {
        runId: run.shortcode,
        groups: [
          createGroup("settled-page", [codes[0]!]),
          createGroup("boundary", [codes[1]!]),
        ],
        boundaryGroupKey: "boundary",
      },
      "external_agent",
    );
    const first = await readRemainingPhotoRunContext(ctx.db, run.shortcode);
    expect(first.boundaryGroup?.groupKey).toBe("boundary");
    expect(first.images.map((entry) => entry.id)).toEqual(codes.slice(2));
    await expect(
      proposePhotoGroups(
        ctx.db,
        buildCrudServices,
        {
          runId: run.shortcode,
          groups: [createGroup("invalid", [codes[0]!])],
          boundaryGroupKey: null,
        },
        "external_agent",
      ),
    ).rejects.toThrow(/appears in both/);
    expect(
      (await readRemainingPhotoRunContext(ctx.db, run.shortcode)).boundaryGroup
        ?.groupKey,
    ).toBe("boundary");
    await proposePhotoGroups(
      ctx.db,
      buildCrudServices,
      {
        runId: run.shortcode,
        groups: [createGroup("boundary", [codes[1]!, codes[2]!])],
        boundaryGroupKey: "boundary",
      },
      "external_agent",
    );
    const continued = await readRemainingPhotoRunContext(ctx.db, run.shortcode);
    expect(continued.boundaryGroup?.images.map((entry) => entry.id)).toEqual(
      codes.slice(1, 3),
    );
    expect(continued.images.map((entry) => entry.id)).toEqual(codes.slice(3));
    await proposePhotoGroups(
      ctx.db,
      buildCrudServices,
      {
        runId: run.shortcode,
        groups: [
          createGroup(
            "boundary",
            [codes[1]!, codes[2]!],
            "Synthetic member choice",
          ),
        ],
      },
      "member",
    );
    const reviewed = await readRemainingPhotoRunContext(ctx.db, run.shortcode);
    expect(reviewed.boundaryGroup).toBeNull();
    expect(reviewed.images.map((entry) => entry.id)).toEqual(codes.slice(3));
    expect((await readRow(run.id, "boundary"))?.productCreate?.name).toBe(
      "Synthetic member choice",
    );
  });

  it.each(["create", "update"])(
    "refuses to hydrate a stale %s proposal Brand instead of treating it as a clear",
    async (kind) => {
      const { run, codes } = await seedRun(1);
      const brand = await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic stale proposal Brand",
      });
      const destination = await createProductFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic stale Brand destination" }),
        ctx.actor,
      );
      const group = createGroup("stale-brand", codes);
      if (kind === "create") {
        group.product = {
          kind: "create",
          create: {
            name: "Synthetic stale Brand draft",
            brandId: brand.shortcode,
          },
        };
      } else {
        group.product = {
          kind: "existing",
          existingId: parseShortcodeFor("product", destination.id),
        };
        group.review = {
          observedName: "Synthetic stale Brand item",
          unresolvedReason: null,
          stockIntent: "evidence",
          productChanges: { brandId: brand.shortcode },
        };
      }
      await proposePhotoGroups(ctx.db, buildCrudServices, {
        runId: run.shortcode,
        groups: [group],
      });
      // Simulate retained invalid state without asking the lifecycle writer to bypass its policy.
      await getDb(ctx.db)
        .update(vendor)
        .set({ deletedAt: new Date() })
        .where(eq(vendor.id, brand.id));
      await expect(
        listPhotoGroupProposals(ctx.db, run.shortcode),
      ).rejects.toThrow("refers to a Brand that is no longer available");
      expect((await readRow(run.id, "stale-brand"))?.productCreateBrandId).toBe(
        brand.id,
      );
    },
  );

  it.each(["create", "update"])(
    "refuses a %s proposal Brand merged while its save waits for the Vendor lock",
    async (kind) => {
      const { run, codes } = await seedRun(1);
      const keeper = await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic Brand keeper",
      });
      const donor = await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic Brand donor",
      });
      const destination = await createProductFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic concurrent Brand destination" }),
        ctx.actor,
      );
      const group = createGroup("concurrent-brand", codes);
      if (kind === "create") {
        group.product = {
          kind: "create",
          create: {
            name: "Synthetic concurrent Brand draft",
            brandId: donor.shortcode,
          },
        };
      } else {
        group.product = {
          kind: "existing",
          existingId: parseShortcodeFor("product", destination.id),
        };
        group.review = {
          observedName: "Synthetic concurrent Brand item",
          unresolvedReason: null,
          stockIntent: "evidence",
          productChanges: { brandId: donor.shortcode },
        };
      }
      let saveOutcome: Promise<unknown> | undefined;
      try {
        await withMoneyLock(ctx.db, async (holder) => {
          await getDb(holder)
            .select({ id: vendor.id })
            .from(vendor)
            .where(eq(vendor.id, donor.id))
            .for("update");
          const connection = await getDb(holder).execute<{ pid: number }>(
            sql`SELECT pg_backend_pid() AS pid`,
          );
          const pid = connection.rows[0]!.pid;
          saveOutcome = proposePhotoGroups(ctx.db, buildCrudServices, {
            runId: run.shortcode,
            groups: [group],
          }).catch((error: unknown) => error);
          // Observe actual lock contention; no timer or production test hook controls the race.
          await expect
            .poll(
              async () => {
                const waiting = await getDb(ctx.db).execute<{
                  waiting: boolean;
                }>(sql`
            SELECT EXISTS(SELECT 1 FROM pg_stat_activity
              WHERE datname=current_database() AND ${pid}::int = ANY(pg_blocking_pids(pid))) AS waiting`);
                return waiting.rows[0]?.waiting;
              },
              { timeout: 5_000, interval: 20 },
            )
            .toBe(true);
          await mergeVendors(
            holder,
            { keepId: keeper.shortcode, mergeIds: [donor.shortcode] },
            ctx.actor,
          );
        });
      } finally {
        if (saveOutcome) await saveOutcome;
      }
      const outcome = await saveOutcome;
      expect(outcome).toBeInstanceOf(Error);
      expect(outcome).toMatchObject({
        message: expect.stringContaining(
          "selected photo Brand is no longer available",
        ),
      });
      expect(await readRow(run.id, "concurrent-brand")).toBeUndefined();
      expect(
        (await listPhotoGroupProposals(ctx.db, run.shortcode)).proposals,
      ).toEqual([]);
    },
  );

  // Rejections belong to the photographed item, including after group keys change.
  it("suppresses wrong candidate Feedback through combine and split and isolates inference failure", async () => {
    const { run, codes } = await seedRun(3);
    const rejected = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic canvas boot" }),
      ctx.actor,
    );
    await proposePhotoGroups(ctx.db, buildCrudServices, {
      runId: run.shortcode,
      groups: [
        createGroup("first", [codes[0]!]),
        createGroup("second", [codes[1]!]),
      ],
    });
    await rejectPhotoProductCandidate(
      ctx.db,
      {
        runId: run.shortcode,
        groupKey: "first",
        productId: rejected.id,
        operationId: "synthetic-reject",
      },
      kernelCtx(ctx),
    );
    let saved = await proposePhotoGroups(ctx.db, buildCrudServices, {
      runId: run.shortcode,
      removeGroupKeys: ["first", "second"],
      groups: [
        createGroup("combined", codes.slice(0, 2), "Synthetic canvas boot"),
      ],
    });
    expect(
      await loadRejectedPhotoProductCandidates(
        ctx.db,
        run.shortcode,
        saved.proposals[0]!,
      ),
    ).toEqual([
      { id: rejected.id, name: "Synthetic canvas boot", rejected: true },
    ]);
    saved = await proposePhotoGroups(ctx.db, buildCrudServices, {
      runId: run.shortcode,
      removeGroupKeys: ["combined"],
      groups: [
        createGroup("split-a", [codes[0]!], "Synthetic canvas boot"),
        createGroup("split-b", [codes[1]!], "Synthetic canvas boot"),
        createGroup("independent", [codes[2]!], "Synthetic canvas boot"),
      ],
    });
    expect(
      await loadRejectedPhotoProductCandidates(
        ctx.db,
        run.shortcode,
        saved.proposals.find((group) => group.groupKey === "split-a")!,
      ),
    ).toHaveLength(1);
    expect(
      await loadRejectedPhotoProductCandidates(
        ctx.db,
        run.shortcode,
        saved.proposals.find((group) => group.groupKey === "split-b")!,
      ),
    ).toHaveLength(1);
    const result = await photoRunCandidates(
      ctx.db,
      saved,
      [],
      ctx.actor,
      async () => {
        throw new Error("Synthetic inference failure");
      },
    );
    const subset = await photoRunCandidates(
      ctx.db,
      saved,
      [],
      ctx.actor,
      async () => {
        throw new Error("Synthetic subset failure");
      },
      ["independent"],
    );
    expect(subset.groups.map((group) => group.groupKey)).toEqual([
      "independent",
    ]);
    expect(subset.groups[0]).toMatchObject({
      status: "failed",
      error: "Synthetic subset failure",
    });
    expect(
      result.groups.find((group) => group.groupKey === "split-a"),
    ).toMatchObject({
      status: "ready",
      candidates: [],
      rejectedCandidates: [{ id: rejected.id, rejected: true }],
    });
    expect(
      result.groups.find((group) => group.groupKey === "independent"),
    ).toMatchObject({ status: "failed", error: "Synthetic inference failure" });
  });

  it("reports a refused Answer write without its SQL or parameters", async () => {
    const { run, codes } = await seedRun(1);
    await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic canvas boot" }),
      ctx.actor,
    );
    const saved = await proposePhotoGroups(ctx.db, buildCrudServices, {
      runId: run.shortcode,
      groups: [createGroup("first", [codes[0]!], "Synthetic canvas boot")],
    });
    let refused: unknown;
    const { groups } = await photoRunCandidates(
      ctx.db,
      saved,
      [],
      ctx.actor,
      async () => {
        try {
          return await withTransactionDatabase(
            ctx.db,
            async (tx) => {
              await withDirectAnswer(
                tx,
                {
                  feature: "synthetic-read-only",
                  producer: "model",
                  promptVersion: "synthetic",
                  policy: {},
                  input: z.object({ question: z.string() }),
                  output: z.object({ text: z.string() }),
                  produce: async () => ({ output: { text: "synthetic" } }),
                },
                { question: "Synthetic variant question" },
              );
              return [];
            },
            { accessMode: "read only" },
          );
        } catch (error) {
          refused = error;
          throw error;
        }
      },
    );

    expect(findPgError(refused)?.code).toBe("25006");
    expect(groups).toEqual([
      expect.objectContaining({
        groupKey: "first",
        status: "failed",
        error: "Cubby couldn't compare this group with existing Products.",
      }),
    ]);
  });

  // Regrouping is not concern resolution, even when no incoming review is supplied.
  it.each<string>(["split"])(
    "preserves blocking concerns and resolution history through %s saves without review",
    async (operation) => {
      const { run, codes } = await seedRun(3);
      const source = createGroup("source", codes.slice(0, 2));
      source.review!.unresolvedReason = "Check the printed width";
      await proposePhotoGroups(ctx.db, buildCrudServices, {
        runId: run.shortcode,
        groups: [source],
      });
      await resolvePhotoGroupConcern(
        ctx.db,
        {
          runId: run.shortcode,
          groupKey: "source",
          reply: "Width checked",
        },
        ctx.actor,
      );
      source.review!.unresolvedReason =
        operation === "merge"
          ? `Check the printed size ${"s".repeat(470)}`
          : "Check the printed size";
      const destination = createGroup("destination", [codes[2]!]);
      destination.review!.unresolvedReason = "Check the brandName";
      await proposePhotoGroups(ctx.db, buildCrudServices, {
        runId: run.shortcode,
        groups: [source, destination],
      });
      const drafts =
        operation === "split"
          ? [
              createGroup("split-a", [codes[0]!]),
              createGroup("split-b", [codes[1]!]),
            ]
          : operation === "merge"
            ? [createGroup("destination", codes)]
            : [createGroup("source", codes.slice(0, 2))];
      for (const draft of drafts) delete draft.review;
      const saved = await proposePhotoGroups(ctx.db, buildCrudServices, {
        runId: run.shortcode,
        groups: drafts,
        removeGroupKeys: operation === "same-key" ? [] : ["source"],
      });
      for (const draft of drafts) {
        const group = saved.proposals.find(
          (item) => item.groupKey === draft.groupKey,
        )!;
        expect(group.review?.unresolvedReason?.split("\n")).toEqual(
          expect.arrayContaining([
            source.review!.unresolvedReason,
            ...(operation === "merge" ? ["Check the brandName"] : []),
          ]),
        );
        expect(group.blockedReason).toContain("Check the printed size");
        expect(group.review?.resolvedConcerns).toEqual([
          expect.objectContaining({
            reason: "Check the printed width",
            reply: "Width checked",
            by: ctx.actor.userId,
          }),
        ]);
      }
      const applied = await approvePhotoGroupProposals(
        ctx.db,
        buildCrudServices,
        {
          runId: run.shortcode,
          groupKeys: drafts.map((draft) => draft.groupKey),
        },
        ctx.actor,
      );
      expect(applied.results).toEqual(
        drafts.map((draft) =>
          expect.objectContaining({
            groupKey: draft.groupKey,
            outcome: "failed",
            error: expect.stringContaining("Check the printed size"),
          }),
        ),
      );
    },
  );

  // Editing a destination or draft is not an answer to an agent's concern.
  it("preserves concerns across edits and records explicit resolution before atomic confirmation", async () => {
    const { run, codes } = await seedRun(1);
    const draft = createGroup("concern-history", codes);
    draft.review!.unresolvedReason = "Label size needs checking";
    await proposePhotoGroups(ctx.db, buildCrudServices, {
      runId: run.shortcode,
      groups: [draft],
    });
    await updatePhotoGroupProductDraft(ctx.db, buildCrudServices, {
      runId: run.shortcode,
      groupKey: draft.groupKey,
      name: "Synthetic size 10 shoe",
    });
    expect(
      (await readRow(run.id, draft.groupKey))?.review?.unresolvedReason,
    ).toBe("Label size needs checking");
    await resolvePhotoGroupConcern(
      ctx.db,
      {
        runId: run.shortcode,
        groupKey: draft.groupKey,
        reply: "Checked the printed label",
      },
      ctx.actor,
    );
    const resolved = await readRow(run.id, draft.groupKey);
    expect(resolved?.review?.resolvedConcerns).toEqual([
      expect.objectContaining({
        reason: "Label size needs checking",
        reply: "Checked the printed label",
        by: ctx.actor.userId,
      }),
    ]);
    const applied = await approvePhotoGroupProposals(
      ctx.db,
      buildCrudServices,
      { runId: run.shortcode },
      ctx.actor,
    );
    expect(applied.results[0]?.outcome).toBe("committed");
    const saved = await readRow(run.id, draft.groupKey);
    expect(saved?.review?.confirmation).toEqual(
      expect.objectContaining({ by: ctx.actor.userId }),
    );
    const replay = await approvePhotoGroupProposals(
      ctx.db,
      buildCrudServices,
      {
        runId: run.shortcode,
        groupKeys: [draft.groupKey],
        expectedRevisions: [
          {
            groupKey: draft.groupKey,
            updatedAt: resolved!.updatedAt.toISOString(),
          },
        ],
      },
      ctx.actor,
    );
    expect(replay.results[0]?.outcome).toBe("replayed");
    expect(
      (await readRow(run.id, draft.groupKey))?.review?.confirmation,
    ).toEqual(saved?.review?.confirmation);
  });

  // Missing review is allowed for skip-only work, but never authorizes Product writes.
  it("refuses direct writes without review and completes skip-only groups", async () => {
    const { run, codes } = await seedRun(1);
    const draft = createGroup("direct-intent", codes);
    await expect(
      commitPhotoGroup(
        ctx.db,
        buildCrudServices,
        { ...draft, review: undefined, runId: run.shortcode },
        ctx.actor,
      ),
    ).rejects.toThrow("review intent");
    const skipped = await commitPhotoGroup(
      ctx.db,
      buildCrudServices,
      {
        ...draft,
        review: undefined,
        runId: run.shortcode,
        images: [],
        skip: codes.map((id) => ({ id, reason: "Synthetic unrelated photo" })),
      },
      ctx.actor,
    );
    expect(skipped.runStatus).toBe("completed");
    expect(skipped.productId).toBeUndefined();
  });

  /** A receive group of one item and one skipped photo, with a run Location. */
  const seedReceiveWithSkip = async () => {
    const { run, codes } = await seedRun(2);
    const closet = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Closet", parentId: TEST_HOME_SHORTCODE }),
      ctx.actor,
    );
    const locationId = parseShortcodeFor("location", closet.id);
    await setPhotoRunDefaults(ctx.db, run.shortcode, {
      stockIntent: "receive",
      locationId,
    });
    const name = `Synthetic Leftover ${crypto.randomUUID()}`;
    const skip = {
      id: parseShortcodeFor("image", codes[1]!),
      reason: "Synthetic unrelated photo",
    };
    const group = {
      ...createGroup("leftover", [codes[0]!], name, "receive"),
      skip: [skip],
      inventory: { locationId, quantity: 1 },
    };
    await proposePhotoGroups(ctx.db, buildCrudServices, {
      runId: run.shortcode,
      groups: [group],
    });
    return { run, codes, name, skip, group };
  };

  const expectApprovalSkipsOnly = async ({
    run,
    codes,
    name,
    skip,
  }: Awaited<ReturnType<typeof seedReceiveWithSkip>>) => {
    const approved = await approvePhotoGroupProposals(
      ctx.db,
      buildCrudServices,
      { runId: run.shortcode, groupKeys: ["leftover"] },
      ctx.actor,
    );
    expect(approved.results).toEqual([
      { groupKey: "leftover", outcome: "committed" },
    ]);
    expect(
      await getDb(ctx.db)
        .select({ id: product.id })
        .from(product)
        .where(eq(product.name, name)),
    ).toHaveLength(0);
    expect(await getDb(ctx.db).select().from(inventoryEntry)).toHaveLength(0);
    expect(await readRow(run.id, "leftover")).toMatchObject({
      state: "committed",
      productId: null,
      inventory: null,
      inventoryLocationId: null,
      review: { stockIntent: "evidence" },
    });
    const [skipped] = await getDb(ctx.db)
      .select({ state: photoRunImage.state, reason: photoRunImage.skipReason })
      .from(photoRunImage)
      .innerJoin(image, eq(image.id, photoRunImage.imageId))
      .where(eq(image.shortcode, codes[1]!));
    expect(skipped).toEqual({ state: "skipped", reason: skip.reason });
  };

  // A leftover or older skip-only group kept its receive decision, so approval
  // created a Product and stock that no photo supports.
  it("drops stock when a save leaves a group only skipped photos", async () => {
    const seeded = await seedReceiveWithSkip();
    const { run, codes, group } = seeded;
    // The last item splits off; the client keeps the leftover's stock.
    await proposePhotoGroups(ctx.db, buildCrudServices, {
      runId: run.shortcode,
      groups: [{ ...group, images: [] }, createGroup("split", [codes[0]!])],
    });
    expect(await readRow(run.id, "leftover")).toMatchObject({
      inventory: null,
      inventoryLocationId: null,
      review: { stockIntent: "evidence" },
    });
    await expectApprovalSkipsOnly(seeded);
  });

  // The forced no-stock choice made a restored item Ready with nothing received.
  it.each([
    ["receive", false],
    ["receive", true],
    ["evidence", false],
    ["evidence", true],
  ] as const)(
    "asks about stock when a skip-only group gets an item photo in a %s run (label first: %s)",
    async (stockIntent, labelFirst) => {
      const { run, codes, group } = await seedReceiveWithSkip();
      await setPhotoRunDefaults(ctx.db, run.shortcode, {
        stockIntent,
        locationId: group.inventory.locationId,
      });
      const leftover = {
        ...group,
        images: [],
        inventory: undefined,
        review: { ...group.review!, stockIntent: "evidence" as const },
      };
      await proposePhotoGroups(ctx.db, buildCrudServices, {
        runId: run.shortcode,
        groups: [leftover, createGroup("split", [codes[0]!])],
      });
      let labelReason = "";
      if (labelFirst) {
        const labelled = await proposePhotoGroups(ctx.db, buildCrudServices, {
          runId: run.shortcode,
          groups: [
            {
              ...leftover,
              images: [{ ...group.images[0]!, purpose: "label" }],
            },
          ],
          removeGroupKeys: ["split"],
        });
        labelReason =
          labelled.proposals.find((item) => item.groupKey === "leftover")!
            .blockedReason ?? "";
      }
      expect(labelReason).not.toContain("confirm no stock change");
      const saved = await proposePhotoGroups(ctx.db, buildCrudServices, {
        runId: run.shortcode,
        groups: [{ ...leftover, images: group.images }],
        removeGroupKeys: labelFirst ? [] : ["split"],
      });
      const restored = saved.proposals.find(
        (item) => item.groupKey === "leftover",
      )!;
      expect(restored.blockedReason?.includes("confirm no stock change")).toBe(
        stockIntent === "receive" ? true : undefined,
      );
      // Resolving is a no-op where nothing was asked.
      const resolved = await resolvePhotoGroupConcern(
        ctx.db,
        { runId: run.shortcode, groupKey: "leftover" },
        ctx.actor,
      );
      expect(resolved.proposals[0]).toMatchObject({
        blockedReason: null,
        inventory: null,
        review: { stockIntent: "evidence" },
      });
    },
  );

  it("writes no stock for a skip-only group already stored with it", async () => {
    const seeded = await seedReceiveWithSkip();
    const { run, group } = seeded;
    await getDb(ctx.db)
      .update(photoGroupProposal)
      .set({ images: [] })
      .where(
        and(
          eq(photoGroupProposal.runId, run.id),
          eq(photoGroupProposal.groupKey, "leftover"),
        ),
      );
    await expect(
      commitPhotoGroup(
        ctx.db,
        buildCrudServices,
        { ...group, images: [], runId: run.shortcode },
        ctx.actor,
      ),
    ).rejects.toThrow("no attached photo");
    const review = await listPhotoGroupProposals(ctx.db, run.shortcode);
    expect(review.proposals[0]).toMatchObject({
      inventory: null,
      review: { stockIntent: "evidence" },
    });
    await expectApprovalSkipsOnly(seeded);
  });

  it("approves surviving skips after the attached target and chosen Product disappear", async () => {
    const seeded = await seedReceiveWithSkip();
    const { run, codes } = seeded;
    const [attachment] = await getDb(ctx.db)
      .select({ id: image.id })
      .from(image)
      .where(eq(image.shortcode, codes[0]!));
    await getDb(ctx.db)
      .delete(photoRunImage)
      .where(
        and(
          eq(photoRunImage.runId, run.id),
          eq(photoRunImage.imageId, attachment!.id),
        ),
      );
    await getDb(ctx.db)
      .update(photoGroupProposal)
      .set({ productKind: "existing", productId: null, productCreate: null })
      .where(eq(photoGroupProposal.runId, run.id));
    const review = await listPhotoGroupProposals(ctx.db, run.shortcode);
    expect(review.proposals[0]).toMatchObject({
      inventory: null,
      review: { stockIntent: "evidence" },
      images: [],
      missingImageCount: 1,
    });
    await expectApprovalSkipsOnly(seeded);
  });

  // Legacy prose-only ambiguity and failed field edits must not commit stock
  // or attach evidence to a guessed variant. Retrying a reviewed edit is once-only.
  it("requires explicit identity resolution and atomically applies selected Product changes", async () => {
    const { run, codes } = await seedRun(1);
    const original = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic blue shirt" }),
      ctx.actor,
    );
    const draft = {
      ...createGroup("reviewed-shirt", codes),
      product: {
        kind: "existing" as const,
        existingId: parseShortcodeFor("product", original.id),
      },
      review: {
        observedName: "Blue shirt",
        unresolvedReason: "Choose the size",
        stockIntent: "evidence" as const,
        productChanges: {
          notes: "Label: medium",
          tags: ["synthetic", "reviewed"],
        },
      },
    };
    await proposePhotoGroups(ctx.db, buildCrudServices, {
      runId: run.shortcode,
      groups: [draft],
    });
    await expect(
      commitPhotoGroup(
        ctx.db,
        buildCrudServices,
        { ...draft, runId: run.shortcode },
        ctx.actor,
      ),
    ).rejects.toThrow("Choose the size");
    const blocked = await approvePhotoGroupProposals(
      ctx.db,
      buildCrudServices,
      { runId: run.shortcode },
      ctx.actor,
    );
    expect(blocked.results).toEqual([
      expect.objectContaining({
        outcome: "failed",
        error: expect.stringContaining("Choose the size"),
      }),
    ]);
    expect((await readRow(run.id, draft.groupKey))?.state).toBe("proposed");
    await resolvePhotoGroupConcern(
      ctx.db,
      { runId: run.shortcode, groupKey: draft.groupKey },
      ctx.actor,
    );
    const applied = await approvePhotoGroupProposals(
      ctx.db,
      buildCrudServices,
      { runId: run.shortcode },
      ctx.actor,
    );
    expect(applied.results[0]?.outcome).toBe("committed");
    const [saved] = await getDb(ctx.db)
      .select({ name: product.name, notes: product.notes, tags: product.tags })
      .from(product)
      .where(eq(product.id, original.entityId));
    expect(saved).toEqual({
      name: "Synthetic blue shirt",
      notes: "Label: medium",
      tags: ["synthetic", "reviewed"],
    });
    const states = await getDb(ctx.db)
      .select({ kind: decision.kind, field: decision.field })
      .from(decision)
      .where(eq(decision.subject, `product:${original.entityId}`));
    expect(states).toContainEqual({ kind: "set", field: "notes" });
    const replay = await approvePhotoGroupProposals(
      ctx.db,
      buildCrudServices,
      { runId: run.shortcode, groupKeys: [draft.groupKey] },
      ctx.actor,
    );
    expect(replay.results[0]?.outcome).toBe("replayed");
  });

  it.each([false, true])(
    "retains shared rejection and explicit reselection for ambiguous=%s",
    async (ambiguous) => {
      const { run, codes } = await seedRun(1);
      const original = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic correction item" }),
        ctx.actor,
      );
      const createdBrand = await createRepoEntity(ctx, "vendor", {
        name: "Synthetic Reviewed Label",
      });
      const brand = createdBrand.output;
      if (ambiguous)
        await createVendor(
          ctx.db,
          {
            ...buildEntity("vendor", { name: "Synthetic-Reviewed-Label" }),
            distinctFrom: [parseShortcodeFor("vendor", brand.id)],
          },
          ctx.actor,
        );
      await getDb(ctx.db)
        .insert(aiAnalysis)
        .values({
          entityKind: "image",
          entityId: (
            await getDb(ctx.db)
              .select({ id: image.id })
              .from(image)
              .where(eq(image.shortcode, codes[0]!))
          )[0]!.id,
          feature: "photo-local-analysis",
          model: "synthetic-local",
          promptVersion: "1",
          inputFingerprint: "synthetic-photo-brand",
          result: {
            recognizedText: [
              {
                text: `${brand.name}\nBrand: Synthetic Unknown Label`,
                confidence: 0.95,
              },
            ],
          },
        });
      const draft = {
        ...createGroup("shared-correction", codes),
        images: codes.map((id) => ({
          id: parseShortcodeFor("image", id),
          purpose: "label" as const,
        })),
        product: {
          kind: "existing" as const,
          existingId: parseShortcodeFor("product", original.id),
        },
        review: {
          observedName: "Synthetic correction item",
          unresolvedReason: null,
          stockIntent: "evidence" as const,
        },
      };
      let saved = await proposePhotoGroups(
        ctx.db,
        buildCrudServices,
        { runId: run.shortcode, groups: [draft] },
        "external_agent",
      );
      if (ambiguous)
        saved = await proposePhotoGroups(
          ctx.db,
          buildCrudServices,
          {
            runId: run.shortcode,
            groups: [
              {
                ...draft,
                review: {
                  ...draft.review,
                  productChanges: {
                    brandId: parseShortcodeFor("vendor", brand.id),
                  },
                },
              },
            ],
          },
          "member",
        );
      const suggestion = saved.proposals[0]?.review?.fieldSuggestions?.[0];
      expect(suggestion?.field).toBe("brandId");
      await proposePhotoGroups(
        ctx.db,
        buildCrudServices,
        {
          runId: run.shortcode,
          groups: [
            {
              ...draft,
              review: {
                ...draft.review,
                productChanges: {
                  brandId: parseShortcodeFor("vendor", brand.id),
                },
                rejectedBrandNames: ["Synthetic Unknown Label"],
              },
            },
          ],
        },
        "member",
        undefined,
        ctx.actor,
      );
      await proposePhotoGroups(
        ctx.db,
        buildCrudServices,
        {
          runId: run.shortcode,
          groups: [
            {
              ...draft,
              review: {
                ...draft.review,
                productChanges: ambiguous
                  ? { brandId: parseShortcodeFor("vendor", brand.id) }
                  : {},
                rejectedBrandNames: [brand.name],
              },
            },
          ],
        },
        "member",
        undefined,
        ctx.actor,
      );
      const [rejected] = await getDb(ctx.db)
        .select({ kind: decision.kind })
        .from(decision)
        .where(
          and(
            eq(decision.subject, `product:${original.entityId}`),
            eq(decision.channel, "veto"),
            eq(decision.field, "brandId"),
          ),
        )
        .limit(1);
      expect(rejected?.kind).toBe("veto");
      await expect(
        proposePhotoGroups(
          ctx.db,
          buildCrudServices,
          { runId: run.shortcode, groups: [draft] },
          "external_agent",
          run.dispatchEventId!,
        ),
      ).rejects.toThrow("conflicts with a member-reviewed group");
      const refreshed = await listPhotoGroupProposals(ctx.db, run.shortcode);
      expect(refreshed.proposals[0]?.review?.productChanges).toBeUndefined();
      expect(refreshed.proposals[0]?.review?.rejectedBrandNames).toEqual(
        expect.arrayContaining([brand.name, "Synthetic Unknown Label"]),
      );
      const [unchanged] = await getDb(ctx.db)
        .select({ brandId: product.brandId })
        .from(product)
        .where(eq(product.id, original.entityId));
      expect(unchanged?.brandId).toBeNull();
      const reselected = await proposePhotoGroups(
        ctx.db,
        buildCrudServices,
        {
          runId: run.shortcode,
          groups: [
            {
              ...draft,
              review: {
                ...draft.review,
                productChanges: {
                  brandId: parseShortcodeFor("vendor", brand.id),
                },
                rejectedBrandNames: [brand.name, "Synthetic Unknown Label"],
              },
            },
          ],
        },
        "member",
        undefined,
        ctx.actor,
      );
      const newSuggestion =
        reselected.proposals[0]?.review?.fieldSuggestions?.find(
          (candidate) => candidate.field === "brandId",
        );
      expect(newSuggestion?.id).not.toBe(suggestion?.id);
      const approved = await approvePhotoGroupProposals(
        ctx.db,
        buildCrudServices,
        { runId: run.shortcode },
        ctx.actor,
      );
      expect(approved.results[0]?.outcome).toBe("committed");
      expect(approved.proposals[0]?.review?.fieldSuggestions).toContainEqual(
        newSuggestion,
      );
      const retainedVeto = await getDb(ctx.db)
        .select({ kind: decision.kind })
        .from(decision)
        .where(
          and(
            eq(decision.subject, `product:${original.entityId}`),
            eq(decision.channel, "veto"),
            eq(decision.field, "brandId"),
          ),
        );
      expect(retainedVeto).toContainEqual({ kind: "veto" });
    },
  );

  it.each([
    { text: "BUCK MASON\nMADE IN USA", role: "label" as const, prefill: true },
    { text: "Purchased at Buck Mason", role: "label" as const, prefill: false },
    { text: "BM", role: "label" as const, prefill: false },
    { text: "Brand: Buck Mason", role: "item" as const, prefill: true },
  ])(
    "only prefills marketed Brand label evidence ($text)",
    async ({ text, role, prefill }) => {
      const { run, codes } = await seedRun(1);
      const brand = await createRepoEntity(ctx, "vendor", {
        name: "Buck Mason",
        aliases: ["BM"],
      });
      const [photo] = await getDb(ctx.db)
        .select({ id: image.id })
        .from(image)
        .where(eq(image.shortcode, codes[0]!));
      await getDb(ctx.db)
        .insert(aiAnalysis)
        .values({
          entityKind: "image",
          entityId: photo!.id,
          feature: "photo-local-analysis",
          model: "synthetic-local",
          promptVersion: "1",
          inputFingerprint: "synthetic-marketed-label",
          result: { recognizedText: [{ text, confidence: 0.95 }] },
        });
      const saved = await proposePhotoGroups(
        ctx.db,
        buildCrudServices,
        {
          runId: run.shortcode,
          groups: [
            {
              ...createGroup("marketed-label", codes),
              images: [
                { id: parseShortcodeFor("image", codes[0]!), purpose: role },
              ],
            },
          ],
        },
        "external_agent",
      );
      const group = saved.proposals[0]!;
      expect(
        group.brandEvidence?.flatMap((evidence) =>
          evidence.matches.map((match) => match.id),
        ),
      ).toContain(brand.output.id);
      expect(group.product.kind).toBe("create");
      if (group.product.kind !== "create")
        throw new Error("fixture expected a new Product draft");
      expect(group.product.create.brandId).toBe(
        prefill ? brand.output.id : null,
      );
    },
  );

  it.each(["unbranded", "alias", "new"])(
    "resolves approved Brand names through the shared owner and retains field receipts (%s)",
    async (kind) => {
      const { run, codes } = await seedRun(1);
      const original = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic resolver item" }),
        ctx.actor,
      );
      const known = await createRepoEntity(ctx, "vendor", {
        name: "Synthetic Canonical Label",
        aliases: ["Synthetic Alias Label"],
      });
      const name =
        kind === "unbranded"
          ? "unbranded"
          : kind === "alias"
            ? "Synthetic Alias Label"
            : "Synthetic Created Label";
      const draft: PhotoGroupProposalGroup = {
        ...createGroup("brand-resolution", codes),
        product: {
          kind: "existing",
          existingId: parseShortcodeFor("product", original.id),
        },
        review: {
          observedName: "Synthetic resolver item",
          unresolvedReason: null,
          stockIntent: "evidence",
          productChanges: { brandId: null, brandCreate: { name } },
        },
      };
      await expect(
        proposePhotoGroups(
          ctx.db,
          buildCrudServices,
          {
            runId: run.shortcode,
            groups: [
              {
                ...draft,
                review: {
                  ...draft.review!,
                  productChanges: {
                    brandId: parseShortcodeFor("vendor", known.output.id),
                    brandCreate: { name },
                  },
                },
              },
            ],
          },
          "member",
        ),
      ).rejects.toThrow("Choose an existing Brand or create one, not both");
      await proposePhotoGroups(
        ctx.db,
        buildCrudServices,
        { runId: run.shortcode, groups: [draft] },
        "member",
      );
      const approved = await approvePhotoGroupProposals(
        ctx.db,
        buildCrudServices,
        { runId: run.shortcode },
        ctx.actor,
      );
      expect(approved.results[0]?.outcome).toBe("committed");
      const refs = approved.proposals[0]?.review?.fieldSuggestions;
      expect(refs?.map((ref) => ref.field)).toEqual(["brandId"]);
      const [saved] = await getDb(ctx.db)
        .select({
          brandId: product.brandId,
          name: vendor.name,
          systemKey: vendor.systemKey,
        })
        .from(product)
        .innerJoin(vendor, eq(vendor.id, product.brandId))
        .where(eq(product.id, original.entityId));
      expect(saved?.name).toBe(
        kind === "unbranded"
          ? "Generic / Unbranded"
          : kind === "alias"
            ? known.output.name
            : name,
      );
      expect(saved?.systemKey).toBe(
        kind === "unbranded" ? "generic-unbranded" : null,
      );
      expect(
        await getDb(ctx.db)
          .select({ id: vendor.id })
          .from(vendor)
          .where(eq(vendor.name, name)),
      ).toHaveLength(kind === "new" ? 1 : 0);
      const [receipt] = await getDb(ctx.db)
        .select({ kind: decision.kind })
        .from(decision)
        .where(
          and(
            eq(decision.subject, `product:${original.entityId}`),
            eq(decision.field, "brandId"),
          ),
        )
        .orderBy(desc(decision.at), desc(decision.id))
        .limit(1);
      expect(receipt?.kind).toBe("set");
      const [photoReceipt] = await getDb(ctx.db)
        .select({ receipt: photoRunImage.commitReceipt })
        .from(photoRunImage)
        .where(eq(photoRunImage.runId, run.id));
      expect(photoReceipt?.receipt).toMatchObject({ fieldSuggestions: refs });
      const replay = await approvePhotoGroupProposals(
        ctx.db,
        buildCrudServices,
        { runId: run.shortcode, groupKeys: [draft.groupKey] },
        ctx.actor,
      );
      expect(replay.results[0]?.outcome).toBe("replayed");
      expect(replay.proposals[0]?.review?.fieldSuggestions).toEqual(refs);
    },
  );

  it.each([{ createBrand: true, changePhoto: true }])(
    "refuses stale review inputs after a sibling draft save (create Brand: $createBrand, change photo: $changePhoto)",
    async ({ createBrand, changePhoto }) => {
      const { run, codes } = await seedRun(1);
      const original = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic stale review item" }),
        ctx.actor,
      );
      const proposed = await createRepoEntity(ctx, "vendor", {
        name: "Synthetic proposed label",
      });
      const correction = await createRepoEntity(ctx, "vendor", {
        name: "Synthetic member label",
      });
      const closet = await createLocationFixture(
        ctx.db,
        makeLocationInput({
          name: "Synthetic stale review closet",
          parentId: TEST_HOME_SHORTCODE,
        }),
        ctx.actor,
      );
      const draft: PhotoGroupProposalGroup = {
        ...createGroup("stale-brand", codes),
        product: {
          kind: "existing",
          existingId: parseShortcodeFor("product", original.id),
        },
        review: {
          observedName: "Synthetic stale review item",
          unresolvedReason: null,
          stockIntent: "receive",
          productChanges: createBrand
            ? {
                brandId: null,
                brandCreate: { name: "Synthetic not yet created label" },
              }
            : { brandId: parseShortcodeFor("vendor", proposed.output.id) },
        },
        inventory: {
          locationId: parseShortcodeFor("location", closet.id),
          quantity: 1,
        },
      };
      const first = await proposePhotoGroups(
        ctx.db,
        buildCrudServices,
        { runId: run.shortcode, groups: [draft] },
        "member",
      );
      const originalReview = first.proposals[0]?.review;
      if (changePhoto) {
        const [photo] = await getDb(ctx.db)
          .select({ id: image.id })
          .from(image)
          .where(eq(image.shortcode, codes[0]!));
        await getDb(ctx.db)
          .insert(aiAnalysis)
          .values({
            entityKind: "image",
            entityId: photo!.id,
            feature: "photo-local-analysis",
            model: "synthetic-local",
            promptVersion: "1",
            inputFingerprint: "synthetic-revised-label",
            result: {
              recognizedText: [
                { text: "Synthetic revised label evidence", confidence: 0.95 },
              ],
            },
          });
      } else {
        await executeEntityAs(kernelCtx(ctx), "update", {
          entity: "product",
          id: original.id,
          data: { brandId: correction.output.id },
        });
      }
      const saved = await proposePhotoGroups(
        ctx.db,
        buildCrudServices,
        {
          runId: run.shortcode,
          groups: [
            {
              ...draft,
              review: {
                ...draft.review!,
                productChanges: {
                  ...draft.review?.productChanges,
                  notes: "Sibling photo draft notes",
                },
              },
            },
          ],
        },
        "member",
      );
      expect(
        saved.proposals[0]?.review?.fieldSuggestions?.filter(
          (suggestion) => suggestion.field === "brandId",
        ),
      ).toEqual(
        originalReview?.fieldSuggestions?.filter(
          (suggestion) => suggestion.field === "brandId",
        ),
      );
      expect(saved.proposals[0]?.review?.brandCreateInputFingerprint).toBe(
        originalReview?.brandCreateInputFingerprint,
      );
      const applied = await approvePhotoGroupProposals(
        ctx.db,
        buildCrudServices,
        { runId: run.shortcode },
        ctx.actor,
      );
      expect(applied.results[0]).toMatchObject({
        outcome: "failed",
        error: expect.stringContaining("inputs changed"),
      });
      const [current] = await getDb(ctx.db)
        .select({ brandId: product.brandId, notes: product.notes })
        .from(product)
        .where(eq(product.id, original.entityId));
      expect(current).toEqual({
        brandId: changePhoto ? null : correction.entityId,
        notes: null,
      });
      expect(
        await getDb(ctx.db)
          .select({ id: inventoryEntry.id })
          .from(inventoryEntry)
          .where(eq(inventoryEntry.productId, original.entityId)),
      ).toHaveLength(0);
      const [photo] = await getDb(ctx.db)
        .select({ state: photoRunImage.state })
        .from(photoRunImage)
        .where(eq(photoRunImage.runId, run.id));
      expect(photo?.state).toBe("pending");
      expect(
        await getDb(ctx.db)
          .select({ id: vendor.id })
          .from(vendor)
          .where(eq(vendor.name, "Synthetic not yet created label")),
      ).toHaveLength(0);
    },
  );

  // A failed receive must roll back selected fields and attachments with stock.
  it("rolls back selected Product changes when receiving Inventory fails", async () => {
    const { run, codes } = await seedRun(1);
    const closet = await createLocationFixture(
      ctx.db,
      makeLocationInput({
        name: "Synthetic review closet",
        parentId: TEST_HOME_SHORTCODE,
      }),
      ctx.actor,
    );
    const original = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic rollback shirt",
        notes: "Original notes",
      }),
      ctx.actor,
    );
    const draft: PhotoGroupProposalGroup = {
      ...createGroup("rollback", codes),
      product: {
        kind: "existing",
        existingId: parseShortcodeFor("product", original.id),
      },
      review: {
        observedName: "Synthetic shirt",
        unresolvedReason: null,
        stockIntent: "receive",
        productChanges: { notes: "Reviewed notes" },
      },
      inventory: {
        locationId: parseShortcodeFor("location", closet.id),
        ownershipMode: "explicit",
        quantity: 1,
      },
    };
    await proposePhotoGroups(ctx.db, buildCrudServices, {
      runId: run.shortcode,
      groups: [draft],
    });
    const failed = await approvePhotoGroupProposals(
      ctx.db,
      buildCrudServices,
      { runId: run.shortcode },
      ctx.actor,
    );
    expect(failed.results[0]).toMatchObject({
      outcome: "failed",
      error: expect.stringContaining("ownerPartyId"),
    });
    const [unchanged] = await getDb(ctx.db)
      .select({ notes: product.notes })
      .from(product)
      .where(eq(product.id, original.entityId));
    expect(unchanged?.notes).toBe("Original notes");
    const [target] = await getDb(ctx.db)
      .select({
        state: photoRunImage.state,
        receipt: photoRunImage.commitReceipt,
      })
      .from(photoRunImage)
      .where(eq(photoRunImage.runId, run.id));
    expect(target).toMatchObject({ state: "pending", receipt: null });
    await proposePhotoGroups(ctx.db, buildCrudServices, {
      runId: run.shortcode,
      groups: [
        { ...draft, inventory: { ...draft.inventory!, ownerPartyId: null } },
      ],
    });
    expect(
      (
        await approvePhotoGroupProposals(
          ctx.db,
          buildCrudServices,
          { runId: run.shortcode },
          ctx.actor,
        )
      ).results[0]?.outcome,
    ).toBe("committed");
  });

  // A settlement write failure must roll back Product, photos, stock and confirmation together.
  it("rolls back settlement failure and applies exactly once on retry", async () => {
    const { run, codes } = await seedRun(1);
    const closet = await createLocationFixture(
      ctx.db,
      makeLocationInput({
        name: "Synthetic settlement closet",
        parentId: TEST_HOME_SHORTCODE,
      }),
      ctx.actor,
    );
    const draft: PhotoGroupProposalGroup = {
      ...createGroup("settlement", codes),
      review: {
        observedName: "Synthetic receipt item",
        unresolvedReason: null,
        stockIntent: "receive",
      },
      inventory: {
        locationId: parseShortcodeFor("location", closet.id),
        quantity: 2,
      },
    };
    await proposePhotoGroups(ctx.db, buildCrudServices, {
      runId: run.shortcode,
      groups: [draft],
    });
    const database = getDb(ctx.db);
    await database.execute(
      sql.raw(`CREATE FUNCTION test_failed_proposal_settlement() RETURNS trigger AS $$
      BEGIN
        IF NEW.state = 'committed' AND OLD."lastError" IS NULL THEN
          RAISE EXCEPTION 'Synthetic settlement failure';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`),
    );
    await database.execute(
      sql.raw(`CREATE TRIGGER test_failed_proposal_settlement BEFORE UPDATE ON "PhotoGroupProposal"
      FOR EACH ROW EXECUTE FUNCTION test_failed_proposal_settlement()`),
    );
    try {
      const failed = await approvePhotoGroupProposals(
        ctx.db,
        buildCrudServices,
        { runId: run.shortcode },
        ctx.actor,
      );
      expect(failed.results[0]).toMatchObject({
        outcome: "failed",
        error:
          "Cubby couldn't save this group. Check its status before retrying.",
      });
      expect((await readRow(run.id, "settlement"))?.state).toBe("proposed");
      expect(
        (await readRow(run.id, "settlement"))?.review?.confirmation,
      ).toBeNull();
      expect(
        await database
          .select({ state: photoRunImage.state })
          .from(photoRunImage)
          .where(eq(photoRunImage.runId, run.id)),
      ).toEqual([{ state: "pending" }]);
      expect(
        await database
          .select()
          .from(product)
          .where(
            eq(
              product.name,
              draft.product.kind === "create" ? draft.product.create.name : "",
            ),
          ),
      ).toHaveLength(0);
      const retry = await approvePhotoGroupProposals(
        ctx.db,
        buildCrudServices,
        { runId: run.shortcode },
        ctx.actor,
      );
      expect(retry.results[0]?.outcome).toBe("committed");
      const replay = await approvePhotoGroupProposals(
        ctx.db,
        buildCrudServices,
        { runId: run.shortcode, groupKeys: ["settlement"] },
        ctx.actor,
      );
      expect(replay.results[0]?.outcome).toBe("replayed");
      const stock = await database
        .select({ id: inventoryEntry.id })
        .from(inventoryEntry)
        .where(
          eq(
            inventoryEntry.productId,
            (await readRow(run.id, "settlement"))!.productId!,
          ),
        );
      expect(stock).toHaveLength(1);
    } finally {
      await database.execute(
        sql.raw(
          `DROP TRIGGER test_failed_proposal_settlement ON "PhotoGroupProposal"`,
        ),
      );
      await database.execute(
        sql.raw(`DROP FUNCTION test_failed_proposal_settlement()`),
      );
    }
  });

  it.each([
    {
      review: {
        observedName: "Synthetic item",
        unresolvedReason: null,
        stockIntent: "evidence" as const,
        productChanges: { notes: "Ignored edit" },
      },
      product: {
        kind: "create" as const,
        create: { name: "Synthetic incompatible edit" },
      },
      error: /existing Product/i,
    },
  ])(
    "refuses inconsistent review intent before proposal or direct commit",
    async ({ review, product, error }) => {
      const { run, codes } = await seedRun(1);
      const group = { ...createGroup("intent", codes), product, review };
      await expect(
        proposePhotoGroups(ctx.db, buildCrudServices, {
          runId: run.shortcode,
          groups: [group],
        }),
      ).rejects.toThrow(error);
      await expect(
        commitPhotoGroup(
          ctx.db,
          buildCrudServices,
          { ...group, runId: run.shortcode },
          ctx.actor,
        ),
      ).rejects.toThrow(error);
    },
  );

  // Regression: `assertPhotoRunReviewer` is every review handler's gate
  // (`photoImportHandlers` in `photo-import.server.ts` calls it before doing
  // anything else). It must reject an actor with no live `member`
  // LedgerParty the exact same way as a run that doesn't exist — a 404, not a
  // 403 — so a non-member can never learn a run exists by the shape of the
  // error they get back.
  it("treats an actor with no member LedgerParty as if the run doesn't exist", async () => {
    const { run } = await seedRun(1);
    const outsider = buildActorContext(testUserId("outsider-user-id"), "web");

    await expect(
      assertPhotoRunReviewer(ctx.db, outsider, run.shortcode),
    ).rejects.toThrow(`Import run ${run.shortcode} was not found`);
  });

  it("settles only the still-current selected keys and reports stale and missing keys", async () => {
    const { run, codes } = await seedRun(3);
    const saved = await proposePhotoGroups(ctx.db, buildCrudServices, {
      runId: run.shortcode,
      groups: [
        createGroup("shirt", [codes[0]!]),
        createGroup("hat", [codes[1]!]),
        createGroup("unselected", [codes[2]!]),
      ],
    });
    const [shirt, hat] = ["shirt", "hat"].map((key) =>
      saved.proposals.find((row) => row.groupKey === key)!,
    );
    const oldRevision = "2000-01-01T00:00:00.000Z";
    await expect(
      proposePhotoGroups(
        ctx.db,
        buildCrudServices,
        {
          runId: run.shortcode,
          groups: [
            createGroup("shirt", [codes[0]!], "Synthetic renamed shirt"),
          ],
          removeGroupKeys: ["hat"],
        },
        "member",
        undefined,
        ctx.actor,
        [{ groupKey: "hat", updatedAt: oldRevision }],
      ),
    ).rejects.toMatchObject({
      name: "PhotoGroupSaveConflictError",
      conflicts: [
        {
          groupKey: "shirt",
          outcome: "stale",
          expectedRevision: null,
          currentRevision: shirt!.updatedAt,
        },
        {
          groupKey: "hat",
          outcome: "stale",
          expectedRevision: oldRevision,
          currentRevision: hat!.updatedAt,
        },
      ],
    });
    expect(await listPhotoGroupProposals(ctx.db, run.shortcode)).toEqual({
      runId: saved.runId,
      runStatus: saved.runStatus,
      proposals: saved.proposals,
      unassignedImageIds: saved.unassignedImageIds,
    });
    const request = {
      runId: run.shortcode,
      groupKeys: ["shirt", "removed", "hat"],
      expectedRevisions: [
        { groupKey: "shirt", updatedAt: oldRevision },
        { groupKey: "removed", updatedAt: oldRevision },
        { groupKey: "hat", updatedAt: hat!.updatedAt },
      ],
    };
    const approved = await approvePhotoGroupProposals(
      ctx.db,
      buildCrudServices,
      request,
      ctx.actor,
    );
    expect(
      approved.results.map(({ groupKey, outcome }) => [groupKey, outcome]),
    ).toEqual([
      ["shirt", "stale"],
      ["removed", "missing"],
      ["hat", "committed"],
    ]);
    expect(
      approved.proposals
        .filter(({ state }) => state === "proposed")
        .map(({ groupKey }) => groupKey),
    ).toEqual(["shirt", "unselected"]);
    for (const options of [{ pageSize: 1 }, { cursor: 1, pageSize: 2 }]) {
      const page = await listPhotoGroupProposals(
        ctx.db,
        run.shortcode,
        options,
      );
      const start = options.cursor ?? 0;
      expect(page.proposals).toEqual(
        approved.proposals.slice(start, start + options.pageSize),
      );
      expect(page.nextCursor).toBe(start === 0 ? 1 : null);
      expect(page.unassignedImageIds).toEqual(approved.unassignedImageIds);
    }
    const selected = await listPhotoGroupProposals(ctx.db, run.shortcode, {
      groupKeys: ["unselected", "removed", "hat"],
    });
    expect(selected.proposals.map(({ groupKey }) => groupKey)).toEqual([
      "unselected",
      "hat",
    ]);
    expect(selected.nextCursor).toBeUndefined();
  });

  it("resumes a large selection after an interrupted response without duplicate Product or stock writes", async () => {
    const count = 24;
    const { run, codes } = await seedRun(count + 1);
    const closet = await createLocationFixture(
      ctx.db,
      makeLocationInput({
        name: "Synthetic resumable closet",
        parentId: TEST_HOME_SHORTCODE,
      }),
      ctx.actor,
    );
    const groups = codes.map((code, index) => ({
      ...createGroup(
        `resume-${index}`,
        [code],
        `Synthetic Resumable ${index}`,
        "receive",
      ),
      inventory: {
        locationId: parseShortcodeFor("location", closet.id),
        quantity: 1,
      },
    }));
    const saved = await proposePhotoGroups(ctx.db, buildCrudServices, {
      runId: run.shortcode,
      groups,
    });
    const revisions = new Map(
      saved.proposals.map(({ groupKey, updatedAt }) => [
        groupKey,
        { groupKey, updatedAt },
      ]),
    );
    let remaining = groups.slice(0, count).map(({ groupKey }) => groupKey);
    const timings: {
      ms: number;
      submitted: number;
      committed: number;
      replayed: number;
    }[] = [];
    const request = async (keys: string[]) => {
      const start = performance.now();
      const response = await approvePhotoGroupProposals(
        ctx.db,
        buildCrudServices,
        {
          runId: run.shortcode,
          groupKeys: keys,
          expectedRevisions: keys.map((key) => revisions.get(key)!),
        },
        ctx.actor,
      );
      const committed = response.results.filter(
        ({ outcome }) => outcome === "committed",
      ).length;
      const replayed = response.results.filter(
        ({ outcome }) => outcome === "replayed",
      ).length;
      timings.push({
        ms: Math.round(performance.now() - start),
        submitted: keys.length,
        committed,
        replayed,
      });
      expect(response.results.map(({ groupKey }) => groupKey)).toEqual(keys);
      expect(committed).toBeLessThanOrEqual(8);
      return response;
    };
    const interrupted = await request(remaining);
    expect(
      interrupted.results.some(({ outcome }) => outcome === "deferred"),
    ).toBe(true);
    expect(
      interrupted.results.some(({ outcome }) => outcome === "committed"),
    ).toBe(true);
    const retried = await request(remaining);
    expect(
      retried.results
        .filter(({ outcome }) => outcome === "replayed")
        .map(({ groupKey }) => groupKey),
    ).toEqual(
      interrupted.results
        .filter(({ outcome }) => outcome === "committed")
        .map(({ groupKey }) => groupKey),
    );
    let result = retried;
    for (let attempt = 0; attempt < count; attempt++) {
      remaining = result.results
        .filter(({ outcome }) => outcome === "deferred")
        .map(({ groupKey }) => groupKey);
      if (!remaining.length) break;
      result = await request(remaining);
      expect(
        result.results.some(({ outcome }) => outcome === "committed"),
      ).toBe(true);
    }
    expect(
      result.proposals.filter(({ state }) => state === "committed"),
    ).toHaveLength(count);
    expect(
      result.proposals.find(({ groupKey }) => groupKey === `resume-${count}`)
        ?.state,
    ).toBe("proposed");
    const products = await getDb(ctx.db)
      .select({ id: product.id })
      .from(product)
      .where(
        and(ilike(product.name, "Synthetic Resumable %"), notDeleted(product)),
      );
    expect(products).toHaveLength(count);
    const stock = await getDb(ctx.db)
      .select({ productId: inventoryEntry.productId })
      .from(inventoryEntry)
      .where(
        eq(
          inventoryEntry.locationId,
          parseEntityId("location", closet.entityId),
        ),
      );
    expect(stock).toHaveLength(count);
    expect(new Set(stock.map(({ productId }) => productId)).size).toBe(count);
    console.info("Synthetic approval request timings", timings);
  });

  it("keeps photo roles and evidence when a reviewer selects an existing product", async () => {
    const { run, codes } = await seedRun(2);
    const existing = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Canvas Shirt" }),
      ctx.actor,
    );
    await proposePhotoGroups(ctx.db, buildCrudServices, {
      runId: run.shortcode,
      groups: [
        {
          ...createGroup("shirt", [codes[0]!]),
          review: {
            observedName: "Synthetic observed shirt",
            unresolvedReason: "Choose the exact size",
            stockIntent: "evidence",
          },
          skip: [
            {
              id: parseShortcodeFor("image", codes[1]!),
              reason: "Duplicate angle",
            },
          ],
          evidence: "One shirt with a duplicate photo",
        },
      ],
    });

    const chosen = await chooseExistingProductForPhotoGroup(
      ctx.db,
      buildCrudServices,
      {
        runId: run.shortcode,
        groupKey: "shirt",
        productId: existing.id,
      },
    );
    const group = chosen.proposals.find((item) => item.groupKey === "shirt");
    expect(group?.product.kind).toBe("existing");
    expect(group?.images).toEqual([{ id: codes[0], purpose: "item" }]);
    expect(group?.skip).toEqual([{ id: codes[1], reason: "Duplicate angle" }]);
    expect(group?.evidence).toBe("One shirt with a duplicate photo");
    expect(group?.review).toMatchObject({
      observedName: "Synthetic observed shirt",
      unresolvedReason: "Choose the exact size",
      stockIntent: "evidence",
    });

    await resolvePhotoGroupConcern(
      ctx.db,
      { runId: run.shortcode, groupKey: "shirt", reply: "Checked the size" },
      ctx.actor,
    );
    const approved = await approvePhotoGroupProposals(
      ctx.db,
      buildCrudServices,
      { runId: run.shortcode, groupKeys: ["shirt"] },
      ctx.actor,
    );
    expect(approved.results).toEqual([
      { groupKey: "shirt", outcome: "committed" },
    ]);
    expect(
      approved.proposals.find((item) => item.groupKey === "shirt")
        ?.committedProduct?.id,
    ).toBe(existing.id);
  });

  it("approves idempotently: approving twice writes one Product and one Inventory entry", async () => {
    const { run, codes } = await seedRun(2);
    const closet = await createLocationFixture(
      ctx.db,
      makeLocationInput({
        name: "Proposal Closet",
        parentId: TEST_HOME_SHORTCODE,
      }),
      ctx.actor,
    );
    await proposePhotoGroups(ctx.db, buildCrudServices, {
      runId: run.shortcode,
      groups: [
        {
          ...createGroup("coat", codes, "Synthetic Rain Coat", "receive"),
          inventory: {
            locationId: parseShortcodeFor("location", closet.id),
            quantity: 1,
          },
        },
      ],
    });

    const first = await approvePhotoGroupProposals(
      ctx.db,
      buildCrudServices,
      { runId: run.shortcode },
      ctx.actor,
    );
    const second = await approvePhotoGroupProposals(
      ctx.db,
      buildCrudServices,
      { runId: run.shortcode, groupKeys: ["coat"] },
      ctx.actor,
    );

    expect(first.results).toEqual([{ groupKey: "coat", outcome: "committed" }]);
    expect(second.results).toEqual([{ groupKey: "coat", outcome: "replayed" }]);
    expect(first.runStatus).toBe("completed");
    const products = await getDb(ctx.db)
      .select({ id: product.id })
      .from(product)
      .where(
        and(ilike(product.name, "Synthetic Rain Coat"), notDeleted(product)),
      );
    expect(products).toHaveLength(1);
    const entries = await getDb(ctx.db)
      .select({ id: inventoryEntry.id })
      .from(inventoryEntry)
      .where(eq(inventoryEntry.productId, products[0]!.id));
    expect(entries).toHaveLength(1);
    const [view] = second.proposals;
    expect(view?.state).toBe("committed");
    expect(view?.committedProduct?.name).toBe("Synthetic Rain Coat");
  });

  it("follows a Product merge: the proposal's product FK repoints onto the survivor", async () => {
    const { run, codes } = await seedRun(1);
    const loser = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Tote Duplicate" }),
      ctx.actor,
    );
    const keeper = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Tote" }),
      ctx.actor,
    );
    await proposePhotoGroups(ctx.db, buildCrudServices, {
      runId: run.shortcode,
      groups: [
        {
          ...createGroup("tote", codes),
          product: {
            kind: "existing",
            existingId: parseShortcodeFor("product", loser.id),
          },
        },
      ],
    });

    await mergeProducts(
      ctx.db,
      { keepId: keeper.id, mergeIds: [loser.id] },
      ctx.actor,
    );

    expect((await readRow(run.id, "tote"))?.productId).toBe(keeper.entityId);
    const list = await listPhotoGroupProposals(ctx.db, run.shortcode);
    const [view] = list.proposals;
    expect(view?.product).toMatchObject({
      kind: "existing",
      existing: { id: keeper.id },
    });
  });

  // Regression: the category and owner were shortcodes in the proposal's
  // JSON, so a merge or delete between proposing and approving broke the
  // approval. They are FK columns now, followed like the product FK.
  it("follows a member merge and a category delete on a proposed new Product", async () => {
    const { run, codes } = await seedRun(1);
    const loserMember = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Owner Duplicate",
      kind: "member" as const,
    });
    const keeperMember = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Owner",
      kind: "member" as const,
    });
    const category = await insertWithShortcode(ctx.db, "productCategory", {
      name: "Synthetic Proposal Category",
      sortOrder: 0,
    });
    await proposePhotoGroups(ctx.db, buildCrudServices, {
      runId: run.shortcode,
      groups: [
        {
          ...createGroup("owned", codes, "Synthetic Owned Lamp", "receive"),
          product: {
            kind: "create",
            create: {
              name: "Synthetic Owned Lamp",
              categoryId: parseShortcodeFor(
                "productCategory",
                category.shortcode,
              ),
            },
          },
          inventory: {
            locationId: parseShortcodeFor("location", TEST_HOME_SHORTCODE),
            ownershipMode: "explicit",
            ownerPartyId: parseShortcodeFor(
              "ledgerParty",
              loserMember.shortcode,
            ),
            quantity: 1,
          },
        },
      ],
    });

    await mergeLedgerParties(
      ctx.db,
      {
        keepId: parseShortcodeFor("ledgerParty", keeperMember.shortcode),
        mergeIds: [parseShortcodeFor("ledgerParty", loserMember.shortcode)],
      },
      ctx.actor,
    );
    await deleteThroughKernel(ctx.db, ctx.actor, "productCategory", [
      parseShortcodeFor("productCategory", category.shortcode),
    ]);

    const [view] = (await listPhotoGroupProposals(ctx.db, run.shortcode))
      .proposals;
    expect(view?.inventory?.ownerPartyId).toBe(keeperMember.shortcode);
    expect(view?.product).toMatchObject({
      kind: "create",
      create: { name: "Synthetic Owned Lamp", categoryId: null },
    });
  });

  // Regression: deleting a run photo hard-deletes its PhotoRunImage but not
  // the id in the proposal's JSON, and every reader threw "left its run" —
  // breaking the review page, approve-all, and discard.
  it("tolerates a proposal photo deleted after proposing: lists, approves and discards without it", async () => {
    const { run, codes } = await seedRun(4);
    await proposePhotoGroups(ctx.db, buildCrudServices, {
      runId: run.shortcode,
      groups: [
        createGroup("kept", [codes[0]!, codes[1]!], "Synthetic Lamp"),
        createGroup("gone", [codes[2]!], "Synthetic Vase"),
        createGroup("rest", [codes[3]!], "Synthetic Rug"),
      ],
    });
    const deletedIds = [
      (await readRow(run.id, "kept"))!.images[1]!.imageId,
      (await readRow(run.id, "gone"))!.images[0]!.imageId,
    ];
    for (const deleted of deletedIds)
      await getDb(ctx.db)
        .delete(photoRunImage)
        .where(eq(photoRunImage.imageId, parseEntityId("image", deleted)));

    const listed = await listPhotoGroupProposals(ctx.db, run.shortcode);
    const kept = listed.proposals.find((entry) => entry.groupKey === "kept");
    expect(kept?.images.map((entry) => entry.id)).toEqual([codes[0]]);
    expect(kept?.missingImageCount).toBe(1);

    const approved = await approvePhotoGroupProposals(
      ctx.db,
      buildCrudServices,
      { runId: run.shortcode, groupKeys: ["kept", "gone"] },
      ctx.actor,
    );
    expect(approved.results).toEqual([
      { groupKey: "kept", outcome: "committed" },
      {
        groupKey: "gone",
        outcome: "failed",
        error: expect.stringMatching(/Every photo in group gone was deleted/),
      },
    ]);
    expect((await readRow(run.id, "kept"))?.images).toHaveLength(1);

    await discardPhotoGroupProposal(
      ctx.db,
      buildCrudServices,
      { runId: run.shortcode, groupKey: "gone" },
      ctx.actor,
    );
    const done = await discardPhotoGroupProposal(
      ctx.db,
      buildCrudServices,
      { runId: run.shortcode, groupKey: "rest" },
      ctx.actor,
    );
    expect(done.runStatus).toBe("completed");
    expect(
      Object.fromEntries(
        done.proposals.map((entry) => [entry.groupKey, entry.state]),
      ),
    ).toEqual({ kept: "committed", gone: "discarded", rest: "discarded" });
  });

  // A save can win after the request's revision precheck but before its writer
  // acquires the Run lock. The stale approval must preserve the newer draft.
  it("rechecks the proposal revision under the domain write lock and preserves a concurrent edit", async () => {
    const { run, codes } = await seedRun(2);
    const original = createGroup("hat", [codes[0]!], "Synthetic original hat");
    const initial = await proposePhotoGroups(ctx.db, buildCrudServices, {
      runId: run.shortcode,
      groups: [original],
    });
    const revision = initial.proposals[0]!.updatedAt;
    let approval:
      | Promise<Awaited<ReturnType<typeof approvePhotoGroupProposals>>>
      | undefined;
    let approved:
      | Awaited<ReturnType<typeof approvePhotoGroupProposals>>
      | undefined;
    try {
      await editWhileWaiting(
        run.id,
        () => {
          approval = approvePhotoGroupProposals(
            ctx.db,
            buildCrudServices,
            {
              runId: run.shortcode,
              groupKeys: ["hat"],
              expectedRevisions: [{ groupKey: "hat", updatedAt: revision }],
            },
            ctx.actor,
          );
        },
        (holder) =>
          proposePhotoGroups(holder, buildCrudServices, {
            runId: run.shortcode,
            groups: [createGroup("hat", codes, "Synthetic edited hat")],
          }),
      );
    } finally {
      if (approval) approved = await approval;
    }
    expect(approved?.results).toEqual([
      {
        groupKey: "hat",
        outcome: "stale",
        error: expect.stringContaining("Photo group review changed"),
      },
    ]);
    const saved = await readRow(run.id, "hat");
    expect(saved).toMatchObject({
      state: "proposed",
      productCreate: { name: "Synthetic edited hat" },
      lastError: null,
    });
    expect(saved?.images).toHaveLength(2);
    expect(
      await getDb(ctx.db)
        .select({ id: product.id })
        .from(product)
        .where(ilike(product.name, "Synthetic original hat")),
    ).toEqual([]);
    expect(
      await getDb(ctx.db)
        .select({ state: photoRunImage.state })
        .from(photoRunImage)
        .where(eq(photoRunImage.runId, run.id)),
    ).toEqual([{ state: "pending" }, { state: "pending" }]);
    const current = (await listPhotoGroupProposals(ctx.db, run.shortcode))
      .proposals[0]!;
    const retry = await approvePhotoGroupProposals(
      ctx.db,
      buildCrudServices,
      {
        runId: run.shortcode,
        groupKeys: ["hat"],
        expectedRevisions: [{ groupKey: "hat", updatedAt: current.updatedAt }],
      },
      ctx.actor,
    );
    expect(retry.results).toEqual([{ groupKey: "hat", outcome: "committed" }]);
    expect(retry.proposals[0]?.committedProduct?.name).toBe(
      "Synthetic edited hat",
    );
  });

  it("does not discard over an edit that lands while it waits for the Run", async () => {
    const { run, codes } = await seedRun(2);
    await proposePhotoGroups(ctx.db, buildCrudServices, {
      runId: run.shortcode,
      groups: [createGroup("hat", [codes[0]!])],
    });
    let discard: Promise<unknown> | undefined;
    await editWhileWaiting(
      run.id,
      () => {
        discard = discardPhotoGroupProposal(
          ctx.db,
          buildCrudServices,
          { runId: run.shortcode, groupKey: "hat" },
          ctx.actor,
        ).catch((error: unknown) => error);
      },
      (holder) =>
        proposePhotoGroups(holder, buildCrudServices, {
          runId: run.shortcode,
          groups: [createGroup("hat", codes, "Synthetic edited hat")],
        }),
    );
    expect(String(await discard)).toContain("Photo group review changed");
    expect(await readRow(run.id, "hat")).toMatchObject({
      state: "proposed",
      productCreate: { name: "Synthetic edited hat" },
    });
  });
});
