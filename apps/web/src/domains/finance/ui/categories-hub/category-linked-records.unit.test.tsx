import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { spendingClassificationReviewPreview } from "@cubby/schemas/spending-classification-review";
import { testShortcode } from "@cubby/schemas/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
import {
  getEntityListItemSchema,
  getEntityListOutputSchema,
} from "~/entity/model/read-schemas/list-contracts";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";

import { CategoryLinkedRecords } from "./category-linked-records";
import type { CategoryWorkspaceData } from "./use-category-workspace-data";

const expenseListItem = getEntityListItemSchema("expense");
const expenseListFields = entityFieldEnvelopeSchemas.expense.list.shape.fields;

let harness: ReturnType<typeof createEditorBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;

afterEach(() => {
  restore?.();
  restore = undefined;
  harness?.dispose();
  harness = undefined;
});

function makeWorkspace(): CategoryWorkspaceData {
  return fromPartial<CategoryWorkspaceData>({
    spendingById: new Map(),
    productById: new Map(),
    mappedCatRootsBySpending: new Map(),
  });
}

function makeExpenseRow(options: {
  id: ReturnType<typeof testShortcode<"expense">>;
  name: string;
  lineKind: "principal" | "tax" | "unclassified";
  spendingCategoryId: ReturnType<
    typeof testShortcode<"spendingCategory">
  > | null;
  assignmentKind: "value" | "inherit" | "none";
  editable?: boolean;
  resetAvailable?: boolean;
}) {
  const {
    id,
    name,
    lineKind,
    spendingCategoryId,
    assignmentKind,
    editable = true,
    resetAvailable = false,
  } = options;
  const spendingEnvelope = fieldValueFixture(
    expenseListFields.shape.spendingCategoryId,
    spendingCategoryId,
  );
  const assignment =
    assignmentKind === "value" && spendingCategoryId !== null
      ? ({
          kind: "value",
          value: spendingCategoryId,
          ownership: { kind: "record" },
        } as const)
      : assignmentKind === "none"
        ? ({ kind: "none" } as const)
        : ({ kind: "inherit" } as const);
  const controls = editable
    ? ({
        kind: "editable",
        canSetNone: false,
        canConfirm: false,
        reset: resetAvailable
          ? ({ kind: "available", preview: { kind: "not_loaded" } } as const)
          : ({ kind: "unavailable" } as const),
      } as const)
    : ({
        kind: "readonly",
        reason: lineKind === "principal" ? "computed" : "not_allowed",
      } as const);

  return mock(expenseListItem, {
    overrides: {
      id,
      name,
      date: "2026-09-01",
      cost: 12.34,
      fields: {
        lineKind: fieldValueFixture(expenseListFields.shape.lineKind, lineKind),
        spendingCategoryId: {
          ...spendingEnvelope,
          current: {
            ...spendingEnvelope.current,
            assignment,
            controls,
          },
        },
      },
    },
  });
}

async function renderLinkedRecords({
  rows,
  reclassifyOpen = false,
  initialTab,
  target = {
    spendingCategoryId: testShortcode("spendingCategory", "SPC-CAT1"),
  },
}: {
  rows: ReturnType<typeof makeExpenseRow>[];
  reclassifyOpen?: boolean;
} & Partial<
  Pick<
    React.ComponentProps<typeof CategoryLinkedRecords>,
    "initialTab" | "target"
  >
>) {
  harness = createEditorBrowserTestHarness();
  const previews: unknown[] = [];

  restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "entity.list") {
      const entity = (input as { entity?: string }).entity;
      if (entity === "expense") {
        return {
          ok: true,
          data: mock(getEntityListOutputSchema("expense"), {
            overrides: {
              items: rows.map((row) => ({ ...row, actions: [] })),
              meta: {
                hasNextPage: false,
                totalCount: rows.length,
                pageIndex: 0,
                pageSize: 12,
              },
            },
          }),
        };
      }
      return {
        ok: true,
        data: {
          items: [],
          meta: {
            hasNextPage: false,
            totalCount: 0,
            pageIndex: 0,
            pageSize: 12,
          },
        },
      };
    }
    if (operation === "entity.detail") return new Promise<never>(() => {});
    if (operation === "spendingClassification.preview") {
      const req = (input as { request: unknown }).request;
      previews.push(req);
      return {
        ok: true,
        data: mock(spendingClassificationReviewPreview, {
          overrides: {
            request: req as never,
            fingerprint: "a".repeat(64),
            expenseCount: rows.length,
            changedExpenseCount: 1,
            unpricedExpenseCount: 0,
            beforeUncategorizedExpenseCount: 0,
            afterUncategorizedExpenseCount: 0,
            categoryDeltas: [],
          },
        }),
      };
    }
    throw new Error(`Unexpected operation: ${operation}`);
  });

  const rootRoute = createRootRoute({
    component: () => (
      <CategoryLinkedRecords
        target={target}
        initialTab={initialTab}
        workspace={makeWorkspace()}
        reclassifyOpen={reclassifyOpen}
      />
    ),
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  const queryClient = harness.queryClient;

  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  return { previews };
}

describe("Categories Hub edit tab", () => {
  it.each([
    [
      { spendingCategoryId: testShortcode("spendingCategory", "SPC-CAT1") },
      "Loading Spending category policies…",
    ],
    [
      { productCategoryId: testShortcode("productCategory", "CAT-CAT1") },
      "Loading Item category mapping editor…",
    ],
  ])("opens with only one kind of category", async (target, loading) => {
    await renderLinkedRecords({ rows: [], initialTab: "edit", target });
    expect(await screen.findByText(loading)).toBeTruthy();
  });
});

describe("Categories Hub bulk expense review", () => {
  it("excludes non-principal and read-only lines and derives canReset from eligible rows", async () => {
    const spc = testShortcode("spendingCategory", "SPC-CAT1");
    const principalOverride = testShortcode("expense", "EXP-P001");
    const principalInherited = testShortcode("expense", "EXP-P002");
    const taxLine = testShortcode("expense", "EXP-T001");
    const readonlyPrincipal = testShortcode("expense", "EXP-R001");

    const { previews } = await renderLinkedRecords({
      rows: [
        makeExpenseRow({
          id: principalOverride,
          name: "Synthetic overridden item",
          lineKind: "principal",
          spendingCategoryId: spc,
          assignmentKind: "value",
          editable: true,
          resetAvailable: true,
        }),
        makeExpenseRow({
          id: principalInherited,
          name: "Synthetic inherited item",
          lineKind: "principal",
          spendingCategoryId: spc,
          assignmentKind: "inherit",
          editable: true,
          resetAvailable: false,
        }),
        makeExpenseRow({
          id: taxLine,
          name: "Synthetic sales tax",
          lineKind: "tax",
          spendingCategoryId: spc,
          assignmentKind: "inherit",
          editable: false,
          resetAvailable: false,
        }),
        makeExpenseRow({
          id: readonlyPrincipal,
          name: "Synthetic locked item",
          lineKind: "principal",
          spendingCategoryId: spc,
          assignmentKind: "value",
          editable: false,
          resetAvailable: false,
        }),
      ],
      reclassifyOpen: true,
    });

    expect(
      await screen.findByText("Skipping 2 non-principal or read-only lines."),
    ).toBeVisible();
    const previewButton = screen.getByRole("button", {
      name: "Preview historical impact",
    });
    expect(previewButton).toBeEnabled();
    fireEvent.click(previewButton);

    await waitFor(() => expect(previews).toHaveLength(1));
    expect(previews[0]).toEqual({
      action: "expenses",
      expenseIds: [principalOverride, principalInherited],
      spendingCategoryId: null,
    });
  });

  it("disables reset preview when no eligible row has a resettable override", async () => {
    const spc = testShortcode("spendingCategory", "SPC-CAT1");
    const inheritedLine = testShortcode("expense", "EXP-I001");
    const nonPrincipalOverride = testShortcode("expense", "EXP-T002");

    await renderLinkedRecords({
      rows: [
        makeExpenseRow({
          id: inheritedLine,
          name: "Synthetic inherited item",
          lineKind: "principal",
          spendingCategoryId: spc,
          assignmentKind: "inherit",
          editable: true,
          resetAvailable: false,
        }),
        makeExpenseRow({
          id: nonPrincipalOverride,
          name: "Synthetic legacy tax override",
          lineKind: "tax",
          spendingCategoryId: spc,
          assignmentKind: "value",
          editable: true,
          resetAvailable: true,
        }),
      ],
      reclassifyOpen: true,
    });

    expect(
      await screen.findByText(
        /Choose a spending category to preview the change\./,
      ),
    ).toBeVisible();
    expect(
      screen.getByText("Skipping 1 non-principal or read-only line."),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Preview historical impact" }),
    ).toBeDisabled();
  });

  it("handles slices with no eligible principal lines without launching an empty review", async () => {
    const spc = testShortcode("spendingCategory", "SPC-CAT1");
    const taxLine = testShortcode("expense", "EXP-T003");

    await renderLinkedRecords({
      rows: [
        makeExpenseRow({
          id: taxLine,
          name: "Synthetic tax line",
          lineKind: "tax",
          spendingCategoryId: spc,
          assignmentKind: "inherit",
          editable: false,
          resetAvailable: false,
        }),
      ],
      reclassifyOpen: true,
    });

    expect(
      await screen.findByText(
        "None of the shown lines are principal expenses that can be reclassified here.",
      ),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Preview historical impact" }),
    ).toBeNull();
  });
});
