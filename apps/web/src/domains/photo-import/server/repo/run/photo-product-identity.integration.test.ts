import { GTIN_KIND, GTIN_SOURCE } from "@cubby/schemas/external-id";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  loadRejectedPhotoProductCandidates,
  rejectPhotoProductCandidate,
} from "~/domains/photo-import/server/repo/photo-group-candidates";
import { convergePhotoPurchaseDuplicatesPage } from "~/domains/product/server/operations/converge-duplicates";
import { findProductIdentityReviewCandidates } from "~/domains/product/server/repo/identity-guard";
import { mergeProducts } from "~/domains/product/server/repo/merge";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { kernelCtx } from "~/domains/run/server/service/suggestion-sweep.fixtures";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  decision,
  photoRunImage,
  product,
  run as runTable,
} from "~/server/db/schema";
import { buildCrudServices } from "~/server/http/request-context";
import {
  createImageFixture,
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { recordPhotoProductVetoes } from "./converge-open-proposals";
import {
  approvePhotoGroupProposals,
  listPhotoGroupProposals,
  proposePhotoGroups,
} from "./proposals";
import { commitPhotoGroup } from "./writer";

describe("photo Product creation identity", () => {
  const ctx = withTestDb();

  async function seedRun(count = 1) {
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Photo Reviewer",
      kind: "member",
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
        actorName: party.name,
        actorLedgerPartyShortcode: party.shortcode,
        actorLedgerPartyName: party.name,
        actorLedgerPartyKind: "member",
        agentSessionId: `synthetic-photo-identity:${id}`,
        status: "running",
      })
      .where(eq(runTable.id, id))
      .returning();
    if (!run) throw new Error("Missing synthetic run");
    const images = await Promise.all(
      Array.from({ length: count }, () =>
        createImageFixture(ctx.db, `synthetic-identity-${crypto.randomUUID()}`),
      ),
    );
    await getDb(ctx.db)
      .insert(photoRunImage)
      .values(
        images.map((image, position) => ({
          runId: id,
          imageId: image.id,
          workKey: image.id,
          position,
          state: "pending" as const,
          targetFingerprint: `synthetic-identity-${crypto.randomUUID()}`,
        })),
      );
    return {
      run,
      images,
      codes: images.map((image) => parseShortcodeFor("image", image.shortcode)),
    };
  }

  type Create = Extract<
    Parameters<typeof commitPhotoGroup>[2]["product"],
    { kind: "create" }
  >["create"];
  const draft = (id: string, create: Create, groupKey = "trail-shell") => ({
    groupKey,
    images: [{ id, purpose: "item" as const }],
    product: { kind: "create" as const, create },
    review: {
      observedName: create.name,
      unresolvedReason: null,
      stockIntent: "evidence" as const,
    },
  });
  const seedBrand = () =>
    insertFieldsFixture(ctx.db, "vendor", { name: "Synthetic Snow Finch" });
  const commit = (input: Parameters<typeof commitPhotoGroup>[2]) =>
    commitPhotoGroup(ctx.db, buildCrudServices, input, ctx.actor);

  it.each([
    {
      case: "different letter sizes",
      saved: { size: "Small" },
      incoming: { size: "Medium" },
      outcome: "committed",
    },
    {
      case: "different sizes in the same numeric system",
      saved: { size: "US 8" },
      incoming: { size: "9", sizeSystem: "USA" },
      outcome: "committed",
    },
    {
      case: "different declared models",
      saved: { model: "SFW-400" },
      incoming: { model: "SFW-500" },
      outcome: "committed",
    },
    {
      case: "disjoint declared colors",
      saved: { color: "Navy" },
      incoming: { color: "Bright Orange" },
      outcome: "committed",
    },
    {
      case: "missing size",
      saved: { size: "Small" },
      incoming: {},
      outcome: "conflict",
    },
    {
      case: "different numeric size systems",
      saved: { size: "US 8" },
      incoming: { size: "EU 39" },
      outcome: "conflict",
    },
    {
      case: "ambiguous size",
      saved: { size: "US 8" },
      incoming: { size: "8 or 9", sizeSystem: "US" },
      outcome: "conflict",
    },
    {
      case: "numeric size range",
      saved: { size: "US 8" },
      incoming: { size: "8-9", sizeSystem: "US" },
      outcome: "conflict",
    },
    {
      case: "equivalent models",
      saved: { model: "SFW-400" },
      incoming: { model: "SFW 400" },
      outcome: "conflict",
    },
    {
      case: "unknown model",
      saved: { model: "SFW-400" },
      incoming: { model: "Unknown" },
      outcome: "conflict",
    },
    {
      case: "a more specific shade",
      saved: { color: "Navy" },
      incoming: { color: "Blue" },
      outcome: "conflict",
    },
    {
      case: "an overlapping colorway",
      saved: { color: "Black / White" },
      incoming: { color: "Black" },
      outcome: "conflict",
    },
  ])(
    "checks $case in the photo path and keeps order review",
    async ({ saved, incoming, outcome }) => {
      const brand = await seedBrand();
      const name = "Synthetic Snow Finch Trail Shell";
      const candidate = await insertFieldsFixture(ctx.db, "product", {
        name: `${name} Jacket`,
        brandId: brand.id,
        ...saved,
      });
      const { run, codes } = await seedRun();
      const create = {
        name,
        brandId: parseShortcodeFor("vendor", brand.shortcode),
        ...incoming,
      };
      const [orderCandidates] = await findProductIdentityReviewCandidates(
        ctx.db,
        [create],
      );
      expect(orderCandidates?.map(({ id }) => id)).toContain(candidate.id);
      const result = await commit({
        ...draft(codes[0]!, create),
        runId: run.shortcode,
      });
      expect(result.outcome).toBe(outcome);
      expect(result.conflict?.existingProductIds).toEqual(
        outcome === "conflict" ? [candidate.shortcode] : undefined,
      );
    },
  );

  it.each([false, true])(
    "checks category distinctions with a shared branch = %s",
    async (sharedBranch) => {
      const brand = await seedBrand();
      const outdoors = await insertFieldsFixture(ctx.db, "productCategory", {
        name: "Synthetic Outdoors",
      });
      const jackets = await insertFieldsFixture(ctx.db, "productCategory", {
        name: "Synthetic Jackets",
        parentId: outdoors.id,
      });
      const bags = await insertFieldsFixture(ctx.db, "productCategory", {
        name: "Synthetic Bags",
        parentId: outdoors.id,
      });
      const { run, codes } = await seedRun();
      await insertFieldsFixture(ctx.db, "product", {
        name: "Synthetic Snow Finch Ridge Weather Shell",
        brandId: brand.id,
        categoryId: jackets.id,
      });
      const result = await commit({
        ...draft(codes[0]!, {
          name: "Synthetic Snow Finch Ridge Weather Shell Pack",
          brandId: parseShortcodeFor("vendor", brand.shortcode),
          categoryId: parseShortcodeFor(
            "productCategory",
            (sharedBranch ? outdoors : bags).shortcode,
          ),
        }),
        runId: run.shortcode,
      });
      expect(result.outcome).toBe(sharedBranch ? "conflict" : "committed");
    },
  );

  it("keeps GTIN ownership in force even with a veto and a size difference", async () => {
    const brand = await seedBrand();
    const brandId = parseShortcodeFor("vendor", brand.shortcode);
    const identifiers: NonNullable<Create["externalIds"]> = [
      { source: GTIN_SOURCE, kind: GTIN_KIND, externalId: "00012345678905" },
    ];
    const owner = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Snow Finch Alpine Shell Jacket",
        brandId,
        size: "M",
        externalIds: identifiers,
      }),
      ctx.actor,
    );
    const { run, images, codes } = await seedRun();
    await recordPhotoProductVetoes(ctx.db, ctx.actor, {
      runId: run.id,
      imageIds: [images[0]!.id],
      productId: owner.entityId,
      proposalHash: "synthetic-gtin-veto",
    });
    const result = await commit({
      ...draft(codes[0]!, {
        name: "Synthetic Snow Finch Alpine Shell",
        brandId,
        size: "S",
        externalIds: identifiers,
      }),
      runId: run.shortcode,
    });
    expect(result.outcome).toBe("conflict");
    expect(result.conflict?.existingProductIds).toEqual([owner.id]);
  });

  it("keeps an identical unbranded name constrained even after a veto", async () => {
    const candidate = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Canvas Repair Pouch",
    });
    const { run, images, codes } = await seedRun();
    await recordPhotoProductVetoes(ctx.db, ctx.actor, {
      runId: run.id,
      imageIds: [images[0]!.id],
      productId: candidate.id,
      proposalHash: "synthetic-unbranded-veto",
    });
    await expect(
      commit({
        ...draft(codes[0]!, { name: candidate.name }),
        runId: run.shortcode,
      }),
    ).rejects.toThrow(/cannot take the identical name/);
  });

  it("checks every candidate and ignores caller-supplied lineage and skipped photos", async () => {
    const brand = await seedBrand();
    const brandId = parseShortcodeFor("vendor", brand.shortcode);
    const create = { name: "Synthetic Snow Finch Trail Shell", brandId };
    const rejected = await insertFieldsFixture(ctx.db, "product", {
      name: `${create.name} Rain Jacket`,
      brandId: brand.id,
    });
    const stillOpen = await insertFieldsFixture(ctx.db, "product", {
      name: `${create.name} Wind Jacket`,
      brandId: brand.id,
    });
    const { run, images, codes } = await seedRun(2);
    for (const [index, candidate] of [rejected, stillOpen].entries()) {
      await recordPhotoProductVetoes(ctx.db, ctx.actor, {
        runId: run.id,
        imageIds: [images[index]!.id],
        productId: candidate.id,
        proposalHash: `synthetic-scope-${index}`,
      });
    }
    const proposal = draft(codes[0]!, create);
    const result = await commit({
      ...proposal,
      runId: run.shortcode,
      skip: [{ id: codes[1]!, reason: "Another item" }],
      review: { ...proposal.review, candidateScopeImageIds: [codes[1]!] },
    });
    expect(result.outcome).toBe("conflict");
    expect(result.conflict?.existingProductIds).toEqual([stillOpen.shortcode]);
  });

  it("approves a regrouped draft after its vetoed match merges and preserves the distinct decision", async () => {
    const brand = await seedBrand();
    const brandId = parseShortcodeFor("vendor", brand.shortcode);
    const identity = { model: "TS-240", size: "M", color: "Black" };
    const name = "Synthetic Snow Finch Trail Shell";
    const rejected = await insertFieldsFixture(ctx.db, "product", {
      name: `${name} Rain Jacket`,
      brandId: brand.id,
      ...identity,
    });
    const survivor = await insertFieldsFixture(ctx.db, "product", {
      name: `${name} Weather Jacket`,
      brandId: brand.id,
      ...identity,
    });
    const purchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: brand.id,
      date: "2026-07-15",
    });
    await insertFieldsFixture(ctx.db, "expense", {
      name: survivor.name,
      cost: moneyToMinor(130),
      date: purchase.date,
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      productId: survivor.id,
      productQuantity: 1,
      purchaseId: purchase.id,
    });
    const { run, codes } = await seedRun(2);
    const save = (group: ReturnType<typeof draft>) =>
      proposePhotoGroups(
        ctx.db,
        buildCrudServices,
        {
          runId: run.shortcode,
          groups: [group],
        },
        "member",
        undefined,
        ctx.actor,
      );
    await save(draft(codes[0]!, { name, brandId, ...identity }));
    await rejectPhotoProductCandidate(
      ctx.db,
      {
        runId: run.shortcode,
        groupKey: "trail-shell",
        productId: rejected.shortcode,
        operationId: "synthetic-wrong-candidate",
      },
      kernelCtx(ctx),
    );
    await save(draft(codes[1]!, { name, brandId, ...identity }));
    await mergeProducts(
      ctx.db,
      {
        keepId: parseShortcodeFor("product", survivor.shortcode),
        mergeIds: [parseShortcodeFor("product", rejected.shortcode)],
      },
      ctx.actor,
    );

    const review = await listPhotoGroupProposals(ctx.db, run.shortcode);
    expect(
      await loadRejectedPhotoProductCandidates(
        ctx.db,
        run.shortcode,
        review.proposals[0]!,
      ),
    ).toMatchObject([{ id: survivor.shortcode, rejected: true }]);

    const approved = await approvePhotoGroupProposals(
      ctx.db,
      buildCrudServices,
      { runId: run.shortcode },
      ctx.actor,
    );
    expect(approved.results).toMatchObject([
      { groupKey: "trail-shell", outcome: "committed" },
    ]);
    const [created] = await getDb(ctx.db)
      .select({ id: product.id })
      .from(product)
      .where(eq(product.name, name));
    expect(created?.id).toBeDefined();
    expect(created?.id).not.toBe(survivor.id);
    const [subject, slot] = [
      `product:${created!.id}`,
      `product:${survivor.id}`,
    ].sort();
    const entries = await getDb(ctx.db)
      .select({ kind: decision.kind })
      .from(decision)
      .where(
        and(
          eq(decision.channel, "identity"),
          eq(decision.subject, subject!),
          eq(decision.slot, slot!),
        ),
      );
    expect(entries).toEqual([{ kind: "distinct" }]);
    const sweep = await convergePhotoPurchaseDuplicatesPage(ctx.db, {
      dryRun: false,
      maxMerges: 10,
      maxQuestions: 10,
    });
    expect(sweep.skippedDistinct).toBeGreaterThanOrEqual(1);
    const [retained] = await getDb(ctx.db)
      .select({ deletedAt: product.deletedAt })
      .from(product)
      .where(eq(product.id, created!.id));
    expect(retained?.deletedAt).toBeNull();
  });
});
