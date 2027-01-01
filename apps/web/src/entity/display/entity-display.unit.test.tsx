import { emailPurchaseLink } from "@cubby/schemas/email-fields";
import type { Entity } from "@cubby/schemas/entity";
import { computedFieldEnvelope } from "@cubby/schemas/field-envelope";
import { QueryClientProvider } from "@tanstack/react-query";
import type { CellData } from "@tanstack/react-table";
import {
  cleanup,
  fireEvent,
  render as testingRender,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { z } from "zod";

import { metadataQueryClient } from "#web/tests/entity-metadata.ts";
import { installFeatures } from "~/domains/registry";
import {
  referenceTitleQueryOptions,
  type ReferenceTitle,
} from "~/entity/components/ref-link/reference-title";
import {
  EntityDisplayImagesProvider,
  entityDisplayImageKey,
} from "~/entity/entity-media/entity-display-images";
import { useStandardColumns } from "~/entity/hooks/use-standard-columns";
import { entityMetadata } from "~/entity/metadata";
import { ensureAllEntityWebPlugins } from "~/entity/plugin-registry";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
  type CubbyColumnDef,
} from "~/ui/data-ink/table/table-features";

import {
  createEntityDisplayColumns,
  editableFieldOverrides,
  EntityBasicInfo,
  renderCompactFieldValue,
  renderDetailFieldValue,
  renderSuggestedListFieldValue,
} from "./entity-display";

let queryClient: Awaited<ReturnType<typeof metadataQueryClient>>;
beforeEach(async () => {
  queryClient = await metadataQueryClient();
});
afterEach(() => {
  cleanup();
  queryClient.clear();
});

function MetadataProvider({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

function render(ui: ReactNode, options?: Parameters<typeof testingRender>[1]) {
  const BrowserWrapper = options?.wrapper;
  return testingRender(ui, {
    ...options,
    wrapper: ({ children }) =>
      BrowserWrapper ? (
        <BrowserWrapper>
          <MetadataProvider>{children}</MetadataProvider>
        </BrowserWrapper>
      ) : (
        <MetadataProvider>{children}</MetadataProvider>
      ),
  });
}

installFeatures();
await ensureAllEntityWebPlugins();

it("renders proposed text and None independently of the current resolved value", () => {
  const record = {
    id: "TSK-4K7M",
    trade: "plumbing",
    fields: {
      trade: {
        current: {
          assignment: { kind: "inherit" },
          controls: {
            kind: "editable",
            canSetNone: true,
            canConfirm: true,
            reset: { kind: "unavailable" },
          },
        },
        result: {
          kind: "live",
          decision: {
            outcome: { kind: "value", value: "plumbing" },
            provenance: { kind: "default", source: null },
          },
        },
      },
    },
  };
  const view = render(
    <>
      {renderSuggestedListFieldValue(
        queryClient,
        "task",
        record,
        "trade",
        "cabinetry",
        "Stale label",
      )}
    </>,
  );
  expect(screen.getByText("Cabinetry")).toBeVisible();
  expect(screen.queryByText("Plumbing")).toBeNull();
  view.rerender(
    <>
      {renderSuggestedListFieldValue(
        queryClient,
        "task",
        record,
        "trade",
        null,
        "Stale label",
      )}
    </>,
  );
  expect(screen.getByText("—")).toBeVisible();
  view.rerender(
    <>
      {renderSuggestedListFieldValue(
        queryClient,
        "task",
        record,
        "name",
        "Synthetic replacement",
      )}
    </>,
  );
  expect(screen.getByText("Synthetic replacement")).toBeVisible();
});

it("renders proposed multiple references without borrowing current nested records", async () => {
  const harness = createBrowserTestHarness();
  const proposedIds = ["TSK-4K7M", "TSK-7M4K"];
  for (const [index, id] of proposedIds.entries()) {
    queryClient.setQueryDefaults(
      referenceTitleQueryOptions("task", id).queryKey,
      { staleTime: Infinity },
    );
    const label: ReferenceTitle = {
      title: `Synthetic dependency ${index + 1}`,
      emoji: null,
      qualifier: null,
      fact: null,
    };
    queryClient.setQueryData(
      referenceTitleQueryOptions("task", id).queryKey,
      label,
    );
  }
  const record = {
    id: "TSK-2M4K",
    blockedByIds: ["TSK-3M4K"],
    blockedBy: [{ id: "TSK-3M4K", name: "Old dependency" }],
  };
  const view = render(
    <>
      {renderSuggestedListFieldValue(
        queryClient,
        "task",
        record,
        "blockedByIds",
        proposedIds,
      )}
    </>,
    { wrapper: harness.wrapper },
  );
  for (const [index, id] of proposedIds.entries()) {
    expect(
      await screen.findByRole("link", {
        name: `Synthetic dependency ${index + 1}`,
      }),
    ).toHaveAttribute("href", `/tasks/${id}`);
  }
  view.rerender(
    <>
      {renderSuggestedListFieldValue(
        queryClient,
        "task",
        record,
        "blockedByIds",
        [],
      )}
    </>,
  );
  expect(screen.getByText("—")).toBeVisible();
  expect(screen.queryByRole("link")).toBeNull();
  harness.dispose();
});

/**
 * Narrows a column's `cell` to a callable renderer taking the row and list actions —
 * every plain-scalar column `createEntityDisplayColumns` builds itself.
 * Generic over `TValue` (matching `CubbyColumnDef`'s own shape) so this can
 * be called from inside a `CubbyColumnCollection.visit()` callback, where a
 * column's `cell` is typed against that one call's own captured `TValue`
 * rather than the default `CellData` — see `materializeCubbyColumns`'s doc
 * in table-features.ts on why that capture can't be widened after the fact.
 */
type RowRenderContext<TRecord> = {
  row: { original: TRecord };
  table: { options: { meta?: { listActions?: readonly string[] } } };
};

function isRowRenderer<TRecord extends object, TValue extends CellData>(
  cell: CubbyColumnDef<TRecord, TValue>["cell"],
): cell is (context: RowRenderContext<TRecord>) => ReactNode {
  return typeof cell === "function";
}

function renderRowCell<TRecord extends object, TValue extends CellData>(
  cell: CubbyColumnDef<TRecord, TValue>["cell"],
  record: TRecord,
): ReactNode {
  if (!isRowRenderer<TRecord, TValue>(cell)) {
    throw new Error("Expected a row cell renderer.");
  }
  return cell({ row: { original: record }, table: { options: { meta: {} } } });
}

function fieldOf(entity: Entity, key: string) {
  const field = entityMetadata(queryClient, entity).fields.fields.find(
    (candidate) => candidate.key === key,
  );
  if (!field) throw new Error(`${entity}.${key} is not declared`);
  return field;
}

describe("declared entity displays", () => {
  it("shows missing Email relationships as Updating rather than an empty Purchase list", () => {
    const record = {
      id: "EML-4K7M",
      fields: {
        purchaseLinks: computedFieldEnvelope(
          z.array(emailPurchaseLink).nullable(),
        ).parse({
          current: {
            assignment: null,
            controls: { kind: "readonly", reason: "computed" },
          },
          result: { kind: "missing" },
        }),
      },
    };
    const columns = createEntityDisplayColumns(
      queryClient,
      "email",
      createCubbyColumnHelper<typeof record>(),
      undefined,
      { only: ["purchaseLinks"] },
    );
    const harness = createBrowserTestHarness();
    const [cell] = columns.visit((column) =>
      renderRowCell(column.cell, record),
    );
    const view = render(<>{cell}</>, { wrapper: harness.wrapper });
    expect(screen.getByText("Waiting for Cubby")).toBeInTheDocument();
    view.unmount();
    harness.dispose();
  });

  it("keeps allocated category links when the scalar resolution is null", () => {
    const harness = createBrowserTestHarness();
    const record = {
      id: "EXP-4K7M",
      lineKind: "shipping",
      spendingCategoryId: null,
      spendingCategoryName: null,
      fields: {
        spendingCategoryId: {
          current: {
            assignment: { kind: "inherit" },
            controls: { kind: "readonly", reason: "allocated" },
          },
          result: {
            kind: "live",
            decision: {
              outcome: { kind: "empty", reason: "mixed" },
              provenance: { kind: "allocated" },
            },
          },
        },
      },
      spendingCategoryAllocations: [
        {
          spendingCategoryId: "SPC-7M4K",
          spendingCategoryName: "Supplies",
          amount: 2,
          incomplete: false,
        },
        {
          spendingCategoryId: "SPC-4K7M",
          spendingCategoryName: "Services",
          amount: 3,
          incomplete: false,
        },
      ],
    };
    const view = render(
      <>
        {renderDetailFieldValue(
          queryClient,
          "expense",
          record,
          fieldOf("expense", "spendingCategoryId"),
        )}
      </>,
      { wrapper: harness.wrapper },
    );
    expect(screen.getByRole("link", { name: "Supplies" })).toHaveAttribute(
      "href",
      "/spending-categories/SPC-7M4K",
    );
    expect(screen.getByRole("link", { name: "Services" })).toHaveAttribute(
      "href",
      "/spending-categories/SPC-4K7M",
    );
    view.unmount();
    const save = vi.fn();
    const columns = createEntityDisplayColumns(
      queryClient,
      "expense",
      createCubbyColumnHelper<typeof record>(),
      undefined,
      { only: ["spendingCategoryId"], onSaveField: save },
    );
    const [projection] = columns.visit((column) => ({
      value: renderRowCell(column.cell, record),
    }));
    if (!projection) throw new Error("Missing allocated category column");
    render(<>{projection.value}</>, { wrapper: harness.wrapper });
    expect(screen.getByRole("link", { name: "Supplies" })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Edit spending category" }),
    ).toBeNull();
    expect(save).not.toHaveBeenCalled();
    harness.dispose();
  });

  it("displays Uncategorized for unset principal lines and inheriting fees, reserving Unclassified for unknown receipt roles", () => {
    const harness = createBrowserTestHarness();
    const categoryField = fieldOf("expense", "spendingCategoryId");
    const principalUnset = {
      id: "EXP-5M2K",
      lineKind: "principal",
      spendingCategoryId: null,
      spendingCategoryName: null,
      fields: {
        spendingCategoryId: {
          current: {
            assignment: { kind: "inherit" },
            controls: { kind: "editable" },
          },
          result: {
            kind: "live",
            decision: {
              outcome: { kind: "empty", reason: "unset" },
              provenance: { kind: "none" },
            },
          },
        },
      },
    };
    const inheritingFee = {
      id: "EXP-6N3P",
      lineKind: "fee",
      spendingCategoryId: null,
      spendingCategoryName: null,
      fields: {
        spendingCategoryId: {
          current: {
            assignment: { kind: "inherit" },
            controls: { kind: "readonly", reason: "allocated" },
          },
          result: {
            kind: "live",
            decision: {
              outcome: { kind: "empty", reason: "unset" },
              provenance: { kind: "allocated" },
            },
          },
        },
      },
      spendingCategoryAllocations: [
        {
          spendingCategoryId: null,
          spendingCategoryName: null,
          amount: 4.5,
          incomplete: true,
        },
      ],
    };
    const unknownReceiptRole = {
      id: "EXP-7Q4R",
      lineKind: "unclassified",
      spendingCategoryId: null,
      spendingCategoryName: null,
      fields: {
        spendingCategoryId: {
          current: {
            assignment: { kind: "inherit" },
            controls: { kind: "editable" },
          },
          result: {
            kind: "live",
            decision: {
              outcome: { kind: "empty", reason: "unset" },
              provenance: { kind: "none" },
            },
          },
        },
      },
    };

    const view = render(
      <>
        <div data-testid="principal-list">
          {renderCompactFieldValue(
            queryClient,
            "expense",
            principalUnset,
            categoryField,
          )}
        </div>
        <div data-testid="fee-list">
          {renderCompactFieldValue(
            queryClient,
            "expense",
            inheritingFee,
            categoryField,
          )}
        </div>
        <div data-testid="fee-detail">
          {renderDetailFieldValue(
            queryClient,
            "expense",
            inheritingFee,
            categoryField,
          )}
        </div>
        <div data-testid="unclassified-list">
          {renderCompactFieldValue(
            queryClient,
            "expense",
            unknownReceiptRole,
            categoryField,
          )}
        </div>
      </>,
      { wrapper: harness.wrapper },
    );
    expect(screen.getByTestId("principal-list")).toHaveTextContent(
      "Uncategorized",
    );
    expect(screen.getByTestId("fee-list")).toHaveTextContent("Uncategorized");
    expect(screen.getByTestId("fee-detail")).toHaveTextContent(
      "Uncategorized · $4.50",
    );
    expect(screen.getByTestId("unclassified-list")).toHaveTextContent(
      "Unclassified",
    );
    view.unmount();
    harness.dispose();
  });
  it("links shortcodes in editable product notes beside a working edit control", async () => {
    const overrides = editableFieldOverrides(
      queryClient,
      "product",
      { id: "PRD-4K7M", notes: "Neck label: IMG-4S9Q" },
      ["notes"],
      vi.fn().mockResolvedValue(undefined),
    );
    const notes = overrides.notes;
    if (!notes) throw new Error("Product notes override is missing");
    const harness = createBrowserTestHarness();
    queryClient.setQueryData(
      referenceTitleQueryOptions("image", "IMG-4S9Q").queryKey,
      (): ReferenceTitle => ({
        title: "Neck label photo",
        emoji: null,
        qualifier: null,
        fact: null,
      }),
    );
    render(<>{notes().value}</>, { wrapper: harness.wrapper });

    const link = await screen.findByRole("link", { name: "Neck label photo" });
    expect(link).toHaveAttribute("href", "/images/IMG-4S9Q");
    expect(link.closest("button")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Edit value" }));
    expect(await screen.findByRole("textbox")).toHaveValue(
      "Neck label: IMG-4S9Q",
    );
    harness.dispose();
  });
  it("edits a transported Date timestamp and shows it as a date, not ISO text", () => {
    const lastSeenAt = new Date("2026-03-04T05:06:07.000Z");
    const overrides = editableFieldOverrides(
      queryClient,
      "deviceInstall",
      { id: "DVI-4K7M", lastSeenAt },
      ["lastSeenAt"],
      vi.fn().mockResolvedValue(undefined),
    );
    const lastSeen = overrides.lastSeenAt;
    if (!lastSeen)
      throw new Error("Device install last seen override is missing");
    const harness = createBrowserTestHarness();
    const view = render(<>{lastSeen().value}</>, { wrapper: harness.wrapper });

    expect(view.container).not.toHaveTextContent("2026-03-04T05:06:07");
    expect(view.container.querySelector("time, button")).not.toBeNull();
    view.unmount();
    harness.dispose();
  });
  it("formats purchase expense totals as money despite floating point residue", () => {
    const field = entityMetadata(queryClient, "purchase").fields.fields.find(
      (field) => field.key === "expenseTotal",
    )!;
    render(
      <>
        {renderDetailFieldValue(
          queryClient,
          "purchase",
          { expenseTotal: 12.299999999999 },
          field,
        )}
      </>,
    );
    expect(screen.getByText("$12.30")).toBeVisible();
  });
  it("prints the server-composed text a structured detail field declares, line breaks kept", () => {
    // Account cards are an array of objects; the server words them, so the
    // detail row never restates the structure (`display.detailLabelPath`).
    const field = fieldOf("financialAccount", "cardNumbers");
    const { container } = render(
      <>
        {renderDetailFieldValue(
          queryClient,
          "financialAccount",
          {
            cardNumbers: [{ last4: "1234" }],
            cardNumbersLabel: "•••• 1234 · primary\n•••• 9876 · wallet token",
          },
          field,
        )}
      </>,
    );
    expect(container.textContent).toBe(
      "•••• 1234 · primary\n•••• 9876 · wallet token",
    );
    expect(container.firstElementChild).toHaveClass("whitespace-pre-line");
  });

  // History rows must retain a navigable party and date context instead of flattening to text.
  it("links each dated party from server-composed history rows", () => {
    const harness = createBrowserTestHarness();
    render(
      <>
        {renderDetailFieldValue(
          queryClient,
          "financialAccount",
          {
            identity: { kind: "credit_card" },
            authorizedUserItems: [
              {
                entity: "ledgerParty",
                id: "LPY-4K7M",
                title: "Morgan",
                subtitle: "2023-12-27 → …",
                trailing: null,
              },
              {
                entity: "ledgerParty",
                id: "LPY-7K4M",
                title: "Alex",
                subtitle: "… → 2023-12-26",
                trailing: null,
              },
            ],
          },
          fieldOf("financialAccount", "authorizedUsers"),
        )}
      </>,
      { wrapper: harness.wrapper },
    );
    expect(screen.getByRole("link", { name: "Morgan" })).toHaveAttribute(
      "href",
      "/ledger-parties/LPY-4K7M",
    );
    expect(screen.getByRole("link", { name: "Alex" })).toHaveAttribute(
      "href",
      "/ledger-parties/LPY-7K4M",
    );
    expect(screen.getByText("2023-12-27 → …")).toBeVisible();
    expect(screen.getByText("… → 2023-12-26")).toBeVisible();
    harness.dispose();
  });

  it("explains missing scalar and structured detail values", () => {
    const field = fieldOf("financialAccount", "sourceAliases");
    render(
      <>
        {renderDetailFieldValue(
          queryClient,
          "financialAccount",
          { sourceAliases: [], sourceAliasesLabel: null },
          field,
        )}
      </>,
    );
    expect(screen.queryByText("[]")).toBeNull();
    expect(screen.getByText("Not recorded")).toBeVisible();
  });

  it("retains an inapplicable unit-price field with the server explanation", () => {
    render(
      <>
        {renderDetailFieldValue(
          queryClient,
          "product",
          {
            unitPriceDetailLabel:
              "Not applicable: service charges have no comparable unit.",
          },
          fieldOf("product", "unitPrice"),
        )}
      </>,
    );
    expect(
      screen.getByText(
        "Not applicable: service charges have no comparable unit.",
      ),
    ).toBeVisible();
  });

  it("reads a recipe's source URL and yield through their declared paths and formats", () => {
    render(
      <>
        {renderDetailFieldValue(
          queryClient,
          "recipe",
          { meta: { url: "https://recipes.example.test/soup" } },
          fieldOf("recipe", "meta"),
        )}
        {renderDetailFieldValue(
          queryClient,
          "recipe",
          { yield: { value: 4, unit: "serving" } },
          fieldOf("recipe", "yield"),
        )}
      </>,
    );
    expect(
      screen.getByRole("link", { name: /recipes\.example\.test/ }),
    ).toHaveAttribute("href", "https://recipes.example.test/soup");
    expect(screen.getByText(/4/)).toBeVisible();
  });
  it("renders declared scalar detail fields with specialized values and actions", () => {
    render(
      <EntityBasicInfo
        entity="ledgerParty"
        fields={["name", "kind", "notes"]}
        record={{ name: "Guest fixture", kind: "guest", notes: null }}
        overrides={{
          kind: (record) => ({
            value: <strong>{record.kind.toUpperCase()}</strong>,
            filterAction: <button type="button">Filter guests</button>,
          }),
        }}
        actions={<button type="button">Edit party</button>}
      />,
    );
    expect(screen.getByText("Name")).toBeInTheDocument();
    expect(screen.getByText("Guest fixture")).toBeInTheDocument();
    expect(screen.getByText("GUEST").tagName).toBe("STRONG");
    expect(screen.getByText("Notes")).toBeInTheDocument();
    expect(screen.getByText("Not recorded")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Filter guests" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Edit party" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Created At")).not.toBeInTheDocument();
  });

  it("leads manifest reference links with the target's identity mark", () => {
    const harness = createBrowserTestHarness();
    render(
      <EntityDisplayImagesProvider
        refs={[]}
        seeded={{
          [entityDisplayImageKey({
            entityKind: "product",
            entityId: "PRD-TEST",
          })]: { url: "https://images.example/product.jpg" },
          [entityDisplayImageKey({
            entityKind: "ledgerParty",
            entityId: "LPY-TEST",
          })]: null,
        }}
      >
        <EntityBasicInfo
          entity="device"
          fields={["productId", "ledgerPartyId"]}
          cohortLinks={false}
          record={{
            productId: "PRD-TEST",
            productName: "Synthetic drill",
            ledgerPartyId: "LPY-TEST",
            ledgerPartyName: "Synthetic member",
          }}
        />
      </EntityDisplayImagesProvider>,
      { wrapper: harness.wrapper },
    );

    expect(
      screen
        .getByRole("link", { name: "Synthetic drill" })
        .querySelector("img"),
    ).toHaveAttribute("src", "https://images.example/product.jpg");
    // A person leads with their initials disc instead of an image or icon.
    const party = screen.getByRole("link", { name: "Synthetic member" });
    expect(party.querySelector("img")).toBeNull();
    expect(party.querySelector("[data-person-avatar]")).toHaveTextContent("SM");
    harness.dispose();
  });

  it("preserves false and zero as visible values", () => {
    const { rerender } = render(
      <EntityBasicInfo
        entity="ingredient"
        record={{
          name: "Salt fixture",
          aliases: [],
          naKinds: [],
          usuallyOnHand: false,
        }}
      />,
    );
    expect(screen.getByText("No")).toBeInTheDocument();
    rerender(
      <EntityBasicInfo
        entity="vendor"
        record={{ name: "Vendor fixture", purchaseCount: 0, spend: 0 }}
      />,
    );
    // `spend` declares `format: signedCurrency`, which the detail honours.
    expect(screen.getByText("0")).toBeInTheDocument();
    expect(screen.getByText("$0")).toBeInTheDocument();
  });

  it("places a Purchase's own identity before embedded relation facts", () => {
    type PurchaseRow = {
      id: string;
      displayName: string;
      displayImages?: [];
      vendorName: string | null;
      displayLabel: string | null;
      date: string;
      statedTotal: number | null;
    };
    const helper = createCubbyColumnHelper<PurchaseRow>();
    const declared = createEntityDisplayColumns(
      queryClient,
      "purchase",
      helper,
      undefined,
      {
        only: ["vendorId", "displayLabel", "date", "statedTotal"],
      },
    );
    const { result } = renderHook(
      () =>
        useStandardColumns({
          entity: "purchase",
          columnHelper: helper,
          customColumns: declared,
          filters: [],
          enableRowSelection: false,
          mappingsMap: null,
          hasUnitMappings: false,
        }),
      { wrapper: MetadataProvider },
    );
    const ids = result.current.visit((column) => column.id);
    expect(ids.indexOf("displayName")).toBeLessThan(
      ids.indexOf("machineryStage"),
    );
    expect(ids.indexOf("machineryStage")).toBeLessThan(ids.indexOf("vendorId"));
  });

  it("attaches reference provenance to declared specialized columns", () => {
    const helper = createCubbyColumnHelper<{
      fromPartyId: string;
      toPartyId: string;
    }>();
    const columns = createEntityDisplayColumns(
      queryClient,
      "ledgerTransfer",
      helper,
      createCubbyColumnCollection((add) => {
        for (const id of [
          "fromPartyId",
          "toPartyId",
          "evidenceTransactionIds",
        ]) {
          add(helper.display({ id, header: "Specialized", cell: () => null }));
        }
      }),
    );
    expect(columns.visit((column) => column.id)).toContain(
      "evidenceTransactionIds",
    );
    const evidenceProvenance = columns
      .visit((column) =>
        column.id === "evidenceTransactionIds"
          ? column.meta?.provenance
          : undefined,
      )
      .find((provenance) => provenance !== undefined);
    expect(evidenceProvenance).toEqual({
      kind: "reference",
      sources: [
        { entity: "financialTransaction", label: null, relation: null },
      ],
    });
  });
});

/**
 * Every enum field reads one roster (`enumFieldOptions`) on every surface:
 * a read-only list cell (no `onSaveField` — the embedded relation table's
 * path) and the detail value both show the rich label in a pill, whether the
 * label comes from the rich `ENTITY_SELECT_OPTIONS` table (task, expense,
 * image — image declares no `control` at all) or from static
 * `control.options` (planting). Regression: relation tables and hero chips
 * used to print the raw stored value (`not_started`, `principal`).
 */
describe("generic enum fields", () => {
  const rows: {
    entity: Entity;
    key: string;
    raw: string;
    label: string;
  }[] = [
    { entity: "task", key: "status", raw: "not_started", label: "Not started" },
    {
      entity: "expense",
      key: "lineKind",
      raw: "principal",
      label: "Item or service",
    },
    { entity: "planting", key: "status", raw: "growing", label: "Growing" },
    { entity: "image", key: "status", raw: "UPLOADED", label: "Uploaded" },
    // A stored value the roster forgot prints itself, never "—".
    { entity: "task", key: "status", raw: "zzz", label: "zzz" },
  ];

  it.each(rows)(
    "$entity.$key renders $raw as the pill $label on list and detail",
    ({ entity, key, raw, label }) => {
      const record = { id: `${entity}-1`, [key]: raw };
      const helper = createCubbyColumnHelper<typeof record>();
      const columns = createEntityDisplayColumns(
        queryClient,
        entity,
        helper,
        undefined,
        {
          only: [key],
        },
      );
      const [listCell] = columns.visit((column) =>
        renderRowCell(column.cell, record),
      );
      const { unmount } = render(<>{listCell}</>);
      expect(screen.getByText(label)).toBeVisible();
      // Exactly one rendering: the label replaces the raw value rather than
      // sitting beside it (the unknown-value row keeps them equal).
      expect(
        screen.getAllByText(new RegExp(`^(${label}|${raw})$`)),
      ).toHaveLength(1);
      unmount();

      render(
        <>
          {renderDetailFieldValue(
            queryClient,
            entity,
            record,
            fieldOf(entity, key),
          )}
        </>,
      );
      expect(screen.getByText(label)).toBeVisible();
    },
  );

  it("saves an editable pick through onSaveField, and clears only a nullable enum", async () => {
    const record = { id: "task-1", status: "not_started", trade: "plumbing" };
    const helper = createCubbyColumnHelper<typeof record>();
    const onSaveField = vi.fn().mockResolvedValue(undefined);
    const columns = createEntityDisplayColumns(
      queryClient,
      "task",
      helper,
      undefined,
      {
        only: ["status", "trade"],
        onSaveField,
      },
    );
    const [statusCell, tradeCell] = columns.visit((column) =>
      renderRowCell(column.cell, record),
    );
    // `trade` declares `control.suggest`, so its open editor reads Cubby's
    // stored guess, which queries — hence the harness.
    const harness = createBrowserTestHarness();

    const status = render(<>{statusCell}</>, { wrapper: harness.wrapper });
    fireEvent.click(screen.getByRole("button"));
    fireEvent.click(await screen.findByRole("option", { name: "Done" }));
    await waitFor(() => {
      expect(onSaveField).toHaveBeenCalledWith(record, "status", "done");
    });
    // `status` is required: no clear affordance.
    expect(
      screen.queryByRole("button", { name: /^Clear/i, hidden: true }),
    ).toBeNull();
    status.unmount();

    render(<>{tradeCell}</>, { wrapper: harness.wrapper });
    fireEvent.click(screen.getByRole("button"));
    await screen.findByRole("option", { name: "Plumbing" });
    // `trade` is nullable (reset to inherited): the clear affordance shows.
    expect(
      screen.getByRole("button", { name: /^Clear/i, hidden: true }),
    ).toBeInTheDocument();
    // An open list editor never asks the model live; a saved record's guess is
    // a stored read.
    expect(
      harness.queryClient
        .getQueryCache()
        .findAll()
        .filter((query) =>
          JSON.stringify(query.queryKey).includes("suggestFields"),
        ),
    ).toHaveLength(0);
    harness.dispose();
  });
});

it("opens an inherited scalar from stored intent and clears its explicit override", async () => {
  const harness = createBrowserTestHarness();
  const record = {
    id: "TSK-4K7M",
    trade: null,
    fields: {
      trade: {
        current: {
          assignment: { kind: "inherit" },
          controls: {
            kind: "editable",
            canSetNone: true,
            canConfirm: true,
            reset: { kind: "unavailable" },
          },
        },
        result: {
          kind: "live",
          decision: {
            outcome: { kind: "value", value: "plumbing" },
            provenance: { kind: "default", source: null },
          },
        },
      },
    },
  };
  const save = vi.fn(async () => {});
  const explicit = {
    ...record,
    fields: {
      trade: {
        ...record.fields.trade,
        current: {
          assignment: {
            kind: "value",
            value: "plumbing",
            ownership: { kind: "record" },
          },
          controls: {
            kind: "editable",
            canSetNone: true,
            canConfirm: false,
            reset: { kind: "available", preview: { kind: "not_loaded" } },
          },
        },
      },
    },
  };
  const cellFor = (row: typeof record | typeof explicit) =>
    createEntityDisplayColumns(
      queryClient,
      "task",
      createCubbyColumnHelper<typeof record | typeof explicit>(),
      undefined,
      {
        only: ["trade"],
        onSaveField: save,
      },
    ).visit((column) => renderRowCell(column.cell, row))[0];
  const view = render(<>{cellFor(record)}</>, { wrapper: harness.wrapper });
  expect(screen.getByRole("button")).toHaveTextContent("Plumbing");
  fireEvent.click(screen.getByRole("button"));
  fireEvent.click(await screen.findByRole("option", { name: "Plumbing" }));
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith(record, "trade", "plumbing"),
  );
  view.rerender(<>{cellFor(explicit)}</>);
  fireEvent.click(screen.getByRole("button"));
  fireEvent.click(
    await screen.findByRole("button", { name: /^Clear/i, hidden: true }),
  );
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith(explicit, "trade", null),
  );
  view.unmount();
  harness.dispose();
});

// An inherited nullable checkbox displays the resolved value without writing
// it until the person changes it; clearing an override restores inheritance.
it("reads the effective inherited yes or no, edits it and restores the nullable override", async () => {
  const harness = createBrowserTestHarness();
  const record = {
    id: "PRD-4K7M",
    stockTracked: null,
    fields: {
      stockTracked: {
        current: {
          assignment: { kind: "inherit" },
          controls: {
            kind: "editable",
            canSetNone: true,
            canConfirm: true,
            reset: { kind: "unavailable" },
          },
        },
        result: {
          kind: "live",
          decision: {
            outcome: { kind: "value", value: true },
            provenance: { kind: "default", source: null },
          },
        },
      },
    },
  };
  const save = vi.fn(async () => undefined);
  const overrides = editableFieldOverrides(
    queryClient,
    "product",
    record,
    ["stockTracked"],
    save,
  );
  const view = render(<>{overrides.stockTracked!().value}</>, {
    wrapper: harness.wrapper,
  });
  fireEvent.click(screen.getByRole("button", { name: "Yes" }));
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("option", { name: "No" }));
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith({
      id: record.id,
      data: { stockTracked: false },
    }),
  );
  const explicit = {
    ...record,
    stockTracked: false,
    fields: {
      stockTracked: {
        ...record.fields.stockTracked,
        current: {
          assignment: {
            kind: "value",
            value: false,
            ownership: { kind: "record" },
          },
          controls: {
            kind: "editable",
            canSetNone: true,
            canConfirm: false,
            reset: { kind: "available", preview: { kind: "not_loaded" } },
          },
        },
        result: {
          kind: "live",
          decision: {
            outcome: { kind: "value", value: false },
            provenance: { kind: "own", ownership: { kind: "record" } },
          },
        },
      },
    },
  };
  const explicitOverrides = editableFieldOverrides(
    queryClient,
    "product",
    explicit,
    ["stockTracked"],
    save,
  );
  view.rerender(<>{explicitOverrides.stockTracked!().value}</>);
  fireEvent.click(screen.getByRole("button", { name: "Let Cubby decide" }));
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith({
      id: record.id,
      data: { stockTracked: null },
    }),
  );
  const undecided = {
    ...record,
    fields: {
      stockTracked: {
        ...record.fields.stockTracked,
        result: {
          kind: "live",
          decision: {
            outcome: { kind: "empty", reason: "unset" },
            provenance: null,
          },
        },
      },
    },
  };
  const undecidedOverrides = editableFieldOverrides(
    queryClient,
    "product",
    undecided,
    ["stockTracked"],
    save,
  );
  view.rerender(<>{undecidedOverrides.stockTracked!().value}</>);
  expect(screen.getByRole("button", { name: "Undecided" })).toBeVisible();
  harness.dispose();
});

it.each(["network", "primaryCardholderId"])(
  "makes an inapplicable account %s read-only on list and detail",
  async (key) => {
    const record = {
      id: "synthetic-account",
      identity: { kind: "bank_account" },
      network: null,
      primaryCardholderId: null,
    };
    const field = fieldOf("financialAccount", key);
    const view = render(
      <>
        {renderDetailFieldValue(queryClient, "financialAccount", record, field)}
      </>,
    );
    const dash = screen.getByRole("note", {
      name: "Not applicable. Only applies to credit-card accounts. Leave this field out of the update for other accounts.",
    });
    expect(dash).toHaveAttribute("tabindex", "0");
    expect(screen.queryByRole("button")).toBeNull();
    view.unmount();
    const helper = createCubbyColumnHelper<typeof record>();
    const overrides = createCubbyColumnCollection<typeof record>((add) =>
      add(
        helper.display({
          id: key,
          cell: () => <button type="button">Edit</button>,
        }),
      ),
    );
    const columns = createEntityDisplayColumns(
      queryClient,
      "financialAccount",
      helper,
      overrides,
      { only: [key] },
    );
    const [projection] = columns.visit((column) => ({
      value: renderRowCell(column.cell, record),
    }));
    if (!projection) throw new Error("Expected account field column");
    render(<>{projection.value}</>);
    expect(screen.getByRole("note")).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
  },
);
