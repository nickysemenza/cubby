import { ArrowCounterClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowCounterClockwise";
import { useId, useState, type ReactNode } from "react";

import { formatCalendarDay } from "~/lib/date-format";
import { useColorScheme } from "~/lib/hooks/use-appearance";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { SparkBars } from "~/ui/data-ink/spark-bars";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { Picker } from "~/ui/forms/picker";
import { LifecycleStepper } from "~/ui/machinery/lifecycle-stepper";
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
  function step(direction: number) {
    const next = tasks[tasks.indexOf(selected) + direction];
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
              onPrev={() => step(-1)}
              onNext={() => step(1)}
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
              <LifecycleStepper
                label="Import steps"
                steps={[
                  { id: "read", label: "Read" },
                  { id: "match", label: "Match" },
                  { id: "save", label: "Save" },
                ]}
                current={1}
              />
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

export function KitchenSink() {
  const appScheme = useColorScheme();
  const [override, setOverride] = useState<Scheme>();
  const scheme = override ?? appScheme;
  const [revision, reset] = useState(0);
  return (
    <div className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <span
          aria-hidden="true"
          className="mr-2 text-base font-semibold max-sm:w-full"
        >
          Kitchen Sink
        </span>
        <Picker
          label="Appearance"
          mode="segmented"
          options={[
            { value: "light", label: "Light" },
            { value: "dark", label: "Dark" },
          ]}
          value={scheme}
          onValueChange={(value) =>
            setOverride(value === "dark" ? "dark" : "light")
          }
        />
        <span className="ml-auto text-xs text-muted-foreground">
          Sample data only
        </span>
        <Button variant="outline" size="sm" onClick={() => reset(revision + 1)}>
          <ArrowCounterClockwiseIcon />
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
