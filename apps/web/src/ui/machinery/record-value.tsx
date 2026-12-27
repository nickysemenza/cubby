import {
  fieldEnvelopeFor,
  fieldValueOf,
  type ReadableFieldEnvelope,
} from "@cubby/schemas/field-envelope";
import { type ReactNode, useContext } from "react";

import { rowIdentity } from "~/ui/data-ink/table/row-activity";

import { TrackedValue, ValueChangeScope } from "./value-change";
import { FieldValueMark } from "./value-mark";

/**
 * `resolution` is the caller's already-resolved envelope for `field`; null
 * means it looked and found none, so this does not look again.
 */
export function FieldRecordValue({
  record,
  field,
  resolution,
  editor,
  children,
}: {
  record: unknown;
  field: string;
  resolution?: ReadableFieldEnvelope | null;
  /** `children` hold the field's editor; see `FieldValueMark`. */
  editor?: boolean;
  children: ReactNode;
}) {
  const scope = useContext(ValueChangeScope);
  const envelope =
    resolution !== undefined
      ? (resolution ?? undefined)
      : (fieldEnvelopeFor(record, field) ??
        fieldEnvelopeFor(record, `${field}Id`));
  const parsed = scope ? rowIdentity(record)?.parsed : null;
  let value = children;
  if (parsed && envelope?.result.kind !== "missing") {
    const fieldValue = envelope
      ? fieldValueOf(envelope)
      : typeof record === "object" &&
          record !== null &&
          Object.hasOwn(record, field)
        ? Reflect.get(record, field)
        : undefined;
    value = (
      <TrackedValue
        identity={`${scope}:${parsed.type}:${parsed.shortcode}:${field}`}
        value={fieldValue}
      >
        {children}
      </TrackedValue>
    );
  }
  return (
    <FieldValueMark envelope={envelope} editor={editor}>
      {value}
    </FieldValueMark>
  );
}
