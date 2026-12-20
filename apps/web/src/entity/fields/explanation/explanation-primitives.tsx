import { auditEntitySchema } from "@cubby/schemas/audit";
import { dataCheck } from "@cubby/schemas/data-quality";
import { entitySchema, type Entity } from "@cubby/schemas/entity";
import { explanationFactLabel } from "@cubby/schemas/field-envelope-presentation";
import type { fieldExplanationSource } from "@cubby/schemas/field-explanation";
import { resolvedListSchema } from "@cubby/schemas/field-resolution";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { CheckOutcome } from "~/entity/display/check-outcome";
import { ResolvedListValue } from "~/entity/display/resolved-list-value";
import { isBrowserRoutedEntity } from "~/entity/entity-identity";
import { formatCurrency } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { ExternalLinkText } from "~/ui/primitives/external-link";
import { NoneValue } from "~/ui/primitives/none-value";

export type ExplanationSource = z.infer<typeof fieldExplanationSource>;
export type ExplanationValue = ExplanationSource["value"];

export const sectionLabelClassName =
  "text-xs font-semibold text-muted-foreground";

const explanationScalar = z.union([z.string(), z.number(), z.boolean()]);
const explanationResolvedList = z.array(resolvedListSchema.element.strict());
const explanationRecord = z.record(z.string(), z.json());

export function ExplanationEntityLink({
  entity,
  id,
  name,
}: {
  entity: Entity;
  id: string;
  name?: string | null;
}) {
  const auditable = auditEntitySchema.safeParse(entity);
  // An explanation is a sentence; its records read as words in it.
  return (
    <RecordPillHost host="prose">
      {name && isBrowserRoutedEntity(entity) ? (
        <EntityRefLink entity={entity} id={id} name={name} />
      ) : auditable.success ? (
        <EntityRefLink entity={auditable.data} id={id} name={name} />
      ) : isBrowserRoutedEntity(entity) ? (
        <EntityRefLink entity={entity} id={id} />
      ) : (
        <span className="font-mono text-xs">{id}</span>
      )}
    </RecordPillHost>
  );
}

export function ReadableExplanationValue({
  value,
  depth = 0,
  property,
}: {
  value: ExplanationValue;
  depth?: number;
  property?: string;
}) {
  if (value === null) return <NoneValue />;
  const textValue = z.string().safeParse(value);
  if (
    property &&
    (value === "pass" ||
      value === "gap" ||
      value === "not_applicable" ||
      value === "excepted") &&
    dataCheck.safeParse(property).success
  )
    return <CheckOutcome state={value} />;
  if (textValue.success && property === "externalId")
    return <span className="break-words">{textValue.data}</span>;
  const reference = textValue.success ? parseShortcode(textValue.data) : null;
  if (reference)
    return (
      <ExplanationEntityLink entity={reference.type} id={reference.shortcode} />
    );
  if (textValue.success) {
    const formatted = readableExplanationText(textValue.data, property);
    if (formatted) return formatted;
  }
  const amount = property === "amount" ? z.number().safeParse(value) : null;
  if (amount?.success)
    return (
      <span className="font-mono tabular-nums">
        {formatCurrency(amount.data)}
      </span>
    );
  const scalar = explanationScalar.safeParse(value);
  if (scalar.success) {
    const boolean = z.boolean().safeParse(scalar.data);
    const display = boolean.success
      ? boolean.data
        ? "Yes"
        : "No"
      : scalar.data;
    return <span className="break-words">{display}</span>;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return <NoneValue />;
    const resolved = explanationResolvedList.safeParse(value);
    if (resolved.success)
      return (
        <ResolvedListValue
          items={resolved.data}
          renderReference={(ref, label) => {
            const entity = entitySchema.safeParse(ref.entityKind);
            return entity.success ? (
              <ExplanationEntityLink
                entity={entity.data}
                id={ref.entityId}
                name={label}
              />
            ) : (
              <span>{label}</span>
            );
          }}
        />
      );
    const occurrences = new Map<string, number>();
    return (
      <ul className="grid gap-2 pl-4 text-xs">
        {value.map((item) => {
          const contentKey = JSON.stringify(item);
          const occurrence = occurrences.get(contentKey) ?? 0;
          occurrences.set(contentKey, occurrence + 1);
          return (
            <li key={`${contentKey}:${occurrence}`} className="list-disc">
              <ReadableExplanationValue value={item} depth={depth + 1} />
            </li>
          );
        })}
      </ul>
    );
  }
  return <ReadableExplanationRecord value={value} depth={depth} />;
}

export function humanizeExplanationToken(value: string): string {
  const spaced = value
    .replaceAll("_", " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim();
  if (!spaced) return value;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

const SNAKE_ENUM_PATTERN = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;

function readableExplanationText(value: string, property?: string) {
  if (/^https?:\/\//i.test(value) && z.url().safeParse(value).success)
    return (
      <ExternalLinkText
        href={value}
        className="max-w-full [&>span]:min-w-0 [&>span]:[overflow-wrap:anywhere]"
      />
    );
  if (z.iso.datetime({ offset: true }).safeParse(value).success)
    return <DateDisplay timestamp={value} />;
  if (z.iso.date().safeParse(value).success)
    return <DateDisplay start={value} />;
  if (property === "basis" || SNAKE_ENUM_PATTERN.test(value))
    return <span>{humanizeExplanationToken(value)}</span>;
  return null;
}

const allocationRecordSchema = z.object({
  partyId: z.string().nullable().optional(),
  partyName: z.string().nullable().optional(),
  allocationKey: z.string().nullable().optional(),
  weight: z.number().nullable().optional(),
  basis: z.string().nullable().optional(),
});

const typedEntityRefRecordSchema = z.object({
  entityKind: entitySchema,
  entityId: z.string(),
  name: z.string().nullable().optional(),
});

function ReadableExplanationRecord({
  value,
  depth,
}: {
  value: ExplanationValue;
  depth: number;
}) {
  const record = explanationRecord.safeParse(value);
  if (!record.success) return <span>Unavailable</span>;

  // Contributor / typed entity ref objects (`{ entityKind, entityId, name }`).
  const typedRef = typedEntityRefRecordSchema.safeParse(record.data);
  if (typedRef.success) {
    const rest = Object.fromEntries(
      Object.entries(record.data).filter(
        ([key]) => key !== "entityKind" && key !== "entityId" && key !== "name",
      ),
    );
    return (
      <div className="grid gap-1.5">
        <ExplanationEntityLink
          entity={typedRef.data.entityKind}
          id={typedRef.data.entityId}
          name={typedRef.data.name ?? null}
        />
        {Object.keys(rest).length > 0 ? (
          <ReadableExplanationValue value={rest} depth={depth + 1} />
        ) : null}
      </div>
    );
  }

  // Beneficiary / funder allocation portions (`{ partyId, partyName, weight, basis, allocationKey }`).
  if (
    "partyId" in record.data ||
    ("partyName" in record.data &&
      ("weight" in record.data || "basis" in record.data))
  ) {
    const allocation = allocationRecordSchema.safeParse(record.data);
    if (allocation.success) {
      const { partyId, partyName, weight, basis } = allocation.data;
      const partyRef = partyId ? parseShortcode(partyId) : null;
      return (
        <div className="flex flex-col gap-0.5 rounded-sm border border-border/60 bg-muted/25 px-2.5 py-1.5">
          <div className="flex min-w-0 items-center justify-between gap-2">
            <span className="min-w-0 truncate">
              {partyRef ? (
                <ExplanationEntityLink
                  entity={partyRef.type}
                  id={partyRef.shortcode}
                  name={partyName ?? null}
                />
              ) : (
                <span className="font-medium text-foreground">
                  {partyName ?? "Unassigned"}
                </span>
              )}
            </span>
            {typeof weight === "number" ? (
              <span className="shrink-0 font-mono text-xs font-medium text-foreground tabular-nums">
                {formatCurrency(weight / 100)}
              </span>
            ) : null}
          </div>
          {basis ? (
            <span className="text-[11px] text-muted-foreground">
              {humanizeExplanationToken(basis)}
            </span>
          ) : null}
        </div>
      );
    }
  }

  const recordID = z.string().safeParse(record.data.id);
  const recordReference = recordID.success
    ? parseShortcode(recordID.data)
    : null;
  if (recordReference) {
    const recordName = z.string().safeParse(record.data.name);
    const facts = Object.fromEntries(
      Object.entries(record.data).filter(
        ([key]) => key !== "id" && key !== "name",
      ),
    );
    return (
      <div className="grid gap-1.5">
        <ExplanationEntityLink
          entity={recordReference.type}
          id={recordReference.shortcode}
          name={recordName.success ? recordName.data : null}
        />
        {Object.keys(facts).length > 0 ? (
          <ReadableExplanationValue value={facts} depth={depth} />
        ) : null}
      </div>
    );
  }
  return (
    <div className="@container">
      <dl className="grid gap-x-5 gap-y-1.5 text-xs @min-[36rem]:grid-cols-2">
        {Object.entries(record.data).map(([key, item]) => {
          const wide =
            (item !== null && typeof item === "object") ||
            (typeof item === "string" &&
              (item.length > 32 || item.includes("\n")));
          return (
            <div
              key={key}
              className={
                wide
                  ? "col-span-full grid min-w-0 gap-1"
                  : "grid min-w-0 grid-cols-[36%_minmax(0,1fr)] items-baseline gap-x-2 @max-[15rem]:grid-cols-1"
              }
            >
              <dt className="[overflow-wrap:anywhere] text-muted-foreground">
                {explanationFactLabel(key) ?? humanizeExplanationToken(key)}
              </dt>
              <dd className="min-w-0 [overflow-wrap:anywhere]">
                <ReadableExplanationValue
                  value={item}
                  depth={depth + 1}
                  property={key}
                />
              </dd>
            </div>
          );
        })}
      </dl>
    </div>
  );
}
