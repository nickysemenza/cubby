import type { DecisionStep } from "@cubby/schemas/decision-step";
import { useId, useState } from "react";

import { toggleInSet } from "~/lib/toggle-in-set";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { SparkBars } from "~/ui/data-ink/spark-echarts";
import {
  AttributeIcon,
  registerAttributeIcons,
} from "~/ui/domain/attribute-icon";
import { ChipCluster, FilterChipGroup } from "~/ui/domain/chip-cluster";
import { DecisionSteps } from "~/ui/domain/decision-steps";
import { DocumentViewerList } from "~/ui/domain/document-viewer-list";
import { Facts, NotRecordedValue, AddFactValue } from "~/ui/domain/facts";
import {
  DomainDot,
  IconTile,
  MonogramTile,
  type SunroomDomainTone,
} from "~/ui/domain/icon-tile";
import { Image, ImagePreviewCard } from "~/ui/domain/image";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { Ledger, LedgerCell, LedgerRow } from "~/ui/domain/ledger";
import { MediaCover } from "~/ui/domain/media-cover";
import { KindTag, OptionGlyph } from "~/ui/domain/option-glyph";
import { PersonAvatar, UnknownPersonValue } from "~/ui/domain/person-avatar";
import { PhoneRows } from "~/ui/domain/phone-rows";
import {
  RecordDetail,
  RecordDot,
  RecordGroup,
  RecordHeading,
  RecordList,
  RecordMore,
  RecordRow,
  RecordTotal,
} from "~/ui/domain/record-list";
import { RecordPill, RecordPillHost } from "~/ui/domain/record-pill";
import { StageGlyph, StateBadge, StateMark } from "~/ui/domain/state-badge";
import {
  CompactPhotoGrid,
  FullRecordBridgeFooter,
  HeroFigureStrip,
  MilestoneArc,
  NarrativeBlock,
  ReceiptLedger,
  StackedBreakdown,
  SummaryMasthead,
  SummarySection,
} from "~/ui/domain/summary-blocks";
import { TileOverlay } from "~/ui/domain/tile-overlay";
import { TrackTimeline } from "~/ui/domain/track-timeline";
import { HandledIcon } from "~/ui/icons/handled.gen";
import { ItemIcon } from "~/ui/icons/item.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";

import { SAMPLE_IMAGE_URL, useFixture } from "./sandbox-context";
import { Demo, type SpecimenRenderers } from "./specimen-kit";

// Specimen glyphs outside the eager core and entity sets.
registerAttributeIcons({ handled: HandledIcon });

function RecordPillSpecimen() {
  const f = useFixture();
  // Marks fill --record-pill-mark (16px); a larger tile would overflow it.
  const mark = <ItemIcon aria-hidden className="size-4 text-domain-pantry" />;
  return (
    <div className="space-y-3">
      <Demo label="Default host">
        <RecordPill name={f.productName} mark={mark} />
        <RecordPill
          name={f.productShort}
          mark={mark}
          qualifier={f.locationPath}
          fact={{ text: "$18.49" }}
        />
        <RecordPill
          name="Refund"
          mark={mark}
          fact={{ text: "−$4.20", negative: true }}
          badge="default"
        />
      </Demo>
      <Demo label="States">
        <RecordPill name={f.productShort} mark={mark} state="current" />
        <RecordPill name={f.productShort} mark={mark} state="selected" />
        <RecordPill name={f.productShort} mark={mark} state="deleted" />
        <RecordPill name={f.productShort} mark={mark} replaced="PRD-9X2Q" />
      </Demo>
      <RecordPillHost host="mixed">
        <Demo label="Mixed host (type prefix shown)">
          <RecordPill name={f.productShort} mark={mark} type="PRD" />
          <RecordPill name={f.vendorName} mark={mark} type="VEN" oneLine />
        </Demo>
      </RecordPillHost>
    </div>
  );
}

function StateBadgeSpecimen() {
  return (
    <div className="space-y-3">
      <Demo label="Row badges by phase">
        <StateBadge
          option={{ label: "Needs you", stage: "needs_you" }}
          phase="needs"
        />
        <StateBadge
          option={{ label: "Working", stage: "working" }}
          phase="active"
        />
        <StateBadge
          option={{ label: "Waiting", stage: "waiting" }}
          phase="active"
          reason="Waiting on the vendor's shipping email"
        />
        <StateBadge
          option={{ label: "Stuck", stage: "stuck" }}
          phase="active"
          stalled
        />
        <StateBadge
          option={{ label: "Done", stage: "done" }}
          phase="finished"
        />
        <StateBadge
          option={{ label: "Ended", stage: "ended" }}
          phase="finished"
        />
      </Demo>
      <Demo label="Header size">
        <StateBadge
          option={{ label: "Needs you", stage: "needs_you" }}
          phase="needs"
          size="header"
        />
      </Demo>
      <Demo label="StageGlyph · StateMark">
        {(
          ["needs_you", "working", "waiting", "stuck", "done", "ended"] as const
        ).map((stage) => (
          <StageGlyph key={stage} stage={stage} />
        ))}
        <StateMark kind="needs" />
        <StateMark kind="failed" />
      </Demo>
    </div>
  );
}

function PhoneRowsSpecimen() {
  return (
    <div className="max-w-sm">
      <PhoneRows
        label="Example products"
        onShowTable={() => {}}
        rows={[
          { kind: "group", id: "tools", label: "Tools", count: 1 },
          {
            kind: "row",
            id: "saw",
            title: "Folding saw",
            detail: [
              { id: "brand", node: "Example Brand" },
              { id: "onHand", node: "2 on hand" },
            ],
            trailing: "$24.00",
          },
        ]}
      />
    </div>
  );
}

function RecordListSpecimen() {
  const f = useFixture();
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <RecordList
        aria-label="Pantry records"
        footer={
          <p className="text-xs text-muted-foreground">
            Counted Saturday, Nov 2
          </p>
        }
      >
        <RecordHeading label="Low stock" count={3} />
        <RecordGroup
          label="Pantry"
          count={2}
          more={<RecordMore label="View all" onClick={() => {}} />}
        >
          <RecordRow
            leading={<RecordDot tone="warning" label="Low" />}
            primary={f.productName}
            secondary={f.locationPath}
            trailing={<CurrencyValue value={f.amount} />}
            actions={
              <Button size="xs" variant="outline">
                Restock
              </Button>
            }
          />
          <RecordRow
            leading={<RecordDot state="done" label="Stocked" />}
            primary="Basmati rice"
            secondary="Pantry / Bin 2"
            facts={[
              { id: "qty", label: "Qty", value: "3 bags" },
              { id: "last", label: "Last", value: "Oct 12" },
            ]}
          />
        </RecordGroup>
        <RecordDetail summary="Show the receipt line">
          <p className="text-sm break-words">Line 3: {f.productShort}</p>
        </RecordDetail>
        <RecordTotal>
          Total <CurrencyValue value={f.amount * 3} />
        </RecordTotal>
      </RecordList>
      <Demo label="Pending, error and empty" stack>
        <RecordList state={{ status: "pending", rows: 2 }} />
        <RecordList
          state={{
            status: "error",
            error: new Error("Pantry read failed"),
            title: "pantry",
            onRetry: () => {},
          }}
        />
        <RecordList empty="No records yet." />
      </Demo>
    </div>
  );
}

function LedgerSpecimen() {
  const f = useFixture();
  return (
    <Ledger aria-label="Ledger rows">
      {[f.productName, "Basmati rice"].map((name) => (
        <LedgerRow key={name}>
          <LedgerCell slot="leading">
            <MonogramTile label={name} domain="purchases" size="xs" />
          </LedgerCell>
          <LedgerCell slot="primary">{name}</LedgerCell>
          <LedgerCell slot="secondary">{f.vendorName}</LedgerCell>
          <LedgerCell slot="trailing">
            <CurrencyValue value={f.amount} />
          </LedgerCell>
        </LedgerRow>
      ))}
    </Ledger>
  );
}

function FactsSpecimen() {
  const f = useFixture();
  const facts = [
    {
      id: "brand",
      label: "Brand",
      icon: <AttributeIcon name="vendor" />,
      value: f.vendorName,
    },
    {
      id: "place",
      label: "Place",
      icon: <AttributeIcon name="location" />,
      value: f.locationPath,
    },
    {
      id: "price",
      label: "Price",
      icon: <AttributeIcon name="money" />,
      value: <CurrencyValue value={f.amount} />,
    },
    {
      id: "expiry",
      label: "Expiry",
      icon: <AttributeIcon name="date" />,
      value: <NotRecordedValue />,
    },
    {
      id: "barcode",
      label: "Barcode",
      icon: <AttributeIcon name="identifier" />,
      value: <AddFactValue label="barcode" onAdd={() => {}} />,
    },
    {
      id: "stock",
      label: "Stock",
      icon: <AttributeIcon name="inventory" />,
      value: "1 bottle",
      tone: "warning" as const,
      caption: "Below the reorder point",
    },
  ];
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Demo label="layout=list" stack>
        <Facts layout="list" facts={facts} />
      </Demo>
      <Demo label="layout=inline" stack>
        <Facts layout="inline" facts={facts.slice(0, 3)} />
      </Demo>
    </div>
  );
}

function KeyNumbersSpecimen() {
  const f = useFixture();
  return (
    <div className="space-y-4">
      <KeyNumbers
        layout="strip"
        label="Spend summary"
        items={[
          {
            label: "This year",
            value: <CurrencyValue value={f.amount * 120} />,
            money: true,
            spark: <SparkBars values={f.spark} />,
          },
          {
            label: "Purchases",
            value: f.bigCount,
            context: "8 days ago",
          },
          {
            label: "Refunds",
            value: <CurrencyValue value={f.negativeAmount} />,
            money: true,
            tone: "positive",
          },
        ]}
      />
      <KeyNumbers
        layout="inline"
        label="List summary"
        items={[
          { label: "this year", value: "$2,481.20" },
          { label: "purchases", value: String(f.count) },
        ]}
      />
      <KeyNumbers
        layout="tallies"
        label="Stage tallies"
        items={[
          { label: "Needs you", value: 3 },
          { label: "Working", value: 12 },
          { label: "Done", value: f.bigCount },
        ]}
      />
      <div className="max-w-74">
        <KeyNumbers
          layout="column"
          label="Side column totals"
          items={[
            {
              label: "Products",
              qualifier: "including subcategories",
              value: f.bigCount,
            },
            {
              label: "Spend over 12 months",
              value: <CurrencyValue value={f.amount * 120} />,
              spark: <SparkBars values={f.spark} />,
              context: "8 days ago",
            },
          ]}
        />
      </div>
      <KeyNumbers layout="strip" label="Loading" items={[]} loadingCount={3} />
    </div>
  );
}

function ChipClusterSpecimen() {
  const f = useFixture();
  return (
    <div className="max-w-md">
      <ChipCluster
        leading="Tags"
        items={f.tags.map((tag) => ({
          key: tag,
          label: tag,
          node: (
            <Badge variant="outline" size="sm">
              {tag}
            </Badge>
          ),
        }))}
        more={2}
      />
    </div>
  );
}

function FilterChipsSpecimen() {
  const [selected, setSelected] = useState<ReadonlySet<string>>(
    () => new Set(["planning"]),
  );
  return (
    <FilterChipGroup
      label="Status"
      options={["planning", "active", "done", "archived"]}
      selected={selected}
      onToggle={(value) =>
        setSelected((previous) => toggleInSet(previous, value))
      }
      formatLabel={(value) => value[0]?.toUpperCase() + value.slice(1)}
    />
  );
}

function OptionGlyphSpecimen() {
  return (
    <div className="space-y-3">
      <Demo label="Eager glyphs, tinted and inherited">
        {(
          [
            "success",
            "pending",
            "info",
            "search",
            "unknown",
            "error",
            "failure",
          ] as const
        ).map((name, index) => (
          <OptionGlyph
            key={name}
            name={name}
            label={name}
            color={index % 2 ? `var(--category-${index + 1})` : undefined}
          />
        ))}
      </Demo>
      <Demo label="KindTag">
        <KindTag option={{ label: "Receipt", glyph: "info" }} />
        <KindTag option={{ label: "Return", glyph: "delete" }} />
        <KindTag option={{ label: "Gift" }} />
      </Demo>
    </div>
  );
}

function AttributeIconSpecimen() {
  return (
    <Demo label="Muted attribute glyphs beside labels">
      {(
        [
          ["kind", "Kind"],
          ["tags", "Tags"],
          ["date", "Date"],
          ["money", "Cost"],
          ["choice", "Choice"],
          ["structured", "Structured"],
          ["product", "Product"],
        ] as const
      ).map(([name, label]) => (
        <span
          key={name}
          className="inline-flex items-center gap-1.5 text-sm text-foreground"
        >
          <AttributeIcon name={name} />
          {label}
        </span>
      ))}
    </Demo>
  );
}

const ICON_TILE_DOMAINS: readonly SunroomDomainTone[] = [
  "plan",
  "cook",
  "pantry",
  "garden",
  "house",
  "purchases",
  "finance",
];

function IconTileSpecimen() {
  return (
    <div className="space-y-3">
      <Demo label="Sizes">
        {(["xs", "sm", "md", "lg"] as const).map((size) => (
          <IconTile key={size} size={size}>
            <ItemIcon />
          </IconTile>
        ))}
      </Demo>
      <Demo label="Solid Rich Orchard domain tiles">
        {ICON_TILE_DOMAINS.map((domain) => (
          <IconTile key={domain} size="sm" domain={domain} variant="solid">
            <ItemIcon />
          </IconTile>
        ))}
      </Demo>
      <Demo label="DomainDot and MonogramTile (tinted + solid)">
        {ICON_TILE_DOMAINS.map((domain) => (
          <span key={domain} className="inline-flex items-center gap-1.5">
            <DomainDot domain={domain} />
            <MonogramTile label={domain} domain={domain} />
            <MonogramTile label={domain} domain={domain} variant="solid" />
          </span>
        ))}
      </Demo>
    </div>
  );
}

function PersonAvatarSpecimen() {
  const f = useFixture();
  return (
    <Demo label="People">
      {[
        { id: "person-a", name: f.personName },
        { id: "person-b", name: "Jordan Rivera" },
        { id: "person-c", name: "李" },
      ].map((person) => (
        <span
          key={person.id}
          className="inline-flex min-w-0 items-center gap-1.5 text-sm"
        >
          <PersonAvatar id={person.id} name={person.name} />
          <span className="min-w-0 break-words">{person.name}</span>
        </span>
      ))}
      <UnknownPersonValue />
    </Demo>
  );
}

function ImageSpecimen() {
  const f = useFixture();
  return (
    <div className="flex flex-wrap items-start gap-4">
      <Image
        src={SAMPLE_IMAGE_URL}
        alt={f.productShort}
        size={64}
        unoptimized
        className="size-16 rounded-well"
        previewMeta={{ title: f.productName, subtitle: f.locationPath }}
      />
      <Image unoptimized alt="Missing photo" size={64} className="size-16" />
      <div className="w-64 max-w-full">
        <ImagePreviewCard
          src={SAMPLE_IMAGE_URL}
          alt={f.productShort}
          previewMeta={{
            title: f.productName,
            meta: "Photographed Oct 12",
            photoCount: 4,
          }}
        />
      </div>
    </div>
  );
}

function MediaCoverSpecimen() {
  const f = useFixture();
  return (
    <Demo label="Cover, multi-photo and placeholder">
      <MediaCover
        images={[{ url: SAMPLE_IMAGE_URL }]}
        entityKind="product"
        alt={f.productShort}
        size={64}
      />
      <MediaCover
        images={[{ url: SAMPLE_IMAGE_URL }]}
        totalCount={5}
        entityKind="product"
        size={64}
      />
      <MediaCover images={[]} entityKind="product" size={64} />
      <MediaCover images={[]} placeholder="none" size={40} />
    </Demo>
  );
}

function TileOverlaySpecimen() {
  return (
    <Demo label="Count and remove">
      <div className="relative size-20 overflow-hidden rounded-well bg-well">
        <TileOverlay count={4} />
      </div>
      <div className="relative size-20 overflow-hidden rounded-well bg-well">
        <TileOverlay
          remove={{ "aria-label": "Remove photo", onClick: () => {} }}
        />
      </div>
    </Demo>
  );
}

const DECISION_STEPS: readonly DecisionStep[] = [
  {
    key: "match",
    label: "Match the product",
    status: "done",
    summary: "Olive oil",
    action: "link",
    blockedReason: null,
  },
  {
    key: "shelf",
    label: "Choose a shelf",
    status: "needs_input",
    summary: null,
    action: "change",
    blockedReason: null,
  },
  {
    key: "price",
    label: "Confirm the price",
    status: "blocked",
    summary: null,
    action: "create",
    blockedReason: "Waiting on the receipt total",
  },
  {
    key: "split",
    label: "Split the cost",
    status: "not_needed",
    summary: null,
    action: null,
    blockedReason: null,
  },
];

function DecisionStepsSpecimen() {
  return (
    <DecisionSteps
      steps={DECISION_STEPS}
      renderBody={(step) => (
        <p className="text-sm text-muted-foreground">
          {step.summary ?? step.blockedReason ?? "Answer to continue."}
        </p>
      )}
    />
  );
}

function DocumentViewerListSpecimen() {
  return (
    <div className="max-w-xl">
      <DocumentViewerList
        documents={[
          {
            id: "doc-1",
            url: "data:text/plain;charset=utf-8,Synthetic%20warranty%20card",
            filename: "warranty-card.txt",
            size: 2048,
          },
        ]}
      />
    </div>
  );
}

function SummaryBlocksSpecimen() {
  const f = useFixture();
  const receiptId = useId();

  return (
    <div className="grid max-w-3xl min-w-0 gap-5">
      <SummaryMasthead
        eyebrow="Pantry purchase"
        title={f.productName}
        dek={f.sentence}
        meta={[
          {
            id: "vendor",
            label: "Vendor",
            icon: "vendor",
            value: f.vendorName,
          },
        ]}
      />
      <HeroFigureStrip
        hero={{
          id: "total",
          label: "Total paid",
          icon: "money",
          value: <CurrencyValue value={13} />,
        }}
        secondary={[
          { id: "items", label: "Items", icon: "number", value: f.count },
        ]}
      />
      <SummarySection title="Progress">
        <MilestoneArc
          label="Purchase progress"
          nodes={[
            {
              id: "order",
              label: "Ordered",
              icon: "purchase",
              state: "completed",
            },
            {
              id: "receive",
              label: "Received",
              icon: "shipment",
              state: "active",
            },
            { id: "file", label: "Filed", icon: "handled", state: "upcoming" },
          ]}
        />
      </SummarySection>
      <SummarySection title="Purchase photo">
        <CompactPhotoGrid
          layout="cover"
          images={[
            {
              id: "cover",
              url: SAMPLE_IMAGE_URL,
              alt: "Sample inventory photograph",
            },
          ]}
          className="max-w-40"
        />
      </SummarySection>
      <NarrativeBlock
        title="Storage"
        decisions={[{ id: "shelf", label: "Location", detail: f.locationPath }]}
      >
        <p>{f.sentence}</p>
      </NarrativeBlock>
      <SummarySection title="Cost breakdown">
        <StackedBreakdown
          label="Cost breakdown"
          items={[
            {
              id: "products",
              label: "Products",
              value: 12,
              display: <CurrencyValue value={12} />,
            },
            {
              id: "tax",
              label: "Tax",
              value: 1,
              display: <CurrencyValue value={1} />,
            },
          ]}
        />
      </SummarySection>
      <SummarySection id={receiptId} title="Receipt">
        <ReceiptLedger
          lines={[
            {
              id: "product",
              label: f.productName,
              icon: "product",
              value: <CurrencyValue value={12} />,
            },
            {
              id: "tax",
              label: "Tax",
              icon: "money",
              value: <CurrencyValue value={1} />,
            },
          ]}
        />
      </SummarySection>
      <FullRecordBridgeFooter
        items={[{ id: receiptId, label: "Receipt", count: 1 }]}
        onOpenFullRecord={(id) => {
          if (id)
            document.getElementById(id)?.scrollIntoView({ block: "nearest" });
        }}
      />
    </div>
  );
}

function TrackTimelineSpecimen() {
  return (
    <TrackTimeline
      subtitle="Work · 3 active streams"
      title="Recent household activity"
      lanes={[
        { id: "bank", label: "bank", color: "var(--chart-1)" },
        { id: "capture", label: "capture", color: "var(--chart-2)" },
        { id: "pantry", label: "pantry", color: "var(--chart-3)" },
      ]}
      events={[
        {
          id: "e1",
          lane: "capture",
          title: "Matched Costco receipt #8841",
          timestamp: "12m",
          trailing: <PersonAvatar id="person-a" name="Nicky Semenza" />,
        },
        {
          id: "e2",
          lane: "pantry",
          title: "Added 6 staples to weekly restock",
          timestamp: "38m",
          trailing: <PersonAvatar id="person-b" name="Jordan Rivera" />,
        },
        {
          id: "e3",
          lane: "capture",
          title: "Extracted Trader Joe's photo",
          timestamp: "1h",
          trailing: <PersonAvatar id="person-a" name="Nicky Semenza" />,
        },
        {
          id: "e4",
          lane: "bank",
          title: "Reconciled Chase statement",
          timestamp: "2h",
          trailing: <PersonAvatar id="person-c" name="Sam Chen" />,
        },
        {
          id: "e5",
          lane: "bank",
          title: "Synced daily ledger snapshot",
          timestamp: "6h",
          mergesFrom: ["capture", "pantry"],
          trailing: <PersonAvatar id="person-d" name="Cubby Bot" />,
        },
      ]}
    />
  );
}

export const domainSpecimens: SpecimenRenderers<"domain"> = {
  "summary-blocks": SummaryBlocksSpecimen,
  "record-pill": RecordPillSpecimen,
  "state-badge": StateBadgeSpecimen,
  "phone-rows": PhoneRowsSpecimen,
  "record-list": RecordListSpecimen,
  ledger: LedgerSpecimen,
  facts: FactsSpecimen,
  "key-numbers": KeyNumbersSpecimen,
  "chip-cluster": () => (
    <div className="space-y-3">
      <ChipClusterSpecimen />
      <FilterChipsSpecimen />
    </div>
  ),
  "option-glyph": OptionGlyphSpecimen,
  "attribute-icon": AttributeIconSpecimen,
  "icon-tile": IconTileSpecimen,
  "person-avatar": PersonAvatarSpecimen,
  image: ImageSpecimen,
  "media-cover": MediaCoverSpecimen,
  "tile-overlay": TileOverlaySpecimen,
  "decision-steps": DecisionStepsSpecimen,
  "track-timeline": TrackTimelineSpecimen,
  "document-viewer-list": DocumentViewerListSpecimen,
};
