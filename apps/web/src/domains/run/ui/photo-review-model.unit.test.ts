import { parseShortcodeFor, shortcode } from "@cubby/schemas/identifiers";
import type {
  PhotoGroupProposal,
  PhotoRunImage,
} from "@cubby/schemas/photo-import-run";
import { describe, expect, it } from "vite-plus/test";

import {
  PhotoReviewDraftSession,
  buildExpectedRevisions,
  buildRegroupPreview,
  bulkApprovalNotice,
  classifyProposalAttention,
  followOwnSaves,
  isStaleRevisionError,
  mergeGroups,
  moveImage,
  reviewOutcomeToasts,
  setAsideImage,
  toGroupInput,
} from "./photo-review-model";
import { editPhotoTableGroup } from "./photo-review-table-edit";

const img = (code: string) => parseShortcodeFor("image", code);
const loc = (code: string) => parseShortcodeFor("location", code);
const inv = (code: string) => parseShortcodeFor("inventory", code);

const photo = (id: string, recognizedText?: string): PhotoRunImage => ({
  id: img(id),
  position: 1,
  capturedAt: null,
  capturedAtOffsetMinutes: null,
  targetState: "pending",
  skipReason: null,
  originalUrl: `https://example.test/${id}.jpg`,
  cutoutUrl: null,
  cutout: null,
  describe: "ready",
  describeStartedAt: null,
  describeCompletedAt: null,
  describeAttemptMs: null,
  describeWaitingMs: null,
  localAnalysisReady: Boolean(recognizedText),
  cutoutReason: null,
  describeReason: null,
  description: null,
  recognizedText: recognizedText ?? null,
  deviceWorkState: null,
  deviceWorkError: null,
  deviceWorkAttempts: 0,
});

const proposal = (
  groupKey: string,
  images: string[],
  state: PhotoGroupProposal["state"] = "proposed",
  overrides: Partial<PhotoGroupProposal> = {},
): PhotoGroupProposal => ({
  groupKey,
  origin: null,
  state,
  images: images.map((code, index) => ({
    id: img(code),
    purpose: index === 0 ? "item" : "label",
  })),
  skip: [],
  product: { kind: "create", create: { name: `Item ${groupKey}` } },
  committedProduct: null,
  inventory: null,
  evidence: null,
  conflict: null,
  lastError: null,
  missingImageCount: 0,
  steps: [],
  blockedReason: null,
  committedAt: null,
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

// Regrouping must preserve item/label purpose: a second angle is not a label,
// and splitting a label must not make it eligible as a Product cover.
describe("photo review edits", () => {
  const proposals = [
    proposal("a", ["IMG-AAA2", "IMG-AAA3"]),
    proposal("b", ["IMG-BBB2"]),
    proposal("a-2", ["IMG-CCC2"], "committed"),
  ];

  it.each([
    {
      name: "moving the last photo out removes the emptied group",
      edit: () => moveImage(proposals, img("IMG-BBB2"), "a"),
      groups: { a: ["IMG-AAA2:item", "IMG-AAA3:label", "IMG-BBB2:item"] },
      removed: ["b"],
    },
    {
      name: "splitting picks a groupKey no proposal uses, skipping committed ones",
      edit: () => moveImage(proposals, img("IMG-AAA3"), null),
      groups: { a: ["IMG-AAA2:item"], "a-3": ["IMG-AAA3:label"] },
      removed: [],
    },
    {
      name: "an unassigned photo joins a group without touching others",
      edit: () => moveImage(proposals, img("IMG-NEW2"), "b"),
      groups: { b: ["IMG-BBB2:item", "IMG-NEW2:item"] },
      removed: [],
    },
    {
      name: "an unassigned loose label attaches with label purpose when requested",
      edit: () =>
        moveImage(proposals, img("IMG-NEW2"), "b", { purpose: "label" }),
      groups: { b: ["IMG-BBB2:item", "IMG-NEW2:label"] },
      removed: [],
    },
    {
      name: "setting aside a label detaches it to unassigned without deleting its group",
      edit: () => setAsideImage(proposals, img("IMG-AAA3")),
      groups: { a: ["IMG-AAA2:item"] },
      removed: [],
    },
    {
      name: "combining preserves item purposes and drops the source",
      edit: () => mergeGroups(proposals, "b", "a"),
      groups: { a: ["IMG-AAA2:item", "IMG-AAA3:label", "IMG-BBB2:item"] },
      removed: ["b"],
    },
  ])("$name", ({ edit, groups, removed }) => {
    const result = edit();
    expect(
      Object.fromEntries(
        result.groups.map((group) => [
          group.groupKey,
          group.images.map((image) => `${image.id}:${image.purpose}`),
        ]),
      ),
    ).toEqual(groups);
    expect(result.removeGroupKeys).toEqual(removed);
  });

  it("distinguishes extra views from additional copies when merging groups with stock", () => {
    const closet = loc("LOC-4K7M");
    const stocked = [
      proposal("a", ["IMG-AAA2"], "proposed", {
        inventory: {
          locationId: closet,
          locationName: "Closet",
          quantity: 1,
          mode: "create",
        },
        review: {
          observedName: "Item a",
          unresolvedReason: null,
          stockIntent: "receive",
        },
      }),
      proposal("b", ["IMG-BBB2"], "proposed", {
        inventory: {
          locationId: closet,
          locationName: "Closet",
          quantity: 2,
          mode: "create",
        },
        review: {
          observedName: "Item b",
          unresolvedReason: null,
          stockIntent: "receive",
        },
      }),
    ];
    expect(
      mergeGroups(stocked, "b", "a", { stockMode: "extra_views" }).groups[0]
        ?.inventory?.quantity,
    ).toBe(1);
    expect(
      mergeGroups(stocked, "b", "a", { stockMode: "additional_copies" })
        .groups[0]?.inventory?.quantity,
    ).toBe(3);
  });

  describe("merging staged stock", () => {
    type Stock = NonNullable<PhotoGroupProposal["inventory"]>;
    const stock = (overrides: Partial<Stock> = {}): Stock => ({
      locationId: loc("LOC-4K7M"),
      locationName: "Closet",
      quantity: 1,
      mode: "create",
      ...overrides,
    });
    const matched = (code: string): PhotoGroupProposal["product"] => ({
      kind: "existing",
      existing: {
        id: parseShortcodeFor("product", code),
        name: "Shirt",
        coverUrl: null,
      },
    });
    const pair = (
      into: Stock | null,
      from: Stock | null,
      products = [matched("PRD-4K7M"), matched("PRD-4K7M")],
    ) => [
      proposal("into", ["IMG-AAA2"], "proposed", {
        inventory: into,
        product: products[0]!,
        updatedAt: "2026-01-01T00:00:01.000Z",
      }),
      proposal("from", ["IMG-BBB2"], "proposed", {
        inventory: from,
        product: products[1]!,
        updatedAt: "2026-01-01T00:00:02.000Z",
      }),
    ];
    const merge = (
      rows: PhotoGroupProposal[],
      stockMode?: "extra_views" | "additional_copies",
    ) => mergeGroups(rows, "from", "into", { stockMode });
    const preview = (
      rows: PhotoGroupProposal[],
      stockMode: "extra_views" | "additional_copies",
    ) =>
      buildRegroupPreview(
        rows,
        new Map(),
        { kind: "merge", fromGroupKey: "from", intoGroupKey: "into" },
        stockMode,
      );
    const moving = stock({
      mode: "move",
      quantity: 3,
      existingEntryId: inv("INV-4K7M"),
    });

    it("sends an extra-views answer only when one was chosen, at the reviewed revisions", () => {
      const rows = pair(stock(), stock());
      expect(merge(rows, "extra_views").extraViewMerges).toEqual([
        {
          from: { groupKey: "from", updatedAt: "2026-01-01T00:00:02.000Z" },
          into: { groupKey: "into", updatedAt: "2026-01-01T00:00:01.000Z" },
        },
      ]);
      expect(merge(rows, "additional_copies").extraViewMerges).toBeUndefined();
      expect(merge(pair(null, null)).extraViewMerges).toBeUndefined();
      expect(() => merge(rows)).toThrow("extra views or additional copies");
      expect(() => merge(pair(null, stock()))).toThrow(
        "extra views or additional copies",
      );
    });

    it.each([
      ["target", pair(moving, stock({ anotherCopy: true }))],
      ["source", pair(stock({ anotherCopy: true }), moving)],
    ])(
      "never adds copies to a move staged on the %s",
      (_side, rows: PhotoGroupProposal[]) => {
        expect(() => merge(rows, "additional_copies")).toThrow("staged move");
        const { mergeBlocks } = preview(rows, "extra_views");
        expect(mergeBlocks.additional_copies).toContain("staged move");
        expect(mergeBlocks.extra_views).toBeNull();
        expect(merge(rows, "extra_views").groups[0]?.inventory?.quantity).toBe(
          rows[0]!.inventory!.quantity,
        );
      },
    );

    it("keeps only the target's Another copy choice", () => {
      const chosen = stock({ quantity: 2, anotherCopy: true });
      expect(
        merge(pair(chosen, stock()), "additional_copies").groups[0]?.inventory,
      ).toMatchObject({ quantity: 3, anotherCopy: true });
      for (const into of [stock(), null])
        for (const mode of ["extra_views", "additional_copies"] as const)
          expect(
            merge(pair(into, chosen), mode).groups[0]?.inventory?.anotherCopy,
          ).toBeUndefined();
    });

    it("adds one for the uncounted group in either direction when counting additional copies", () => {
      const two = stock({ quantity: 2 });
      for (const rows of [pair(null, two), pair(two, null)]) {
        expect(
          merge(rows, "additional_copies").groups[0]?.inventory?.quantity,
        ).toBe(3);
        expect(preview(rows, "additional_copies").sides[1]?.stockAfter).toBe(
          "Add 3 (combined copies) at Closet",
        );
      }
    });

    it("keeps the only staged count when extra views join a group without one", () => {
      const rows = pair(
        null,
        stock({
          quantity: 2,
          mode: "add",
          existingEntryId: inv("INV-4K7M"),
        }),
        [matched("PRD-7M4K"), matched("PRD-4K7M")],
      );
      expect(merge(rows, "extra_views").groups[0]).toMatchObject({
        // The source Product's entry cannot receive another Product.
        inventory: { quantity: 2, mode: "create", existingEntryId: undefined },
        review: { stockIntent: "receive" },
      });
      expect(preview(rows, "extra_views").sides[1]?.stockAfter).toBe(
        "Add 2 at Closet (kept from the merged group)",
      );

      expect(
        merge(pair(null, moving), "extra_views").groups[0]?.inventory,
      ).toMatchObject({ mode: "move", quantity: 3 });
      const elsewhere = pair(null, moving, [
        matched("PRD-7M4K"),
        matched("PRD-4K7M"),
      ]);
      expect(() => merge(elsewhere, "extra_views")).toThrow(
        "different Product",
      );
      expect(preview(elsewhere, "extra_views").mergeBlocks.extra_views).toMatch(
        /different Product/,
      );
    });

    const intending = (
      row: PhotoGroupProposal,
      stockIntent: NonNullable<PhotoGroupProposal["review"]>["stockIntent"],
    ): PhotoGroupProposal => ({
      ...row,
      review: { observedName: "Shirt", unresolvedReason: null, stockIntent },
    });

    it("adds nothing for a group explicitly marked evidence", () => {
      const [into, from] = pair(null, stock());
      const target = [
        intending(into!, "evidence"),
        intending(from!, "receive"),
      ];
      const kept = merge(target, "extra_views").groups[0];
      expect(kept?.inventory).toBeUndefined();
      expect(kept?.review?.stockIntent).toBe("evidence");
      const views = preview(target, "extra_views").sides;
      expect(views[0]?.stockAfter).toContain("count not added");
      expect(views[1]?.stockAfter).toBe("No stock change");

      const added = merge(target, "additional_copies").groups[0];
      expect(added).toMatchObject({
        inventory: { quantity: 1 },
        review: { stockIntent: "receive" },
      });
      expect(preview(target, "additional_copies").sides[1]?.stockAfter).toBe(
        "Add 1 at Closet (kept from the merged group)",
      );

      const [counting, zero] = pair(stock(), null);
      const source = [
        intending(counting!, "receive"),
        intending(zero!, "evidence"),
      ];
      for (const mode of ["extra_views", "additional_copies"] as const) {
        expect(merge(source, mode).groups[0]?.inventory?.quantity).toBe(1);
        expect(preview(source, mode).sides[1]?.stockAfter).toBe(
          "Add 1 at Closet",
        );
      }
    });

    it("counts a receive still waiting for its location as one copy", () => {
      const [into, from] = pair(null, stock());
      const rows = [intending(into!, "receive"), intending(from!, "receive")];
      expect(
        merge(rows, "additional_copies").groups[0]?.inventory?.quantity,
      ).toBe(2);
      expect(merge(rows, "extra_views").groups[0]?.inventory?.quantity).toBe(1);
    });

    it("refuses additional copies until a receiving group has a location to count at", () => {
      const [into, from] = pair(null, null);
      for (const rows of [
        [intending(into!, "receive"), intending(from!, "receive")],
        [intending(into!, "receive"), intending(from!, "evidence")],
        [intending(into!, "evidence"), intending(from!, "receive")],
      ]) {
        const { mergeBlocks, needsMergeStockChoice } = preview(
          rows,
          "extra_views",
        );
        expect(needsMergeStockChoice).toBe(true);
        expect(mergeBlocks.additional_copies).toContain("Choose a location");
        expect(mergeBlocks.extra_views).toBeNull();
        expect(() => merge(rows, "additional_copies")).toThrow(
          "Choose a location",
        );
        expect(() => merge(rows)).toThrow("extra views or additional copies");
      }
    });

    it("counts no copy for a group with only skipped photos", () => {
      const [into, from] = pair(stock(), null);
      const rows = [
        intending(into!, "receive"),
        {
          ...intending(from!, "receive"),
          images: [],
          skip: [{ id: img("IMG-BBB2"), reason: "Blurry" }],
        },
      ];
      expect(
        merge(rows, "additional_copies").groups[0]?.inventory?.quantity,
      ).toBe(1);
    });
  });

  it("stages no stock for skipped photos left when the last attached photo leaves", () => {
    const rows = [
      proposal("a", ["IMG-AAA2"], "proposed", {
        skip: [{ id: img("IMG-AAA3"), reason: "Blurry" }],
        inventory: {
          locationId: loc("LOC-4K7M"),
          locationName: "Closet",
          quantity: 2,
          mode: "create",
        },
        review: {
          observedName: "Item a",
          unresolvedReason: null,
          stockIntent: "receive",
        },
      }),
      proposal("b", ["IMG-BBB2"]),
    ];
    const imageId = img("IMG-AAA2");
    const from = { imageId, fromGroupKey: "a" };
    for (const [edit, action] of [
      [moveImage(rows, imageId, null), { kind: "split", ...from }],
      [
        moveImage(rows, imageId, "b"),
        { kind: "move", toGroupKey: "b", ...from },
      ],
      [setAsideImage(rows, imageId), { kind: "set_aside", ...from }],
    ] as const) {
      const left = edit.groups.find((group) => group.groupKey === "a");
      expect(left).toMatchObject({ images: [], skip: [{ reason: "Blurry" }] });
      expect(left?.inventory).toBeUndefined();
      expect(
        buildRegroupPreview(rows, new Map(), action).sides[0],
      ).toMatchObject({
        stockBefore: "Add 2 at Closet",
        stockAfter: "No stock change",
      });
    }
    // A skipped photo leaving does not touch the attached photo's stock.
    expect(
      setAsideImage(rows, img("IMG-AAA3")).groups[0]?.inventory?.quantity,
    ).toBe(2);
  });

  it("promises the run default's stock for a split item, never for a split label", () => {
    const rows = [proposal("a", ["IMG-AAA2", "IMG-AAA3"])];
    const split = (
      code: string,
      locationId: ReturnType<typeof loc> | null = loc("LOC-4K7M"),
    ) =>
      buildRegroupPreview(
        rows,
        new Map(),
        { kind: "split", imageId: img(code), fromGroupKey: "a" },
        undefined,
        { stockIntent: "receive", locationId },
      ).sides[1]?.stockAfter;
    expect(split("IMG-AAA2")).toBe("Add 1 at this run's default location");
    expect(split("IMG-AAA2", null)).toContain("once you choose a location");
    expect(split("IMG-AAA3")).toBe("No stock change");

    // Without a review the server applies the run default, so a label opts out.
    const created = (code: string) =>
      moveImage(rows, img(code), null).groups.find(
        (group) => group.groupKey !== "a",
      )?.review;
    expect(created("IMG-AAA2")).toBeUndefined();
    expect(created("IMG-AAA3")).toMatchObject({ stockIntent: "evidence" });
  });

  it("preserves anotherCopy, move mode, existingEntryId, and careInstructions in toGroupInput", () => {
    const moved = proposal("move-group", ["IMG-AAA2"], "proposed", {
      product: {
        kind: "existing",
        existing: { id: shortcode("PRD-4K7M"), name: "Shirt", coverUrl: null },
      },
      inventory: {
        locationId: loc("LOC-4K7M"),
        locationName: "Closet",
        quantity: 2,
        mode: "move",
        existingEntryId: inv("INV-4K7M"),
      },
    });
    expect(toGroupInput(moved).inventory).toEqual({
      locationId: loc("LOC-4K7M"),
      quantity: 2,
      ownershipMode: undefined,
      ownerPartyId: undefined,
      mode: "move",
      existingEntryId: inv("INV-4K7M"),
    });

    const extraCopy = proposal("copy-group", ["IMG-BBB2"], "proposed", {
      product: {
        kind: "create",
        create: {
          name: "Linen shirt",
          size: "M",
          careInstructions: "Wash cold",
        },
      },
      inventory: {
        locationId: loc("LOC-4K7M"),
        locationName: "Closet",
        quantity: 1,
        mode: "create",
        anotherCopy: true,
      },
    });
    const input = toGroupInput(extraCopy);
    expect(input.inventory?.anotherCopy).toBe(true);
    expect(
      input.product.kind === "create"
        ? input.product.create.careInstructions
        : null,
    ).toBe("Wash cold");
  });

  it("builds expectedRevisions for every touched and removed existing group, omitting newly split ones", () => {
    const rows = [
      proposal("a", ["IMG-AAA2", "IMG-AAA3"], "proposed", {
        updatedAt: "2026-01-01T00:00:01.000Z",
      }),
      proposal("b", ["IMG-BBB2"], "proposed", {
        updatedAt: "2026-01-01T00:00:02.000Z",
      }),
    ];
    expect(
      buildExpectedRevisions(rows, moveImage(rows, img("IMG-BBB2"), "a")),
    ).toEqual([
      { groupKey: "a", updatedAt: "2026-01-01T00:00:01.000Z" },
      { groupKey: "b", updatedAt: "2026-01-01T00:00:02.000Z" },
    ]);
    expect(
      buildExpectedRevisions(rows, moveImage(rows, img("IMG-AAA3"), null)),
    ).toEqual([{ groupKey: "a", updatedAt: "2026-01-01T00:00:01.000Z" }]);
  });

  // Regression: a Product or Location deleted after proposing used to be
  // saved back as "create a Product named after the group" / "no inventory",
  // silently rewriting the reviewer's choice on any unrelated edit.
  describe("a deleted reference blocks every save that does not replace it", () => {
    const deletedProduct: PhotoGroupProposal = {
      ...proposal("gone", ["IMG-DDD2", "IMG-DDD3"]),
      product: { kind: "existing", existing: null },
    };
    const deletedLocation: PhotoGroupProposal = {
      ...proposal("lost", ["IMG-EEE2"]),
      inventory: {
        locationId: null,
        locationName: null,
        quantity: 2,
      },
    };
    const stale = [deletedProduct, deletedLocation, proposals[1]!];

    it.each([
      {
        name: "moving a photo out of a group with a deleted product",
        edit: () => moveImage(stale, img("IMG-DDD3"), "b"),
        error: /product was deleted/,
      },
      {
        name: "moving a photo into a group with a deleted location",
        edit: () => moveImage(stale, img("IMG-BBB2"), "lost"),
        error: /location was deleted/,
      },
    ])("refuses $name", ({ edit, error }) => {
      expect(edit).toThrow(error);
    });

    it("accepts a save that picks the replacement", () => {
      const replacement = shortcode("PRD-4K7M");
      expect(
        toGroupInput(deletedProduct, {
          product: { kind: "existing", existingId: replacement },
        }).product,
      ).toEqual({ kind: "existing", existingId: replacement });
      expect(
        toGroupInput(deletedLocation, { inventory: undefined }).inventory,
      ).toBeUndefined();
    });

    it("explains a deleted location in the regroup preview instead of claiming no stock change", () => {
      const preview = buildRegroupPreview(stale, new Map(), {
        kind: "move",
        imageId: img("IMG-BBB2"),
        fromGroupKey: "b",
        toGroupKey: "lost",
      });
      expect(preview.sides[1]?.stockBefore).toMatch(/location deleted/i);
      expect(preview.sides[1]?.stockAfter).toMatch(/location deleted/i);
    });

    it("uses the same generated split name in the preview and save payload for an existing Product", () => {
      const existingGroup = proposal(
        "shoes",
        ["IMG-AAA2", "IMG-AAA3"],
        "proposed",
        {
          product: {
            kind: "existing",
            existing: {
              id: shortcode("PRD-4K7M"),
              name: "Boots",
              coverUrl: null,
            },
          },
        },
      );
      const preview = buildRegroupPreview([existingGroup], new Map(), {
        kind: "split",
        imageId: img("IMG-AAA3"),
        fromGroupKey: "shoes",
      });
      const edit = moveImage([existingGroup], img("IMG-AAA3"), null);
      const created = edit.groups.find((group) => group.groupKey !== "shoes");
      expect(preview.sides[1]?.title).toBe("shoes-2");
      expect(created?.product).toEqual({
        kind: "create",
        create: { name: "shoes-2" },
      });
    });

    it("can split the last photo from a group with a deleted location", () => {
      const edit = moveImage(stale, img("IMG-EEE2"), null);
      expect(edit.removeGroupKeys).toEqual(["lost"]);
      expect(edit.groups).toHaveLength(1);
      expect(edit.groups[0]?.inventory).toBeUndefined();
      expect(edit.groups[0]?.product.kind).toBe("create");
    });
  });
});

describe("attention classification and bulk approval guards", () => {
  const images = new Map([
    ["IMG-AAA2", photo("IMG-AAA2")],
    ["IMG-AAA3", photo("IMG-AAA3", "55% linen\nSize M")],
    ["IMG-BBB2", photo("IMG-BBB2")],
  ]);

  it.each([
    ["A tag exists in IMG-AAA2 but cannot be read.", "Check label"],
    ["Compare the similar shirts before counting another copy.", "Check count"],
    ["Confirm the visible brand on this bag.", "Check brand"],
    ["Choose a location for this pair.", "Check location"],
    ["Unclear which accessory is pictured in IMG-AAA2.", "Review item"],
  ])("keeps the full issue behind a short %s badge", (blockedReason, badge) => {
    expect(
      classifyProposalAttention(
        proposal("blocked", ["IMG-AAA2"], "proposed", { blockedReason }),
        images,
        "needs_review",
      ),
    ).toMatchObject({ badge, issue: blockedReason, selectable: false });
  });

  it("separates true blocked exceptions, failed retryable items, ready groups, and settled items", () => {
    expect(
      classifyProposalAttention(
        proposal("ready", ["IMG-AAA2"]),
        images,
        "running",
      ),
    ).toEqual({ kind: "ready", badge: null, issue: null, selectable: true });

    expect(
      classifyProposalAttention(
        proposal("size-bad", ["IMG-AAA2"], "proposed", {
          sizeConflict: "Label shows M, draft saves L",
          blockedReason: "Label shows M, draft saves L",
        }),
        images,
        "running",
      ),
    ).toMatchObject({
      kind: "blocked",
      badge: "Size mismatch",
      selectable: false,
    });

    expect(
      classifyProposalAttention(
        proposal("failed", ["IMG-AAA2"], "proposed", {
          lastError: "Transient timeout",
        }),
        images,
        "running",
      ),
    ).toMatchObject({
      kind: "failed",
      badge: "Approval failed",
      selectable: true,
    });

    expect(
      classifyProposalAttention(
        proposal("done", ["IMG-AAA2"], "committed"),
        images,
        "running",
      ),
    ).toMatchObject({ kind: "settled", badge: "Applied", selectable: false });
  });

  // Regression: the client re-derived blocks the server had already waived, so
  // a group that only skips photos asked for a location it will never use.
  it("lets a skip-only group through without a location or concern", () => {
    expect(
      classifyProposalAttention(
        proposal("skip-only", [], "proposed", {
          skip: [{ id: img("IMG-AAA2"), reason: "Blurry" }],
          review: {
            observedName: "Skipped",
            unresolvedReason: "Is this the same shirt?",
            stockIntent: "receive",
          },
        }),
        images,
        "running",
      ),
    ).toMatchObject({ kind: "ready", selectable: true });
  });

  it("blocks bulk approval while grouping, then only warns about photos left out", () => {
    expect(
      bulkApprovalNotice({ lifecyclePhase: "grouping", unassignedCount: 2 }),
    ).toMatchObject({
      blocked: true,
      message: expect.stringMatching(/grouping finishes/i),
    });
    expect(
      bulkApprovalNotice({
        lifecyclePhase: "ready_for_review",
        unassignedCount: 2,
        groupingActive: true,
      }),
    ).toMatchObject({ blocked: true });
    expect(
      bulkApprovalNotice({
        lifecyclePhase: "ready_for_review",
        unassignedCount: 2,
      }),
    ).toMatchObject({
      blocked: false,
      message: expect.stringMatching(/2 photos are not in a group/i),
    });
    expect(
      bulkApprovalNotice({
        lifecyclePhase: "ready_for_review",
        unassignedCount: 0,
      }),
    ).toBeNull();
  });

  it("builds a paired before/after regroup preview with risky fields and match status", () => {
    const rows = [
      proposal("shirt-a", ["IMG-AAA2", "IMG-AAA3"], "proposed", {
        product: {
          kind: "create",
          create: {
            name: "Black shirt A",
            size: "M",
            materialComposition: "55% linen",
            careInstructions: "Wash cold",
          },
        },
      }),
      proposal("shirt-b", ["IMG-BBB2"], "proposed", {
        product: { kind: "create", create: { name: "Black shirt B" } },
      }),
    ];
    const preview = buildRegroupPreview(rows, images, {
      kind: "move",
      imageId: img("IMG-AAA3"),
      fromGroupKey: "shirt-a",
      toGroupKey: "shirt-b",
    });
    expect(preview.movedLabelText).toContain("55% linen");
    expect(preview.sides).toHaveLength(2);
    expect(preview.sides[0]?.riskyFacts).toContain("Size: M");
    expect(preview.sides[0]?.riskyFacts).toContain("Care: Wash cold");
    expect(preview.sides[1]?.photosAfter).toContain("1 label");
  });

  it("detects stale revision save errors", () => {
    expect(
      isStaleRevisionError(
        new Error("Photo group review changed; reload before saving"),
      ),
    ).toBe(true);
    expect(isStaleRevisionError(new Error("Name cannot be empty"))).toBe(false);
  });
});

describe("reviewOutcomeToasts", () => {
  // Regression: a save into a group another tab just committed must say the
  // group was left unchanged instead of reporting silent success.
  it("warns about frozen groups on a save that approved nothing", () => {
    expect(reviewOutcomeToasts({ frozenGroupKeys: ["kitchen-mugs"] })).toEqual([
      {
        tone: "warning",
        title: "Some groups were already settled",
        description: "Left unchanged: kitchen-mugs",
      },
    ]);
  });
});

// A blur save can finish after the reviewer types again; acknowledging its old
// submission must neither erase the newer draft nor another group's draft.
describe("photo review draft session", () => {
  it("acknowledges only submitted text and rebases matching saved values", () => {
    const session = new PhotoReviewDraftSession();
    session.edit("name-a", "a", "First edit", "Saved");
    session.edit("name-b", "b", "Other edit", "Other saved");
    session.edit("name-a", "a", "Later edit", "Saved");
    session.acknowledge("name-a", "First edit");
    expect(session.getSnapshot().drafts.get("name-a")?.value).toBe(
      "Later edit",
    );
    session.acknowledge("name-a", "Later edit");
    expect([...session.getSnapshot().drafts.keys()]).toEqual(["name-b"]);
    session.edit("name-b", "b", "Other saved", "Other saved");
    expect(session.getSnapshot().drafts.size).toBe(0);
  });

  it("waits for blur saves and keeps one approval intent through completion", async () => {
    const session = new PhotoReviewDraftSession();
    let finishSave: () => void = () => {
      throw new Error("save not started");
    };
    const save = session.save(
      () =>
        new Promise<void>((resolve) => {
          finishSave = resolve;
        }),
    );
    const applied: string[] = [];
    const approval = session.approve(["a"], async () => {
      await session.flushSaves();
      applied.push("a");
    });
    await session.approve(["b"], async () => {
      applied.push("b");
    });
    expect(session.getSnapshot().approving).toEqual(["a"]);
    expect(applied).toEqual([]);
    finishSave();
    await Promise.all([save, approval]);
    expect(applied).toEqual(["a"]);
    expect(session.getSnapshot().saves.size).toBe(0);
    expect(session.getSnapshot().approving).toBeNull();
  });

  it("retains partial failures and a later selection after submitted successes", () => {
    const session = new PhotoReviewDraftSession();
    session.select(["a", "b", "later"]);
    session.settleSelection(["a", "b"], ["b"]);
    expect([...session.getSnapshot().selected]).toEqual(["later", "b"]);
  });

  it("keeps the revision an edit started from and moves it only along own saves", () => {
    const first = "2026-01-01T00:00:01.000Z";
    const own = "2026-01-01T00:00:02.000Z";
    const foreign = "2026-01-01T00:00:03.000Z";
    const session = new PhotoReviewDraftSession();
    session.edit("name-a", "a", "Edit", "Saved", first);
    session.edit("name-a", "a", "Edit more", "Saved", foreign);
    expect(session.getSnapshot().drafts.get("name-a")?.revision).toBe(first);

    // The response also carries another group someone else changed.
    session.recordOwnSave(
      [{ groupKey: "a", updatedAt: first }],
      [
        proposal("a", ["IMG-AAA2"], "proposed", { updatedAt: own }),
        proposal("b", ["IMG-BBB2"], "proposed", { updatedAt: foreign }),
      ],
    );
    const { ownSaves } = session.getSnapshot();
    expect(followOwnSaves(ownSaves, { groupKey: "a", updatedAt: first })).toBe(
      own,
    );
    expect(followOwnSaves(ownSaves, { groupKey: "b", updatedAt: first })).toBe(
      first,
    );
  });

  it("drops groups that stop being approvable without widening to every ready item", () => {
    const session = new PhotoReviewDraftSession();
    session.select(["a", "b"]);
    session.retainSelection(["b", "c"]);
    expect(session.getSnapshot()).toMatchObject({ selectionEmptied: false });
    expect([...session.getSnapshot().selected]).toEqual(["b"]);
    session.retainSelection(["a", "c"]);
    expect(session.getSnapshot().selected.size).toBe(0);
    expect(session.getSnapshot().selectionEmptied).toBe(true);
    session.select([]);
    expect(session.getSnapshot().selectionEmptied).toBe(false);
  });

  it("clears only one group's drafts on forgetGroup", () => {
    const session = new PhotoReviewDraftSession();
    session.edit("name-a", "a", "Edited A", "Saved A");
    session.edit("care-a", "a", "Hand wash", "");
    session.edit("name-b", "b", "Edited B", "Saved B");
    expect(session.hasDraftsForGroup("a")).toBe(true);
    session.forgetGroup("a");
    expect(session.hasDraftsForGroup("a")).toBe(false);
    expect(session.hasDraftsForGroup("b")).toBe(true);
  });
});

it("changes a draft destination without resetting ownership or count", () => {
  const destination = loc("LOC-4K7N");
  const draft = proposal("receive", ["IMG-4K7M"], "proposed", {
    inventory: {
      locationId: loc("LOC-4K7M"),
      locationName: "Fixture closet",
      quantity: 3,
      mode: "create",
      ownershipMode: "explicit",
      ownerPartyId: null,
    },
  });
  expect(
    editPhotoTableGroup(draft, { locationId: destination }).inventory,
  ).toEqual({
    locationId: destination,
    quantity: 3,
    mode: "create",
    ownershipMode: "explicit",
    ownerPartyId: null,
  });
  expect(() =>
    editPhotoTableGroup(
      {
        ...draft,
        inventory: {
          ...draft.inventory!,
          mode: "move",
          existingEntryId: inv("INV-4K7M"),
        },
      },
      { locationId: destination },
    ),
  ).toThrow("Open the item review");
  expect(() =>
    editPhotoTableGroup(
      {
        ...draft,
        missingImageCount: 1,
      },
      { size: "M" },
    ),
  ).toThrow("Open the item review");
});

describe("packaging photo purpose in review model", () => {
  it("preserves packaging purpose on move, reports packaging counts, prefers item over packaging for preview covers, and allows table receive edits on packaging-only groups", () => {
    const imgBag = img("IMG-PKG2");
    const imgItem = img("IMG-AAA4");
    const imgTag = img("IMG-TAG2");
    const closet = loc("LOC-4K7M");
    const dest = loc("LOC-4K7N");
    const bagGroup = proposal("bag-a", [], "proposed", {
      images: [
        { id: imgBag, purpose: "packaging" },
        { id: imgItem, purpose: "item" },
        { id: imgTag, purpose: "label" },
      ],
      inventory: {
        locationId: closet,
        locationName: "Closet",
        quantity: 1,
        mode: "create",
      },
      review: {
        observedName: "Synthetic tote",
        unresolvedReason: null,
        stockIntent: "receive",
      },
    });
    const packagingOnly = proposal("bag-b", [], "proposed", {
      images: [
        { id: imgTag, purpose: "label" },
        { id: imgBag, purpose: "packaging" },
      ],
      inventory: {
        locationId: closet,
        locationName: "Closet",
        quantity: 1,
        mode: "create",
      },
      review: {
        observedName: "Boxed boots",
        unresolvedReason: null,
        stockIntent: "receive",
      },
    });

    const imagesById = new Map([
      [imgBag, photo("IMG-PKG2")],
      [imgItem, photo("IMG-AAA4")],
      [imgTag, photo("IMG-TAG2")],
    ]);
    const preview = buildRegroupPreview([bagGroup], imagesById, {
      kind: "split",
      imageId: imgBag,
      fromGroupKey: "bag-a",
    });
    expect(preview.sides[0]?.coverImageId).toBe(imgItem);
    expect(preview.sides[0]?.photosBefore).toBe(
      "1 item photo + 1 packaging photo + 1 label",
    );
    expect(preview.sides[0]?.photosAfter).toBe("1 item photo + 1 label");
    expect(preview.sides[1]?.photosAfter).toBe("1 packaging photo");

    const packagingOnlyPreview = buildRegroupPreview(
      [packagingOnly],
      imagesById,
      {
        kind: "split",
        imageId: imgTag,
        fromGroupKey: "bag-b",
      },
    );
    expect(packagingOnlyPreview.sides[0]?.coverImageId).toBe(imgBag);

    const moved = moveImage([bagGroup], imgBag, null);
    expect(moved.groups[1]?.images).toEqual([
      { id: imgBag, purpose: "packaging" },
    ]);

    expect(
      editPhotoTableGroup(packagingOnly, { locationId: dest }).inventory
        ?.locationId,
    ).toBe(dest);
  });

  it("ignores explicit undefined patch keys without clearing brandCreate or sizeSystem", () => {
    const item = proposal("undef-patch", [], "proposed", {
      images: [{ id: img("IMG-UND2"), purpose: "item" }],
      product: {
        kind: "create",
        create: {
          name: "Synthetic jacket",
          categoryId: parseShortcodeFor("productCategory", "CAT-2222"),
          brandCreate: { name: "Synthetic Brand" },
          size: "M",
          sizeSystem: "US",
          color: "Olive",
        },
      },
    });
    const edited = editPhotoTableGroup(item, {
      size: undefined,
      brandId: undefined,
      color: "Navy",
    });
    expect(edited.product).toEqual({
      kind: "create",
      create: expect.objectContaining({
        brandCreate: { name: "Synthetic Brand" },
        size: "M",
        sizeSystem: "US",
        color: "Navy",
      }),
    });
  });
});
