import type { ReadableFieldEnvelope } from "@cubby/schemas/field-envelope";
import { useState } from "react";

import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { DecisionLevels } from "~/ui/machinery/decision-levels";
import { IridescentProposalFrame } from "~/ui/machinery/iridescent-proposal-frame";
import { FieldRecordValue } from "~/ui/machinery/record-value";
import {
  ContributionLedger,
  ContributionRow,
  LayerTag,
  SegmentedScoreBar,
  type ScoreSegment,
} from "~/ui/machinery/score-contribution";
import { SourceStack } from "~/ui/machinery/source-stack";
import { ChangedValue, TrackedValue } from "~/ui/machinery/value-change";
import { FieldValueMark, ProvenanceGlyph } from "~/ui/machinery/value-mark";
import { Button } from "~/ui/primitives/button";

import { useFixture } from "./sandbox-context";
import { Demo, type SpecimenRenderers } from "./specimen-kit";

function IridescentProposalFrameSpecimen() {
  const f = useFixture();
  const [outcome, setOutcome] = useState<
    "suggested" | "confirmed" | "dismissed"
  >("suggested");
  const suggested = outcome === "suggested";
  return (
    <Demo
      label="Suggested, then confirmed or dismissed"
      stack
      className="max-w-md"
    >
      <IridescentProposalFrame active={suggested} showLabel={suggested}>
        <div className="space-y-2 p-4">
          <p className="text-sm font-medium break-words">
            Rename to “{f.productName}”
          </p>
          <p className="text-xs text-muted-foreground" aria-live="polite">
            {suggested
              ? "Suggested from the Corner Market receipt."
              : outcome === "confirmed"
                ? "Confirmed. The name is now yours."
                : "Dismissed. Cubby won't suggest it again."}
          </p>
          <div className="flex flex-wrap gap-2">
            {suggested ? (
              <>
                <Button size="sm" onClick={() => setOutcome("confirmed")}>
                  Confirm
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setOutcome("dismissed")}
                >
                  Dismiss
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setOutcome("suggested")}
              >
                Reset
              </Button>
            )}
          </div>
        </div>
      </IridescentProposalFrame>
    </Demo>
  );
}

const PROVENANCE = [
  { kind: "direct", label: "Set by you" },
  { kind: "inherited", label: "From the shelf" },
  { kind: "ai", label: "Suggested by Cubby" },
  { kind: "conflict", label: "Sources disagree" },
] as const;

function DecisionLevelsSpecimen() {
  return (
    <DecisionLevels
      deciding="source"
      rows={[
        { level: "own", title: "Your value", children: "Not set" },
        { level: "source", title: "Receipt from Corner Market" },
        { level: "cubby", title: "Cubby's estimate" },
        { level: "waiting", title: "Waiting on the next email" },
        { level: "pending", title: "Barcode lookup" },
      ]}
    />
  );
}

function SourceStackSpecimen() {
  return (
    <SourceStack
      rows={[
        { key: "a", status: "deciding", title: "Receipt line 3" },
        {
          key: "b",
          status: "skipped",
          statusLabel: "Older",
          title: "Order confirmation email",
        },
        { key: "c", status: "blocked", title: "Barcode lookup" },
        { key: "d", status: "gap", title: "Unit price" },
        { key: "e", status: "failed", title: "Vendor catalog" },
      ]}
    />
  );
}

const SCORE_SEGMENTS = [
  { key: "category", state: "essential_gap", label: "Category", weight: 3 },
  { key: "price", state: "pass", label: "Unit price", weight: 2 },
  { key: "barcode", state: "gap", label: "Barcode", weight: 1 },
  { key: "receipt", state: "defect", label: "Receipt match", weight: 2 },
  { key: "shelf", state: "exempt", label: "Shelf location", weight: 1 },
] as const satisfies readonly ScoreSegment[];

function ScoreContributionSpecimen() {
  const f = useFixture();
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const values = {
    category: "Missing (essential)",
    price: f.productName,
    barcode: "Missing",
    receipt: "Amount differs",
    shelf: "Optional",
  };
  const toggle = (key: string) =>
    setActiveKey((current) => (current === key ? null : key));

  return (
    <Demo label="Select a segment or expand its check" stack>
      <SegmentedScoreBar
        segments={SCORE_SEGMENTS}
        label="Product score"
        activeKey={activeKey}
        onSegmentClick={toggle}
      />
      <ContributionLedger label="Product score checks">
        {SCORE_SEGMENTS.map(({ key, label, state, weight }) => (
          <ContributionRow
            key={key}
            rowKey={key}
            label={label}
            value={values[key]}
            chain={
              key === "price" ? (
                <>
                  <LayerTag layer="member" full />
                  <LayerTag layer="evidence" peeled />
                </>
              ) : undefined
            }
            contribution={{
              state,
              points: state === "defect" ? 0 : (100 * weight) / 6,
            }}
            highlighted={activeKey === key}
            expanded={activeKey === key}
            onToggle={() => toggle(key)}
          >
            <p className="text-muted-foreground">
              {label} · {values[key]}
            </p>
          </ContributionRow>
        ))}
      </ContributionLedger>
    </Demo>
  );
}

function ValueChangeSpecimen() {
  const f = useFixture();
  const [count, setCount] = useState(f.count);
  return (
    <Demo label="Changes flash once, then settle">
      <Button
        size="sm"
        variant="outline"
        onClick={() => setCount((value) => value + 1)}
      >
        Recount +1
      </Button>
      <TrackedValue identity="ui-catalog:count" value={count}>
        <span className="font-mono text-sm tabular-nums">{count}</span>
      </TrackedValue>
      <ChangedValue change={{ identity: "ui-catalog:amount", value: count }}>
        <CurrencyValue value={f.amount + count} />
      </ChangedValue>
    </Demo>
  );
}

const readonlyCurrent = {
  assignment: null,
  controls: { kind: "readonly", reason: "computed" },
} as const;

const ENVELOPES: readonly { label: string; envelope: ReadableFieldEnvelope }[] =
  [
    {
      label: "Missing",
      envelope: { current: readonlyCurrent, result: { kind: "missing" } },
    },
    {
      label: "Stale",
      envelope: {
        current: readonlyCurrent,
        result: {
          kind: "cached",
          computedAt: "2026-10-01T00:00:00Z",
          freshness: "stale",
          decision: {
            outcome: { kind: "value", value: 12 },
            provenance: { kind: "computed" },
          },
        },
      },
    },
    {
      label: "Inherited",
      envelope: {
        current: readonlyCurrent,
        result: {
          kind: "live",
          decision: {
            outcome: { kind: "value", value: "Kitchen" },
            provenance: {
              kind: "inherited",
              source: {
                entityKind: "location",
                entityId: "LOC-3H8N",
                name: "Kitchen",
              },
            },
          },
        },
      },
    },
  ];

function ValueMarkSpecimen() {
  return (
    <div className="space-y-3">
      <Demo label="Missing, stale and inherited">
        {ENVELOPES.map(({ label, envelope }) => (
          <span key={label} className="inline-flex items-center gap-2 text-sm">
            <span className="text-muted-foreground">{label}:</span>
            <FieldValueMark envelope={envelope}>
              <span>Kitchen</span>
            </FieldValueMark>
          </span>
        ))}
      </Demo>
      <Demo label="ProvenanceGlyph">
        {PROVENANCE.map(({ kind, label }) => (
          <span key={kind} className="inline-flex items-center gap-1.5 text-sm">
            <ProvenanceGlyph kind={kind} /> {label}
          </span>
        ))}
      </Demo>
    </div>
  );
}

function RecordValueSpecimen() {
  const f = useFixture();
  return (
    <Demo label="Resolved from the record's envelope">
      <FieldRecordValue
        record={{ name: f.productShort }}
        field="shelf"
        resolution={ENVELOPES[0]?.envelope ?? null}
      >
        Shelf B
      </FieldRecordValue>
      <FieldRecordValue record={{ name: f.productShort }} field="name">
        {f.productShort}
      </FieldRecordValue>
    </Demo>
  );
}

export const machinerySpecimens: SpecimenRenderers<"machinery"> = {
  "iridescent-proposal-frame": IridescentProposalFrameSpecimen,
  "decision-levels": DecisionLevelsSpecimen,
  "source-stack": SourceStackSpecimen,
  "score-contribution": ScoreContributionSpecimen,
  "value-change": ValueChangeSpecimen,
  "value-mark": ValueMarkSpecimen,
  "record-value": RecordValueSpecimen,
};
