import { GTIN_KIND, GTIN_SOURCE } from "@cubby/schemas/external-id";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import type {
  PhotoExtraViewMerge,
  PhotoGroupProposal,
  PhotoGroupProposalGroup,
  PhotoGroupProposalOrigin,
} from "@cubby/schemas/photo-import-run";
import { generateShortcode } from "@cubby/schemas/values/shortcode";
import { eq } from "drizzle-orm";
import { TEST_HOME_SHORTCODE, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { findProvenProducts } from "~/domains/product/server/repo/proven-identity";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  aiAnalysis,
  inventoryEntry,
  photoGroupProposal,
  photoRunImage,
  product,
  run as runTable,
} from "~/server/db/schema";
import { buildCrudServices } from "~/server/http/request-context";
import {
  createImageFixture,
  createLocationFixture,
  createProductIdentityFixture,
  insertEntityFixtures,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import {
  approvePhotoGroupProposals,
  chooseExistingProductForPhotoGroup,
  discardPhotoGroupProposal,
  listPhotoGroupProposals,
  proposePhotoGroups,
  resolvePhotoGroupConcern,
  updatePhotoGroupProductDraft,
} from "./proposals";

const GTIN = "00036000291452";
const TAG = "SIZE M\n100% LINEN\nHAND WASH COLD, LINE DRY\n0 36000 29145 2";
const externalIds = [
  { source: GTIN_SOURCE, kind: GTIN_KIND, externalId: GTIN } as const,
];

describe("wardrobe photo review", () => {
  const ctx = withTestDb();

  /** An open Run whose photos carry the given label text; null = unreadable. */
  const seedRun = async (texts: (string | null)[]) => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Reviewer",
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
        coordinatorModel: coordinatorModelFor("photo_inventory"),
        actorName: "Synthetic Reviewer",
        actorEmail: "test@example.com",
        actorLedgerPartyShortcode: party.shortcode,
        actorLedgerPartyName: party.name,
        actorLedgerPartyKind: "member",
        agentSessionId: `wardrobe-review-test:${id}`,
        dispatchEventId: crypto.randomUUID(),
        status: "running",
      })
      .where(eq(runTable.id, id))
      .returning();
    const images = await Promise.all(
      texts.map((_, index) =>
        createImageFixture(ctx.db, `wardrobe-${crypto.randomUUID()}-${index}`),
      ),
    );
    await getDb(ctx.db)
      .insert(photoRunImage)
      .values(
        images.map((image, index) => ({
          runId: run!.id,
          imageId: parseEntityId("image", image.id),
          position: index,
          state: "pending" as const,
          targetFingerprint: `fixture-${crypto.randomUUID()}`,
        })),
      );
    const readable = texts.flatMap((text, index) =>
      text ? [{ text, id: images[index]!.id }] : [],
    );
    if (readable.length)
      await getDb(ctx.db)
        .insert(aiAnalysis)
        .values(
          readable.map(({ text, id }) => ({
            entityKind: "image" as const,
            entityId: parseEntityId("image", id),
            feature: "photo-local-analysis",
            model: "synthetic-local",
            promptVersion: "1",
            inputFingerprint: `synthetic-${id}`,
            result: { recognizedText: [{ text, confidence: 0.95 }] },
          })),
        );
    return {
      runId: run!.shortcode,
      party,
      photos: images.map((image) =>
        parseShortcodeFor("image", image.shortcode),
      ),
    };
  };

  const group = (
    groupKey: string,
    item: PhotoGroupProposalGroup["images"][number]["id"][],
    label: PhotoGroupProposalGroup["images"][number]["id"][],
    create: Partial<
      Extract<PhotoGroupProposalGroup["product"], { kind: "create" }>["create"]
    > = {},
  ): PhotoGroupProposalGroup => ({
    groupKey,
    images: [
      ...item.map((id) => ({ id, purpose: "item" as const })),
      ...label.map((id) => ({ id, purpose: "label" as const })),
    ],
    product: {
      kind: "create",
      create: { name: `Synthetic garment ${groupKey}`, ...create },
    },
    review: {
      observedName: `Synthetic garment ${groupKey}`,
      unresolvedReason: null,
      stockIntent: "evidence",
    },
  });

  const save = (
    runId: string,
    groups: PhotoGroupProposalGroup[],
    origin: PhotoGroupProposalOrigin,
    expected?: { groupKey: string; updatedAt: string }[],
    removeGroupKeys?: string[],
    extraViewMerges?: PhotoExtraViewMerge[],
  ) =>
    proposePhotoGroups(
      ctx.db,
      buildCrudServices,
      {
        runId: parseShortcodeFor("run", runId),
        groups,
        removeGroupKeys,
      },
      origin,
      undefined,
      ctx.actor,
      expected,
      extraViewMerges,
    );
  const reload = async (runId: string, groupKey: string) =>
    (await listPhotoGroupProposals(ctx.db, runId)).proposals.find(
      (proposal) => proposal.groupKey === groupKey,
    )!;
  /** Exactly what the review page sends back: every stored fact, stale or not. */
  const raw = (
    proposal: PhotoGroupProposal,
    images: PhotoGroupProposalGroup["images"],
  ): PhotoGroupProposalGroup => ({
    groupKey: proposal.groupKey,
    images,
    skip: proposal.skip,
    product:
      proposal.product.kind === "create"
        ? proposal.product
        : { kind: "existing", existingId: proposal.product.existing!.id },
    review: proposal.review,
    evidence: proposal.evidence,
  });
  const revisions = (...proposals: PhotoGroupProposal[]) =>
    proposals.map(({ groupKey, updatedAt }) => ({ groupKey, updatedAt }));
  const approve = (runId: string, groupKeys?: string[]) =>
    approvePhotoGroupProposals(
      ctx.db,
      buildCrudServices,
      { runId, groupKeys },
      ctx.actor,
    );
  const draftOf = (proposal: PhotoGroupProposal) => {
    if (proposal.product.kind !== "create")
      throw new Error("Expected a new-Product draft");
    return proposal.product.create;
  };
  const moveLabel = async (runId: string, from: string, to: string) => {
    const source = await reload(runId, from);
    const target = await reload(runId, to);
    const label = source.images.find((image) => image.purpose === "label")!;
    await save(
      runId,
      [
        raw(
          source,
          source.images.filter((image) => image.id !== label.id),
        ),
        raw(target, [...target.images, label]),
      ],
      "member",
      revisions(source, target),
    );
  };

  it("strips a moved label's facts through a raw save, reload, approval and later match", async () => {
    const { runId, photos } = await seedRun([null, TAG, null]);
    await save(
      runId,
      [
        group("first", [photos[0]!], [photos[1]!], {
          size: "Medium",
          sizeSystem: "Alpha",
          color: "Blue",
          materialComposition: "100% Linen",
          careInstructions: "Hand wash cold, line dry",
          notes: "Blue stripes. Tag reads linen, hand wash.",
          externalIds,
        }),
        group("second", [photos[2]!], []),
      ],
      "external_agent",
    );
    await moveLabel(runId, "first", "second");

    const first = await reload(runId, "first");
    const draft = draftOf(first);
    expect(draft).toMatchObject({ color: "Blue", notes: "Blue stripes." });
    for (const field of [
      "size",
      "sizeSystem",
      "materialComposition",
      "careInstructions",
      "externalIds",
    ] as const)
      expect(draft[field]).toBeUndefined();
    expect(first.blockedReason).toBeNull();
    expect((await reload(runId, "second")).blockedReason).toBeNull();

    const approved = await approve(runId);
    expect(approved.results.map((result) => result.outcome)).toEqual([
      "committed",
      "committed",
    ]);
    const saved = await getDb(ctx.db)
      .select({ size: product.size, care: product.careInstructions })
      .from(product)
      .where(eq(product.name, "Synthetic garment first"));
    expect(saved).toEqual([{ size: null, care: null }]);
    // A later order printing the removed barcode finds neither garment.
    expect(
      (await findProvenProducts(ctx.db, { name: null, gtins: [GTIN] })).status,
    ).toBe("none");
  });

  it("drops a proven match when its barcode label moves away", async () => {
    const { runId, photos } = await seedRun([null, TAG, null]);
    const known = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic known shirt", barcode: GTIN }),
      ctx.actor,
    );
    await save(
      runId,
      [
        group("first", [photos[0]!], [photos[1]!], { size: "M", externalIds }),
        group("second", [photos[2]!], []),
      ],
      "external_agent",
    );
    expect((await reload(runId, "first")).review?.provenMatch?.productId).toBe(
      known.id,
    );
    await moveLabel(runId, "first", "second");
    const first = await reload(runId, "first");
    expect(draftOf(first).externalIds).toBeUndefined();
    expect(first.review?.provenMatch).toBeNull();
    expect(first.blockedReason).toContain("no longer prove");
  });

  it("keeps member edits and clears through a move, and flags facts nobody can check", async () => {
    const { runId, photos } = await seedRun([null, null, null]);
    await save(
      runId,
      [
        group("first", [photos[0]!], [photos[1]!], {
          size: "M",
          materialComposition: "100% Linen",
          careInstructions: "Hand wash",
        }),
        group("second", [photos[2]!], []),
      ],
      "external_agent",
    );
    await updatePhotoGroupProductDraft(
      ctx.db,
      buildCrudServices,
      {
        runId,
        groupKey: "first",
        name: "Synthetic garment first",
        size: "L",
        careInstructions: null,
      },
      ctx.actor,
    );
    await moveLabel(runId, "first", "second");
    const first = await reload(runId, "first");
    expect(draftOf(first)).toMatchObject({
      size: "L",
      careInstructions: null,
      materialComposition: "100% Linen",
    });
    expect(first.blockedReason).toBe("Photos changed; check fabric 100% Linen");
  });

  it("blocks a structured size conflict until the member settles it", async () => {
    const { runId, photos } = await seedRun([
      null,
      "Machine wash 30°C, size M",
    ]);
    await save(
      runId,
      [
        group("shirt", [photos[0]!], [photos[1]!], {
          name: "Synthetic shirt, size M",
          size: "L",
        }),
      ],
      "external_agent",
    );
    const conflict = "Size L conflicts with the label (M)";
    expect(await reload(runId, "shirt")).toMatchObject({
      sizeConflict: conflict,
      blockedReason: conflict,
    });
    expect((await approve(runId)).results[0]).toMatchObject({
      outcome: "failed",
      error: conflict,
    });
    await updatePhotoGroupProductDraft(
      ctx.db,
      buildCrudServices,
      { runId, groupKey: "shirt", name: "Synthetic renamed shirt" },
      ctx.actor,
    );
    expect((await reload(runId, "shirt")).sizeConflict).toBe(conflict);
    await resolvePhotoGroupConcern(
      ctx.db,
      { runId, groupKey: "shirt", reply: "The label is wrong" },
      ctx.actor,
    );
    expect((await reload(runId, "shirt")).blockedReason).toBeNull();
    expect((await approve(runId)).results[0]?.outcome).toBe("committed");
  });

  it("rechecks the receiving group and reopens a settled size for a new label", async () => {
    const { runId, photos } = await seedRun([null, "Size M", null, "Size S"]);
    await save(
      runId,
      [
        group("first", [photos[0]!], [photos[1]!], { size: "M" }),
        group("second", [photos[2]!], [], { size: "L" }),
        group("third", [], [photos[3]!]),
      ],
      "external_agent",
    );
    await moveLabel(runId, "first", "second");
    expect((await reload(runId, "second")).sizeConflict).toBe(
      "Size L conflicts with the label (M)",
    );
    await resolvePhotoGroupConcern(
      ctx.db,
      { runId, groupKey: "second", reply: "Checked" },
      ctx.actor,
    );
    expect((await reload(runId, "second")).blockedReason).toBeNull();
    const [second, third] = [
      await reload(runId, "second"),
      await reload(runId, "third"),
    ];
    await save(
      runId,
      [raw(second, [...second.images, ...third.images])],
      "member",
      revisions(second, third),
      ["third"],
    );
    expect((await reload(runId, "second")).blockedReason).toContain(
      "conflicts with the label",
    );
  });

  it("clears a label's facts when that photo is reclassified as the garment", async () => {
    const { runId, photos } = await seedRun([null, TAG]);
    await save(
      runId,
      [
        group("first", [photos[0]!], [photos[1]!], {
          size: "M",
          color: "Blue",
          externalIds,
        }),
      ],
      "external_agent",
    );
    const first = await reload(runId, "first");
    await save(
      runId,
      [
        raw(
          first,
          first.images.map((image) => ({ ...image, purpose: "item" as const })),
        ),
      ],
      "member",
      revisions(first),
    );
    const draft = draftOf(await reload(runId, "first"));
    expect(draft.externalIds).toBeUndefined();
    expect(draft.color).toBe("Blue");
  });

  it("keeps an open size conflict when its label becomes an item photo", async () => {
    const conflict = "Size L conflicts with the label (M)";
    const { runId, photos } = await seedRun([null, "M", "M"]);
    await save(
      runId,
      [group("shirt", [photos[0]!], [photos[1]!], { size: "L" })],
      "member",
    );
    const reclassify = async (images: PhotoGroupProposalGroup["images"]) => {
      const current = await reload(runId, "shirt");
      await save(runId, [raw(current, images)], "member", revisions(current));
      return reload(runId, "shirt");
    };
    const asItems = [photos[0]!, photos[1]!].map((id) => ({
      id,
      purpose: "item" as const,
    }));

    const reclassified = await reclassify(asItems);
    expect(reclassified.blockedReason).toContain(conflict);
    expect((await approve(runId)).results[0]?.outcome).toBe("failed");

    await resolvePhotoGroupConcern(
      ctx.db,
      { runId, groupKey: "shirt", reply: "The letter is a graphic" },
      ctx.actor,
    );
    expect((await reclassify(asItems)).blockedReason).toBeNull();

    // A new label with the same reading blocks once, on its own evidence.
    const replaced = await reclassify([
      ...asItems,
      { id: photos[2]!, purpose: "label" as const },
    ]);
    expect(replaced.blockedReason).toBe(conflict);
  });

  it("ignores a letter graphic on a photo that was never a label", async () => {
    const { runId, photos } = await seedRun(["M"]);
    await save(
      runId,
      [group("shirt", [photos[0]!], [], { size: "L" })],
      "member",
    );
    expect((await reload(runId, "shirt")).blockedReason).toBeNull();
  });

  it("asks for a count after groups with planned stock merge", async () => {
    const { runId, photos } = await seedRun([null, null]);
    const closet = await createLocationFixture(
      ctx.db,
      makeLocationInput({
        name: "Synthetic closet",
        parentId: TEST_HOME_SHORTCODE,
      }),
      ctx.actor,
    );
    const stocked = (groupKey: string, index: number) => {
      const draft = group(groupKey, [photos[index]!], []);
      draft.review!.stockIntent = "receive";
      draft.inventory = {
        locationId: parseShortcodeFor("location", closet.id),
        quantity: 1,
      };
      return draft;
    };
    await save(runId, [stocked("a", 0), stocked("b", 1)], "external_agent");
    const a = await reload(runId, "a");
    const b = await reload(runId, "b");
    await save(
      runId,
      [{ ...stocked("a", 0), images: [...a.images, ...b.images] }],
      "member",
      revisions(a, b),
      ["b"],
    );
    expect((await reload(runId, "a")).blockedReason).toContain(
      "Groups merged with a count of 1",
    );
  });

  it("accepts an extra-views answer only for that merge, at the reviewed revisions", async () => {
    const { runId, photos } = await seedRun([null, null, null]);
    const closet = await createLocationFixture(
      ctx.db,
      makeLocationInput({
        name: "Synthetic closet",
        parentId: TEST_HOME_SHORTCODE,
      }),
      ctx.actor,
    );
    const stocked = (groupKey: string, index: number, quantity = 1) => {
      const draft = group(groupKey, [photos[index]!], []);
      draft.review!.stockIntent = "receive";
      draft.inventory = {
        locationId: parseShortcodeFor("location", closet.id),
        quantity,
      };
      return draft;
    };
    const flagged = stocked("b", 1);
    flagged.review!.unresolvedReason = "Synthetic concern about the color";
    await save(runId, [stocked("a", 0), flagged, stocked("c", 2)], "member");
    const [a, b, c] = [
      await reload(runId, "a"),
      await reload(runId, "b"),
      await reload(runId, "c"),
    ];
    const revision = (row: PhotoGroupProposal) => revisions(row)[0]!;
    const stale = "2000-01-01T00:00:00.000Z";
    const merged = { ...stocked("a", 0), images: [...a.images, ...b.images] };
    const mergeB = (answers: PhotoExtraViewMerge[]) =>
      save(runId, [merged], "member", revisions(a, b), ["b"], answers);

    for (const answer of [
      { from: { ...revision(b), updatedAt: stale }, into: revision(a) },
      { from: revision(b), into: { ...revision(a), updatedAt: stale } },
    ])
      await expect(mergeB([answer])).rejects.toThrow(
        "Photo group review changed",
      );
    await expect(
      mergeB([{ from: revision(c), into: revision(a) }]),
    ).rejects.toThrow("in the same save");

    await mergeB([{ from: revision(b), into: revision(a) }]);
    const afterB = await reload(runId, "a");
    expect(afterB.inventory?.quantity).toBe(1);
    // The unrelated concern stays open and nothing was resolved for the member.
    expect(afterB.review?.unresolvedReason).toBe(
      "Synthetic concern about the color",
    );
    expect(afterB.review?.resolvedConcerns ?? []).toEqual([]);

    // The earlier answer does not cover a later merge.
    await save(
      runId,
      [{ ...merged, images: [...afterB.images, ...c.images] }],
      "member",
      revisions(afterB, c),
      ["c"],
    );
    expect((await reload(runId, "a")).review?.unresolvedReason).toContain(
      "Groups merged with a count of 1",
    );
  });

  it("checks an existing match's saved size and carries care onto it", async () => {
    const { runId, photos } = await seedRun([null, TAG]);
    const known = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic saved shirt", size: "L" }),
      ctx.actor,
    );
    const draft = group("shirt", [photos[0]!], [photos[1]!]);
    draft.product = { kind: "existing", existingId: known.id };
    draft.review!.productChanges = { careInstructions: "Hand wash cold" };
    await save(runId, [draft], "external_agent");
    expect((await reload(runId, "shirt")).blockedReason).toContain(
      "conflicts with the label",
    );
    expect((await approve(runId)).results[0]?.outcome).toBe("failed");
    draft.review!.productChanges.size = "Medium";
    await save(runId, [draft], "member");
    expect((await approve(runId)).results[0]?.outcome).toBe("committed");
    const [saved] = await getDb(ctx.db)
      .select({ size: product.size, care: product.careInstructions })
      .from(product)
      .where(eq(product.id, known.entityId));
    expect(saved).toEqual({ size: "Medium", care: "Hand wash cold" });
  });

  it("keeps every omitted draft field and applies explicit clears", async () => {
    const { runId, photos } = await seedRun([null]);
    const brand = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Garment Label",
    });
    const category = await insertWithShortcode(ctx.db, "productCategory", {
      name: "Synthetic Shirts",
    });
    const facts = {
      brandId: parseShortcodeFor("vendor", brand.shortcode),
      categoryId: parseShortcodeFor("productCategory", category.shortcode),
      model: "SYN-1",
      size: "M",
      notes: "Synthetic note",
    };
    await save(
      runId,
      [group("shirt", [photos[0]!], [], facts)],
      "external_agent",
    );
    const edit = async (
      fields: Partial<Parameters<typeof updatePhotoGroupProductDraft>[2]>,
    ) => {
      await updatePhotoGroupProductDraft(
        ctx.db,
        buildCrudServices,
        { runId, groupKey: "shirt", name: "Synthetic renamed", ...fields },
        ctx.actor,
      );
      return draftOf(await reload(runId, "shirt"));
    };
    expect(await edit({ color: "Blue" })).toMatchObject({
      ...facts,
      name: "Synthetic renamed",
      color: "Blue",
    });
    const cleared = { brandId: null, categoryId: null, model: null };
    expect(await edit({ ...cleared, notes: null })).toMatchObject({
      ...cleared,
      notes: null,
      size: "M",
    });
  });

  it("refuses a one-group action on a revision the reviewer never saw", async () => {
    const { runId, photos } = await seedRun([null]);
    const known = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic chosen shirt" }),
      ctx.actor,
    );
    await save(runId, [group("shirt", [photos[0]!], [])], "external_agent");
    const seen = { runId, groupKey: "shirt" };
    const stale = {
      ...seen,
      expectedRevision: (await reload(runId, "shirt")).updatedAt,
    };
    await updatePhotoGroupProductDraft(
      ctx.db,
      buildCrudServices,
      { ...stale, name: "Synthetic current shirt" },
      ctx.actor,
    );
    const current = await reload(runId, "shirt");
    for (const attempt of [
      () =>
        updatePhotoGroupProductDraft(
          ctx.db,
          buildCrudServices,
          { ...stale, name: "Synthetic stale shirt" },
          ctx.actor,
        ),
      () =>
        chooseExistingProductForPhotoGroup(
          ctx.db,
          buildCrudServices,
          { ...stale, productId: known.id },
          ctx.actor,
        ),
      () =>
        discardPhotoGroupProposal(ctx.db, buildCrudServices, stale, ctx.actor),
    ])
      await expect(attempt()).rejects.toThrow("Photo group review changed");
    expect(await reload(runId, "shirt")).toEqual(current);
    await discardPhotoGroupProposal(
      ctx.db,
      buildCrudServices,
      { ...seen, expectedRevision: current.updatedAt },
      ctx.actor,
    );
    expect((await reload(runId, "shirt")).state).toBe("discarded");
  });

  it("does not take facts copied into a split for member edits", async () => {
    const { runId, photos } = await seedRun([null, TAG, null, null]);
    const copied = { size: "M", color: "Blue", externalIds };
    await save(
      runId,
      [
        group("first", [photos[0]!, photos[2]!], [photos[1]!], copied),
        group("other", [photos[3]!], []),
      ],
      "external_agent",
    );
    const first = await reload(runId, "first");
    const split = group("split", [photos[2]!], [photos[1]!], copied);
    split.product = {
      kind: "create",
      create: { ...copied, name: "Synthetic split", fit: "Relaxed" },
    };
    await save(
      runId,
      [
        raw(first, [{ id: photos[0]!, purpose: "item" }]),
        // The label came along, so its facts are still supported here.
        split,
      ],
      "member",
      revisions(first),
    );
    expect(draftOf(await reload(runId, "first")).size).toBeUndefined();
    const saved = await reload(runId, "split");
    expect(draftOf(saved)).toMatchObject({ ...copied, fit: "Relaxed" });
    expect(saved.review?.memberFields?.toSorted()).toEqual(["fit", "name"]);

    await moveLabel(runId, "split", "other");
    const draft = draftOf(await reload(runId, "split"));
    expect(draft).toMatchObject({ color: "Blue", fit: "Relaxed" });
    expect(draft.size).toBeUndefined();
    expect(draft.externalIds).toBeUndefined();
  });

  it("holds a member's clear of an existing Product's field after the match falls", async () => {
    const { runId, photos } = await seedRun([null, TAG, null]);
    await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic known shirt",
        barcode: GTIN,
        color: "Blue",
      }),
      ctx.actor,
    );
    await save(
      runId,
      [
        group("first", [photos[0]!], [photos[1]!], {
          color: "Blue",
          externalIds,
        }),
        group("second", [photos[2]!], []),
      ],
      "external_agent",
    );
    const bound = await reload(runId, "first");
    expect(bound.product.kind).toBe("existing");
    const cleared = raw(bound, bound.images);
    cleared.review!.productChanges = { color: null };
    await save(runId, [cleared], "member", revisions(bound));
    expect((await reload(runId, "first")).review?.memberFields).toEqual([
      "color",
    ]);
    await moveLabel(runId, "first", "second");
    expect(draftOf(await reload(runId, "first")).color).toBeNull();
  });

  it("flags but never clears facts of a member row saved without a field record", async () => {
    const { runId, photos } = await seedRun([null, TAG, null]);
    await save(
      runId,
      [
        group("first", [photos[0]!], [photos[1]!], { size: "M" }),
        group("second", [photos[2]!], []),
      ],
      "member",
    );
    const { memberFields: _unrecorded, ...review } = (
      await reload(runId, "first")
    ).review!;
    await getDb(ctx.db)
      .update(photoGroupProposal)
      .set({ review })
      .where(eq(photoGroupProposal.groupKey, "first"));
    await updatePhotoGroupProductDraft(
      ctx.db,
      buildCrudServices,
      { runId, groupKey: "first", name: "Synthetic renamed" },
      ctx.actor,
    );
    await moveLabel(runId, "first", "second");
    const first = await reload(runId, "first");
    expect(draftOf(first).size).toBe("M");
    expect(first.blockedReason).toContain("check size M");
  });

  it("checks a moved label's barcode against the chosen Product's own", async () => {
    const { runId, photos } = await seedRun([null, TAG, null, TAG, null]);
    const chosen = async (groupKey: string, index: number, barcode: string) => {
      const known = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: `Synthetic ${groupKey}`, barcode }),
        ctx.actor,
      );
      return {
        ...group(groupKey, [photos[index]!], []),
        product: { kind: "existing" as const, existingId: known.id },
      };
    };
    await save(
      runId,
      [
        await chosen("same", 0, GTIN),
        await chosen("other", 2, "012345678905"),
        group("tags", [photos[4]!], [photos[1]!, photos[3]!]),
      ],
      "external_agent",
    );
    await moveLabel(runId, "tags", "same");
    await moveLabel(runId, "tags", "other");
    expect((await reload(runId, "same")).blockedReason).toBeNull();
    expect((await reload(runId, "other")).blockedReason).toBe(
      "Photos changed; check barcode",
    );
  });

  it("leaves a concern with the group it is about when one photo moves", async () => {
    const { runId, photos } = await seedRun([null, null, null, null]);
    const source = group("source", [photos[0]!, photos[1]!], [photos[2]!]);
    source.review!.unresolvedReason = "Check fabric";
    await save(
      runId,
      [source, group("target", [photos[3]!], [])],
      "external_agent",
    );
    await moveLabel(runId, "source", "target");
    expect((await reload(runId, "source")).blockedReason).toBe("Check fabric");
    expect((await reload(runId, "target")).blockedReason).toBeNull();

    // Only a skipped photo stays behind, which would never ask about it.
    const before = await reload(runId, "source");
    await save(
      runId,
      [
        {
          ...raw(before, []),
          skip: [{ id: photos[1]!, reason: "Synthetic duplicate" }],
        },
        group("moved", [photos[0]!], []),
      ],
      "member",
      revisions(before),
    );
    expect((await reload(runId, "moved")).blockedReason).toBe("Check fabric");
  });

  it("refuses a whole save when any touched, removed or new group moved on", async () => {
    const { runId, photos } = await seedRun([null, null, null]);
    await save(
      runId,
      [group("one", [photos[0]!], []), group("two", [photos[1]!], [])],
      "external_agent",
    );
    const one = await reload(runId, "one");
    const two = await reload(runId, "two");
    const edit = [group("one", [photos[0]!], [], { size: "S" })];
    const stale = { groupKey: "two", updatedAt: "2000-01-01T00:00:00.000Z" };
    for (const [groups, expected, removed] of [
      [edit, [...revisions(one), stale], ["two"]],
      [edit, revisions(one), ["two"]],
      [edit, [], undefined],
      [edit, [...revisions(one), { ...stale, groupKey: "gone" }], undefined],
      // Another reviewer already used this new key.
      [[...edit, group("two", [photos[2]!], [])], revisions(one), undefined],
    ] as const)
      await expect(
        save(
          runId,
          [...groups],
          "member",
          [...expected],
          removed ? [...removed] : undefined,
        ),
      ).rejects.toThrow("Photo group review changed");
    expect(await reload(runId, "one")).toEqual(one);
    await save(
      runId,
      [...edit, group("three", [photos[2]!], [])],
      "member",
      revisions(one, two),
      ["two"],
    );
    expect(draftOf(await reload(runId, "one")).size).toBe("S");
  });

  it("never creates a Product from a loose label", async () => {
    const { runId, photos } = await seedRun([TAG]);
    await save(runId, [group("loose", [], [photos[0]!])], "external_agent");
    expect((await reload(runId, "loose")).blockedReason).toContain(
      "Only label photos",
    );
    expect((await approve(runId)).results[0]).toMatchObject({
      outcome: "failed",
      error: expect.stringContaining("Only label photos"),
    });
  });

  it("asks about counted stock elsewhere, then moves the whole entry once", async () => {
    const { runId, party, photos } = await seedRun([null, null]);
    const known = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic counted shirt" }),
      ctx.actor,
    );
    const [closet, dresser] = await Promise.all(
      ["Synthetic closet", "Synthetic dresser"].map((name) =>
        createLocationFixture(
          ctx.db,
          makeLocationInput({ name, parentId: TEST_HOME_SHORTCODE }),
          ctx.actor,
        ),
      ),
    );
    const [entry] = await insertEntityFixtures(
      ctx.db,
      inventoryEntry,
      "inventory",
      [
        {
          productId: known.entityId,
          locationId: closet!.entityId,
          shortcode: generateShortcode("inventory"),
          amountValue: 2,
          amountUnit: "each",
          ownershipMode: "explicit",
          ownerLedgerPartyId: party.id,
        },
      ],
    );
    const stock = () =>
      getDb(ctx.db)
        .select({
          locationId: inventoryEntry.locationId,
          count: inventoryEntry.amountValue,
        })
        .from(inventoryEntry)
        .where(eq(inventoryEntry.productId, known.entityId))
        .orderBy(inventoryEntry.createdAt);
    const receive = (
      groupKey: string,
      photo: (typeof photos)[number],
      inventory: Partial<NonNullable<PhotoGroupProposalGroup["inventory"]>>,
    ): PhotoGroupProposalGroup => ({
      ...group(groupKey, [photo], []),
      product: { kind: "existing", existingId: known.id },
      review: {
        observedName: "Synthetic counted shirt",
        unresolvedReason: null,
        stockIntent: "receive",
      },
      inventory: {
        locationId: parseShortcodeFor("location", dresser!.id),
        quantity: 1,
        ...inventory,
      },
    });
    const before = [{ locationId: closet!.entityId, count: 2 }];

    await save(runId, [receive("shirt", photos[0]!, {})], "external_agent");
    expect((await reload(runId, "shirt")).blockedReason).toContain(
      "already stocked in Synthetic closet",
    );
    expect((await approve(runId, ["shirt"])).results[0]?.outcome).toBe(
      "failed",
    );

    const move = {
      mode: "move" as const,
      existingEntryId: parseShortcodeFor("inventory", entry!.shortcode),
      quantity: 2,
    };
    await save(runId, [receive("shirt", photos[0]!, move)], "member");
    expect((await reload(runId, "shirt")).blockedReason).toBeNull();
    expect(await stock()).toEqual(before);

    // The count changed after staging, so the reviewed move no longer holds.
    const recount = (amountValue: number) =>
      getDb(ctx.db)
        .update(inventoryEntry)
        .set({ amountValue })
        .where(eq(inventoryEntry.id, entry!.id));
    await recount(3);
    expect((await approve(runId, ["shirt"])).results[0]).toMatchObject({
      outcome: "failed",
      error: expect.stringContaining("counts 3, not 2"),
    });
    await recount(2);
    expect((await approve(runId, ["shirt"])).results[0]?.outcome).toBe(
      "committed",
    );
    expect((await approve(runId, ["shirt"])).results[0]?.outcome).toBe(
      "replayed",
    );
    const moved = [{ locationId: dresser!.entityId, count: 2 }];
    expect(await stock()).toEqual(moved);

    await save(
      runId,
      [
        receive("extra", photos[1]!, {
          locationId: parseShortcodeFor("location", closet!.id),
          anotherCopy: true,
        }),
      ],
      "member",
    );
    expect((await approve(runId, ["extra"])).results[0]?.outcome).toBe(
      "committed",
    );
    expect(await stock()).toEqual([
      ...moved,
      { locationId: closet!.entityId, count: 1 },
    ]);
  });

  it("keeps a chosen entry's owner and blocks a stale entry before approval", async () => {
    const { runId, party, photos } = await seedRun([null, null]);
    const known = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic household blanket" }),
      ctx.actor,
    );
    const [closet, dresser] = await Promise.all(
      ["Synthetic closet", "Synthetic dresser"].map((name) =>
        createLocationFixture(
          ctx.db,
          makeLocationInput({ name, parentId: TEST_HOME_SHORTCODE }),
          ctx.actor,
        ),
      ),
    );
    const [entry] = await insertEntityFixtures(
      ctx.db,
      inventoryEntry,
      "inventory",
      [
        {
          productId: known.entityId,
          locationId: closet!.entityId,
          shortcode: generateShortcode("inventory"),
          amountValue: 2,
          amountUnit: "each",
          ownershipMode: "explicit",
          ownerLedgerPartyId: null,
        },
      ],
    );
    const add = (
      owner: Partial<NonNullable<PhotoGroupProposalGroup["inventory"]>> = {},
    ): PhotoGroupProposalGroup => ({
      ...group("blanket", [photos[0]!], []),
      product: { kind: "existing", existingId: known.id },
      review: {
        observedName: "Synthetic household blanket",
        unresolvedReason: null,
        stockIntent: "receive",
      },
      inventory: {
        locationId: parseShortcodeFor("location", closet!.id),
        quantity: 1,
        mode: "add",
        existingEntryId: parseShortcodeFor("inventory", entry!.shortcode),
        anotherCopy: true,
        ...owner,
      },
    });
    await save(
      runId,
      [
        add({
          ownershipMode: "explicit",
          ownerPartyId: parseShortcodeFor("ledgerParty", party.shortcode),
        }),
      ],
      "member",
    );
    expect((await reload(runId, "blanket")).blockedReason).toContain(
      "different owner",
    );

    await save(runId, [add()], "member");
    const relocate = (locationId: NonNullable<typeof closet>["entityId"]) =>
      getDb(ctx.db)
        .update(inventoryEntry)
        .set({ locationId })
        .where(eq(inventoryEntry.id, entry!.id));
    await relocate(dresser!.entityId);
    expect((await reload(runId, "blanket")).blockedReason).toContain(
      "now in Synthetic dresser",
    );
    await relocate(closet!.entityId);
    expect((await reload(runId, "blanket")).blockedReason).toBeNull();
    expect((await approve(runId, ["blanket"])).results[0]?.outcome).toBe(
      "committed",
    );
    expect(
      await getDb(ctx.db)
        .select({
          count: inventoryEntry.amountValue,
          owner: inventoryEntry.ownerLedgerPartyId,
        })
        .from(inventoryEntry)
        .where(eq(inventoryEntry.productId, known.entityId)),
    ).toEqual([{ count: 3, owner: null }]);
  });

  it("drops a staged move and its whole count when the Product changes", async () => {
    const { runId, photos } = await seedRun([null]);
    const [first, second] = await Promise.all(
      ["Synthetic first coat", "Synthetic second coat"].map((name) =>
        createProductIdentityFixture(
          ctx.db,
          makeProductInput({ name }),
          ctx.actor,
        ),
      ),
    );
    const closet = await createLocationFixture(
      ctx.db,
      makeLocationInput({
        name: "Synthetic closet",
        parentId: TEST_HOME_SHORTCODE,
      }),
      ctx.actor,
    );
    const staged = (existingId: string): PhotoGroupProposalGroup => ({
      ...group("coat", [photos[0]!], []),
      product: {
        kind: "existing",
        existingId: parseShortcodeFor("product", existingId),
      },
      review: {
        observedName: "Synthetic coat",
        unresolvedReason: null,
        stockIntent: "receive",
      },
      inventory: {
        locationId: parseShortcodeFor("location", closet.id),
        quantity: 3,
        mode: "move",
        existingEntryId: generateShortcode("inventory"),
      },
    });
    const reset = { mode: "create", quantity: 1, existingEntryId: undefined };
    const draft = staged(first!.id);
    await save(runId, [draft], "member");
    await chooseExistingProductForPhotoGroup(
      ctx.db,
      buildCrudServices,
      { runId, groupKey: "coat", productId: second!.id },
      ctx.actor,
    );
    expect((await reload(runId, "coat")).inventory).toMatchObject(reset);

    // A save that carries the old entry to another Product is reset too.
    await save(runId, [draft], "member");
    await save(
      runId,
      [{ ...draft, product: staged(second!.id).product }],
      "member",
    );
    expect((await reload(runId, "coat")).inventory).toMatchObject(reset);
  });

  it("keeps another copy only when a Product change names a new entry", async () => {
    const { runId, photos } = await seedRun([null]);
    const [first, second] = await Promise.all(
      ["Synthetic first scarf", "Synthetic second scarf"].map((name) =>
        createProductIdentityFixture(
          ctx.db,
          makeProductInput({ name }),
          ctx.actor,
        ),
      ),
    );
    const closet = await createLocationFixture(
      ctx.db,
      makeLocationInput({
        name: "Synthetic closet",
        parentId: TEST_HOME_SHORTCODE,
      }),
      ctx.actor,
    );
    const entries = await insertEntityFixtures(
      ctx.db,
      inventoryEntry,
      "inventory",
      [first!, second!].map((known) => ({
        productId: known.entityId,
        locationId: closet.entityId,
        shortcode: generateShortcode("inventory"),
        amountValue: 1,
        amountUnit: "each" as const,
        ownershipMode: "explicit" as const,
        ownerLedgerPartyId: null,
      })),
    );
    const [firstEntry, secondEntry] = entries.map((entry) =>
      parseShortcodeFor("inventory", entry.shortcode),
    );
    const staged = (
      known: NonNullable<typeof first>,
      existingEntryId: typeof firstEntry,
    ): PhotoGroupProposalGroup => ({
      ...group("scarf", [photos[0]!], []),
      product: { kind: "existing", existingId: known.id },
      review: {
        observedName: "Synthetic scarf",
        unresolvedReason: null,
        stockIntent: "receive",
      },
      inventory: {
        locationId: parseShortcodeFor("location", closet.id),
        quantity: 1,
        mode: existingEntryId ? "add" : "create",
        existingEntryId,
        anotherCopy: true,
      },
    });
    const switchTo = async (existingEntryId: typeof firstEntry) => {
      await save(runId, [staged(first!, firstEntry)], "member");
      await save(runId, [staged(second!, existingEntryId)], "member");
      return reload(runId, "scarf");
    };

    // The first Product's entry, or none, says nothing about the second's stock.
    for (const stale of [firstEntry, undefined]) {
      const reset = await switchTo(stale);
      expect(reset.inventory?.anotherCopy).toBeUndefined();
      expect(reset.blockedReason).toContain("already stocked");
    }

    const chosen = await switchTo(secondEntry);
    expect(chosen.inventory).toMatchObject({
      mode: "add",
      existingEntryId: secondEntry,
      anotherCopy: true,
    });
    expect(chosen.blockedReason).toBeNull();
  });
});
