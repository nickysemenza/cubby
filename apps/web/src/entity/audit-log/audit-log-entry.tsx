import type { AuditJsonValue, AuditLogListOut } from "@cubby/schemas/audit";
import { writeSourceLabels } from "@cubby/schemas/context";
import { storedDateRangeSchema } from "@cubby/schemas/date-range";
import type { Entity } from "@cubby/schemas/entity";
import { identifierEffects } from "@cubby/schemas/external-id";
import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { sortBy } from "es-toolkit";
import { useState } from "react";

import { EntityAuditLink } from "~/entity/components/entity-ref-link";
import { MemberAvatar } from "~/entity/components/member-avatar";
import { EntityIcon } from "~/entity/entities";
import { peekEntityMetadata } from "~/entity/metadata";
import { loadEntityAttributeIcons } from "~/entity/metadata-loader";
import { categoryReference } from "~/entity/presentation/category-reference";
import { formatCalendarDay, formatInstant } from "~/lib/date-format";
import { dateSpanParts } from "~/lib/date-span";
import { formatCount } from "~/lib/number-format";
import { wasm } from "~/lib/wasm";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { getStatusBadgeProps } from "~/ui/data-ink/status-tone";
import { AttributeIcon } from "~/ui/domain/attribute-icon";
import { RecordDot, RecordRow } from "~/ui/domain/record-list";
import { AgentIcon } from "~/ui/icons/agent.gen";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { Avatar, AvatarFallback } from "~/ui/primitives/avatar";
import { Button } from "~/ui/primitives/button";
import { InlineTextDiff } from "~/ui/primitives/inline-text-diff";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { foldedFields } from "./audit-log-fold";

type AuditLogEntry = AuditLogListOut["entries"][number];
type AuditChanges = NonNullable<AuditLogEntry["changes"]>;
type AuditJsonObject = { [key: string]: AuditJsonValue };

function isAuditObject(
  value: AuditJsonValue | undefined,
): value is AuditJsonObject {
  return value !== null && !Array.isArray(value) && typeof value === "object";
}

function isAuditBoolean(value: AuditJsonValue | undefined): value is boolean {
  return typeof value === "boolean";
}

function isAuditNumber(value: AuditJsonValue | undefined): value is number {
  return typeof value === "number";
}

function isAuditString(value: AuditJsonValue | undefined): value is string {
  return typeof value === "string";
}

function dateRangeChangeLabel(
  value: AuditJsonValue | undefined,
): string | null {
  const parsed = storedDateRangeSchema.safeParse(value);
  if (!parsed.success) return null;
  const { start, end } = parsed.data;
  if (start === null && end === null) return null;
  const label = dateSpanParts(start, end, start ?? end ?? "1970-01-01").label;
  return start === null ? `Through ${label}` : label;
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u;
const PLAIN_DATE = /^\d{4}-\d{2}-\d{2}$/u;

/** A stored timestamp or calendar day in the household's display shape; null for other text. */
function dateChangeLabel(value: string, short: boolean): string | null {
  if (ISO_INSTANT.test(value)) {
    const label = formatInstant(
      value,
      short ? "monthDayTime" : "dateShortTime",
    );
    return label === "Invalid Date" ? null : label;
  }
  return PLAIN_DATE.test(value)
    ? formatCalendarDay(value, short ? "monthDay" : "dateShort")
    : null;
}

function formatChangeValue(value: AuditJsonValue | undefined): string {
  if (value === null || value === undefined || value === "") return "(empty)";
  if (isAuditString(value)) {
    const date = dateChangeLabel(value, false);
    if (date !== null) return date;
  }
  const range = dateRangeChangeLabel(value);
  if (range !== null) return range;
  const str =
    isAuditObject(value) || Array.isArray(value)
      ? JSON.stringify(value)
      : String(value);
  return str.length > 500 ? `${str.slice(0, 500)}...` : str;
}

/**
 * Fields whose diffs are bookkeeping rather than news. They aren't hidden — the
 * ledger falls back to them when nothing more interesting changed — they just
 * lose the fight for the one line a row gets.
 */
const LOW_SIGNAL_CHANGE_FIELDS = new Set([
  "embedding",
  "sortOrder",
  "sourceRefs",
  "totals",
  "updatedAt",
]);

/** Column names whose camel-case split still doesn't read as English. */
const CHANGE_FIELD_LABELS = {
  displayLabel: "label",
  postedDate: "posted",
  productQuantity: "quantity",
  rawDescription: "description",
  sourceCategory: "category",
  statedTotal: "total",
  transactionDate: "date",
  verifiedAt: "verified",
} satisfies Record<string, string>;

function isChangeFieldLabel(
  field: string,
): field is keyof typeof CHANGE_FIELD_LABELS {
  return Object.hasOwn(CHANGE_FIELD_LABELS, field);
}

type LabelField = {
  key: string;
  readKey: string | null;
  label: string;
  icon: CrossPlatformIconName;
};

/** Load only the public field vocabulary for mixed-entity activity. */
export function useAuditFieldLabels(
  entity: Entity | undefined,
  enabled: boolean,
) {
  const client = useQueryClient();
  const admitted = entity
    ? peekEntityMetadata(client, entity)?.fields.fields
    : undefined;
  const read = useQuery({
    queryKey: ["audit-field-labels", entity],
    queryFn: async (): Promise<readonly LabelField[]> => {
      const [{ fields }] = await Promise.all([
        import(
          `../../../../../packages/schemas/src/generated/entity-metadata-fields.${entity}.gen.ts`
        ),
        // The diff labels draw the entity's attribute glyphs too.
        entity ? loadEntityAttributeIcons(entity) : undefined,
      ]);
      return fields.fields;
    },
    enabled: enabled && !!entity && !admitted,
    staleTime: Infinity,
  });
  return admitted ?? read.data;
}

export function auditChangeFieldLabel(
  field: string,
  fields?: readonly LabelField[],
): string {
  return (
    (isChangeFieldLabel(field) ? CHANGE_FIELD_LABELS[field] : undefined) ??
    fields?.find(({ key, readKey }) => key === field || readKey === field)
      ?.label ??
    field
      // A resolved FK reads as the thing it points at ("location", not
      // "location id") — the id itself is already rendered as a shortcode.
      .replace(/Id$/u, "")
      .replace(/([a-z\d])([A-Z])/gu, "$1 $2")
      .replaceAll(/[_.]+/gu, " ")
      .toLowerCase()
  );
}

const LEDGER_VALUE_CHARS = 22;
const LEDGER_MAX_FIELDS = 2;

/** `mono` carries the Three Voices Rule: measures and codes get the mono face. */
type LedgerValue = { text: string; mono: boolean };

/**
 * One side of a diff, compressed to something that fits on a ledger line.
 * Returns null for values with no glanceable rendering (empty, or a nested
 * object that isn't an `Amount`), which drops the field from the summary.
 */
function formatLedgerValue(
  value: AuditJsonValue | undefined,
): LedgerValue | null {
  if (value === undefined || value === null || value === "") return null;
  if (isAuditBoolean(value)) {
    return { text: value ? "yes" : "no", mono: false };
  }
  if (isAuditNumber(value)) {
    return { text: formatCount(value, 2), mono: true };
  }
  if (isAuditString(value)) {
    const date = dateChangeLabel(value, true);
    if (date !== null) return { text: date, mono: false };
    return {
      text:
        value.length > LEDGER_VALUE_CHARS
          ? `${value.slice(0, LEDGER_VALUE_CHARS)}\u2026`
          : value,
      mono: parseShortcode(value) !== null,
    };
  }
  if (Array.isArray(value)) {
    return { text: countLabel(value.length, "item"), mono: true };
  }
  const range = dateRangeChangeLabel(value);
  if (range !== null) return { text: range, mono: false };
  if (!isAuditObject(value)) return null;
  // `Amount` is by far the most common object diff on the home feed — an
  // inventory quantity change is unreadable as raw JSON and obvious as "3 ea".
  const { value: quantity, unit } = value;
  return isAuditNumber(quantity) && isAuditString(unit)
    ? { text: `${formatCount(quantity, 2)} ${unit}`, mono: true }
    : null;
}

/**
 * Rank a `changes` map down to the 1–2 fields worth a glance, plus how many
 * were left out — the omitted count is the disclosure that keeps a one-line
 * renderer honest about being a projection of the full diff.
 */
export function summarizeChanges(
  changes: AuditLogEntry["changes"],
): { shown: LedgerField[]; omitted: number } | null {
  if (!changes) return null;
  const changed = Object.entries(changes);
  const renderable = changed
    .map(([field, diff]) => ({
      field,
      from: formatLedgerValue(diff.from),
      to: formatLedgerValue(diff.to),
    }))
    .filter((entry) => entry.from !== null || entry.to !== null);
  if (renderable.length === 0) return null;

  const ranked = sortBy(renderable, [
    (entry) => (LOW_SIGNAL_CHANGE_FIELDS.has(entry.field) ? 1 : 0),
  ]);
  const shown = ranked.slice(0, LEDGER_MAX_FIELDS);
  // Counted against every changed field, not just the renderable ones. A
  // field with no glanceable rendering (an object-valued `totals`
  // diff, which is exactly what a recompute-style update touches) is dropped
  // from the line — but dropping it from the count too would let the row claim
  // it changed less than it did, which is the one thing this disclosure exists
  // to prevent.
  return { shown, omitted: changed.length - shown.length };
}

type LedgerField = {
  field: string;
  from: LedgerValue | null;
  to: LedgerValue | null;
};

type AuditReferences = AuditLogEntry["references"];

/** A relationship code reads as the record it names; anything else as text. */
function LedgerValueText({
  value,
  references,
  className,
}: {
  value: LedgerValue;
  references: AuditReferences;
  className?: string;
}) {
  const parsed = value.mono ? parseShortcode(value.text) : null;
  const reference = parsed ? references[parsed.shortcode] : undefined;
  if (parsed && reference) {
    const category = categoryReference(
      parsed.type,
      parsed.shortcode,
      reference.name,
    );
    if (category) return category;
    return (
      <EntityAuditLink
        entityKind={parsed.type}
        entityId={parsed.shortcode}
        name={reference.name}
        displayImage={reference.displayImage}
        compact
        className={cn("gap-1 text-xs font-normal", className)}
      />
    );
  }
  return (
    <span className={cn("truncate", value.mono && "font-mono", className)}>
      {value.text}
    </span>
  );
}

/**
 * A changed field's muted attribute glyph once the entity's field vocabulary
 * is known; a column outside it (a stored-only key) reads as information.
 */
function AuditFieldLabel({
  field,
  fields,
}: {
  field: string;
  fields?: readonly LabelField[];
}) {
  const label = auditChangeFieldLabel(field, fields);
  if (!fields) return label;
  const icon =
    fields.find(({ key, readKey }) => key === field || readKey === field)
      ?.icon ?? "info";
  return (
    <span className="inline-flex items-center gap-1">
      <AttributeIcon name={icon} />
      {label}
    </span>
  );
}

function LedgerChangeSummary({
  shown,
  omitted,
  references,
  fields,
}: {
  shown: LedgerField[];
  omitted: number;
  references: AuditReferences;
  fields?: readonly LabelField[];
}) {
  return (
    <Row align="baseline" gap="sm" wrap className="min-w-0 text-xs">
      {shown.map(({ field, from, to }) => (
        <Row key={field} align="baseline" gap="tight" className="min-w-0">
          <span className="shrink-0 text-muted-foreground">
            <AuditFieldLabel field={field} fields={fields} />
          </span>
          {from && (
            <LedgerValueText
              value={from}
              references={references}
              className="text-muted-foreground"
            />
          )}
          <span className="ledger-change-target">
            <span className="shrink-0 text-slate">&rarr;</span>
            {to ? (
              <LedgerValueText value={to} references={references} />
            ) : (
              <span className="truncate">(empty)</span>
            )}
          </span>
        </Row>
      ))}
      {omitted > 0 && (
        <span className="shrink-0 font-mono text-2xs text-slate">
          +{omitted}
        </span>
      )}
    </Row>
  );
}

function ChangesList({
  changes,
  fields,
}: {
  changes: AuditChanges;
  fields?: readonly LabelField[];
}) {
  return (
    <Stack gap="xs">
      {Object.entries(changes).map(([field, { from, to }]) => (
        <Row key={field} align="start" gap="xs" className="min-w-0 text-xs">
          <span className="font-medium text-muted-foreground">
            <AuditFieldLabel field={field} fields={fields} />
          </span>
          {field === "externalIds" ? (
            <div className="min-w-0 break-all whitespace-pre-wrap">
              {(
                identifierEffects(
                  from,
                  to,
                  (gtin) => wasm.isbn_from_gtin(gtin)?.isbn13 ?? null,
                ) ?? [JSON.stringify({ from, to })]
              ).map((effect) => (
                <div key={effect}>{effect}</div>
              ))}
            </div>
          ) : (typeof from === "string" || from == null) &&
            (typeof to === "string" || to == null) &&
            !(from && dateChangeLabel(from, false)) &&
            !(to && dateChangeLabel(to, false)) ? (
            <InlineTextDiff
              before={from ?? ""}
              after={to ?? ""}
              beforeLabel="Previous"
              afterLabel="Applied"
              wrap
            />
          ) : (
            <>
              <span className="text-foreground">{formatChangeValue(from)}</span>
              <span className="text-muted-foreground">&rarr;</span>
              <span className="text-foreground">{formatChangeValue(to)}</span>
            </>
          )}
        </Row>
      ))}
    </Stack>
  );
}

/**
 * Show the workflow first. Fall back to the client, device or channel.
 * Plain web edits are the default route and read as null.
 */
const auditVia = (entry: AuditLogEntry): string | null =>
  entry.writeSource
    ? writeSourceLabels[entry.writeSource]
    : // The app itself says more than the OAuth client that relayed it.
      entry.clientName
      ? entry.clientName
      : entry.oauthClient
        ? (entry.oauthClient.name ?? "OAuth client")
        : entry.device
          ? (entry.device.name ?? entry.device.id)
          : entry.channel === "web"
            ? null
            : entry.channel;

const actorName = (entry: AuditLogEntry) =>
  !entry.user || entry.channel === "system"
    ? "System"
    : (entry.user.name ?? entry.user.email);

/** The writer as an initial badge; the full "by …" reads in its title and to assistive tech. */
function AuditActor({ entry }: { entry: AuditLogEntry }) {
  const name = actorName(entry);
  if (!entry.user || entry.channel === "system") {
    return (
      <Avatar className="size-4 shrink-0" title={`by ${name}`}>
        <AvatarFallback className="bg-muted text-2xs text-muted-foreground">
          <AgentIcon className="size-2.5" />
        </AvatarFallback>
        <span className="sr-only">by {name}</span>
      </Avatar>
    );
  }
  return (
    <span className="inline-flex shrink-0 items-center">
      <MemberAvatar
        userId={entry.user.id}
        email={entry.user.email}
        name={name}
        image={entry.user.image}
        size="compact"
        className="size-4 shrink-0"
        title={`by ${name}`}
      />
      <span className="sr-only">by {name}</span>
    </span>
  );
}

/** Who wrote a change, through which client, device or channel, and its Run as an icon link. */
export function AuditOrigin({ entry }: { entry: AuditLogEntry }) {
  const via = auditVia(entry);
  const reportedClient = entry.writeSource ? entry.clientName : null;
  const label = [via, reportedClient].filter(Boolean).join(" · ") || null;
  return (
    <span className="flex min-w-0 shrink-0 items-center gap-1.5 text-xs text-muted-foreground sm:shrink">
      <AuditActor entry={entry} />
      {label ? (
        <span className="max-w-40 min-w-0 truncate" title={label}>
          {label}
        </span>
      ) : null}
      {entry.runId ? (
        <Link
          to="/runs/$shortcode"
          params={{ shortcode: entry.runId }}
          title={entry.runId}
          aria-label={`Run ${entry.runId}`}
          className="shrink-0 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <EntityIcon entity="run" className="size-3.5" aria-hidden />
        </Link>
      ) : null}
    </span>
  );
}

const ACTION_TONE = {
  create: "positive",
  update: undefined,
  delete: "destructive",
} as const;

/**
 * One audit event, or a folded burst of updates, as one timeline line: the
 * record, what happened and which fields, who wrote it and how, then its time.
 * The full diff prints beneath the line; the provenance trace opens on request.
 */
export function AuditRecordRow({
  group,
  showEntityLink,
}: {
  group: readonly AuditLogEntry[];
  showEntityLink: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [entry] = group;
  const labelFields = useAuditFieldLabels(
    entry?.entityKind,
    group.some((item) => !!item.changes),
  );
  if (!entry) return null;
  const action = getStatusBadgeProps("audit", entry.action);
  const folded = group.length > 1;
  const fields = folded ? foldedFields(group) : undefined;
  // A burst shows its newest diff merged over the older ones' fields.
  const changes: AuditChanges | null = folded
    ? Object.assign(
        {},
        ...[...group].reverse().map((item) => item.changes ?? {}),
      )
    : entry.changes;
  const summary = entry.action === "update" ? summarizeChanges(changes) : null;
  const references: AuditReferences = folded
    ? Object.assign({}, ...group.map((item) => item.references))
    : entry.references;
  const changedCount = Object.keys(changes ?? {}).length;
  const shownCount = summary?.shown.length ?? 0;
  const moreChanges = changes && changedCount > shownCount ? changes : null;
  const identity = showEntityLink && entry.entityId;
  const actionLabel =
    folded && fields
      ? `${countLabel(group.length, "update")} · ${countLabel(fields.size, "field")}`
      : action.label;
  const detailLabel = "Technical details";
  return (
    <RecordRow
      leading={
        <RecordDot
          tone={ACTION_TONE[entry.action]}
          label={action.label}
          spoken={!identity}
        />
      }
      primary={
        identity ? (
          <EntityAuditLink
            entityKind={entry.entityKind}
            entityId={identity}
            name={entry.entityName}
            displayImage={entry.displayImage}
            compact
            className={entry.action === "delete" ? "opacity-60" : undefined}
          />
        ) : (
          <span className="shrink-0 font-medium">{actionLabel}</span>
        )
      }
      secondary={
        identity || summary ? (
          <Row align="baseline" gap="sm" className="min-w-0">
            {identity ? (
              <span className="shrink-0">
                {actionLabel.toLocaleLowerCase()}
              </span>
            ) : null}
            {summary ? (
              <LedgerChangeSummary
                shown={summary.shown}
                omitted={summary.omitted}
                references={references}
                fields={labelFields}
              />
            ) : null}
          </Row>
        ) : null
      }
      trailing={
        <span data-ledger-wrap className="inline-flex items-center gap-2">
          <AuditOrigin entry={entry} />
          <DateDisplay timestamp={entry.createdAt} />
        </span>
      }
      actions={
        entry.provenance || changedCount > 0 ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-expanded={open}
            aria-label={detailLabel}
            title={detailLabel}
            onClick={() => setOpen(!open)}
          >
            {open ? (
              <ChevronDownIcon aria-hidden />
            ) : (
              <ChevronRightIcon aria-hidden />
            )}
          </Button>
        ) : null
      }
      detail={
        moreChanges || open ? (
          <Panel tone="muted">
            {moreChanges ? (
              <ChangesList changes={moreChanges} fields={labelFields} />
            ) : null}
            {open && changedCount > 0 ? (
              <p className="text-xs text-muted-foreground">
                Stored fields{" "}
                <code className="break-all">
                  {Object.keys(changes ?? {}).join(", ")}
                </code>
              </p>
            ) : null}
            {open && entry.provenance ? (
              <pre className="min-w-0 text-xs break-all whitespace-pre-wrap">
                {JSON.stringify(entry.provenance, null, 2)}
              </pre>
            ) : null}
          </Panel>
        ) : null
      }
    />
  );
}
