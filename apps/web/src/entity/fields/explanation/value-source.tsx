import {
  fieldDecisionOf,
  type ReadableFieldEnvelope,
} from "@cubby/schemas/field-envelope";
import {
  FIELD_STALE_LABEL,
  FIELD_WAITING_LABEL,
  fieldDefaultLabel,
} from "@cubby/schemas/field-envelope-presentation";

import { LinkedRecordProvider } from "~/entity/preview/linked-record-context";

import { ExplanationEntityLink } from "./explanation-primitives";

/**
 * Where a value came from, in words, from the server's decision. A read
 * without provenance says nothing rather than guessing. `plain` keeps a
 * read-only peek free of links.
 */
function resolveValueSource(
  envelope: ReadableFieldEnvelope | null,
  labels?: Parameters<typeof fieldDefaultLabel>[0],
) {
  if (!envelope) return null;
  if (envelope.result.kind === "missing")
    return { kind: "text", text: FIELD_WAITING_LABEL } as const;
  const provenance = fieldDecisionOf(envelope)?.provenance;
  if (!provenance) return null;
  const stale =
    envelope.result.kind === "cached" && envelope.result.freshness === "stale"
      ? ` · ${FIELD_STALE_LABEL}`
      : "";
  const source =
    provenance.kind === "inherited" || provenance.kind === "default"
      ? provenance.source
      : null;
  if (source) {
    return {
      kind: "source",
      prefix: provenance.kind === "default" ? "Default · " : "From ",
      source,
      stale,
    } as const;
  }
  const base =
    provenance.kind === "default"
      ? fieldDefaultLabel(labels)
      : SOURCE_WORDS[provenance.kind];
  return { kind: "text", text: `${base}${stale}` } as const;
}

/** Plain-text description of where a value came from, suitable for tooltips. */
export function valueSourceText(
  envelope: ReadableFieldEnvelope | null,
  labels?: Parameters<typeof fieldDefaultLabel>[0],
): string | null {
  const resolved = resolveValueSource(envelope, labels);
  if (!resolved) return null;
  if (resolved.kind === "text") return resolved.text;
  return `${resolved.prefix}${resolved.source.name ?? "another record"}${resolved.stale}`;
}

export function ValueSource({
  envelope,
  labels,
  plain = false,
}: {
  envelope: ReadableFieldEnvelope | null;
  /** The field's resolution labels, which may name a source that is no record. */
  labels?: Parameters<typeof fieldDefaultLabel>[0];
  plain?: boolean;
}) {
  const resolved = resolveValueSource(envelope, labels);
  if (!resolved) return null;
  if (resolved.kind === "text") return resolved.text;
  const { prefix, source, stale } = resolved;
  return (
    <>
      {prefix}
      {plain ? (
        (source.name ?? "another record")
      ) : (
        <LinkedRecordProvider value={SOURCE_LINK}>
          <ExplanationEntityLink
            entity={source.entityKind}
            id={source.entityId}
            name={source.name}
          />
        </LinkedRecordProvider>
      )}
      {stale || null}
    </>
  );
}

const SOURCE_LINK = { relationship: "Decides this value" };

const SOURCE_WORDS = {
  own: "This record",
  inherited: "Another record",
  allocated: "Split across records",
  computed: "Worked out by Cubby",
} as const;
