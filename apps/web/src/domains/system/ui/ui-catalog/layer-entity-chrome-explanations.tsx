import type { ReportBlock } from "@cubby/schemas/entity-report";
import type { EventSource } from "@cubby/schemas/event-source";
import type { ReadableFieldEnvelope } from "@cubby/schemas/field-envelope";
import type { FieldExplanationOutput } from "@cubby/schemas/field-explanation";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { EventSources } from "~/entity/components/event-sources";
import { ResolvedListValue } from "~/entity/display/resolved-list-value";
import { ReportTimeDisplay } from "~/entity/entity-detail/records-ledger";
import { ReportBlocks } from "~/entity/entity-detail/report-slot";
import { DecisionValue } from "~/entity/fields/explanation/decision-chain";
import { ReadableExplanationValue } from "~/entity/fields/explanation/explanation-primitives";
import { ResolutionEvidence } from "~/entity/fields/explanation/resolution-evidence";
import { ValueSource } from "~/entity/fields/explanation/value-source";
import { NotApplicableField } from "~/entity/fields/field-applicability";
import { FieldProvenance } from "~/entity/fields/field-provenance";
import { InheritedMarker } from "~/entity/fields/field-resolution";
import { Button } from "~/ui/primitives/button";
import { Panel } from "~/ui/surfaces/panel";

import { SeededEntityQueryScope } from "./layer-entity-chrome-records";
import { useFixture } from "./sandbox-context";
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

export function EntityFieldProvenanceSpecimen() {
  const f = useFixture();
  const sourceEnvelopes: readonly {
    label: string;
    envelope: ReadableFieldEnvelope;
    plain?: boolean;
  }[] = [
    {
      label: "Own",
      envelope: {
        current: READONLY_CONTROL,
        result: {
          kind: "live",
          decision: {
            outcome: { kind: "value", value: "Pantry" },
            provenance: { kind: "own", ownership: { kind: "record" } },
          },
        },
      },
    },
    {
      label: "Inherited (linked)",
      envelope: {
        current: READONLY_CONTROL,
        result: {
          kind: "live",
          decision: {
            outcome: { kind: "value", value: "Groceries" },
            provenance: {
              kind: "inherited",
              source: {
                entityKind: "vendor",
                entityId: f.vendorCode,
                name: f.vendorName,
              },
            },
          },
        },
      },
    },
    {
      label: "Inherited (plain)",
      plain: true,
      envelope: {
        current: READONLY_CONTROL,
        result: {
          kind: "live",
          decision: {
            outcome: { kind: "value", value: "Groceries" },
            provenance: {
              kind: "inherited",
              source: {
                entityKind: "vendor",
                entityId: f.vendorCode,
                name: f.vendorName,
              },
            },
          },
        },
      },
    },
    {
      label: "Allocated",
      envelope: {
        current: READONLY_CONTROL,
        result: {
          kind: "live",
          decision: {
            outcome: { kind: "value", value: "Mixed" },
            provenance: { kind: "allocated" },
          },
        },
      },
    },
    {
      label: "Computed (stale)",
      envelope: {
        current: READONLY_CONTROL,
        result: {
          kind: "cached",
          computedAt: "2026-12-10T10:00:00Z",
          freshness: "stale",
          decision: {
            outcome: { kind: "value", value: f.amount },
            provenance: { kind: "computed" },
          },
        },
      },
    },
    {
      label: "Waiting",
      envelope: {
        current: READONLY_CONTROL,
        result: { kind: "missing" },
      },
    },
  ];

  return (
    <SeededEntityQueryScope>
      <div className="grid min-w-0 gap-4" onClickCapture={interceptLinks}>
        <Demo label="FieldProvenance (full and compact)">
          <FieldProvenance
            provenance={{
              kind: "reference",
              sources: [{ entity: "vendor", label: null, relation: "vendor" }],
            }}
          />
          <FieldProvenance
            provenance={{
              kind: "derived",
              sources: [
                { entity: "purchase", label: null, relation: "purchases" },
                { entity: "expense", label: null, relation: "expenses" },
              ],
            }}
          />
          <FieldProvenance
            provenance={{
              kind: "relation",
              sources: [{ entity: null, label: "Receipt PDF", relation: null }],
            }}
          />
          <FieldProvenance
            compact
            provenance={{
              kind: "derived",
              sources: [
                { entity: "purchase", label: null, relation: "purchases" },
              ],
            }}
          />
          <FieldProvenance
            compact
            provenance={{
              kind: "derived",
              sources: [
                { entity: null, label: "USDA FoodData", relation: null },
              ],
            }}
          />
        </Demo>
        <Demo label="ValueSource">
          {sourceEnvelopes.map(({ label, envelope, plain }) => (
            <span
              key={label}
              className="inline-flex flex-wrap items-center gap-1.5 rounded-chip border border-border px-2 py-1 text-xs"
            >
              <span className="text-muted-foreground">{label}:</span>
              <ValueSource envelope={envelope} plain={plain} />
            </span>
          ))}
        </Demo>
        <div className="grid min-w-0 gap-4 md:grid-cols-2">
          <Demo label="InheritedMarker and NotApplicableField">
            <span className="inline-flex items-center gap-1 text-sm text-muted-foreground">
              <InheritedMarker title="Inherited from Corner Market" />
              <span>Groceries</span>
            </span>
            <NotApplicableField reason="Services do not carry a barcode or package weight." />
          </Demo>
          <Demo label="ResolvedListValue (direct + inherited references)" stack>
            <ResolvedListValue
              items={[
                {
                  label: f.vendorName,
                  inherited: false,
                  ref: { entityKind: "vendor", entityId: f.vendorCode },
                },
                {
                  label: "Spring garden",
                  inherited: true,
                  ref: { entityKind: "project", entityId: "PRJ-2K8D" },
                },
                {
                  label: "Seasonal staple",
                  inherited: true,
                  ref: null,
                },
              ]}
              renderReference={(ref, label) => (
                <EntityRefLink
                  entity={ref.entityKind === "vendor" ? "vendor" : "project"}
                  id={ref.entityId}
                  name={label}
                />
              )}
            />
          </Demo>
        </div>
      </div>
    </SeededEntityQueryScope>
  );
}

export function FieldExplanationEvidenceSpecimen() {
  const f = useFixture();
  const [previewReset, setPreviewReset] = useState(false);

  const evidence: NonNullable<FieldExplanationOutput["resolutionEvidence"]> = {
    outcome: "resolved",
    fallbackSource: null,
    chain: {
      kind: "records",
      title: "Category precedence",
      empty: "No category sources found.",
      rows: [
        {
          key: "own",
          entity: null,
          id: null,
          title: "This record override",
          trailing: "Cooking oils",
          lines: [{ text: "Explicitly set by household member." }],
        },
        {
          key: "vendor",
          entity: "vendor",
          id: f.vendorCode,
          title: f.vendorName,
          trailing: "Groceries",
          lines: [{ text: "Vendor default spending category." }],
        },
        {
          key: "product",
          entity: "product",
          id: f.productCode,
          title: f.productShort,
          trailing: "Unset",
        },
        {
          key: "blocked",
          entity: null,
          id: null,
          title: "Receipt classifier",
          trailing: "Blocked",
          lines: [{ text: "Confidence below threshold.", tone: "destructive" }],
        },
      ],
    },
    steps: [
      {
        rowIndex: 0,
        source: "self",
        effect: "used",
        reason: "assigned",
        observed: [],
      },
      {
        rowIndex: 1,
        source: "vendor",
        effect: "overridden",
        reason: "vendor_enabled",
        observed: [
          {
            label: "Vendor category",
            entity: { entityKind: "vendor", entityId: f.vendorCode },
            value: { mode: "mapped", category: "SPC-4H7N" },
          },
        ],
      },
      {
        rowIndex: 2,
        source: "product",
        effect: "fallback",
        reason: "not_set",
        observed: [],
      },
      {
        rowIndex: 3,
        source: "classifier",
        effect: "blocked",
        reason: "vendor_unusable",
        observed: [],
      },
    ],
    contributors: [
      {
        chain: {
          kind: "records",
          title: f.productShort,
          empty: "",
          rows: [
            {
              key: "contrib-1",
              entity: "product",
              id: f.productCode,
              title: f.productShort,
              trailing: "$18.49",
              state: { kind: "done", label: "Matched" },
            },
          ],
        },
      },
    ],
  };

  return (
    <SeededEntityQueryScope>
      <div className="grid min-w-0 gap-5" onClickCapture={interceptLinks}>
        <div className="grid min-w-0 gap-4 lg:grid-cols-2">
          <Demo
            label="ReadableExplanationValue (scalars, money, checks, records)"
            stack
          >
            <Panel tone="default" flush className="space-y-2 p-3 text-xs">
              <div className="flex flex-wrap items-center gap-3">
                <ReadableExplanationValue value={f.amount} property="amount" />
                <ReadableExplanationValue value={true} />
                <ReadableExplanationValue value={null} />
                <ReadableExplanationValue
                  value="pass"
                  property="product_category"
                />
                <ReadableExplanationValue value="2026-12-17" />
              </div>
              <ReadableExplanationValue
                value={{
                  partyId: "LPY-2D9F",
                  partyName: f.personName,
                  weight: 1849,
                  basis: "even_split",
                }}
              />
              <ReadableExplanationValue
                value={{
                  source: "receipt_ocr",
                  url: f.url,
                  amount: f.amount,
                  verified: true,
                }}
              />
            </Panel>
          </Demo>
          <Demo label="DecisionValue (sites, code, structured JSON)" stack>
            <Panel tone="default" flush className="space-y-2 p-3 text-xs">
              <DecisionValue
                entity="project"
                field="locations"
                value={["LOC-3H8N", "North Patio"]}
              />
              <DecisionValue value={f.productCode} />
              <DecisionValue
                value={{
                  amount: f.amount,
                  basis: "item_price",
                  incomplete: false,
                  suggested: true,
                }}
              />
            </Panel>
          </Demo>
        </div>
        <Demo
          label="ResolutionEvidence (priority ledger + reset preview)"
          stack
        >
          <div className="flex items-center gap-2">
            <Button
              size="xs"
              variant="outline"
              onClick={() => setPreviewReset((current) => !current)}
            >
              {previewReset ? "Exit reset preview" : "Preview reset target"}
            </Button>
          </div>
          <Panel tone="default" flush className="overflow-hidden px-3 py-2">
            <ResolutionEvidence
              evidence={evidence}
              resetPreviewSource={{
                entityKind: "vendor",
                entityId: f.vendorCode,
                name: f.vendorName,
              }}
              previewingReset={previewReset}
            />
          </Panel>
        </Demo>
      </div>
    </SeededEntityQueryScope>
  );
}

export function EntityReportsEventsSpecimen() {
  const f = useFixture();
  const sources: readonly EventSource[] = [
    {
      icon: "purchase",
      label: f.vendorName,
      ref: { entity: "purchase", id: "PUR-8B2C" },
    },
    {
      icon: "email",
      label: "Order confirmation",
      url: f.url,
    },
    { icon: "agent", label: "Receipt parser" },
    { icon: "camera", label: "Label photo" },
  ];

  const blocks: readonly ReportBlock[] = [
    {
      kind: "progress",
      label: "Receipt lines",
      processed: 8,
      total: 10,
      summary: "8 of 10 matched",
      detail: "Two lines are waiting on product barcode resolution.",
    },
    {
      kind: "stats",
      title: "Order figures",
      figures: [
        { label: "Recorded", value: f.amount * 3, format: "money" },
        { label: "Items", value: 4, format: "count" },
        {
          label: "Status",
          value: null,
          format: "text",
          text: "Reconciled",
          tone: "positive",
        },
      ],
    },
    {
      kind: "chart",
      mark: "stack",
      format: "money",
      marker: 70,
      caption: "Recorded spend vs paperwork total",
      series: [
        { label: "Groceries", value: 48, tone: "positive" },
        { label: "Tax & shipping", value: 14, tone: "muted" },
      ],
    },
    {
      kind: "chart",
      mark: "bar",
      format: "money",
      series: [
        { label: f.productShort, value: f.amount },
        { label: "Sea salt", value: 6.5 },
      ],
    },
    {
      kind: "chart",
      mark: "line",
      title: "Lines matched",
      format: "count",
      series: [
        { label: "Oct", value: 4 },
        { label: "Nov", value: 9 },
        { label: "Dec", value: 7 },
      ],
    },
    {
      kind: "table",
      title: "Line breakdown",
      columns: ["Record", "Status", "Amount"],
      rows: [
        {
          id: "r1",
          ref: { entity: "product", id: f.productCode },
          cells: [f.productName, "Matched", "$18.49"],
          presentation: {
            "1": { kind: "status", state: "done" },
            "2": { kind: "figure" },
          },
        },
        {
          id: "r2",
          ref: { entity: "vendor", id: f.vendorCode },
          cells: [f.vendorName, "Needs review", "$6.50"],
          presentation: {
            "1": { kind: "status", state: "warning" },
            "2": { kind: "figure" },
          },
        },
      ],
    },
    {
      kind: "note",
      text: "Tracked under PRJ-2K8D and shelved at LOC-3H8N.",
    },
    {
      kind: "note",
      tone: "warning",
      strong: true,
      text: "Paperwork total differs by $0.50 from posted settlement.",
    },
  ];

  return (
    <SeededEntityQueryScope>
      <div className="grid min-w-0 gap-4" onClickCapture={interceptLinks}>
        <div className="grid min-w-0 gap-4 lg:grid-cols-2">
          <Demo label="ReportTimeDisplay (instant, date, local, unknown)" stack>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
              <ReportTimeDisplay
                time={{ kind: "instant", value: "2026-12-17T18:30:00.000Z" }}
              />
              <ReportTimeDisplay
                time={{ kind: "instant", value: "2026-12-17T18:30:00.000Z" }}
                clockOnly
              />
              <ReportTimeDisplay time={{ kind: "date", value: "2026-12-17" }} />
              <ReportTimeDisplay
                time={{
                  kind: "local",
                  value: "2026-12-17T09:15:00",
                  timezone: "America/Los_Angeles",
                }}
              />
              <ReportTimeDisplay
                time={{
                  kind: "unknown",
                  receiptAt: "2026-12-17T12:00:00.000Z",
                }}
              />
            </div>
          </Demo>
          <Demo label="EventSources">
            <EventSources sources={sources} />
          </Demo>
        </div>
        <Demo
          label="ReportBlocks (progress, stats, charts, table, notes)"
          stack
        >
          <Panel tone="default" flush className="p-3">
            <ReportBlocks blocks={blocks} />
          </Panel>
        </Demo>
      </div>
    </SeededEntityQueryScope>
  );
}
