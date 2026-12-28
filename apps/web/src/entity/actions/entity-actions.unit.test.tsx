import { computedFieldEnvelope } from "@cubby/schemas/field-envelope";
import { testShortcode } from "@cubby/schemas/testing";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, renderHook, screen } from "@testing-library/react";
import { fromPartial } from "@total-typescript/shoehorn";
import { type ReactNode, Suspense, startTransition, useState } from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { z } from "zod";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { metadataQueryClient } from "#web/tests/entity-metadata.ts";
import { EntityPaletteActionsHost } from "~/domains/command-menu/ui/entity-palette-actions";
import { installFeatures } from "~/domains/registry";
import type { EntityActionDefinition } from "~/entity/actions/entity-action-definition";
import { RelationScopeContext } from "~/entity/entity-detail/relation-scope";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import type { CubbyRow as Row } from "~/ui/data-ink/table/table-features";
import {
  DropdownMenu,
  DropdownMenuContent,
} from "~/ui/primitives/dropdown-menu";

import { VerbMenuItem } from "./action-verb-ui";
import type { ActionVerbId } from "./action-verbs";
import { useDismissEmailForPurchaseAction } from "./email-entity-actions";
import {
  defineEntityAction,
  lazyEntityActionModule,
} from "./entity-action-definition";
import type { EntityActionHandles } from "./entity-actions";
import {
  EntityActionButtons,
  preloadEntityActions,
  useEntityActions,
} from "./entity-actions";

installFeatures();

function entityProps(entity: "product" | "task") {
  return { entity };
}

interface TestRow {
  id: string;
}

const succeeds = async () => ({ success: true });

const stubHandles = (
  verb: ActionVerbId,
  run: EntityActionHandles["run"],
): EntityActionHandles => ({
  run,
  rowMenuItem: (row) => <span key={verb}>{`${verb}:${row.id}`}</span>,
  dialog: <span key={verb}>{`dialog:${verb}`}</span>,
});

/**
 * A registry written for the resolution rules rather than for whichever verbs
 * happen to be declared today, so these stay honest as the real registry fills
 * up. Injected through `useEntityActions`' test seam.
 */
const REGISTRY: readonly EntityActionDefinition[] = [
  defineEntityAction({
    verb: "addToInventory",
    entities: ["product"],
    arity: "both",
    use: () => stubHandles("addToInventory", succeeds),
  }),
  defineEntityAction({
    verb: "merge",
    entities: ["product", "vendor"],
    arity: "multi",
    use: () => stubHandles("merge", succeeds),
  }),
  defineEntityAction({
    verb: "discard",
    entities: ["product"],
    arity: "single",
    use: () => stubHandles("discard", succeeds),
  }),
  defineEntityAction({
    verb: "setStatus",
    entities: ["task"],
    arity: "both",
    surfaces: ["selection"],
    use: () => stubHandles("setStatus", succeeds),
  }),
  defineEntityAction({
    verb: "printLabels",
    entities: ["product"],
    arity: "both",
    // Nothing to run on this invocation — a surface that could not supply the
    // action's context.
    use: () => stubHandles("printLabels", null),
  }),
];

let metadataClient: QueryClient;
const metadataWrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={metadataClient}>{children}</QueryClientProvider>
);

const resolve = (entity: "product" | "vendor" | "task") =>
  renderHook(() => useEntityActions<TestRow>(entity, REGISTRY), {
    wrapper: metadataWrapper,
  }).result;

const rowMenuText = (
  rowMenuItems: (row: TestRow) => React.ReactNode,
  id: string,
) => render(<div>{rowMenuItems({ id })}</div>).container.textContent;

describe("useEntityActions", () => {
  beforeEach(async () => {
    metadataClient = await metadataQueryClient();
  });
  afterEach(() => metadataClient.clear());
  it("resolves only the verbs the entity declares", () => {
    const product = resolve("product");
    const vendor = resolve("vendor");

    expect(product.current.selectionActions.map((a) => a.id)).toEqual([
      "add-to-inventory",
      "merge",
    ]);
    expect(vendor.current.selectionActions.map((a) => a.id)).toEqual(["merge"]);
    expect(rowMenuText(vendor.current.rowMenuItems, "VEN-1")).toBe("");
  });

  // The guard the arity declaration exists for: a row-only verb reaching a
  // selection bar would run one product's ledger line against N products.
  it("keeps a single verb out of the selection bar", () => {
    const { current } = resolve("product");

    expect(current.selectionActions.map((a) => a.id)).not.toContain("discard");
    expect(rowMenuText(current.rowMenuItems, "PRD-1")).toContain(
      "discard:PRD-1",
    );
  });

  it("keeps a multi verb out of the row menu", () => {
    const { current } = resolve("product");

    expect(rowMenuText(current.rowMenuItems, "PRD-1")).not.toContain("merge:");
    expect(current.selectionActions.map((a) => a.id)).toContain("merge");
  });

  it("floors a multi verb at two rows, whatever it asked for", () => {
    const { current } = resolve("product");
    const byId = new Map(current.selectionActions.map((a) => [a.id, a]));

    expect(byId.get("merge")?.minSelection).toBe(2);
    expect(byId.get("add-to-inventory")?.minSelection).toBe(1);
  });

  it("honors surfaces: a selection-only verb never reaches the row menu", () => {
    const { current } = resolve("task");

    expect(current.selectionActions.map((a) => a.id)).toEqual(["set-status"]);
    expect(rowMenuText(current.rowMenuItems, "TSK-1")).toBe("");
  });

  it("normalizes selection metadata", () => {
    const run = vi.fn(succeeds);
    const registry: readonly EntityActionDefinition[] = [
      defineEntityAction({
        verb: "duplicate",
        entities: ["product"],
        arity: "single",
        surfaces: ["selection", "inspector"],
        group: "organize",
        priority: 20,
        placement: { selection: "overflow", inspector: "secondary" },
        preserveSelection: true,
        availability: ({ rows }) =>
          rows[0]?.id === "PRD-LOCKED"
            ? { status: "disabled", reason: "Already duplicated" }
            : { status: "available" },
        use: () => stubHandles("duplicate", run),
      }),
      defineEntityAction({
        verb: "markAsStock",
        entities: ["product"],
        arity: "both",
        surfaces: ["selection", "inspector"],
        group: "primary",
        priority: 200,
        use: () => stubHandles("markAsStock", run),
      }),
    ];

    const { result } = renderHook(
      () => useEntityActions<TestRow>("product", registry),
      { wrapper: metadataWrapper },
    );
    const [stock, duplicate] = result.current.selectionActionItems;

    expect(result.current.selectionActions.map((action) => action.id)).toEqual([
      "mark-as-stock",
      "duplicate",
    ]);
    expect(stock).toMatchObject({
      surface: "selection",
      group: "primary",
      priority: 200,
      placement: "primary",
      preserveSelection: false,
    });
    expect(duplicate).toMatchObject({
      surface: "selection",
      arity: "single",
      minSelection: 1,
      maxSelection: 1,
      group: "organize",
      priority: 20,
      placement: "overflow",
      preserveSelection: true,
    });
    expect(duplicate?.availability([{ id: "PRD-LOCKED" }])).toEqual({
      status: "disabled",
      reason: "Already duplicated",
    });
    expect(
      result.current.selectionActions[1]?.availability?.([
        fromPartial<Row<TestRow>>({ original: { id: "PRD-LOCKED" } }),
      ]),
    ).toEqual({
      status: "disabled",
      reason: "Already duplicated",
    });
    expect(result.current.selectionActions[1]?.maxSelection).toBe(1);
    expect(result.current.selectionActions[1]?.preserveSelection).toBe(true);
  });

  it("closes a verb the server refuses on every surface, and leaves an unanswered one open", () => {
    const registry: readonly EntityActionDefinition[] = [
      defineEntityAction({
        verb: "duplicate",
        entities: ["product"],
        arity: "both",
        surfaces: ["row", "selection", "detail", "inspector"],
        use: () => ({
          ...stubHandles("duplicate", succeeds),
          rowMenuItem: () => <VerbMenuItem verb="duplicate" />,
        }),
      }),
    ];
    const { result } = renderHook(
      () => useEntityActions<TestRow>("product", registry),
      { wrapper: metadataWrapper },
    );
    const refused = {
      id: "PRD-REFUSED",
      actions: [{ id: "duplicate", enabled: false, reason: "Set a brand." }],
    };
    const silent = { id: "PRD-SILENT" };
    const disabled = { status: "disabled", reason: "Set a brand." };
    const { current } = result;
    expect(current.detailActions[0]?.availability(refused)).toEqual(disabled);
    expect(current.inspectorActions[0]?.availability(refused)).toEqual(
      disabled,
    );
    expect(
      current.selectionActionItems[0]?.availability([silent, refused]),
    ).toEqual(disabled);
    expect(current.detailActions[0]?.availability(silent)).toEqual({
      status: "available",
    });
    render(
      <DropdownMenu open>
        <DropdownMenuContent>
          {current.rowMenuItems(refused)}
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    expect(
      screen.getByRole("menuitem", { name: /Duplicate, Set a brand\./u }),
    ).toHaveAttribute("aria-disabled", "true");
  });

  it("resolves inspector actions independently from detail actions", () => {
    const registry: readonly EntityActionDefinition[] = [
      defineEntityAction({
        verb: "duplicate",
        entities: ["product"],
        arity: "single",
        surfaces: ["inspector"],
        group: "organize",
        placement: { inspector: "secondary" },
        preserveSelection: true,
        use: () => stubHandles("duplicate", succeeds),
      }),
    ];

    const { result } = renderHook(
      () => useEntityActions<TestRow>("product", registry),
      { wrapper: metadataWrapper },
    );

    expect(result.current.detailActions).toEqual([]);
    expect(result.current.inspectorActions[0]).toMatchObject({
      id: "duplicate",
      verb: "duplicate",
      surface: "inspector",
      arity: "single",
      group: "organize",
      priority: 100,
      placement: "secondary",
      preserveSelection: true,
    });
  });

  it("drops a selection action with nothing to run, keeping its row entry", () => {
    const { current } = resolve("product");

    expect(current.selectionActions.map((a) => a.id)).not.toContain(
      "print-labels",
    );
    expect(rowMenuText(current.rowMenuItems, "PRD-1")).toContain(
      "printLabels:PRD-1",
    );
  });

  it("mounts one dialog per matching definition, arity notwithstanding", () => {
    const { current } = resolve("product");

    expect(render(<div>{current.dialogs}</div>).container.textContent).toBe(
      "dialog:addToInventorydialog:mergedialog:discarddialog:printLabels",
    );
  });

  // `entity` fixes which hooks run, so swapping it would reorder them.
  it("throws if the entity changes for a mounted component", () => {
    const initialProps = entityProps("product");
    const { rerender } = renderHook(
      ({ entity }: { entity: "product" | "task" }) =>
        useEntityActions<TestRow>(entity, REGISTRY),
      { initialProps, wrapper: metadataWrapper },
    );

    expect(() => rerender({ entity: "task" })).toThrow(
      /must be constant for a component instance/,
    );
  });

  it("replays lazy action hooks under concurrent rendering and resolves synchronously once preloaded", async () => {
    const firstModule = lazyEntityActionModule(() =>
      Promise.resolve().then(() => ({
        useFirst: (): EntityActionHandles => {
          const [label] = useState("first-ready");
          return {
            run: succeeds,
            rowMenuItem: () => null,
            dialog: <span>{label}</span>,
          };
        },
      })),
    );
    const secondModule = lazyEntityActionModule(() =>
      Promise.resolve().then(() => ({
        useSecond: (): EntityActionHandles => {
          const [label] = useState("second-ready");
          return {
            run: succeeds,
            rowMenuItem: () => null,
            dialog: <span>{label}</span>,
          };
        },
      })),
    );
    const lazyRegistry: readonly EntityActionDefinition[] = [
      defineEntityAction({
        verb: "addToInventory",
        entities: ["product"],
        arity: "both",
        ...firstModule((m) => m.useFirst),
      }),
      defineEntityAction({
        verb: "discard",
        entities: ["product"],
        arity: "single",
        ...secondModule((m) => m.useSecond),
      }),
    ];

    function Host() {
      const actions = useEntityActions<TestRow>("product", lazyRegistry);
      const [trailing] = useState("trailing-hook");
      return (
        <div>
          {actions.dialogs}
          <span>{trailing}</span>
        </div>
      );
    }

    using consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    const { rerender } = render(
      <Suspense fallback={<span>loading</span>}>{null}</Suspense>,
      { wrapper: metadataWrapper },
    );
    await act(async () => {
      startTransition(() => {
        rerender(
          <Suspense fallback={<span>loading</span>}>
            <Host />
          </Suspense>,
        );
      });
    });

    expect(await screen.findByText("first-ready")).toBeVisible();
    expect(screen.getByText("second-ready")).toBeVisible();
    expect(screen.getByText("trailing-hook")).toBeVisible();
    expect(consoleError).not.toHaveBeenCalled();

    // A fresh lazy module awaited via preloadEntityActions resolves
    // synchronously without a Suspense boundary.
    const preloadedModule = lazyEntityActionModule(() =>
      Promise.resolve({
        usePreloaded: (): EntityActionHandles => {
          const [label] = useState("preloaded-ready");
          return {
            run: succeeds,
            rowMenuItem: () => null,
            dialog: <span>{label}</span>,
          };
        },
      }),
    );
    const preloadedRegistry: readonly EntityActionDefinition[] = [
      defineEntityAction({
        verb: "addToInventory",
        entities: ["product"],
        arity: "both",
        ...preloadedModule((m) => m.usePreloaded),
      }),
    ];
    await preloadEntityActions("product", preloadedRegistry);
    const { result } = renderHook(
      () => useEntityActions<TestRow>("product", preloadedRegistry),
      { wrapper: metadataWrapper },
    );
    expect(
      render(<div>{result.current.dialogs}</div>).container.textContent,
    ).toBe("preloaded-ready");
  });

  it("isolates lazy action loading and entity switches inside EntityActionButtons", async () => {
    const harness = createEditorBrowserTestHarness();
    const recipeId = testShortcode("recipe", "REC-4K7M");
    const taskId = testShortcode("task", "TSK-4K7M");
    try {
      let view!: ReturnType<typeof render>;
      await act(async () => {
        view = render(
          <Suspense fallback={<span>outer-suspense</span>}>
            <div>detail-shell</div>
            <EntityActionButtons
              entity="recipe"
              record={{ id: recipeId, name: "Oatmeal" }}
            />
          </Suspense>,
          { wrapper: harness.wrapper },
        );
      });
      const { rerender } = view;

      expect(screen.getByText("detail-shell")).toBeVisible();
      expect(screen.queryByText("outer-suspense")).toBeNull();
      expect(
        await screen.findByRole("button", { name: /duplicate/i }),
      ).toBeVisible();

      await act(async () => {
        rerender(
          <Suspense fallback={<span>outer-suspense</span>}>
            <div>detail-shell</div>
            <EntityActionButtons
              entity="task"
              record={{ id: taskId, name: "Clean filter" }}
            />
          </Suspense>,
        );
      });

      expect(screen.getByText("detail-shell")).toBeVisible();
      expect(screen.queryByText("outer-suspense")).toBeNull();
      expect(
        await screen.findByRole("button", { name: /more actions/i }),
      ).toBeVisible();
    } finally {
      harness.dispose();
    }
  });

  it("keeps EntityPaletteActionsHost children mounted while lazy entity actions load", async () => {
    const harness = createEditorBrowserTestHarness();
    try {
      const { rerender } = render(
        <Suspense fallback={<span>outer-suspense</span>}>
          <EntityPaletteActionsHost entity={null}>
            {(actions) => (
              <div>
                <span>palette-input</span>
                <span>{`actions:${actions.map((a) => a.verb).join(",")}`}</span>
              </div>
            )}
          </EntityPaletteActionsHost>
        </Suspense>,
        { wrapper: harness.wrapper },
      );

      expect(screen.getByText("palette-input")).toBeVisible();
      expect(screen.getByText("actions:")).toBeVisible();

      await act(async () => {
        rerender(
          <Suspense fallback={<span>outer-suspense</span>}>
            <EntityPaletteActionsHost entity="product">
              {(actions) => (
                <div>
                  <span>palette-input</span>
                  <span>{`actions:${actions.map((a) => a.verb).join(",")}`}</span>
                </div>
              )}
            </EntityPaletteActionsHost>
          </Suspense>,
        );
      });

      // Resolving a lazy-action entity must not suspend the palette shell.
      expect(screen.getByText("palette-input")).toBeVisible();
      expect(screen.queryByText("outer-suspense")).toBeNull();
      expect(await screen.findByText(/actions:.*addToInventory/)).toBeVisible();

      // Clearing the typed shortcode hides the group while keeping the host mounted.
      rerender(
        <Suspense fallback={<span>outer-suspense</span>}>
          <EntityPaletteActionsHost entity={null}>
            {(actions) => (
              <div>
                <span>palette-input</span>
                <span>{`actions:${actions.map((a) => a.verb).join(",")}`}</span>
              </div>
            )}
          </EntityPaletteActionsHost>
        </Suspense>,
      );
      expect(screen.getByText("actions:")).toBeVisible();
    } finally {
      harness.dispose();
    }
  });
});

const relationScope = {
  source: "purchase",
  recordId: testShortcode("purchase", "PUR-4K7M"),
} as const;

it("offers Purchase dismissal from an Email's governed pair facts", () => {
  const harness = createBrowserTestHarness();
  const purchaseId = relationScope.recordId;
  const computed = (value: unknown) =>
    computedFieldEnvelope(z.unknown()).parse({
      current: {
        assignment: null,
        controls: { kind: "readonly", reason: "computed" },
      },
      result: {
        kind: "live",
        decision: {
          outcome: { kind: "value", value },
          provenance: { kind: "computed" },
        },
      },
    });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <harness.wrapper>
      <RelationScopeContext.Provider value={relationScope}>
        {children}
      </RelationScopeContext.Provider>
    </harness.wrapper>
  );
  const { result, unmount } = renderHook(useDismissEmailForPurchaseAction, {
    wrapper,
  });
  const emailRow = {
    id: testShortcode("email", "EML-4K7M"),
    checksum: "synthetic-checksum",
    fields: {
      ownedByViewer: computed(true),
      ledgerPartyName: computed("Synthetic member"),
      purchaseLinks: computed([
        {
          purchaseId,
          state: "suggested",
          choiceBasis: `v1:${"a".repeat(64)}`,
          accepted: false,
          changedSinceReview: false,
          replacesPurchaseIds: [],
          proposedBy: null,
          label: "Synthetic Purchase (Suggested)",
        },
      ]),
    },
  };
  try {
    expect(result.current.rowMenuItem(emailRow)).not.toBeNull();
  } finally {
    unmount();
    harness.dispose();
  }
});
