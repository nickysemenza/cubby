import type { NeedsYouQuestionWire } from "@cubby/schemas/needs-you";
import type { RelatednessOut } from "@cubby/schemas/relatedness";
import { useState } from "react";

import { EntityCover } from "~/entity/components/entity-cover";
import { EntityPill } from "~/entity/components/entity-pill";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { MemberAvatar } from "~/entity/components/member-avatar";
import { RecordBucketLabel, RecordMark } from "~/entity/components/record-mark";
import { VendorMark } from "~/entity/components/vendor-cell";
import { CheckOutcome } from "~/entity/display/check-outcome";
import { ListEvidenceSummary } from "~/entity/entity-list/list-evidence-summary";
import { ListTotalSummary } from "~/entity/entity-list/list-total-summary";
import {
  AiSuggestionNote,
  ComparedRefs,
  type NeedsYouBand,
  NeedsYouBandFilter,
  NeedsYouDetail,
  RuleCode,
  UrgencyBadge,
} from "~/entity/machinery/needs-you-parts";
import type { NavGroup } from "~/entity/navigation/nav-items";
import { SidebarRailGroup } from "~/entity/navigation/sidebar-rail-group";
import { RelatedRecordRow } from "~/entity/relatedness/related-record-row";
import {
  AiProposalCard,
  AiProvenance,
  AiTextDiff,
} from "~/entity/suggestions/ai-proposal-card";
import { TableEmptyState } from "~/entity/table/entity-empty-states";
import { TableFooterBar } from "~/entity/table/table-footer-bar";
import { formatCount } from "~/lib/number-format";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { DataTablePagination } from "~/ui/data-ink/table/data-table-pagination";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { useLocalTable } from "~/ui/data-ink/table/use-local-table";
import { RecordList } from "~/ui/domain/record-list";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { StateBadge } from "~/ui/domain/state-badge";
import { CookIcon } from "~/ui/icons/cook.gen";
import { FinanceIcon } from "~/ui/icons/finance.gen";
import { MealIcon } from "~/ui/icons/meal.gen";
import { PantryIcon } from "~/ui/icons/pantry.gen";
import { ProductIcon } from "~/ui/icons/product.gen";
import { PurchaseIcon } from "~/ui/icons/purchase.gen";
import { RecipeIcon } from "~/ui/icons/recipe.gen";
import { Button } from "~/ui/primitives/button";
import { PageHeader } from "~/ui/surfaces/page-header";
import { Panel } from "~/ui/surfaces/panel";

import { SAMPLE_IMAGE_URL, useFixture } from "./sandbox-context";
import { Demo, type SpecimenRenderers } from "./specimen-kit";

function interceptLinks(event: React.MouseEvent) {
  if (event.target instanceof Element && event.target.closest("a")) {
    event.preventDefault();
  }
}

function EntityRefLinkSpecimen() {
  const f = useFixture();
  return (
    <div className="grid gap-3" onClickCapture={interceptLinks}>
      <Demo label="Pills by entity">
        <EntityRefLink
          entity="product"
          id={f.productCode}
          name={f.productName}
        />
        <EntityRefLink
          entity="recipe"
          id={f.recipeCode}
          name="Weeknight lentil soup"
        />
        <EntityRefLink entity="vendor" id={f.vendorCode} name={f.vendorName} />
      </Demo>
      <Demo label="Parent, qualifier, emoji and bare">
        <EntityRefLink
          entity="location"
          id="LOC-3H8N"
          name="Shelf B"
          parent="Kitchen"
        />
        <EntityRefLink
          entity="product"
          id={f.productCode}
          name={f.productShort}
          qualifier="3 L tin"
        />
        <EntityRefLink
          entity="project"
          id="PRJ-2K8D"
          name="Spring garden"
          emoji="🌱"
        />
        <EntityRefLink bare entity="task" id="TSK-4M7Q" name="Order seeds" />
      </Demo>
      <Demo label="With a cover image">
        <EntityRefLink
          entity="product"
          id={f.productCode}
          name={f.productShort}
          displayImage={{ url: SAMPLE_IMAGE_URL }}
        />
      </Demo>
    </div>
  );
}

function EntityCoverSpecimen() {
  const f = useFixture();
  return (
    <Demo label="Photo and per-entity fallbacks">
      <EntityCover
        entity="product"
        images={[{ url: SAMPLE_IMAGE_URL }]}
        alt={f.productShort}
        size={64}
      />
      {(["product", "recipe", "vendor", "location", "plant"] as const).map(
        (entity) => (
          <EntityCover key={entity} entity={entity} images={[]} size={48} />
        ),
      )}
    </Demo>
  );
}

function PageHeaderChromeSpecimen() {
  const f = useFixture();
  const status = (
    <StateBadge
      option={{ label: "Needs you", stage: "needs_you" }}
      phase="needs"
    />
  );
  const facts = [
    <span key="qty">
      <strong>{f.count}</strong> on hand
    </span>,
    <span key="price">
      <CurrencyValue value={f.amount} interactive={false} /> last paid
    </span>,
    <span key="vendor" className="inline-flex min-w-0 items-center gap-1">
      from{" "}
      <EntityRefLink entity="vendor" id={f.vendorCode} name={f.vendorName} />
    </span>,
  ];
  return (
    <div className="grid min-w-0 gap-8" onClickCapture={interceptLinks}>
      <Demo label="Stacked: record pages" stack>
        <PageHeader
          layout="stacked"
          headingAs="h3"
          title={f.productName}
          breadcrumb={
            <span className="inline-flex flex-wrap items-center gap-1.5 text-sm">
              <EntityRefLink
                bare
                entity="location"
                id="LOC-3H8N"
                name="Kitchen"
              />
              <span aria-hidden className="text-muted-foreground">
                /
              </span>
              <span className="text-muted-foreground">Products</span>
            </span>
          }
          media={
            <EntityCover
              entity="product"
              images={[{ url: SAMPLE_IMAGE_URL }]}
              alt=""
              size={56}
            />
          }
          status={status}
          facts={facts}
          actions={
            <>
              <Button variant="outline">Edit</Button>
              <Button>Restock</Button>
            </>
          }
        />
      </Demo>
      <Demo label="Inline: list and workbench pages" stack>
        <PageHeader
          layout="inline"
          headingAs="h3"
          title="Pantry"
          facts={[
            <span key="count" className="font-mono tabular-nums">
              {formatCount(f.bigCount)} products
            </span>,
          ]}
          actions={<Button>Add product</Button>}
        />
      </Demo>
    </div>
  );
}

function EntityIdentityMarksSpecimen() {
  const f = useFixture();
  return (
    <div className="grid min-w-0 gap-4">
      <Demo label="RecordMark and RecordBucketLabel">
        <RecordMark entity="product" emoji="🫒" size={20} />
        <RecordMark entity="recipe" emoji={null} size={20} />
        <RecordMark entity="plant" emoji="🍅" size={14} />
        <RecordBucketLabel entity="vendor" id={f.vendorCode} emoji="🏪">
          {f.vendorName}
        </RecordBucketLabel>
        <RecordBucketLabel
          entity="productCategory"
          id="uncategorized"
          emoji={null}
        >
          Uncategorized
        </RecordBucketLabel>
      </Demo>
      <Demo label="EntityPill across host slots">
        <RecordPillHost host="mixed">
          <EntityPill
            entity="product"
            id={f.productCode}
            name={f.productName}
            qualifier="3 L tin"
            displayImage={{ url: SAMPLE_IMAGE_URL }}
            preview={false}
          />
          <EntityPill
            entity="recipe"
            id={f.recipeCode}
            name="Weeknight lentil soup"
            emoji="🍲"
            displayImage={null}
            preview={false}
          />
          <EntityPill
            entity="vendor"
            id={f.vendorCode}
            name={f.vendorName}
            state="deleted"
            displayImage={null}
            preview={false}
          />
        </RecordPillHost>
      </Demo>
      <Demo label="VendorMark and MemberAvatar">
        <VendorMark
          vendor={f.vendorName}
          vendorId={f.vendorCode}
          logo={{ url: SAMPLE_IMAGE_URL }}
        />
        <VendorMark vendor="Local Roasters" />
        <MemberAvatar ledgerPartyId="LPY-2D9F" name={f.personName} size="sm" />
        <MemberAvatar ledgerPartyId="LPY-8K4P" name="Jordan Ellis" />
        <MemberAvatar ledgerPartyId="LPY-6T3M" name="Samira Patel" size="lg" />
      </Demo>
    </div>
  );
}

const SAMPLE_NAV_GROUPS: readonly NavGroup[] = [
  {
    id: "cook",
    label: "Cook",
    icon: CookIcon,
    domain: "cook",
    defaultFolded: false,
    children: [
      { to: "/recipes", entity: "recipe", label: "Recipes", icon: RecipeIcon },
      { to: "/meals", entity: "meal", label: "Meals", icon: MealIcon },
    ],
  },
  {
    id: "pantry",
    label: "Pantry",
    icon: PantryIcon,
    domain: "pantry",
    defaultFolded: false,
    children: [
      {
        to: "/products",
        entity: "product",
        label: "Products",
        icon: ProductIcon,
      },
    ],
  },
  {
    id: "finance",
    label: "Finance",
    icon: FinanceIcon,
    domain: "finance",
    defaultFolded: false,
    children: [
      {
        to: "/purchases",
        entity: "purchase",
        label: "Purchases",
        icon: PurchaseIcon,
      },
    ],
  },
];

function SidebarRailSpecimen() {
  const countFor = (item: { entity?: string }) =>
    item.entity === "product"
      ? { count: 418 }
      : item.entity === "recipe"
        ? { count: 64 }
        : {};
  return (
    <div
      className="flex flex-wrap items-start gap-6"
      onClickCapture={interceptLinks}
    >
      <Demo label="Collapsed rail (48px)">
        <div className="flex flex-col items-center rounded-tray border border-border bg-tray p-2">
          {SAMPLE_NAV_GROUPS.map((group) => (
            <SidebarRailGroup
              key={group.id}
              group={group}
              activeTo="/products"
              countFor={countFor}
            />
          ))}
        </div>
      </Demo>
      <Demo label="Expanded rail (168px)">
        <div className="w-44 rounded-tray border border-border bg-tray p-2">
          {SAMPLE_NAV_GROUPS.map((group) => (
            <SidebarRailGroup
              key={group.id}
              group={group}
              activeTo="/products"
              expanded
              countFor={countFor}
            />
          ))}
        </div>
      </Demo>
    </div>
  );
}

function ListTotalsEvidenceSpecimen() {
  const f = useFixture();
  return (
    <div className="grid min-w-0 gap-4">
      <Demo label="ListTotalSummary (known, partial and pending)" stack>
        <ListTotalSummary
          scopeLabel="Filtered"
          totals={[
            { id: "count", label: "Records" },
            {
              id: "spend",
              label: "Spend",
              metricKey: "spend",
              format: "currency",
            },
            {
              id: "items",
              label: "Units",
              metricKey: "units",
              format: "integer",
            },
          ]}
          labels={{ count: formatCount(f.bigCount) }}
          metrics={{
            spend: {
              sum: f.amount * 14,
              presentCount: 14,
              totalCount: 14,
              coverage: 1,
            },
            units: {
              sum: f.count,
              presentCount: 10,
              totalCount: 14,
              coverage: 10 / 14,
            },
          }}
        />
        <ListTotalSummary
          totals={[
            { id: "count", label: "Pending total" },
            { id: "missing", label: "Failed total" },
          ]}
          failed
        />
      </Demo>
      <Demo label="ListEvidenceSummary with explanation popover" stack>
        <ListEvidenceSummary
          definitions={[
            {
              key: "actual",
              label: "Recorded",
              description: "Sum of posted expense rows in the filtered window.",
              format: "currency",
              unit: "USD",
              summary: true,
              rows: "Posted expenses",
              identity: "expense",
              value: "cost",
              bindings: {},
            },
            {
              key: "items",
              label: "Items",
              description: "Count of itemized lines included in this summary.",
              format: "integer",
              unit: "items",
              summary: true,
              rows: "Posted expenses",
              identity: "expense",
              value: "count",
              bindings: {},
            },
          ]}
          metrics={{
            actual: {
              sum: f.amount * 9,
              presentCount: 18,
              totalCount: 20,
              coverage: 0.9,
            },
            items: { sum: 20, presentCount: 20, totalCount: 20, coverage: 1 },
          }}
        />
      </Demo>
    </div>
  );
}

interface FooterSampleRow {
  id: string;
  name: string;
  cost: number;
}

const footerHelper = createCubbyColumnHelper<FooterSampleRow>();
const FOOTER_COLUMNS = createCubbyColumnCollection<FooterSampleRow>((add) => {
  add(
    footerHelper.accessor("name", {
      header: "Item",
      meta: attachCubbyColumnMeta<FooterSampleRow>({}),
    }),
  );
  add(
    footerHelper.accessor("cost", {
      header: "Cost",
      meta: attachCubbyColumnMeta<FooterSampleRow>({
        numeric: true,
        valueKind: "money",
      }),
    }),
  );
});

function TableFooterBarSpecimen() {
  const f = useFixture();
  const rows: FooterSampleRow[] = [
    { id: "1", name: f.productShort, cost: f.amount },
    { id: "2", name: "Sea salt", cost: 6.5 },
    { id: "3", name: "Red lentils", cost: 4.25 },
  ];
  const table = useLocalTable({
    rows,
    columns: FOOTER_COLUMNS,
    getRowId: (row) => row.id,
  });
  return (
    <div className="grid min-w-0 gap-3">
      <Demo label="Loaded with count, money sum and pagination" stack>
        <div className="overflow-hidden rounded-sheet border border-border">
          <TableFooterBar
            table={table}
            loadedRows={rows.length}
            hasMore
            noun={{ singular: "expense", plural: "expenses" }}
            pending={false}
            loading={false}
            failed={false}
            pagination={
              <DataTablePagination table={table} variant="embedded" />
            }
          />
        </div>
      </Demo>
      <Demo label="Pending refresh state" stack>
        <div className="overflow-hidden rounded-sheet border border-border">
          <TableFooterBar
            table={table}
            loadedRows={rows.length}
            hasMore={false}
            noun={{ singular: "expense", plural: "expenses" }}
            pending
            loading={false}
            failed={false}
          />
        </div>
      </Demo>
    </div>
  );
}

function EntityEmptyStatesSpecimen() {
  const [filtered, setFiltered] = useState(true);
  const emptyTable = useLocalTable({
    rows: [] as FooterSampleRow[],
    columns: FOOTER_COLUMNS,
    getRowId: (row) => row.id,
  });
  return (
    <div className="grid min-w-0 gap-4 md:grid-cols-2">
      <Demo label="Empty list" stack>
        <Panel tone="default" flush className="p-2">
          <TableEmptyState table={emptyTable} />
        </Panel>
      </Demo>
      <Demo label="Filtered empty state" stack>
        <Panel tone="default" flush className="p-2">
          <TableEmptyState
            table={emptyTable}
            additionalFilterActive={filtered}
            onClearAdditionalFilters={() => setFiltered(false)}
          />
          {!filtered ? (
            <div className="pb-2 text-center">
              <Button
                size="xs"
                variant="ghost"
                onClick={() => setFiltered(true)}
              >
                Re-apply filter
              </Button>
            </div>
          ) : null}
        </Panel>
      </Demo>
    </div>
  );
}

function RelatedRecordRowSpecimen() {
  const f = useFixture();
  const items: RelatednessOut["items"] = [
    {
      entity: "product",
      shortcode: f.productCode,
      title: f.productName,
      score: 0.94,
      evidence: [
        { signal: "purchase_line", detail: "bought 4 times", weight: 0.6 },
        { signal: "recipe_ingredient", detail: "staple", weight: 0.34 },
      ],
    },
    {
      entity: "vendor",
      shortcode: f.vendorCode,
      title: f.vendorName,
      score: 0.72,
      evidence: [{ signal: "recent_order", detail: "last week", weight: 0.72 }],
    },
    {
      entity: "recipe",
      shortcode: f.recipeCode,
      title: "Weeknight lentil soup",
      score: 0.58,
      evidence: [{ signal: "shared_ingredient", detail: null, weight: 0.58 }],
    },
  ];
  return (
    <div onClickCapture={interceptLinks}>
      <RecordList>
        {items.map((item) => (
          <RelatedRecordRow
            key={`${item.entity}:${item.shortcode}`}
            item={item}
          />
        ))}
      </RecordList>
    </div>
  );
}

function CheckOutcomeSpecimen() {
  return (
    <Demo label="Data-quality check outcomes">
      <CheckOutcome state="pass" />
      <CheckOutcome state="gap" />
      <CheckOutcome state="gap" defect label="Defect" />
      <CheckOutcome state="excepted" />
      <CheckOutcome state="not_applicable" />
      <CheckOutcome state="pass" iconOnly label="Passed (icon only)" />
    </Demo>
  );
}

function AiProposalCardSpecimen() {
  const f = useFixture();
  return (
    <div className="grid min-w-0 gap-4 lg:grid-cols-2">
      <Demo label="Evidence-mode proposal with text diff" stack>
        <AiProposalCard
          label="Suggested description"
          icon="product"
          confidence="high"
          probability={0.93}
          reasoning="Label photo and vendor receipt agree on cold-pressed Koroneiki 3 L tin."
          diff={
            <AiTextDiff current={f.productShort} proposed={f.productName} />
          }
          provenance={
            <AiProvenance
              model="synthetic-model"
              analyzedAt={new Date("2026-12-17T18:00:00Z")}
              cacheStatus="miss"
            />
          }
        />
      </Demo>
      <Demo label="Medium confidence with cache hit" stack>
        <AiProposalCard
          label="Suggested category"
          confidence="medium"
          probability={0.68}
          reasoning="Matches pantry cooking oils used across 6 logged recipes."
          provenance={
            <AiProvenance
              model="synthetic-model"
              analyzedAt={new Date("2026-12-17T12:30:00Z")}
              cacheStatus="hit"
            />
          }
        >
          <p className="text-sm font-medium text-foreground-strong">
            Pantry · Cooking Oils
          </p>
        </AiProposalCard>
      </Demo>
    </div>
  );
}

function NeedsYouChromeSpecimen() {
  const f = useFixture();
  const [band, setBand] = useState<NeedsYouBand>("all");

  const alertCard: NeedsYouQuestionWire = {
    id: "00000000-0000-4000-8000-000000000001",
    kind: "world_anomaly",
    clusterKey: "anomaly:double-bill",
    clusterCount: 1,
    prompt: "Two identical charges posted from Corner Market on the same day.",
    createdAt: "2026-12-17T15:00:00.000Z",
    urgency: "alert",
    primaryRef: {
      entity: "purchase",
      id: "PUR-8B2C",
      label: f.vendorName,
    },
    secondaryRef: null,
    anomaly: {
      code: "merchant_double_bill",
      summary: "Duplicate card authorization within 4 minutes",
      amountMinor: 4250,
    },
    actions: [
      {
        id: "ack",
        kind: "acknowledge_alert",
        label: "Mark expected",
        standing: false,
      },
      { id: "dismiss", kind: "dismiss", label: "Dismiss", standing: false },
    ],
  };

  const missingFactCard: NeedsYouQuestionWire = {
    id: "00000000-0000-4000-8000-000000000002",
    kind: "duplicate_or_conflict",
    clusterKey: "dup:product",
    clusterCount: 3,
    prompt: "Are these two pantry entries the same bottle?",
    createdAt: "2026-12-17T14:00:00.000Z",
    urgency: "missing_fact",
    primaryRef: {
      entity: "product",
      id: f.productCode,
      label: f.productShort,
    },
    secondaryRef: {
      entity: "product",
      id: "PRD-9N4T",
      label: "Koroneiki Olive Oil 3L",
    },
    missingFact: {
      fact: "Itemized receipt line or UPC barcode to confirm package volume.",
      searchesTried: ["Gmail order archive (90 days)", "Shop order history"],
      supplier: "document",
      unblocksCount: 3,
      materialityMinor: 5547,
      suggestedDrop: "Drop the store receipt PDF to clear all 3 linked rows.",
    },
    aiSuggestion: {
      actionId: "merge",
      confidence: 0.91,
      rationale: "Same vendor, unit price, and 3 L container size.",
      proposedRule: null,
    },
    actions: [
      {
        id: "merge",
        kind: "merge_same",
        label: "Merge records",
        standing: false,
      },
      {
        id: "distinct",
        kind: "keep_distinct",
        label: "Keep distinct",
        standing: false,
      },
    ],
  };

  return (
    <div className="grid min-w-0 gap-4" onClickCapture={interceptLinks}>
      <Demo label="Band filter and rule code">
        <NeedsYouBandFilter
          value={band}
          onValueChange={setBand}
          counts={{ totalCount: 9, alertCount: 2, missingFactCount: 7 }}
        />
        <RuleCode code="RUL-4K8M" />
      </Demo>
      <div className="grid min-w-0 gap-4 lg:grid-cols-2">
        <Panel tone="default" flush className="space-y-2.5 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <UrgencyBadge item={alertCard} />
            <EntityRefLink
              entity="purchase"
              id="PUR-8B2C"
              name={f.vendorName}
            />
          </div>
          <p className="text-sm text-foreground">{alertCard.prompt}</p>
          <NeedsYouDetail item={alertCard} />
        </Panel>
        <Panel tone="default" flush className="space-y-2.5 p-3">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <UrgencyBadge item={missingFactCard} />
            <EntityRefLink
              entity="product"
              id={f.productCode}
              name={f.productShort}
            />
            <ComparedRefs refs={[missingFactCard.secondaryRef!]} />
          </div>
          <NeedsYouDetail item={missingFactCard} />
          {missingFactCard.aiSuggestion ? (
            <AiSuggestionNote
              suggestion={missingFactCard.aiSuggestion}
              actions={missingFactCard.actions}
            />
          ) : null}
        </Panel>
      </div>
    </div>
  );
}

export const entityChromeSpecimens: SpecimenRenderers<"entity-chrome"> = {
  "entity-ref-link": EntityRefLinkSpecimen,
  "entity-cover": EntityCoverSpecimen,
  "page-header-chrome": PageHeaderChromeSpecimen,
  "entity-identity-marks": EntityIdentityMarksSpecimen,
  "sidebar-rail": SidebarRailSpecimen,
  "list-totals-evidence": ListTotalsEvidenceSpecimen,
  "table-footer-bar": TableFooterBarSpecimen,
  "entity-empty-states": EntityEmptyStatesSpecimen,
  "related-record-row": RelatedRecordRowSpecimen,
  "check-outcome": CheckOutcomeSpecimen,
  "ai-proposal-card": AiProposalCardSpecimen,
  "needs-you-chrome": NeedsYouChromeSpecimen,
};
