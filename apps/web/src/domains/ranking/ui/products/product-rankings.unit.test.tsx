import type { ProductIdentification } from "@cubby/schemas/ai";
import type {
  ProductExperienceOut,
  RankingExperienceChangeOut,
  RankingNextMatchOut,
  RankingScopesOut,
  RatedProductOut,
} from "@cubby/schemas/ranking";
import { testShortcode } from "@cubby/schemas/testing";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Toaster } from "sonner";
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { uploadedImageRow } from "~/domains/image/ui/uploaded-image.fixtures";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { RankingsView } from "../rankings-page";
import type { RankingsSearch } from "../rankings-search";

const me = testShortcode("ledgerParty", "synthetic member one");
const partner = testShortcode("ledgerParty", "synthetic member two");
const teaCategory = testShortcode("productCategory", "synthetic teas");
const penCategory = testShortcode("productCategory", "synthetic pens");
const teaA = testShortcode("product", "synthetic tea a");
const teaB = testShortcode("product", "synthetic tea b");

type Scope = RankingScopesOut["scopes"][number];
type Assignable = Scope["assignableCategories"][number];
type Input = Record<string, unknown>;

/** A setup no code names, so everything asserted here comes from the profile. */
const teaProfile: Scope["profile"] = {
  labels: {
    product: "Tea",
    brand: "Grower",
    size: "Tin size",
    experience: "steeping",
    experiences: "steepings",
    log: "Log steeping",
  },
  fields: [
    { key: "harvest", label: "Harvest", kind: "text" },
    { key: "region", label: "Region", kind: "text" },
  ],
  sameRank: ["brand", "name", "harvest"],
};
const generalProfile: Scope["profile"] = {
  labels: {
    product: "Product",
    brand: "Brand",
    size: "Size",
    experience: "experience",
    experiences: "experiences",
    log: "Log experience",
  },
  fields: [],
  sameRank: null,
};
const teaScope: Scope = {
  categoryId: teaCategory,
  name: "Synthetic Teas",
  emoji: null,
  assignableCategories: [
    { categoryId: teaCategory, name: "Synthetic Teas", emoji: null },
  ],
  defaultCategoryId: teaCategory,
  profileKey: null,
  profile: teaProfile,
  experienceCount: 2,
};
const penScope: Scope = {
  ...teaScope,
  categoryId: penCategory,
  name: "Synthetic Pens",
  assignableCategories: [
    { categoryId: penCategory, name: "Synthetic Pens", emoji: null },
  ],
  defaultCategoryId: penCategory,
  profile: generalProfile,
  experienceCount: 0,
};

const product = (
  id: RatedProductOut["id"],
  name: string,
  attributes: RatedProductOut["attributes"] = {},
): RatedProductOut => ({
  id,
  name,
  brand: "Synthetic Garden",
  size: null,
  categoryId: teaCategory,
  attributes,
  photoUrl: null,
});
const experience = (
  n: number,
  rated: RatedProductOut,
  more: Partial<ProductExperienceOut> = {},
): ProductExperienceOut => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  date: `2026-05-0${n}`,
  targetId: rated.id,
  product: rated,
  place: null,
  photo: null,
  participants: [
    { ledgerPartyId: me, name: "Member One", score: 7.5, note: "Grassy" },
    { ledgerPartyId: partner, name: "Member Two", score: 9, note: "Theirs" },
  ],
  movedFrom: null,
  ...more,
});
const leaf = product(teaA, "Synthetic Leaf", { region: "North" });
const bud = product(teaB, "Synthetic Bud", { harvest: "2024" });
const history = [experience(2, leaf), experience(1, bud)];

const match: RankingNextMatchOut = {
  scope: "products",
  ledgerPartyId: me,
  revision: "rev-1",
  stats: {
    totalItems: 2,
    totalComparisons: 0,
    activeComparisons: 0,
    skips: 0,
    uncomparedCount: 2,
    minComparisons: 0,
    medianComparisons: 0,
    targetComparisonsPerItem: 6,
    coverageRatio: 0,
  },
  match: {
    pairKey: "pair-ab",
    targetA: {
      id: teaA,
      label: "Synthetic Leaf",
      subtitle: "Synthetic Garden",
      date: "2026-05-02",
      entityRef: teaA,
      entityKind: "product",
      placeName: "Test Hall",
      photoUrl: null,
      setType: null,
      seedRating: null,
    },
    targetB: {
      id: teaB,
      label: "Synthetic Bud 2024",
      subtitle: "Synthetic Garden",
      date: "2026-05-01",
      entityRef: teaB,
      entityKind: "product",
      placeName: null,
      photoUrl: null,
      setType: null,
      seedRating: null,
    },
    isRecheck: false,
    reason: "near-equal",
    aScore: null,
    bScore: null,
  },
};

/** Every fixture here is already JSON: plain objects, strings and numbers. */
const wire = (value: unknown) => value as OperationWireValue;

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const undo of cleanups.reverse()) undo();
  cleanups = [];
});

const pending = () => new Promise<never>(() => {});

// The first save imports every entity schema on demand. Loaded here, that cost
// cannot expire a test's wait and leave its write to land in the next test.
beforeAll(async () => {
  await import("#web/entity-kernel-metadata-boundary");
});

function renderProducts(
  search: Omit<RankingsSearch, "scope">,
  handlers: Partial<Record<string, (input: Input) => unknown>> = {},
) {
  const calls: { operation: string; input: Input }[] = [];
  const answers: typeof handlers = {
    "ranking.scopes": ({ categoryId }) => ({
      scopes: [teaScope, penScope].filter(
        (scope) => !categoryId || scope.categoryId === categoryId,
      ),
      profiles: [{ key: "wine", profile: teaProfile }],
      defaultProfile: generalProfile,
    }),
    "ranking.experiences": ({ categoryId, productId, experienceId }) => ({
      ledgerPartyId: me,
      items:
        categoryId === penCategory
          ? []
          : history.filter(
              (entry) =>
                (!productId || entry.product.id === productId) &&
                (!experienceId || entry.id === experienceId),
            ),
      nextCursor: null,
    }),
    "ranking.nextMatch": () => match,
    ...handlers,
  };
  const harness = createBrowserTestHarness();
  const restore = overrideOperationDispatch(async (operation, rawInput) => {
    const input = (rawInput ?? {}) as Input;
    calls.push({ operation, input });
    const answer = answers[operation];
    // Rosters and media around the feature stay in their loading state.
    if (!answer) return await pending();
    return { ok: true, data: wire(await answer(input)) };
  });
  cleanups.push(harness.dispose, restore);
  const view = (next: typeof search) => (
    <RankingsView
      search={{ scope: "products", ...next }}
      onSearchChange={() => undefined}
    />
  );
  const { rerender } = render(view(search), { wrapper: harness.wrapper });
  return {
    inputs: (operation: string) =>
      calls
        .filter((call) => call.operation === operation)
        .map((call) => call.input),
    show: (next: typeof search) => rerender(view(next)),
  };
}

async function openLeafCorrection() {
  const { inputs } = renderProducts(
    { category: teaCategory },
    {
      "entity.mutate": ({ action, entity, id }) => ({
        action,
        entity,
        item: { id },
      }),
    },
  );
  render(<Toaster />);
  fireEvent.click(
    await screen.findByRole("button", {
      name: "More actions for Synthetic Leaf",
    }),
  );
  fireEvent.click(await screen.findByRole("menuitem", { name: "Correct tea" }));
  const dialog = await screen.findByRole("dialog", { name: "Correct tea" });
  return { dialog, inputs };
}

describe("Product rankings", () => {
  it("words the latest experience from the category's profile", async () => {
    renderProducts({ category: teaCategory });
    const latest = await screen.findByRole("article", {
      name: "Synthetic Leaf",
    });
    // The unstated fact that decides a rank is said, never guessed.
    expect(latest).toHaveTextContent(
      "Synthetic Garden · Harvest unknown · North",
    );
    expect(within(latest).getByText("Grassy")).toBeVisible();
    expect(within(latest).getByText("9 / 10")).toBeVisible();
    expect(
      within(screen.getByRole("list", { name: "Earlier steepings" })).getByText(
        "Synthetic Bud 2024",
      ),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Log steeping" })).toBeVisible();
  });

  it("never shows one category's experiences while another loads", async () => {
    const { show } = renderProducts(
      { category: teaCategory },
      {
        "ranking.scopes": ({ categoryId }) =>
          categoryId === penCategory
            ? pending()
            : {
                scopes: [teaScope],
                profiles: [],
                defaultProfile: generalProfile,
              },
      },
    );
    await screen.findByRole("article", { name: "Synthetic Leaf" });
    show({ category: penCategory });
    expect(screen.queryByText("Synthetic Leaf")).toBeNull();
    expect(screen.queryByText("Synthetic Teas")).toBeNull();
  });

  it("compares blind and records the vote in its category", async () => {
    const { inputs } = renderProducts(
      { category: teaCategory, pane: "compare", product: teaA },
      {
        "ranking.recordComparison": (input) => ({
          id: "00000000-0000-4000-8000-000000000009",
          ledgerPartyId: me,
          createdAt: "2026-12-18T12:00:00.000Z",
          voidedAt: null,
          ...input,
          categoryId: undefined,
        }),
      },
    );
    const option = await screen.findByRole("article", {
      name: "Option A: Synthetic Leaf",
    });
    expect(option).toHaveTextContent("Test Hall");
    expect(option.textContent).not.toMatch(/Unranked|comparison|#/);
    expect(inputs("ranking.leaderboard")).toHaveLength(0);
    expect(inputs("ranking.nextMatch")[0]).toMatchObject({
      categoryId: teaCategory,
      focusTargetIds: [teaA],
    });

    // Notes wait to be asked for, and show only the voter's own words.
    expect(screen.queryByText("Grassy")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "My notes" }));
    await waitFor(() => expect(screen.getAllByText("Grassy")).toHaveLength(2));
    expect(screen.queryByText("Theirs")).toBeNull();
    expect(screen.queryByText("7.5 / 10")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /^Pick A/ }));
    expect(await screen.findByText("Comparison saved.")).toBeVisible();
    const [vote] = inputs("ranking.recordComparison");
    expect(vote).toMatchObject({ scope: "products", categoryId: teaCategory });
    expect(vote).not.toHaveProperty("ledgerPartyId");
  });

  it("asks which Product was meant, then saves the same occasion", async () => {
    const saved = experience(3, bud);
    const { inputs } = renderProducts(
      { category: teaCategory, create: true },
      {
        "ranking.logExperience": ({ target }): RankingExperienceChangeOut =>
          (target as { productId?: string }).productId
            ? { status: "saved", experiences: [saved], candidates: [] }
            : { status: "choose", experiences: [], candidates: [bud] },
        "ranking.updateExperience": () => saved,
      },
    );
    const form = await screen.findByRole("dialog", { name: "Log steeping" });
    fireEvent.change(within(form).getByRole("textbox", { name: /^Tea/ }), {
      target: { value: "Synthetic Bud" },
    });
    fireEvent.change(within(form).getByRole("textbox", { name: "Harvest" }), {
      target: { value: " 2024 " },
    });
    fireEvent.submit(form.querySelector("form")!);
    fireEvent.click(
      await screen.findByRole("button", {
        name: "This one: Synthetic Bud 2024",
      }),
    );
    expect(
      await screen.findByRole("dialog", { name: "Steeping saved" }),
    ).toBeVisible();
    const [asked, answered] = inputs("ranking.logExperience");
    expect(asked).toMatchObject({
      target: {
        facts: {
          categoryId: teaCategory,
          name: "Synthetic Bud",
          brand: null,
          attributes: { harvest: "2024" },
        },
        createNew: false,
      },
      participants: [{ ledgerPartyId: me }],
    });
    expect(answered).toMatchObject({
      target: { productId: teaB },
      idempotencyKey: asked?.idempotencyKey,
    });

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(inputs("ranking.updateExperience")[0]).toMatchObject({
        experienceId: saved.id,
        removed: true,
      }),
    );
  });

  it("moves only the experiences that were another Product", async () => {
    const extra = experience(3, leaf, { date: "2026-05-01" });
    const { inputs } = renderProducts(
      { category: teaCategory },
      {
        "ranking.experiences": ({ productId }) => ({
          ledgerPartyId: me,
          items: [...history, extra].filter(
            (entry) => !productId || entry.product.id === productId,
          ),
          nextCursor: null,
        }),
        "ranking.moveExperiences": (): RankingExperienceChangeOut => ({
          status: "saved",
          experiences: [{ ...extra, product: bud, targetId: bud.id }],
          candidates: [],
        }),
      },
    );
    fireEvent.click(
      await screen.findByRole("button", {
        name: "More actions for Synthetic Leaf",
      }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Correct tea" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Correct tea" });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "It was another tea" }),
    );
    // Its record picker still loads; the fields must not wait for it.
    expect(within(dialog).getByRole("textbox", { name: "Grower" })).toHaveValue(
      "Synthetic Garden",
    );
    const save = within(dialog).getByRole("button", {
      name: "Save correction",
    });
    // The same facts would move nothing.
    expect(save).toBeDisabled();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Harvest" }), {
      target: { value: "2019" },
    });
    const checklist = within(dialog).getByRole("group", { name: "Applies to" });
    await waitFor(() =>
      expect(within(checklist).getAllByRole("checkbox")).toHaveLength(2),
    );
    fireEvent.click(
      within(checklist).getByRole("checkbox", { checked: false }),
    );
    const [opened, other] = within(checklist).getAllByRole("checkbox");
    expect(opened).toBeChecked();
    expect(other).toBeChecked();
    fireEvent.click(opened!);
    expect(other).toBeChecked();
    fireEvent.submit(dialog.querySelector("form")!);
    await waitFor(() =>
      expect(inputs("ranking.moveExperiences")[0]).toMatchObject({
        experienceIds: [extra.id],
        fromProductId: teaA,
        target: {
          facts: { attributes: { harvest: "2019", region: "North" } },
        },
      }),
    );
  });

  it("corrects an attribute while preserving the other facts and withholds unsafe Undo", async () => {
    const { dialog, inputs } = await openLeafCorrection();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Harvest" }), {
      target: { value: "2019" },
    });
    fireEvent.submit(dialog.querySelector("form")!);
    await screen.findByText("Tea corrected");
    expect(inputs("entity.mutate")).toHaveLength(1);
    expect(inputs("entity.mutate")[0]).toMatchObject({
      action: "update",
      id: teaA,
    });
    expect(inputs("entity.mutate")[0]?.data).toEqual({
      attributes: { harvest: "2019", region: "North" },
    });
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("can undo a name-only correction without writing any attributes", async () => {
    const { dialog, inputs } = await openLeafCorrection();
    fireEvent.change(within(dialog).getByRole("textbox", { name: /^Tea/ }), {
      target: { value: "Synthetic renamed leaf" },
    });
    fireEvent.submit(dialog.querySelector("form")!);
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await screen.findByText("Correction undone");
    expect(
      inputs("entity.mutate").map(({ id, data }) => ({ id, data })),
    ).toEqual([
      { id: teaA, data: { name: "Synthetic renamed leaf" } },
      { id: teaA, data: { name: "Synthetic Leaf" } },
    ]);
  });

  it("offers any rated category and opens the form with a ready setup", async () => {
    renderProducts({});
    const rated = await screen.findByRole("list", { name: "Rated categories" });
    expect(
      within(rated).getByRole("link", { name: "Synthetic Pens" }),
    ).toHaveAttribute("href", expect.stringContaining(penCategory));
    expect(within(rated).getByText("2 steepings")).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Create Tea category" }),
    );
    // The setup has to be in the form, or the category saves without it.
    const setup = await screen.findByLabelText("Rating profile");
    expect(setup.textContent).toContain("Wine");
  });

  it("hides the ready setup when a category already uses it", async () => {
    renderProducts(
      {},
      {
        "ranking.scopes": () => ({
          scopes: [{ ...teaScope, profileKey: "wine" }, penScope],
          profiles: [{ key: "wine", profile: teaProfile }],
          defaultProfile: generalProfile,
        }),
      },
    );
    expect(
      await screen.findByRole("link", { name: "Synthetic Teas" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Create Tea category" }),
    ).toBeNull();
  });

  it("rates a category with no setup under general wording", async () => {
    renderProducts({ category: penCategory });
    expect(await screen.findByText("No experiences logged yet.")).toBeVisible();
    for (const button of screen.getAllByRole("button", {
      name: "Log experience",
    })) {
      expect(button).toBeVisible();
    }
  });

  const asked = (input: Input | undefined) =>
    (input?.target as { facts?: Input } | undefined)?.facts;
  const chooseLater = (): RankingExperienceChangeOut => ({
    status: "choose",
    experiences: [],
    candidates: [bud],
  });

  it("asks where a new Product goes when the category only groups others", async () => {
    const [green, black] = ["green", "black"].map((name) => ({
      categoryId: testShortcode("productCategory", `synthetic ${name} teas`),
      name: `Synthetic ${name}`,
      emoji: null,
    })) as [Assignable, Assignable];
    const { inputs } = renderProducts(
      { category: teaCategory, create: true },
      {
        "ranking.scopes": () => ({
          scopes: [
            {
              ...teaScope,
              assignableCategories: [green, black],
              defaultCategoryId: null,
            },
          ],
          profiles: [],
          defaultProfile: generalProfile,
        }),
        "ranking.logExperience": chooseLater,
      },
    );
    const form = await screen.findByRole("dialog", { name: "Log steeping" });
    fireEvent.change(within(form).getByRole("textbox", { name: /^Tea/ }), {
      target: { value: "Synthetic Bud" },
    });
    const save = within(form).getByRole("button", { name: "Log steeping" });
    expect(save).toBeDisabled();
    fireEvent.click(within(form).getByLabelText(/^Category/));
    const option = await screen.findByRole("option", {
      name: "Synthetic black",
    });
    fireEvent.pointerDown(option);
    fireEvent.click(option);
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.submit(form.querySelector("form")!);
    await waitFor(() =>
      expect(asked(inputs("ranking.logExperience")[0])).toMatchObject({
        categoryId: black.categoryId,
      }),
    );
  });

  it("fills the form only from the photo still on screen", async () => {
    const photo = testShortcode("image", "synthetic label");
    const file = new File(["x"], "label.png", { type: "image/png" });
    vi.stubGlobal("fetch", async () => new Response(null, { status: 200 }));
    cleanups.push(() => vi.unstubAllGlobals());
    const reads: ((name: string) => void)[] = [];
    const { inputs } = renderProducts(
      { category: teaCategory, create: true },
      {
        "image.uploadImage": () => ({
          imageId: photo,
          uploadUrl: "https://storage.example.test/upload",
          key: "label.png",
          url: "https://storage.example.test/label.png",
        }),
        "image.markUploaded": () => uploadedImageRow(photo, file),
        "ai.identifyProduct": () =>
          new Promise<ProductIdentification>((resolve) => {
            reads.push((name) =>
              resolve({
                name,
                manufacturer: "Synthetic Garden",
                model: null,
                packageForm: null,
                size: null,
                attributes: [],
                confidence: "high",
                reasoning: "Printed",
              }),
            );
          }),
      },
    );
    const form = await screen.findByRole("dialog", { name: "Log steeping" });
    const name = () => within(form).getByRole("textbox", { name: /^Tea/ });
    const grower = () => within(form).getByRole("textbox", { name: "Grower" });
    const add = async (count: number) => {
      fireEvent.change(form.querySelector('input[type="file"]')!, {
        target: { files: [new File([file], file.name, { type: file.type })] },
      });
      await waitFor(() =>
        expect(inputs("ai.identifyProduct")).toHaveLength(count),
      );
    };
    await add(1);
    fireEvent.click(
      await within(form).findByRole("button", { name: "Remove photo" }),
    );
    expect(within(form).queryByText("Reading the photo…")).toBeNull();
    await act(async () => reads[0]?.("Synthetic Removed"));
    expect(name()).toHaveValue("");

    await add(2);
    await add(3);
    await act(async () => reads[1]?.("Synthetic Replaced"));
    expect(name()).toHaveValue("");
    fireEvent.change(name(), { target: { value: "Typed" } });
    await act(async () => reads[2]?.("Synthetic Current"));
    // The live read lands, but never over what the member typed.
    await waitFor(() => expect(grower()).toHaveValue("Synthetic Garden"));
    expect(name()).toHaveValue("Typed");
  });

  it("offers Undo only once there is a comparison", async () => {
    const compare = { category: teaCategory, pane: "compare" as const };
    const undo = () => screen.findByRole("button", { name: /^Undo/ });
    renderProducts(compare);
    expect(await undo()).toBeDisabled();
    cleanup();
    renderProducts(compare, {
      "ranking.nextMatch": () => ({
        ...match,
        stats: { ...match.stats, totalComparisons: 1 },
      }),
    });
    expect(await undo()).toBeEnabled();
  });
});
