import type { AgentConversationMessage } from "@cubby/schemas/agent-conversation";
import type { RunHealth } from "@cubby/schemas/run-health";
import { useId, useState, type ReactNode } from "react";

import { AgentTranscript } from "~/domains/run/ui/agent-transcript";
import type { AnnunciatorTile } from "~/domains/run/ui/run-annunciator";
import { AnnunciatorStrip } from "~/domains/run/ui/run-deck";
import { RunPhaseWaterfall } from "~/domains/run/ui/run-phase-waterfall";
import { formatCalendarDay } from "~/lib/date-format";
import { useColorScheme } from "~/lib/hooks/use-appearance";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { SparkBars } from "~/ui/data-ink/spark-echarts";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { Picker } from "~/ui/forms/picker";
import { ResetIcon } from "~/ui/icons/reset.gen";
import { Alert, AlertDescription, AlertTitle } from "~/ui/primitives/alert";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { DialogTrigger } from "~/ui/primitives/dialog";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Field, FieldError, FieldLabel } from "~/ui/primitives/field";
import { Input } from "~/ui/primitives/input";
import { Label } from "~/ui/primitives/label";
import { countedProgress, ProgressMeter } from "~/ui/primitives/progress-meter";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Switch } from "~/ui/primitives/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";
import { FloatingInspectorLayout } from "~/ui/surfaces/floating-inspector";
import { Overlay } from "~/ui/surfaces/overlay";
import { SidePanel } from "~/ui/surfaces/side-panel";

import "./kitchen-sink.css";

type Scheme = "light" | "dark";

const tones = {
  Ready: "secondary",
  "In progress": "info",
  Waiting: "warning",
  Done: "positive",
} as const;
type Task = {
  id: number;
  name: string;
  project: string;
  due: string;
  status: keyof typeof tones;
};
const examples: [Task, ...Task[]] = [
  {
    id: 1,
    name: "Order seed trays",
    project: "Garden refresh",
    due: "2026-04-06",
    status: "In progress",
  },
  {
    id: 2,
    name: "Measure raised beds",
    project: "Garden refresh",
    due: "2026-04-06",
    status: "Done",
  },
  {
    id: 3,
    name: "Pick up shelf brackets",
    project: "Pantry",
    due: "2026-04-07",
    status: "Waiting",
  },
  {
    id: 4,
    name: "Label spice jars",
    project: "Pantry",
    due: "2026-04-08",
    status: "Ready",
  },
  {
    id: 5,
    name: "Fix the potting bench",
    project: "Garden refresh",
    due: "2026-04-09",
    status: "Ready",
  },
  {
    id: 6,
    name: "Check drip lines",
    project: "Garden refresh",
    due: "2026-04-11",
    status: "Done",
  },
];

const statusOptions = Object.keys(tones).map((label) => ({
  label,
  value: label,
}));

function Sample({
  title,
  children,
  action,
}: {
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <section className="min-w-0 rounded-sheet border bg-sheet">
      <header className="flex min-h-11 flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5">
        <h2 className="text-sm font-semibold">{title}</h2>
        {action}
      </header>
      {children}
    </section>
  );
}

function TaskEditor({
  task,
  onSave,
}: {
  task: Task;
  onSave: (task: Task) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState(task);
  const invalid = !draft.name.trim();
  return (
    <form
      className="sink-fields grid gap-4 p-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!invalid) onSave({ ...draft, name: draft.name.trim() });
      }}
    >
      <Field>
        <FieldLabel htmlFor={id}>Task name</FieldLabel>
        <Input
          id={id}
          value={draft.name}
          aria-invalid={invalid}
          aria-describedby={invalid ? id + "-error" : undefined}
          onChange={(e) => setDraft({ ...draft, name: e.target.value })}
        />
        {invalid && (
          <FieldError id={id + "-error"}>Enter a task name.</FieldError>
        )}
      </Field>
      <Field>
        <FieldLabel htmlFor={id + "-project"}>Project</FieldLabel>
        <Input
          id={id + "-project"}
          value={draft.project}
          onChange={(e) => setDraft({ ...draft, project: e.target.value })}
        />
      </Field>
      <div className="grid grid-cols-2 gap-[inherit]">
        <Field className="min-w-0">
          <FieldLabel htmlFor={id + "-due"}>Due date</FieldLabel>
          <DatePickerInput
            className="sm:[&>div]:h-(--input-height)"
            id={id + "-due"}
            value={draft.due || null}
            onChange={(due) => setDraft({ ...draft, due: due ?? "" })}
          />
        </Field>
        <Field className="min-w-0">
          <FieldLabel htmlFor={id + "-status"}>Status</FieldLabel>
          <Picker
            inputId={id + "-status"}
            label="Status"
            mode="choose"
            options={statusOptions}
            value={draft.status}
            clearable={false}
            onValueChange={(value) => {
              if (value && Object.hasOwn(tones, value))
                setDraft({ ...draft, status: value as Task["status"] });
            }}
          />
        </Field>
      </div>
      <div className="flex justify-end gap-2 border-t pt-2">
        <Button variant="outline" type="button" onClick={() => setDraft(task)}>
          Revert
        </Button>
        <Button disabled={invalid} type="submit">
          Apply to preview
        </Button>
      </div>
    </form>
  );
}

function Tasks({ scheme }: { scheme: Scheme }) {
  const [tasks, setTasks] = useState<Task[]>(examples);
  const [selected, setSelected] = useState(examples[0]);
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const selectedIndex = tasks.indexOf(selected);
  function step(direction: number) {
    const next = tasks[selectedIndex + direction];
    if (next) setSelected(next);
  }
  return (
    <FloatingInspectorLayout
      title={selected.name}
      onClose={close}
      panel={
        open ? (
          <div
            className="h-full bg-sheet text-foreground"
            data-theme={scheme}
            data-sink=""
          >
            <SidePanel
              label="Task preview"
              eyebrow={selected.project}
              title={selected.name}
              onClose={close}
              onPrev={selectedIndex > 0 ? () => step(-1) : undefined}
              onNext={
                selectedIndex >= 0 && selectedIndex < tasks.length - 1
                  ? () => step(1)
                  : undefined
              }
            >
              <div className="grid min-w-0 gap-3 p-3">
                <div className="flex items-center justify-between">
                  <Badge variant={tones[selected.status]}>
                    {selected.status}
                  </Badge>
                  {selected.due && (
                    <span>
                      Due {formatCalendarDay(selected.due, "monthDay")}
                    </span>
                  )}
                </div>
                <h3 className="border-t pt-3 font-medium">
                  Also in {selected.project || "Unassigned"}
                </h3>
                {tasks
                  .filter(
                    (item) =>
                      item.id !== selected.id &&
                      item.project === selected.project,
                  )
                  .map((item) => (
                    <Button
                      key={item.id}
                      className="min-w-0 justify-start"
                      variant="ghost"
                      onClick={() => setSelected(item)}
                    >
                      <span className="truncate">{item.name}</span>
                    </Button>
                  ))}
              </div>
            </SidePanel>
          </div>
        ) : null
      }
    >
      <div className="sink-pair grid items-start gap-3">
        <Sample
          title="Tasks"
          action={
            <span className="text-xs text-muted-foreground">
              {tasks.filter((t) => t.status === "Done").length} of{" "}
              {tasks.length} complete
            </span>
          }
        >
          <Table aria-label="Example tasks">
            <TableHeader>
              <TableRow>
                <TableHead>Task</TableHead>
                <TableHead className="max-sm:hidden">Project</TableHead>
                <TableHead>Due</TableHead>
                <TableHead>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {tasks.map((item) => (
                <TableRow
                  key={item.id}
                  data-state={item.id === selected.id ? "selected" : undefined}
                >
                  <TableCell>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="max-w-52 px-0 text-xs text-foreground max-sm:max-w-32"
                      aria-pressed={selected.id === item.id}
                      onClick={() => setSelected(item)}
                    >
                      <span className="truncate">{item.name}</span>
                    </Button>
                  </TableCell>
                  <TableCell className="max-w-40 truncate text-muted-foreground max-sm:hidden">
                    {item.project || "Unassigned"}
                  </TableCell>
                  <TableCell>
                    {item.due ? formatCalendarDay(item.due, "monthDay") : "—"}
                  </TableCell>
                  <TableCell>
                    <Badge variant={tones[item.status]}>{item.status}</Badge>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Sample>
        <Sample
          title="Task editor"
          action={
            <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
              Open inspector
            </Button>
          }
        >
          <TaskEditor
            key={selected.id}
            task={selected}
            onSave={(next) => {
              setTasks(
                tasks.map((item) => (item.id === next.id ? next : item)),
              );
              setSelected(next);
            }}
          />
        </Sample>
      </div>
    </FloatingInspectorLayout>
  );
}

function Controls({ scheme }: { scheme: Scheme }) {
  const [open, setOpen] = useState(false);
  const [paused, setPaused] = useState(false);
  return (
    <div className="sink-pair grid gap-3">
      <Sample
        title="Receipt import"
        action={
          <Badge variant={paused ? "secondary" : "positive"}>
            {paused ? "Paused" : "Running"}
          </Badge>
        }
      >
        <div className="sink-fields grid gap-4 p-4">
          <KeyNumbers
            layout="tallies"
            label="Import summary"
            items={[
              { label: "New", value: 3 },
              { label: "Updated", value: 2 },
              { label: "Skipped", value: 2 },
              { label: "Remaining", value: 3 },
            ]}
          />
          <ProgressMeter
            paused={paused}
            value={countedProgress({
              done: 7,
              active: paused ? 0 : 1,
              total: 10,
              unit: "receipts",
            })}
          />
          <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
            <Label>
              <Checkbox defaultChecked />
              Skip duplicates
            </Label>
            <Label>
              <Switch size="sm" />
              Notify when finished
            </Label>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => setPaused(!paused)}>
              {paused ? "Resume" : "Pause"}
            </Button>
            <Overlay
              open={open}
              onOpenChange={setOpen}
              data-theme={scheme}
              className="sink-summary"
              title="Receipt import"
              description="7 of 10 receipts processed. Three purchases were added, two updated and two skipped."
              cancelLabel="Done"
              trigger={
                <DialogTrigger render={<Button variant="outline" />}>
                  View summary
                </DialogTrigger>
              }
            >
              <p className="text-sm text-muted-foreground">
                Step 2 of 3: Matching receipts against existing purchases.
              </p>
            </Overlay>
            <Button disabled variant="secondary">
              Export results
            </Button>
          </div>
        </div>
      </Sample>
      <Sample title="Feedback">
        <div className="sink-fields grid gap-4 p-4">
          <Alert variant="warning">
            <AlertTitle>Missing purchase date</AlertTitle>
            <AlertDescription>
              Choose a date before saving this receipt.
            </AlertDescription>
          </Alert>
          <EmptyState size="inline">No duplicate receipts found.</EmptyState>
          <output className="flex items-center gap-2">
            <Skeleton className="size-6" />
            <Skeleton className="h-3 w-1/2" />
            <span className="ml-auto text-xs text-muted-foreground">
              Loading receipts…
            </span>
          </output>
        </div>
      </Sample>
    </div>
  );
}

type AgentSampleMode = "live" | "held" | "done";

const AGENT_SAMPLE_NOW = Date.parse("2026-04-06T18:05:09.000Z");

const AGENT_SAMPLE_TILES: Record<AgentSampleMode, readonly AnnunciatorTile[]> =
  {
    live: [
      {
        id: "state",
        label: "State",
        value: "Running",
        detail: "Reconciling lines",
        severity: "info",
        firstOut: false,
      },
      {
        id: "heartbeat",
        label: "Heartbeat",
        value: "6 s ago",
        detail: "Progress 8 s ago",
        severity: "quiet",
        firstOut: false,
        ratio: 0.95,
      },
      {
        id: "lease",
        label: "Lease",
        value: "purchase-worker",
        detail: "Until 6:06 PM",
        severity: "quiet",
        firstOut: false,
      },
      {
        id: "gate",
        label: "Gate",
        value: "Open",
        severity: "quiet",
        firstOut: false,
      },
      {
        id: "wake",
        label: "Next wake",
        value: "—",
        severity: "quiet",
        firstOut: false,
      },
      {
        id: "passes",
        label: "Passes",
        value: "2 ok",
        severity: "quiet",
        firstOut: false,
      },
      {
        id: "cost",
        label: "AI cost",
        value: "$0.04",
        detail: "84% cached",
        severity: "quiet",
        firstOut: false,
      },
      {
        id: "context",
        label: "Context",
        value: "32%",
        detail: "64k / 200k",
        severity: "quiet",
        firstOut: false,
        ratio: 0.32,
      },
    ],
    held: [
      {
        id: "state",
        label: "State",
        value: "Held",
        detail: "Rate limit",
        severity: "warning",
        firstOut: false,
      },
      {
        id: "heartbeat",
        label: "Heartbeat",
        value: "14 s ago",
        detail: "Progress 42 s ago",
        severity: "quiet",
        firstOut: false,
        ratio: 0.88,
      },
      {
        id: "lease",
        label: "Lease",
        value: "purchase-worker",
        detail: "Until 6:06 PM",
        severity: "quiet",
        firstOut: false,
      },
      {
        id: "gate",
        label: "Gate",
        value: "Rate limited",
        detail: "Corner Market · 2× 429",
        severity: "fault",
        firstOut: true,
      },
      {
        id: "wake",
        label: "Next wake",
        value: "+45 s",
        detail: "6:06 PM · cron",
        severity: "warning",
        firstOut: false,
      },
      {
        id: "passes",
        label: "Passes",
        value: "1 stuck",
        detail: "sync (3/3)",
        severity: "fault",
        firstOut: false,
      },
      {
        id: "cost",
        label: "AI cost",
        value: "$0.08",
        detail: "79% cached",
        severity: "quiet",
        firstOut: false,
      },
      {
        id: "context",
        label: "Context",
        value: "88%",
        detail: "176k / 200k",
        severity: "warning",
        firstOut: false,
        ratio: 0.88,
      },
    ],
    done: [
      {
        id: "state",
        label: "State",
        value: "Ended",
        severity: "quiet",
        firstOut: false,
      },
      {
        id: "heartbeat",
        label: "Heartbeat",
        value: "Ended",
        severity: "quiet",
        firstOut: false,
      },
      {
        id: "lease",
        label: "Lease",
        value: "Released",
        severity: "quiet",
        firstOut: false,
      },
      {
        id: "gate",
        label: "Gate",
        value: "Clear",
        severity: "quiet",
        firstOut: false,
      },
      {
        id: "wake",
        label: "Next wake",
        value: "—",
        severity: "quiet",
        firstOut: false,
      },
      {
        id: "passes",
        label: "Passes",
        value: "3 ok",
        severity: "quiet",
        firstOut: false,
      },
      {
        id: "cost",
        label: "AI cost",
        value: "$0.06",
        detail: "86% cached",
        severity: "quiet",
        firstOut: false,
      },
      {
        id: "context",
        label: "Context",
        value: "41%",
        detail: "82k / 200k",
        severity: "quiet",
        firstOut: false,
        ratio: 0.41,
      },
    ],
  };

const AGENT_SAMPLE_PHASES: readonly RunHealth["phases"][number][] = [
  {
    phase: "fetch_evidence",
    label: "fetch_evidence",
    startedAt: "2026-04-06T18:02:00.000Z",
    endedAt: "2026-04-06T18:03:20.000Z",
    durationMs: 80_000,
    state: "ended",
    waitCause: null,
  },
  {
    phase: "reconcile",
    label: "reconcile",
    startedAt: "2026-04-06T18:03:20.000Z",
    endedAt: "2026-04-06T18:04:40.000Z",
    durationMs: 80_000,
    state: "held",
    waitCause: "rate_limit",
  },
  {
    phase: "apply_changes",
    label: "apply_changes",
    startedAt: "2026-04-06T18:04:40.000Z",
    endedAt: "2026-04-06T18:05:09.000Z",
    durationMs: 29_000,
    state: "active",
    waitCause: null,
  },
];

const AGENT_SAMPLE_HEALTH: Record<AgentSampleMode, RunHealth> = {
  live: {
    verdict: "progressing",
    waitingOn: null,
    heartbeatAgeS: 6,
    lastProgressAgeS: 8,
    lease: {
      executor: "purchase-worker",
      deadline: "2026-04-06T18:06:00.000Z",
      expired: false,
    },
    nextWakeAt: null,
    wakeSource: null,
    lastTool: null,
    stallReason: null,
    cost: {
      micros: 42_000,
      tokensIn: 64_000,
      tokensOut: 1_200,
      byTier: { standard: 42_000, flex: 0 },
    },
    phases: [...AGENT_SAMPLE_PHASES],
    externalGate: null,
    debug: { passes: [] },
  },
  held: {
    verdict: "held",
    waitingOn: {
      cause: "rate_limit",
      until: "2026-04-06T18:05:54.000Z",
      detail: "Corner Market",
    },
    heartbeatAgeS: 14,
    lastProgressAgeS: 42,
    lease: {
      executor: "purchase-worker",
      deadline: "2026-04-06T18:06:00.000Z",
      expired: false,
    },
    nextWakeAt: "2026-04-06T18:05:54.000Z",
    wakeSource: "cron",
    lastTool: null,
    stallReason: null,
    cost: {
      micros: 80_000,
      tokensIn: 176_000,
      tokensOut: 2_100,
      byTier: { standard: 80_000, flex: 0 },
    },
    phases: [...AGENT_SAMPLE_PHASES],
    externalGate: null,
    debug: { passes: [] },
  },
  done: {
    verdict: "ended",
    waitingOn: null,
    heartbeatAgeS: null,
    lastProgressAgeS: null,
    lease: null,
    nextWakeAt: null,
    wakeSource: null,
    lastTool: null,
    stallReason: null,
    cost: {
      micros: 60_000,
      tokensIn: 82_000,
      tokensOut: 1_800,
      byTier: { standard: 60_000, flex: 0 },
    },
    phases: AGENT_SAMPLE_PHASES.map((phase) => ({ ...phase, state: "ended" })),
    externalGate: null,
    debug: { passes: [] },
  },
};

function agentSampleMessages(
  mode: AgentSampleMode,
): AgentConversationMessage[] {
  return [
    {
      id: "sink-msg-1",
      role: "assistant",
      purpose: "coordinator",
      display: "6:04 PM",
      createdAt: "2026-04-06T18:04:30.000Z",
      metadata: {
        costMicros: 42_000,
        contextWindow: 200_000,
        usage: {
          inputTokens: 12_000,
          outputTokens: 480,
          cacheReadTokens: 52_000,
          cacheWriteTokens: 0,
        },
      },
      parts: [
        {
          type: "reasoning",
          text: "Comparing the Corner Market receipt subtotal against existing purchase lines before writing updates.",
          startedAt: "2026-04-06T18:04:31.000Z",
          durationMs: 3_200,
        },
        {
          type: "tool",
          toolName: "entity_read.get",
          toolCallId: "sink-tc-1",
          input: { entity: "purchase", id: "PUR-4K7M" },
          state: "output-available",
          output: { id: "PUR-4K7M", statedTotal: 24.5 },
          durationMs: 120,
          refs: [
            {
              entity: "purchase",
              id: "PUR-4K7M",
              label: "Corner Market receipt",
            },
          ],
        },
        {
          type: "tool",
          toolName: "entity_read.list",
          toolCallId: "sink-tc-2",
          input: { entity: "expense", purchaseId: "PUR-4K7M" },
          state: "output-available",
          output: { items: [{ id: "EXP-2B9Q", cost: 24.5 }] },
          durationMs: 90,
          refs: [
            {
              entity: "purchase",
              id: "PUR-4K7M",
              label: "Corner Market receipt",
            },
          ],
        },
        ...(mode === "live"
          ? [
              {
                type: "reasoning" as const,
                text: "Checking whether the tax line should stay grouped with produce.",
                startedAt: "2026-04-06T18:05:05.000Z",
              },
            ]
          : mode === "held"
            ? [
                {
                  type: "reasoning" as const,
                  text: "Waiting for the provider rate-limit window before applying the receipt update.",
                  startedAt: "2026-04-06T18:05:05.000Z",
                },
              ]
            : [
                {
                  type: "tool" as const,
                  toolName: "entity.update",
                  toolCallId: "sink-tc-3",
                  input: {
                    entity: "purchase",
                    id: "PUR-4K7M",
                    data: { statedTotal: 24.5 },
                  },
                  state: "output-available" as const,
                  output: { ok: true },
                  durationMs: 145,
                  refs: [
                    {
                      entity: "purchase",
                      id: "PUR-4K7M",
                      label: "Corner Market receipt",
                    },
                  ],
                },
                {
                  type: "text" as const,
                  text: "Updated the Corner Market receipt total and matched its posted expense.",
                },
              ]),
      ],
    },
  ];
}

function AgentRunConsoleSample() {
  const [mode, setMode] = useState<AgentSampleMode>("live");
  const [cursorMs, setCursorMs] = useState<number | null>(null);
  return (
    <Sample
      title="Agent run console & annunciator"
      action={
        <div className="flex flex-wrap items-center gap-1">
          {(
            [
              ["live", "Live thinking"],
              ["held", "Held · 1st-out"],
              ["done", "Settled"],
            ] as const
          ).map(([value, label]) => (
            <Button
              key={value}
              type="button"
              size="sm"
              variant={mode === value ? "secondary" : "ghost"}
              aria-pressed={mode === value}
              onClick={() => setMode(value)}
            >
              {label}
            </Button>
          ))}
        </div>
      }
    >
      <div className="grid min-w-0 gap-3 p-3">
        <AnnunciatorStrip tiles={AGENT_SAMPLE_TILES[mode]} mode="full" />
        <RunPhaseWaterfall
          health={AGENT_SAMPLE_HEALTH[mode]}
          waitUntil={AGENT_SAMPLE_HEALTH[mode].waitingOn?.until ?? null}
          now={AGENT_SAMPLE_NOW}
          compact
          cursorMs={cursorMs}
          onSelectTime={setCursorMs}
        />
        <AgentTranscript
          messages={agentSampleMessages(mode)}
          settlements={[]}
          live={mode === "live"}
          generating={mode === "live"}
          now={AGENT_SAMPLE_NOW}
          contained
        />
      </div>
    </Sample>
  );
}

export function KitchenSinkExamples() {
  const scheme = useColorScheme();
  const [revision, reset] = useState(0);
  return (
    <div className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="ml-auto text-xs text-muted-foreground">
          Sample data only
        </span>
        <Button variant="outline" size="sm" onClick={() => reset(revision + 1)}>
          <ResetIcon />
          Reset
        </Button>
      </div>
      <div
        key={revision}
        data-theme={scheme}
        data-sink=""
        className="@container grid min-w-0 gap-3 rounded-sheet border bg-background p-3 text-foreground max-sm:p-1"
      >
        <Tasks scheme={scheme} />
        <Controls scheme={scheme} />
        <AgentRunConsoleSample />
        <div className="sink-pair grid gap-3">
          <Sample title="Colors">
            <div className="grid grid-cols-4 gap-3 p-3 text-xs text-muted-foreground">
              {Object.entries({
                Canvas: "bg-background",
                Sheet: "bg-sheet",
                Tray: "bg-tray",
                Ink: "bg-foreground",
                Action: "bg-primary",
                Positive: "bg-positive",
                Warning: "bg-warning",
                Error: "bg-destructive",
              }).map(([name, fill]) => (
                <div key={name}>
                  <div className={`mb-1 h-7 rounded-control border ${fill}`} />
                  {name}
                </div>
              ))}
            </div>
          </Sample>
          <Sample title="Activity">
            <KeyNumbers
              layout="strip"
              label="Last 7 days"
              items={[
                {
                  label: "Tasks done",
                  value: 18,
                  context: "Last 7 days",
                  spark: <SparkBars values={[1, 2, 4, 2, 3, 2, 4]} />,
                },
                {
                  label: "Meals logged",
                  value: 12,
                  context: "Last 7 days",
                  spark: <SparkBars values={[2, 1, 3, 1, 2, 1, 2]} />,
                },
              ]}
            />
            <div className="flex flex-wrap gap-2 p-3">
              <Badge variant="positive">Complete</Badge>
              <Badge variant="info">Scheduled</Badge>
              <Badge variant="warning">Needs review</Badge>
              <Badge variant="destructive">Failed</Badge>
            </div>
          </Sample>
        </div>
      </div>
    </div>
  );
}
