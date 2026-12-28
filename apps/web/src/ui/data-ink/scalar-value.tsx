import type { EnumIcon, EnumRole } from "@cubby/schemas/values/enum-palette";
import { cn } from "cn";
import type { ReactNode } from "react";
import { z } from "zod";

import { formatCount } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { MiddleTruncate } from "~/ui/data-ink/middle-truncate";
import { useCellSurface } from "~/ui/data-ink/table/cell-surface";
import { BooleanValue, EnumPill } from "~/ui/primitives/enum-pill";
import JsonRenderer from "~/ui/primitives/json-renderer";
import { NoneValue } from "~/ui/primitives/none-value";
import { LazyPopover } from "~/ui/primitives/popover";
import type { RecordStage } from "~/ui/primitives/record-stage";

export type ScalarDisplayValue =
  | { kind: "empty"; raw: null | undefined }
  | { kind: "text"; raw: string; label: string }
  /** A declared enum value with its roster presentation; `raw` stays the
   * stored value for copy, sort, and filter seeds. */
  | {
      kind: "enum";
      stage?: RecordStage;
      raw: string;
      label: string;
      color: string;
      icon?: ReactNode;
      /** Compiled roster role; presentation is supplied by the owning declaration. */
      role?: EnumRole;
      glyph?: EnumIcon | null;
      description?: string;
    }
  | { kind: "number"; raw: number }
  | { kind: "boolean"; raw: boolean }
  /** `due`: an open record's deadline, tinted once it has passed. */
  | { kind: "date"; raw: string; due?: boolean }
  | { kind: "timestamp"; raw: string | Date }
  | { kind: "list"; raw: string[] }
  /** A structured value with no domain renderer; shown as readable JSON. */
  | { kind: "json"; raw: unknown };

/**
 * A plain number with locale grouping; a zero is a quiet fact, never a dash.
 * In a table cell it reads in the mono figure face and size money uses.
 */
export function NumberValue({ value }: { value: number }) {
  const surface = useCellSurface();
  return (
    <span
      className={cn(
        "tabular-nums",
        surface === "table" && "font-mono text-xs",
        value === 0 && "text-muted-foreground",
      )}
    >
      {formatCount(value, 20)}
    </span>
  );
}

function ListTextValue({ label }: { label: string }) {
  return <MiddleTruncate text={label} title={label} />;
}

const structuredJson = z.json();
type StructuredJson = z.infer<typeof structuredJson>;

function structuredSummary(value: StructuredJson): string | null {
  if (Array.isArray(value))
    return value.length > 0
      ? `${value.length} ${value.length === 1 ? "item" : "items"}`
      : null;
  const object = z.record(z.string(), structuredJson).safeParse(value);
  if (object.success) {
    const count = Object.keys(object.data).length;
    return count > 0 ? `${count} ${count === 1 ? "field" : "fields"}` : null;
  }
  return value == null ? null : String(value);
}

function StructuredValue({
  value,
  surface,
}: {
  value: Extract<ScalarDisplayValue, { kind: "json" }>;
  surface: "list" | "detail" | "plain";
}) {
  const parsed = structuredJson.safeParse(value.raw);
  const summary = parsed.success
    ? structuredSummary(parsed.data)
    : "Structured value";
  if (summary === null)
    return surface === "detail" ? "Not recorded" : <NoneValue />;
  if (surface === "detail")
    return (
      <div className="max-h-80 max-w-full overflow-auto text-xs">
        <JsonRenderer input={value.raw} />
      </div>
    );
  return (
    <LazyPopover
      stopPropagation
      contentClassName="max-h-80 w-[min(32rem,80vw)] overflow-auto"
      trigger={
        <button
          type="button"
          aria-label={`Show ${summary} details`}
          className="block max-w-full truncate text-left text-primary hover:underline"
        >
          {summary}
        </button>
      }
      content={() => <JsonRenderer input={value.raw} />}
    />
  );
}

export function renderScalarValue(
  value: ScalarDisplayValue,
  surface: "list" | "detail" | "plain" = "plain",
): ReactNode {
  switch (value.kind) {
    case "empty":
      return value.raw === undefined ? undefined : surface === "detail" ? (
        "Not recorded"
      ) : (
        <NoneValue />
      );
    case "timestamp":
      return <DateDisplay timestamp={value.raw} />;
    case "date":
      return <DateDisplay start={value.raw} due={value.due} />;
    case "boolean":
      // Beside its label a fact reads as a word; a dense column keeps the mark.
      return surface === "list" ? (
        <BooleanValue value={value.raw} />
      ) : value.raw ? (
        "Yes"
      ) : (
        "No"
      );
    case "number":
      return surface === "plain" ? (
        value.raw
      ) : (
        <NumberValue value={value.raw} />
      );
    case "list":
      return value.raw.length ? (
        value.raw.join(", ")
      ) : surface === "detail" ? (
        "Not recorded"
      ) : (
        <NoneValue />
      );
    case "json":
      return <StructuredValue value={value} surface={surface} />;
    case "enum":
      if (surface === "plain") return value.label;
      return (
        <EnumPill
          value={value.raw}
          optionRole={value.role}
          stage={value.stage}
          glyph={value.glyph}
          color={value.color}
          icon={value.icon}
          description={value.description}
        >
          {value.label}
        </EnumPill>
      );
    case "text":
      if (surface === "plain") return value.label || <NoneValue />;
      if (!value.label) return <NoneValue />;
      return surface === "list" ? (
        <ListTextValue label={value.label} />
      ) : (
        <span className="break-words whitespace-pre-wrap">{value.label}</span>
      );
  }
}
