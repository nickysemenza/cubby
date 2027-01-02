import type { FieldSuggestion } from "@cubby/schemas/ai";
import type { NeedsYouQuestionWire } from "@cubby/schemas/needs-you";
import type { RelatednessOut } from "@cubby/schemas/relatedness";
import { useState } from "react";

import { EntityCover } from "~/entity/components/entity-cover";
import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
import { EntityPill } from "~/entity/components/entity-pill";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { MemberAvatar } from "~/entity/components/member-avatar";
import { RecordEmoji } from "~/entity/components/record-emoji";
import { RecordBucketLabel } from "~/entity/components/record-labels";
import { SelectableEntityChip } from "~/entity/components/ref-link/leaf";
import { ReportRefLink } from "~/entity/components/report-ref-link";
import { VendorMark } from "~/entity/components/vendor-cell";
import { CheckOutcome } from "~/entity/display/check-outcome";
import { DataQualityValue } from "~/entity/display/data-quality-value";
import {
  QualityResult,
  type RecordQualityCheck,
} from "~/entity/entity-detail/record-quality";
import { EntityIcon } from "~/entity/entity-identity";
import { ListEvidenceSummary } from "~/entity/entity-list/list-evidence-summary";
import { ListTotalSummary } from "~/entity/entity-list/list-total-summary";
import { DuplicateCompareTable } from "~/entity/machinery/duplicate-compare-table";
import { NeedsYouCard } from "~/entity/machinery/needs-you-card";
import {
  AiSuggestionNote,
  ComparedRefs,
  type NeedsYouBand,
  NeedsYouBandFilter,
  NeedsYouDetail,
  UrgencyBadge,
} from "~/entity/machinery/needs-you-parts";
import { BadgeCount, BadgeLink } from "~/entity/navigation/badge-link";
import { currentSidebarItem, navSections } from "~/entity/navigation/nav-items";
import { QuickActionsMenu } from "~/entity/navigation/quick-actions-menu";
import { SidebarNav } from "~/entity/navigation/sidebar-nav";
import { RecordTitle } from "~/entity/page/record-title";
import { LocationIcon } from "~/entity/presentation/location-icons";
import { RelatedRecordRow } from "~/entity/relatedness/related-record-row";
import { GraphRecordLink } from "~/entity/relationships/graph-record-content";
import {
  AiProposalCard,
  AiProvenance,
  AiTextDiff,
} from "~/entity/suggestions/ai-proposal-card";
import { FieldSuggestionHint } from "~/entity/suggestions/field-suggestion-hint";
import { TableEmptyState } from "~/entity/table/entity-empty-states";
import { TableFooterBar } from "~/entity/table/table-footer-bar";
import { formatCount } from "~/lib/number-format";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { DenseCellContext } from "~/ui/data-ink/stacked-value";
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
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { PageHeader } from "~/ui/surfaces/page-header";
import { Panel } from "~/ui/surfaces/panel";

import {
  EntityFieldProvenanceSpecimen,
  EntityReportsEventsSpecimen,
  FieldExplanationEvidenceSpecimen,
} from "./layer-entity-chrome-explanations";
import {
  EntityActionVerbsSpecimen,
  EntityEditingControlsSpecimen,
  EntityMediaPreviewsPendingSpecimen,
  EntityProseSearchSpecimen,
  ProductFactsNutritionSpecimen,
  RecordMetadataPillsSpecimen,
  SeededEntityQueryScope,
} from "./layer-entity-chrome-records";
import { LikelyDuplicatesListSpecimen } from "./likely-duplicates-specimen";
import { SAMPLE_IMAGE_URL, useFixture } from "./sandbox-context";
import { Demo, type SpecimenRenderers } from "./specimen-kit";

function interceptLinks(event: React.MouseEvent) {
  if (event.target instanceof Element && event.target.closest("a")) {
    event.preventDefault();
  }
}

function EntityRefLinkSpecimen() {
  const f = useFixture();
  const [selectedChip, setSelectedChip] = useState<string>("product");
  return (
    <SeededEntityQueryScope>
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
          <EntityRefLink
            entity="vendor"
            id={f.vendorCode}
            name={f.vendorName}
          />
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
        <Demo label="SelectableEntityChip">
          <SelectableEntityChip
            entity="product"
            id={f.productCode}
            name={f.productShort}
            selected={selectedChip === "product"}
            onSelect={() => setSelectedChip("product")}
            showTypeCode
            fact="3 L"
            badge="default"
            displayImage={{ url: SAMPLE_IMAGE_URL }}
          />
          <SelectableEntityChip
            entity="ingredient"
            id="ING-5R2K"
            name="Extra-virgin olive oil"
            selected={selectedChip === "ingredient"}
            onSelect={() => setSelectedChip("ingredient")}
            showTypeCode
            fact="2 tbsp"
            displayImage={null}
          />
          <SelectableEntityChip
            entity="recipe"
            id={f.recipeCode}
            name="Weeknight lentil soup"
            selected={false}
            disabled
            onSelect={() => undefined}
            emoji="🍲"
            displayImage={null}
          />
        </Demo>
        <Demo label="ReportRefLink and GraphRecordLink">
          <ReportRefLink
            reference={{ entity: "product", id: f.productCode }}
            text={f.productShort}
          />
          <ReportRefLink
            reference={{ entity: "unroutedKind", id: "EXT-1" }}
            text="Unrouted report ref"
          />
          <GraphRecordLink
            node={{
              entityKind: "product",
              entityId: f.productCode,
              label: f.productShort,
              image: { url: SAMPLE_IMAGE_URL },
            }}
          />
          <GraphRecordLink
            node={{
              entityKind: "vendor",
              entityId: f.vendorCode,
              label: f.vendorName,
            }}
            disambiguate
          />
          <GraphRecordLink
            node={{
              entityKind: "recipe",
              entityId: f.recipeCode,
              label: "Weeknight lentil soup",
            }}
            bare
          />
        </Demo>
      </div>
    </SeededEntityQueryScope>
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
      <Demo label="RecordTitle" stack>
        <RecordTitle>{f.productName}</RecordTitle>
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
      <Demo label="RecordBucketLabel">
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
      <Demo label="EntityIdentityMark (image, emoji, icon, person, sizes, entityBadge)">
        <EntityIdentityMark
          entity="product"
          displayImage={{ url: SAMPLE_IMAGE_URL }}
          size="compact"
        />
        <EntityIdentityMark
          entity="product"
          displayImage={{ url: SAMPLE_IMAGE_URL }}
          size="row"
        />
        <EntityIdentityMark
          entity="product"
          displayImage={{ url: SAMPLE_IMAGE_URL }}
          size="card"
        />
        <EntityIdentityMark
          entity="purchase"
          displayImage={{ url: SAMPLE_IMAGE_URL }}
          pixels={28}
          entityBadge
        />
        <EntityIdentityMark
          entity="recipe"
          displayImage={null}
          emoji="🍲"
          size="row"
          entityBadge
        />
        <EntityIdentityMark
          entity="vendor"
          displayImage={null}
          size="row"
          entityBadge
        />
        <EntityIdentityMark
          entity="ledgerParty"
          id="LPY-2D9F"
          name={f.personName}
          displayImage={null}
          size="row"
          entityBadge
        />
      </Demo>
      <Demo label="RecordEmoji, EntityIcon and LocationIcon">
        <RecordEmoji entity="product" emoji="🫒" size={18} />
        <RecordEmoji
          entity="productCategory"
          record={{ effectiveFeature: "food" }}
          size={18}
        />
        <RecordEmoji entity="recipe" size={18} />
        {(
          [
            "product",
            "recipe",
            "vendor",
            "purchase",
            "plant",
            "project",
          ] as const
        ).map((entity) => (
          <EntityIcon key={entity} entity={entity} size={18} />
        ))}
        {(
          ["room", "shelf", "drawer", "box", "cabinet", "furniture"] as const
        ).map((type) => (
          <LocationIcon
            key={type}
            type={type}
            product={null}
            size={18}
            colored
          />
        ))}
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

/** Without Work, whose badge reads live status. */
const specimenSections = navSections.filter(
  (section) => section.root.root !== "work",
);

function SidebarNavSpecimen() {
  const f = useFixture();
  const countFor = (item: { entity?: string }) =>
    item.entity === "inventory"
      ? { count: 418 }
      : item.entity === "recipe"
        ? { count: 64 }
        : {};
  const current = currentSidebarItem("/inventory");
  return (
    <div
      className="flex flex-wrap items-start gap-6"
      onClickCapture={interceptLinks}
    >
      <Demo label="Collapsed rail (48px)">
        <div className="flex flex-col items-center rounded-tray border border-border bg-tray p-2">
          <SidebarNav
            sections={specimenSections}
            expanded={false}
            current={current}
            countFor={countFor}
          />
        </div>
      </Demo>
      <Demo label="Expanded sidebar">
        <div className="w-[var(--app-sidebar-expanded-width)] rounded-tray border border-border bg-tray p-2">
          <SidebarNav
            sections={specimenSections}
            expanded
            current={current}
            countFor={countFor}
          />
        </div>
      </Demo>
      <Demo label="BadgeCount, BadgeLink and QuickActionsMenu" stack>
        <div className="flex flex-wrap items-center gap-3">
          <Badge variant="secondary">
            <BadgeCount count={42} noun="items" />
          </Badge>
          <Badge variant="secondary">
            <BadgeCount count={f.bigCount} noun="records" />
          </Badge>
          <BadgeLink
            railLabel="Inventory"
            stale
            badge={
              <Badge size="xs" variant="secondary">
                <BadgeCount count={418} noun="items" />
              </Badge>
            }
            render={(badge) => (
              <a
                href="#inventory"
                className="inline-flex items-center gap-2 rounded-chip border border-border px-2.5 py-1 text-xs font-medium text-foreground"
              >
                <span>Inventory</span>
                {badge}
              </a>
            )}
          />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <QuickActionsMenu expanded={false} />
          <div className="w-40">
            <QuickActionsMenu expanded />
          </div>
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
  const f = useFixture();
  const qualityChecks: readonly RecordQualityCheck[] = [
    {
      check: "product_image",
      label: "Product photo",
      kind: "missing",
      weight: 3,
      state: "gap",
      stateLabel: "Missing",
    },
    {
      check: "product_orphaned",
      label: "Orphaned record",
      kind: "defect",
      weight: 5,
      state: "gap",
      stateLabel: "Defect",
    },
    {
      check: "product_nutrition",
      label: "Nutrition facts",
      kind: "missing",
      weight: 1,
      state: "excepted",
      stateLabel: "Exempt",
    },
  ];

  return (
    <div className="grid min-w-0 gap-4">
      <Demo label="DataQualityValue (detail & compact)">
        <DataQualityValue
          quality={{
            status: "complete",
            missing: 0,
            passed: 6,
            score: 100,
            earnedWeight: 12,
            totalWeight: 12,
            gaps: [],
            exceptions: [],
          }}
        />
        <DataQualityValue
          quality={{
            status: "needs_data",
            missing: 2,
            passed: 4,
            score: 72,
            earnedWeight: 8,
            totalWeight: 11,
            gaps: [
              {
                check: "product_image",
                facet: "content",
                kind: "missing",
                targetType: "product",
                targetId: f.productCode,
                message: "Missing product photo",
              },
              {
                check: "product_brand",
                facet: "identity",
                kind: "missing",
                targetType: "product",
                targetId: f.productCode,
                message: "Missing brand name",
              },
            ],
            exceptions: [],
          }}
        />
        <DataQualityValue
          quality={{
            status: "defect",
            missing: 1,
            passed: 4,
            score: 40,
            halved: true,
            earnedWeight: 6,
            totalWeight: 10,
            gaps: [
              {
                check: "product_orphaned",
                facet: "integrity",
                kind: "defect",
                targetType: "product",
                targetId: f.productCode,
                message: "Product has no linked inventory or purchases",
              },
            ],
            exceptions: [],
          }}
        />
        <DataQualityValue
          quality={{
            status: "complete_with_exceptions",
            missing: 0,
            passed: 5,
            exempt: 1,
            score: 92,
            earnedWeight: 10,
            totalWeight: 11,
            gaps: [],
            exceptions: [
              {
                check: "product_nutrition",
                reason: "not_applicable",
                note: "Non-food supply item",
                targetType: "product",
                targetId: f.productCode,
                state: "active",
              },
            ],
          }}
        />
        <DataQualityValue quality={undefined} />
        <DenseCellContext value={{ linksTo: null }}>
          <DataQualityValue
            compact
            quality={{
              status: "needs_data",
              missing: 2,
              passed: 4,
              score: 72,
            }}
          />
          <DataQualityValue
            compact
            quality={{
              status: "complete",
              missing: 0,
              passed: 6,
              score: 100,
            }}
          />
        </DenseCellContext>
      </Demo>
      <Demo label="QualityResult (inline, aside and mark)">
        <QualityResult check={qualityChecks[0]!} />
        <QualityResult check={qualityChecks[1]!} />
        <QualityResult check={qualityChecks[2]!} />
        <QualityResult check={qualityChecks[0]!} mark />
        <div className="w-56 rounded-chip border border-border px-2.5 py-1">
          <QualityResult check={qualityChecks[0]!} aside />
        </div>
      </Demo>
      <Demo label="CheckOutcome">
        <CheckOutcome state="pass" />
        <CheckOutcome state="gap" />
        <CheckOutcome state="gap" defect label="Problem" />
        <CheckOutcome state="excepted" />
        <CheckOutcome state="not_applicable" />
        <CheckOutcome state="pass" iconOnly label="Passed (icon only)" />
      </Demo>
    </div>
  );
}

function AiProposalCardSpecimen() {
  const f = useFixture();
  const [applied, setApplied] = useState(false);
  const sampleSuggestion: FieldSuggestion = {
    value: "CAT-6M3R",
    label: "Pantry · Cooking Oils",
    detail: "Matched across 6 prior receipts",
    confidence: "high",
    probability: 0.91,
    reasoning:
      "Cold-pressed olive oil purchases consistently map to Cooking Oils.",
    alternatives: [
      {
        value: "CAT-8T1K",
        label: "Pantry · Condiments",
        detail: null,
        probability: 0.06,
      },
    ],
    operation: "set",
    removals: [],
  };
  return (
    <div className="grid min-w-0 gap-4">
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
      <div className="grid min-w-0 gap-4 lg:grid-cols-2">
        <Demo label="FieldSuggestionHint (actionable)" stack>
          <FieldSuggestionHint
            suggestion={sampleSuggestion}
            applied={applied}
            onApply={() => setApplied(true)}
            currentValue="CAT-0000"
            currentLabel="Uncategorized"
            questionKey="categoryId"
          />
          {applied ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => setApplied(false)}
            >
              Reset suggestion
            </Button>
          ) : null}
        </Demo>
        <Demo label="FieldSuggestionHint (evidence limit outcome)" stack>
          <FieldSuggestionHint
            suggestion={null}
            applied={false}
            outcome={{
              kind: "skipped",
              reason: "evidence_limit",
            }}
          />
        </Demo>
      </div>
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

  const [answered, setAnswered] = useState<string | null>(null);

  return (
    <SeededEntityQueryScope>
      <div className="grid min-w-0 gap-4" onClickCapture={interceptLinks}>
        <Demo label="Band filter">
          <NeedsYouBandFilter
            value={band}
            onValueChange={setBand}
            counts={{ totalCount: 9, alertCount: 2, missingFactCount: 7 }}
          />
          {answered ? (
            <span className="text-xs text-muted-foreground">
              Answered: {answered}
            </span>
          ) : null}
        </Demo>
        <Demo
          label="NeedsYouCard (alert & duplicate with embedded compare)"
          stack
        >
          <NeedsYouCard
            item={alertCard}
            primary
            onAnswer={(action) => setAnswered(action.id)}
          />
          <NeedsYouCard
            item={missingFactCard}
            onAnswer={(action) => setAnswered(action.id)}
          />
        </Demo>
        <Demo label="DuplicateCompareTable (standalone)" stack>
          <DuplicateCompareTable
            item={missingFactCard}
            trailingNote="and 2 similar records"
          />
        </Demo>
        <Demo
          label="NeedsYou parts (UrgencyBadge, ComparedRefs, NeedsYouDetail, AiSuggestionNote)"
          stack
        >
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
        </Demo>
      </div>
    </SeededEntityQueryScope>
  );
}

export const entityChromeSpecimens: SpecimenRenderers<"entity-chrome"> = {
  "entity-ref-link": EntityRefLinkSpecimen,
  "entity-cover": EntityCoverSpecimen,
  "page-header-chrome": PageHeaderChromeSpecimen,
  "entity-identity-marks": EntityIdentityMarksSpecimen,
  "sidebar-nav": SidebarNavSpecimen,
  "list-totals-evidence": ListTotalsEvidenceSpecimen,
  "table-footer-bar": TableFooterBarSpecimen,
  "entity-empty-states": EntityEmptyStatesSpecimen,
  "related-record-row": RelatedRecordRowSpecimen,
  "check-outcome": CheckOutcomeSpecimen,
  "ai-proposal-card": AiProposalCardSpecimen,
  "needs-you-chrome": NeedsYouChromeSpecimen,
  "likely-duplicates-list": LikelyDuplicatesListSpecimen,
  "entity-action-verbs": EntityActionVerbsSpecimen,
  "product-facts-nutrition": ProductFactsNutritionSpecimen,
  "record-metadata-pills": RecordMetadataPillsSpecimen,
  "entity-prose-search": EntityProseSearchSpecimen,
  "entity-field-provenance": EntityFieldProvenanceSpecimen,
  "field-explanation-evidence": FieldExplanationEvidenceSpecimen,
  "entity-reports-events": EntityReportsEventsSpecimen,
  "entity-editing-controls": EntityEditingControlsSpecimen,
  "entity-media-previews-pending": EntityMediaPreviewsPendingSpecimen,
};
