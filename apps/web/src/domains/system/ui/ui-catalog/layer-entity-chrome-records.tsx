import { cookbookShortcode, priceShortcode } from "@cubby/schemas/identifiers";
import type { StructuredValueSchema } from "@cubby/schemas/structured-value-schema";
import { dataTypeLabel, type DataType } from "@cubby/schemas/usda-food";
import type { OrderScope } from "@cubby/schemas/values/filter";
import type { WorkAction } from "@cubby/schemas/work-queue";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { RowSelectionState } from "@tanstack/react-table";
import { type ReactNode, useMemo, useState } from "react";
import { type FieldValues, useForm } from "react-hook-form";

import {
  VerbButton,
  VerbMenuItem,
  VerbRefusalProvider,
} from "~/entity/actions/action-verb-ui";
import { OrderScopePicker } from "~/entity/components/order-scope-picker";
import { ProductExternalIds } from "~/entity/components/product-external-ids";
import { ProductGtin } from "~/entity/components/product-gtin";
import { ProjectSiteList } from "~/entity/components/project-sites";
import type { ReferenceTitle } from "~/entity/components/ref-link/reference-title";
import { TagPills } from "~/entity/components/tag-pills";
import { ProductCostValue } from "~/entity/display/product-cost-value";
import { OptionSelectField } from "~/entity/editing/option-select-field";
import { StructuredValueFieldCore } from "~/entity/editing/structured-value-field-core";
import {
  EntityDisplayImagesProvider,
  entityDisplayImageKey,
} from "~/entity/entity-media/entity-display-images";
import {
  PhotoGrid,
  type PhotoGridImage,
} from "~/entity/entity-media/photo-grid";
import { entityPreviewQueryOptions } from "~/entity/entity-query";
import { ListBulkActionBar } from "~/entity/hooks/use-list-bulk-actions";
import {
  DetailPagePending,
  RoutePending,
} from "~/entity/navigation/route-pending";
import { NutrientsSummary } from "~/entity/presentation/nutrients-summary";
import { RecipeSourceLink } from "~/entity/presentation/recipe-source";
import { SearchShortcode } from "~/entity/presentation/search-facts";
import { MatchSnippet } from "~/entity/presentation/search-utils";
import { LinkedRecordLead } from "~/entity/preview/linked-record-context";
import { PreviewQuery } from "~/entity/preview/preview-query";
import { MarkdownText } from "~/entity/prose/markdown";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { WorkActionDialogTrigger } from "~/entity/work-queue/work-actions";
import { UsdaDataTypeDot } from "~/lib/usda-data-type";
import { DenseCellContext } from "~/ui/data-ink/stacked-value";
import type { BulkActionsConfig } from "~/ui/data-ink/table/bulk-actions.types";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { useBulkActions } from "~/ui/data-ink/table/use-bulk-actions";
import { useLocalTable } from "~/ui/data-ink/table/use-local-table";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";
import { Overlay } from "~/ui/surfaces/overlay";
import { Panel } from "~/ui/surfaces/panel";

import {
  SAMPLE_IMAGE_URL,
  type UiFixture,
  useFixture,
} from "./sandbox-context";
import { Demo } from "./specimen-kit";

function interceptLinks(event: React.MouseEvent) {
  if (event.target instanceof Element && event.target.closest("a")) {
    event.preventDefault();
  }
}

const READONLY_CONTROL = {
  assignment: null,
  controls: { kind: "readonly", reason: "computed" },
} as const;

function liveEnvelope<T>(value: T) {
  return {
    current: READONLY_CONTROL,
    result: {
      kind: "live" as const,
      decision: {
        outcome: { kind: "value" as const, value },
        provenance: { kind: "computed" as const },
      },
    },
  };
}

/**
 * Isolated query cache seeded with synthetic entity titles, previews, images
 * and duplicate-compare records so entity specimens never trigger network calls.
 */
export function SeededEntityQueryScope({ children }: { children: ReactNode }) {
  const f = useFixture();
  const client = useMemo(() => createSeededQueryClient(f), [f]);
  const seededImages = {
    [entityDisplayImageKey({ entityKind: "product", entityId: f.productCode })]:
      { url: SAMPLE_IMAGE_URL },
    [entityDisplayImageKey({ entityKind: "product", entityId: "PRD-9N4T" })]:
      null,
    [entityDisplayImageKey({ entityKind: "vendor", entityId: f.vendorCode })]: {
      url: SAMPLE_IMAGE_URL,
    },
    [entityDisplayImageKey({ entityKind: "recipe", entityId: f.recipeCode })]:
      null,
    [entityDisplayImageKey({ entityKind: "location", entityId: "LOC-3H8N" })]:
      null,
    [entityDisplayImageKey({ entityKind: "location", entityId: "LOC-8P2M" })]:
      null,
    [entityDisplayImageKey({ entityKind: "project", entityId: "PRJ-2K8D" })]:
      null,
    [entityDisplayImageKey({ entityKind: "purchase", entityId: "PUR-8B2C" })]:
      null,
    [entityDisplayImageKey({
      entityKind: "productCategory",
      entityId: "CAT-6M3R",
    })]: null,
    [entityDisplayImageKey({
      entityKind: "ledgerParty",
      entityId: "LPY-2D9F",
    })]: null,
  };

  return (
    <QueryClientProvider client={client}>
      <EntityDisplayImagesProvider refs={[]} seeded={seededImages}>
        {children}
      </EntityDisplayImagesProvider>
    </QueryClientProvider>
  );
}

function createSeededQueryClient(f: UiFixture) {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: Infinity,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
        retry: false,
      },
    },
  });

  client.setQueryData(
    entityPreviewQueryOptions("product", f.productCode).queryKey,
    {
      id: f.productCode,
      name: f.productName,
      brandName: "Koroneiki Grove",
      displayImages: [{ url: SAMPLE_IMAGE_URL }],
    },
  );
  client.setQueryData(
    entityPreviewQueryOptions("product", "PRD-9N4T").queryKey,
    {
      id: "PRD-9N4T",
      name: "Koroneiki Olive Oil 3L",
      brandName: "Koroneiki Grove",
      displayImages: [],
    },
  );
  client.setQueryData(
    entityPreviewQueryOptions("recipe", f.recipeCode).queryKey,
    {
      id: f.recipeCode,
      name: "Weeknight lentil soup",
      emoji: "🍲",
      displayImages: [],
    },
  );
  client.setQueryData(
    entityPreviewQueryOptions("location", "LOC-3H8N").queryKey,
    {
      id: "LOC-3H8N",
      name: "Shelf B",
      type: "shelf",
      displayImages: [],
    },
  );
  client.setQueryData(
    entityPreviewQueryOptions("location", "LOC-8P2M").queryKey,
    {
      id: "LOC-8P2M",
      name: "Pantry",
      type: "room",
      displayImages: [],
    },
  );
  client.setQueryData(
    entityPreviewQueryOptions("ingredient", "ING-5R2K").queryKey,
    {
      id: "ING-5R2K",
      name: "Extra-virgin olive oil",
      displayImages: [],
    },
  );

  const seedReferenceTitle = (
    entity: string,
    id: string,
    value: ReferenceTitle,
  ) => {
    client.setQueryData(["referenceTitle", entity, id], value);
  };

  seedReferenceTitle("vendor", f.vendorCode, {
    title: f.vendorName,
    emoji: "🏪",
    qualifier: null,
    fact: null,
    displayImage: { url: SAMPLE_IMAGE_URL },
  });
  seedReferenceTitle("project", "PRJ-2K8D", {
    title: "Spring garden",
    emoji: "🌱",
    qualifier: null,
    fact: null,
    displayImage: null,
  });
  seedReferenceTitle("purchase", "PUR-8B2C", {
    title: f.vendorName,
    emoji: null,
    qualifier: null,
    fact: null,
    displayImage: null,
  });
  seedReferenceTitle("spendingCategory", "SPC-4H7N", {
    title: "Groceries",
    emoji: null,
    qualifier: null,
    fact: null,
    displayImage: null,
  });
  seedReferenceTitle("productCategory", "CAT-6M3R", {
    title: "Cooking oils",
    emoji: null,
    qualifier: null,
    fact: null,
    displayImage: null,
  });
  seedReferenceTitle("ledgerParty", "LPY-2D9F", {
    title: f.personName,
    emoji: null,
    qualifier: null,
    fact: null,
    displayImage: null,
  });

  const compareIds = [f.productCode, "PRD-9N4T"].sort();
  client.setQueryData(["duplicate-compare-batch", "product", compareIds], {
    items: [
      {
        id: f.productCode,
        name: f.productName,
        model: "KO-3000",
        size: "3 L",
        sizeSystem: null,
        color: "Green",
        fit: null,
        kind: "consumable",
        notes: "Purchased in autumn harvest.",
        category: { id: "CAT-6M3R", name: "Cooking oils" },
        fields: {
          brandName: liveEnvelope("Koroneiki Grove"),
          primaryGtin: liveEnvelope("00012345678905"),
          categoryId: liveEnvelope("CAT-6M3R"),
          price: liveEnvelope(f.amount),
        },
      },
      {
        id: "PRD-9N4T",
        name: "Koroneiki Olive Oil 3L",
        model: "KO-3000",
        size: "3 L",
        sizeSystem: null,
        color: "Green",
        fit: null,
        kind: "consumable",
        notes: null,
        category: { id: "CAT-6M3R", name: "Cooking oils" },
        fields: {
          brandName: liveEnvelope("Koroneiki Grove"),
          primaryGtin: liveEnvelope("00098765432109"),
          categoryId: liveEnvelope("CAT-6M3R"),
          price: liveEnvelope(21.5),
        },
      },
    ],
  });

  return client;
}

interface BulkSampleRow {
  id: string;
  name: string;
  cost: number;
}

const bulkHelper = createCubbyColumnHelper<BulkSampleRow>();
const BULK_COLUMNS = createCubbyColumnCollection<BulkSampleRow>((add) => {
  add(
    bulkHelper.accessor("name", {
      header: "Item",
      meta: attachCubbyColumnMeta<BulkSampleRow>({}),
    }),
  );
  add(
    bulkHelper.accessor("cost", {
      header: "Cost",
      meta: attachCubbyColumnMeta<BulkSampleRow>({
        numeric: true,
        valueKind: "money",
      }),
    }),
  );
});

const SAMPLE_WORK_ACTION: WorkAction = {
  id: "review-order-lines",
  label: "Review order lines…",
  scope: "item",
  target: "guided-flow",
};

export function EntityActionVerbsSpecimen() {
  const f = useFixture();
  const [lastAction, setLastAction] = useState<string>("None yet");
  const rows: BulkSampleRow[] = [
    { id: "r1", name: f.productShort, cost: f.amount },
    { id: "r2", name: "Sea salt", cost: 6.5 },
    { id: "r3", name: "Red lentils", cost: 4.25 },
  ];
  const bulkConfig: BulkActionsConfig<BulkSampleRow> = {
    actions: [
      {
        id: "move-to",
        label: "Move to...",
        onExecute: async (selected) => {
          setLastAction(`Moved ${selected.length} rows`);
          return { success: true };
        },
      },
      {
        id: "delete",
        label: "Delete",
        tone: "destructive",
        onExecute: async (selected) => {
          setLastAction(`Deleted ${selected.length} rows`);
          return { success: true };
        },
      },
    ],
  };
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({
    r1: true,
    r2: true,
  });
  const bulkState = useBulkActions({
    config: bulkConfig,
    selection: {
      rowSelection,
      onRowSelectionChange: setRowSelection,
    },
  });
  const table = useLocalTable({
    rows,
    columns: BULK_COLUMNS,
    getRowId: (row) => row.id,
    selection: {
      rowSelection: bulkState.rowSelection,
      onRowSelectionChange: bulkState.onRowSelectionChange,
    },
  });

  return (
    <div className="grid min-w-0 gap-4">
      <Demo label="VerbButton (default, object, pending, refused, destructive)">
        <VerbButton
          verb="suggest"
          object="category"
          onClick={() => setLastAction("Suggest category")}
        />
        <VerbButton verb="printLabel" onClick={() => setLastAction("Print")} />
        <VerbButton verb="analyze" pending />
        <VerbButton
          verb="merge"
          disabledReason="Needs at least two matching products"
        />
        <VerbButton
          verb="delete"
          onClick={() => setLastAction("Delete clicked")}
        />
        <VerbButton verb="inspect" phoneIconOnly />
      </Demo>
      <div className="grid min-w-0 gap-4 md:grid-cols-2">
        <Demo label="VerbMenuItem (actionable, per-item refusal, context refusal)">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button variant="outline" size="sm" />}
            >
              Row verbs menu
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuGroup>
                <DropdownMenuLabel>Actions</DropdownMenuLabel>
                <VerbMenuItem
                  verb="moveTo"
                  onSelect={() => setLastAction("Move to...")}
                />
                <VerbMenuItem
                  verb="discard"
                  disabledReason="Stock count is already zero"
                />
              </DropdownMenuGroup>
              <DropdownMenuSeparator />
              <VerbRefusalProvider value="Archived records are read-only">
                <DropdownMenuGroup>
                  <DropdownMenuLabel>Inherited refusal</DropdownMenuLabel>
                  <VerbMenuItem verb="receive" />
                  <VerbMenuItem verb="delete" />
                </DropdownMenuGroup>
              </VerbRefusalProvider>
            </DropdownMenuContent>
          </DropdownMenu>
        </Demo>
        <Demo label="WorkActionDialogTrigger (guided work-queue flow)">
          <WorkActionDialogTrigger action={SAMPLE_WORK_ACTION}>
            {(close) => (
              <Overlay
                open
                onOpenChange={(open) => {
                  if (!open) close();
                }}
                title="Review order lines"
                description={`Confirm line totals for ${f.vendorName} before posting.`}
                onCancel={close}
                cancelLabel="Close"
              >
                <p className="text-sm text-muted-foreground">
                  Synthetic guided flow preview for {f.productShort}.
                </p>
              </Overlay>
            )}
          </WorkActionDialogTrigger>
          <span className="text-xs text-muted-foreground">
            Last: {lastAction}
          </span>
        </Demo>
      </div>
      <Demo
        label="ListBulkActionBar (selection count, totals and actions)"
        stack
      >
        <div className="flex flex-wrap items-center gap-2">
          {bulkState.selectedCount === 0 ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() =>
                bulkState.onRowSelectionChange({ r1: true, r2: true })
              }
            >
              Select 2 sample rows
            </Button>
          ) : null}
          <ListBulkActionBar
            table={table}
            config={bulkConfig}
            state={bulkState}
          />
        </div>
      </Demo>
    </div>
  );
}

const USDA_DATA_TYPES: readonly DataType[] = [
  "sr_legacy_food",
  "survey_fndds_food",
  "foundation_food",
  "branded_food",
  "sample_food",
];

export function ProductFactsNutritionSpecimen() {
  const f = useFixture();
  return (
    <div className="grid min-w-0 gap-4" onClickCapture={interceptLinks}>
      <Demo label="ProductCostValue (item, measured, recurring, empty, waiting)">
        <span className="inline-flex items-center gap-1.5 text-sm">
          <span className="text-xs text-muted-foreground">Item:</span>
          <ProductCostValue
            envelope={liveEnvelope({
              kind: "item",
              amount: f.amount,
            })}
          />
        </span>
        <span className="inline-flex items-center gap-1.5 text-sm">
          <span className="text-xs text-muted-foreground">Measured:</span>
          <ProductCostValue
            envelope={liveEnvelope({
              kind: "measured",
              rate: 0.37,
              unit: "oz",
              basis: "paid",
              id: priceShortcode.parse("PRC-2N7K"),
              seller: f.vendorName,
              seenOn: "2026-11-18",
              estimated: false,
              receiptCount: 4,
            })}
          />
        </span>
        <span className="inline-flex items-center gap-1.5 text-sm">
          <span className="text-xs text-muted-foreground">Recurring:</span>
          <ProductCostValue
            envelope={liveEnvelope({
              kind: "service_charge",
              amount: 65,
              chargeCount: 6,
              latestCharge: 68,
            })}
          />
        </span>
        <span className="inline-flex items-center gap-1.5 text-sm">
          <span className="text-xs text-muted-foreground">Empty:</span>
          <ProductCostValue
            envelope={{
              current: READONLY_CONTROL,
              result: {
                kind: "live",
                decision: {
                  outcome: { kind: "empty", reason: "unset" },
                  provenance: { kind: "computed" },
                },
              },
            }}
          />
        </span>
        <span className="inline-flex items-center gap-1.5 text-sm">
          <span className="text-xs text-muted-foreground">Waiting:</span>
          <ProductCostValue
            envelope={{
              current: READONLY_CONTROL,
              result: { kind: "missing" },
            }}
          />
        </span>
      </Demo>
      <div className="grid min-w-0 gap-4 lg:grid-cols-2">
        <Demo label="ProductGtin (GTIN, ISBN-13 and dense cell)" stack>
          <div className="flex flex-wrap items-center gap-4 text-sm">
            <ProductGtin gtin="00012345678905" />
            <ProductGtin gtin="09780201379624" />
          </div>
          <div className="max-w-32 text-xs">
            <DenseCellContext value={{ linksTo: null }}>
              <ProductGtin gtin={f.barcode} />
            </DenseCellContext>
          </div>
        </Demo>
        <Demo
          label="ProductExternalIds (grouped with ISBN & source links)"
          stack
        >
          <ProductExternalIds
            identifiers={[
              {
                source: "gs1",
                kind: "gtin_14",
                externalId: "09780201379624",
                isPrimary: true,
              },
              {
                source: "gs1",
                kind: "gtin_14",
                externalId: "00012345678905",
                isPrimary: false,
              },
              {
                source: "corner-market",
                kind: "retailer_sku",
                externalId: "CM-OIL-3L",
                url: f.url,
                isPrimary: true,
              },
            ]}
          />
        </Demo>
      </div>
      <Demo label="NutrientsSummary and UsdaDataTypeDot" stack>
        <NutrientsSummary
          nutrients={{
            "208": 884,
            "204": 100,
            "203": 0,
            "205": 0,
            "291": 0,
            "307": 2,
          }}
          basisSuffix="per 100 g"
        />
        <NutrientsSummary
          nutrients={{
            "208": 352,
            "203": 24.6,
            "204": 1.1,
            "205": 63.4,
            "291": 10.7,
            "307": 6,
          }}
          basisSuffix="dry lentils · per 100 g"
        />
        <div className="flex flex-wrap items-center gap-3 text-xs">
          {USDA_DATA_TYPES.map((dataType) => (
            <span key={dataType} className="inline-flex items-center gap-1.5">
              <UsdaDataTypeDot dataType={dataType} />
              <span>{dataTypeLabel(dataType)}</span>
            </span>
          ))}
        </div>
      </Demo>
    </div>
  );
}

export function RecordMetadataPillsSpecimen() {
  const f = useFixture();
  const [scope, setScope] = useState<OrderScope>("mine");
  return (
    <SeededEntityQueryScope>
      <div className="grid min-w-0 gap-4" onClickCapture={interceptLinks}>
        <div className="grid min-w-0 gap-4 md:grid-cols-2">
          <Demo label="TagPills (list clamped vs detail wrapped)" stack>
            <div className="max-w-64">
              <TagPills tags={f.tags} entity="product" surface="list" />
            </div>
            <TagPills tags={f.tags} entity="product" surface="detail" />
            <TagPills tags={["read-only", "unfiltered"]} surface="detail" />
          </Demo>
          <Demo label="ProjectSiteList (locations + plain sites)" stack>
            <ProjectSiteList
              names={["LOC-3H8N", "LOC-8P2M", "North Patio", f.locationPath]}
            />
          </Demo>
        </div>
        <div className="grid min-w-0 gap-4 md:grid-cols-2">
          <Demo label="RecipeSourceLink (book, unlinked book, website)" stack>
            <RecipeSourceLink
              source={{
                type: "book",
                book: "Everyday Pantry Cooking",
                cookbookId: cookbookShortcode.parse("CKB-3P7W"),
              }}
              className="text-sm"
            />
            <RecipeSourceLink
              source={{
                type: "book",
                book: "Handwritten Index Cards",
                cookbookId: null,
              }}
              className="text-sm"
            />
            <RecipeSourceLink
              source={{ type: "website", url: f.url }}
              className="text-sm"
            />
            <RecipeSourceLink
              source={{ type: "website", url: f.url }}
              text="url"
              className="text-xs text-muted-foreground"
            />
          </Demo>
          <Demo label="OrderScopePicker" stack>
            <OrderScopePicker value={scope} onValueChange={setScope} />
          </Demo>
        </div>
      </div>
    </SeededEntityQueryScope>
  );
}

export function EntityProseSearchSpecimen() {
  const f = useFixture();
  return (
    <SeededEntityQueryScope>
      <div className="grid min-w-0 gap-4" onClickCapture={interceptLinks}>
        <Demo label="ShortcodeProse" stack>
          <div className="text-sm leading-relaxed">
            <ShortcodeProse>
              {`Restock ${f.productCode} from ${f.vendorCode} before cooking ${f.recipeCode}.`}
            </ShortcodeProse>
          </div>
          <div className="text-xs text-muted-foreground">
            <ShortcodeProse>{f.sentence}</ShortcodeProse>
          </div>
        </Demo>
        <Demo label="MarkdownText (GFM + embedded shortcodes)" stack>
          <Panel tone="default" flush className="p-3">
            <MarkdownText>
              {`### Pantry note\n\nCheck **LOC-3H8N** before cooking **${f.recipeCode}** and see ${f.url}.\n\n- Restock **${f.productCode}** from ${f.vendorCode}\n- Track under *PRJ-2K8D*\n\n| Item | Status |\n| --- | --- |\n| ${f.productCode} | Stocked |\n| ${f.recipeCode} | Planned |\n\n> Restock before the weekend.`}
            </MarkdownText>
          </Panel>
        </Demo>
        <div className="grid min-w-0 gap-4 md:grid-cols-2">
          <Demo label="MatchSnippet" stack>
            <p className="text-sm">
              <MatchSnippet snippet="Cold-pressed <<Koroneiki>> <<olive oil>> in a 3 L tin." />
            </p>
            <p className="text-xs text-muted-foreground">
              <MatchSnippet snippet="Plain snippet with no highlighted terms." />
            </p>
          </Demo>
          <Demo label="SearchShortcode">
            {(
              [
                {
                  entityKind: "product",
                  id: f.productCode,
                  title: f.productName,
                },
                {
                  entityKind: "recipe",
                  id: f.recipeCode,
                  title: "Weeknight lentil soup",
                },
                {
                  entityKind: "vendor",
                  id: f.vendorCode,
                  title: f.vendorName,
                },
              ] as const
            ).map((item) => (
              <span
                key={item.id}
                className="inline-flex items-center gap-2 rounded-chip border border-border px-2 py-1 text-xs"
              >
                <span className="max-w-36 truncate">{item.title}</span>
                <SearchShortcode
                  item={{
                    ...item,
                    subtitle: null,
                    facts: [],
                    imageUrl: null,
                    emoji: null,
                    typeHint: null,
                  }}
                />
              </span>
            ))}
          </Demo>
        </div>
      </div>
    </SeededEntityQueryScope>
  );
}

const SAMPLE_STRUCTURED_SCHEMA: StructuredValueSchema = {
  nullable: false,
  node: {
    object: {
      fields: [
        {
          key: "conversion",
          label: "Package conversion",
          required: true,
          schema: {
            nullable: false,
            node: {
              object: {
                fields: [
                  {
                    key: "from",
                    label: "From",
                    required: true,
                    schema: {
                      nullable: false,
                      node: { amount: { upper: false } },
                    },
                  },
                  {
                    key: "to",
                    label: "To",
                    required: true,
                    schema: {
                      nullable: false,
                      node: { amount: { upper: true } },
                    },
                  },
                ],
              },
            },
          },
        },
        {
          key: "verified",
          label: "Verified on package",
          required: false,
          schema: { nullable: false, node: { boolean: {} } },
        },
        {
          key: "schedule",
          label: "Restock rule",
          required: true,
          schema: {
            nullable: false,
            node: {
              variant: {
                discriminator: "kind",
                cases: [
                  {
                    value: "threshold",
                    label: "Low-stock threshold",
                    fields: [
                      {
                        key: "minimum",
                        label: "Minimum count",
                        required: true,
                        schema: {
                          nullable: false,
                          node: { number: { integer: true } },
                        },
                      },
                    ],
                  },
                  {
                    value: "date",
                    label: "Calendar reminder",
                    fields: [
                      {
                        key: "remindOn",
                        label: "Remind on",
                        required: false,
                        schema: {
                          nullable: true,
                          node: { text: { format: "date" } },
                        },
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
      ],
    },
  },
};

const SHORT_OPTIONS = [
  { value: "pantry", label: "Pantry" },
  { value: "fridge", label: "Refrigerator" },
  { value: "freezer", label: "Freezer" },
] as const;

const LONG_OPTIONS = Array.from({ length: 15 }, (_, index) => ({
  value: `aisle-${index + 1}`,
  label: `Shelf ${String.fromCharCode(65 + index)}`,
}));

export function EntityEditingControlsSpecimen() {
  const optionForm = useForm<{
    zone: string | null;
    shelf: string | null;
    locked: string | null;
  }>({
    defaultValues: {
      zone: "pantry",
      shelf: "aisle-2",
      locked: "fridge",
    },
  });
  const structuredForm = useForm<FieldValues>({
    defaultValues: {
      rule: {
        conversion: {
          from: { value: 1, unit: "tin" },
          to: { value: 3, upperValue: 3.1, unit: "L" },
        },
        verified: true,
        schedule: { kind: "threshold", minimum: 2 },
      },
    },
  });

  return (
    <div className="grid min-w-0 gap-6 lg:grid-cols-2">
      <Demo
        label="OptionSelectField (choose, search >12 options, disabled)"
        stack
      >
        <OptionSelectField
          form={optionForm}
          name="zone"
          label="Storage zone"
          options={SHORT_OPTIONS}
          nullable
          noneLabel="No default zone"
          description="Short lists open in choose mode."
        />
        <OptionSelectField
          form={optionForm}
          name="shelf"
          label="Shelf position"
          options={LONG_OPTIONS}
          description="Over 12 options automatically switch to search mode."
        />
        <OptionSelectField
          form={optionForm}
          name="locked"
          label="Locked option"
          options={SHORT_OPTIONS}
          disabled
        />
      </Demo>
      <Demo
        label="StructuredValueFieldCore (pair amounts, boolean, variant)"
        stack
      >
        <Panel tone="default" flush className="p-3">
          <StructuredValueFieldCore
            form={structuredForm}
            name="rule"
            label="Stock rule"
            schema={SAMPLE_STRUCTURED_SCHEMA}
          />
        </Panel>
      </Demo>
    </div>
  );
}

const SAMPLE_PHOTOS: PhotoGridImage[] = [
  { id: "img-1", filename: "olive-oil-front.jpg" },
  { id: "img-2", filename: "nutrition-label.jpg" },
  { id: "img-3", filename: "pantry-shelf.jpg" },
];

export function EntityMediaPreviewsPendingSpecimen() {
  const f = useFixture();
  const [selectedPhoto, setSelectedPhoto] = useState<string | null>(null);
  const noopRefetch = async () => ({});

  return (
    <div className="grid min-w-0 gap-5">
      <Demo label="PhotoGrid (selectable thumbnails with overlay)" stack>
        <PhotoGrid
          images={SAMPLE_PHOTOS}
          imageUrl={() => SAMPLE_IMAGE_URL}
          onSelect={(photo) => setSelectedPhoto(photo.filename)}
          renderOverlay={(photo, index) =>
            index === 0 ? (
              <Badge
                size="xs"
                variant="secondary"
                className="pointer-events-none absolute top-1.5 left-1.5 z-20"
              >
                Cover
              </Badge>
            ) : (
              <span className="pointer-events-none absolute right-1.5 bottom-1.5 z-20 rounded-chip bg-sheet/90 px-1.5 py-0.5 text-2xs text-foreground">
                {photo.filename.split("-")[0]}
              </span>
            )
          }
          className="max-w-md"
        />
        {selectedPhoto ? (
          <p className="text-xs text-muted-foreground">
            Selected: {selectedPhoto}
          </p>
        ) : null}
      </Demo>
      <div className="grid min-w-0 gap-4 lg:grid-cols-2">
        <Demo label="LinkedRecordLead" stack>
          <Panel tone="default" flush className="p-3">
            <LinkedRecordLead
              id={f.productCode}
              linked={{
                relationship: "Purchased line item",
                facts: () => [
                  { label: "Vendor", value: f.vendorName },
                  { label: "Quantity", value: "2 × 3 L tin" },
                  { label: "Allocated share", value: "$36.98" },
                ],
              }}
            />
          </Panel>
        </Demo>
        <Demo label="PreviewQuery (loading, error, unavailable, stale)" stack>
          <div className="grid gap-2 sm:grid-cols-2">
            <Panel tone="default" flush className="p-2.5">
              <PreviewQuery
                label="product"
                query={{
                  data: undefined,
                  isLoading: true,
                  isError: false,
                  refetch: noopRefetch,
                }}
              >
                {() => null}
              </PreviewQuery>
            </Panel>
            <Panel tone="default" flush className="p-2.5">
              <PreviewQuery
                label="product"
                query={{
                  data: undefined,
                  isLoading: false,
                  isError: true,
                  error: new Error("Preview request timed out"),
                  refetch: noopRefetch,
                }}
              >
                {() => null}
              </PreviewQuery>
            </Panel>
            <Panel tone="default" flush className="p-2.5">
              <PreviewQuery
                label="product"
                query={{
                  data: undefined,
                  isLoading: false,
                  isError: false,
                  refetch: noopRefetch,
                }}
              >
                {() => null}
              </PreviewQuery>
            </Panel>
            <Panel tone="default" flush className="p-2.5">
              <PreviewQuery
                label="product"
                query={{
                  data: { name: f.productShort },
                  isLoading: false,
                  isError: true,
                  error: new Error("Background refresh failed"),
                  refetch: noopRefetch,
                }}
              >
                {(data) => (
                  <p className="text-sm font-medium text-foreground">
                    {data.name}
                  </p>
                )}
              </PreviewQuery>
            </Panel>
          </div>
        </Demo>
      </div>
      <div className="grid min-w-0 gap-4 lg:grid-cols-2">
        <Demo label="RoutePending" stack>
          <Panel
            tone="default"
            flush
            className="max-h-56 overflow-hidden border border-border"
          >
            <RoutePending />
          </Panel>
        </Demo>
        <Demo label="DetailPagePending" stack>
          <Panel
            tone="default"
            flush
            className="max-h-56 overflow-hidden border border-border"
          >
            <DetailPagePending />
          </Panel>
        </Demo>
      </div>
    </div>
  );
}
