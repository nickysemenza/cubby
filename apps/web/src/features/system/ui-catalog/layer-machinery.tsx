import type { ReadableFieldEnvelope } from "@cubby/schemas/field-envelope";
import type { Machinery } from "@cubby/schemas/kernel/machinery";
import { useState } from "react";

import { CurrencyValue } from "~/ui/data-ink/currency-value";
import {
  AgentSwimlaneBoard,
  type SwimlaneLane,
  SwimlaneLegend,
} from "~/ui/machinery/agent-swimlane-board";
import { DecisionLevels } from "~/ui/machinery/decision-levels";
import { DispatchWidget } from "~/ui/machinery/dispatch-widget";
import { IridescentProposalFrame } from "~/ui/machinery/iridescent-proposal-frame";
import {
  KeyboardTriageDeck,
  type TriageDeckItem,
} from "~/ui/machinery/keyboard-triage-deck";
import { LifecycleStepper } from "~/ui/machinery/lifecycle-stepper";
import { MachineryPanel } from "~/ui/machinery/machinery-panel";
import { ProvenanceGlyph } from "~/ui/machinery/provenance-glyph";
import { FieldRecordValue } from "~/ui/machinery/record-value";
import { RunningPulse } from "~/ui/machinery/running-pulse";
import { SourceStack } from "~/ui/machinery/source-stack";
import { ChangedValue, TrackedValue } from "~/ui/machinery/value-change";
import { FieldValueMark } from "~/ui/machinery/value-mark";
import { Button } from "~/ui/primitives/button";

import { useFixture } from "./sandbox-context";
import { Demo, type SpecimenRenderers } from "./specimen-kit";

function IridescentProposalFrameSpecimen() {
  const f = useFixture();
  const [active, setActive] = useState(true);
  return (
    <Demo label="Unconfirmed proposal" stack className="max-w-md">
      <IridescentProposalFrame active={active} showLabel>
        <div className="space-y-2 p-4">
          <p className="text-sm font-medium">Rename to “{f.productName}”</p>
          <div className="flex gap-2">
            <Button size="sm" onClick={() => setActive(false)}>
              Confirm
            </Button>
            <Button size="sm" variant="outline" onClick={() => setActive(true)}>
              Reset
            </Button>
          </div>
        </div>
      </IridescentProposalFrame>
    </Demo>
  );
}

function ProvenanceGlyphSpecimen() {
  return (
    <Demo label="Kinds">
      {(["direct", "inherited", "ai", "conflict"] as const).map((kind) => (
        <span key={kind} className="inline-flex items-center gap-1.5 text-sm">
          <ProvenanceGlyph kind={kind} /> {kind}
        </span>
      ))}
    </Demo>
  );
}

const STEPS = [
  { id: "ordered", label: "Ordered" },
  { id: "shipped", label: "Shipped" },
  { id: "received", label: "Received" },
  { id: "reconciled", label: "Reconciled" },
];

function LifecycleStepperSpecimen() {
  return (
    <Demo label="Current, failed and finished" stack>
      <LifecycleStepper label="Purchase lifecycle" steps={STEPS} current={1} />
      <LifecycleStepper
        label="Failed purchase"
        steps={STEPS}
        current={2}
        failed
      />
      <LifecycleStepper
        label="Finished purchase"
        steps={STEPS}
        current={3}
        finished
      />
    </Demo>
  );
}

function DispatchWidgetSpecimen() {
  const f = useFixture();
  return (
    <div className="grid gap-4 md:grid-cols-[16rem_auto]">
      <DispatchWidget
        variant="card"
        status={{
          running: 3,
          queued: f.bigCount,
          needsYou: f.count,
          stuck: 1,
          behind: false,
        }}
      />
      <DispatchWidget
        variant="rail"
        status={{
          running: undefined,
          queued: undefined,
          needsYou: undefined,
          stuck: 0,
          behind: true,
        }}
      />
    </div>
  );
}

function RunningPulseSpecimen() {
  return (
    <Demo label="Active, still and idle">
      <RunningPulse />
      <RunningPulse animate={false} />
      <RunningPulse active={false} />
    </Demo>
  );
}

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

const machinery: Machinery = {
  stage: "working",
  nextActor: "cubby",
  computedAt: "2026-11-02T15:04:00Z",
  inputsChangedAt: "2026-11-02T14:58:00Z",
  scopes: [],
  asks: [],
  gaps: { items: [], shown: 0, total: 0 },
  inputs: { items: [], shown: 0, total: 0 },
  drift: null,
  totalCostMicros: 18_400,
  resetPreview: null,
  truncated: false,
};

function MachineryPanelSpecimen() {
  return (
    <div className="max-w-md">
      <MachineryPanel read={machinery} scope="record" />
    </div>
  );
}

const LANES: SwimlaneLane[] = [
  {
    key: "mail",
    label: "Mail import",
    sublabel: "Every 15 min",
    nodes: [
      { key: "fetch", status: "done", label: "Fetch", count: 42 },
      { key: "parse", status: "running", label: "Parse", meta: "12s" },
      { key: "file", status: "queued", label: "File" },
    ],
  },
  {
    key: "receipts",
    label: "Receipts",
    nodes: [
      { key: "read", status: "done", label: "Read" },
      {
        key: "match",
        status: "needs",
        label: "Match items",
        proposal: true,
        meta: "3 proposals",
      },
      { key: "price", status: "failed", label: "Price", meta: "Timeout" },
    ],
  },
];

function AgentSwimlaneBoardSpecimen() {
  const [selected, setSelected] = useState<{
    lane: string;
    node: string;
  } | null>(null);
  return (
    <div className="space-y-3">
      <SwimlaneLegend />
      <AgentSwimlaneBoard
        lanes={LANES}
        selected={selected}
        onSelect={setSelected}
        renderDetail={(lane, node) => (
          <p className="text-sm">
            {lane.label} · {node.label}: {node.status}
          </p>
        )}
        empty={<p className="text-sm text-muted-foreground">No work.</p>}
      />
    </div>
  );
}

function KeyboardTriageDeckSpecimen() {
  const f = useFixture();
  const [pending, setPending] = useState<string | null>(null);
  const items: TriageDeckItem[] = [
    {
      key: "one",
      title: "Is this the same product?",
      subject: <span className="text-sm">{f.productName}</span>,
      meta: "From a receipt",
      proposal: true,
      approveLabel: "Merge",
      review: "Open the review to compare both records.",
    },
    {
      key: "two",
      title: "Which shelf is this on?",
      subject: <span className="text-sm">{f.locationPath}</span>,
      proposal: false,
      review: "Needs a location; answer it in the full review.",
    },
  ];
  return (
    <KeyboardTriageDeck
      items={items}
      pendingKey={pending}
      onApprove={(key) => setPending(key)}
      hotkeyScope="deck"
    />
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
  "provenance-glyph": ProvenanceGlyphSpecimen,
  "lifecycle-stepper": LifecycleStepperSpecimen,
  "dispatch-widget": DispatchWidgetSpecimen,
  "running-pulse": RunningPulseSpecimen,
  "decision-levels": DecisionLevelsSpecimen,
  "source-stack": SourceStackSpecimen,
  "machinery-panel": MachineryPanelSpecimen,
  "agent-swimlane-board": AgentSwimlaneBoardSpecimen,
  "keyboard-triage-deck": KeyboardTriageDeckSpecimen,
  "value-change": ValueChangeSpecimen,
  "value-mark": ValueMarkSpecimen,
  "record-value": RecordValueSpecimen,
};
