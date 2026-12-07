import type { Machinery } from "@cubby/schemas/kernel/machinery";
import { isEqual } from "es-toolkit";

/** A decision as `machinery.decide` receives it for one record. */
type RecordDecision = {
  channel: string;
  kind: string;
  subject?: string | undefined;
  field?: string | null | undefined;
  value?: unknown;
};

/**
 * The import recovery the Email's own `emailState` scope offers, on
 * `emailState:<emailId>` at `importRecovery:<checksum>`: answering it decides
 * on the Email being read, not on another record.
 */
const ownImportRecovery = (
  subject: string,
  target: string,
  decision: RecordDecision,
) => {
  const emailId = /^email:([0-9a-f-]{36})$/u.exec(subject)?.[1];
  return (
    emailId !== undefined &&
    target === `emailState:${emailId}` &&
    decision.channel === "assignment" &&
    decision.kind === "set" &&
    decision.field?.startsWith("importRecovery:") === true
  );
};

/**
 * A decision the record's read offers, or a field decision on the record.
 * Pi (ADR 0031) answers only an offered agent gap that is not a member hold,
 * on the record itself or on its Email's mail-import recovery.
 */
export function admitted(
  read: Machinery,
  subject: string,
  decision: RecordDecision,
  pi: boolean,
) {
  const target = decision.subject ?? subject;
  if (pi && target !== subject && !ownImportRecovery(subject, target, decision))
    return false;
  if (!pi && target === subject && decision.channel !== "identity") return true;
  return read.gaps.items.some(
    (gap) =>
      (!pi || (gap.actor === "agent" && gap.workClass !== "member_hold")) &&
      gap.actions.some(
        (action) =>
          action.channel === decision.channel &&
          action.kind === decision.kind &&
          action.subject === target &&
          action.field === (decision.field ?? null) &&
          isEqual(action.value ?? null, decision.value ?? null),
      ),
  );
}

/**
 * Whether the decisions rule a Shipment's carrier (set it, or leave it
 * unrecorded): that answers every carrier-conflict gap Shipment intake raised
 * on it, so the gaps can retire without waiting for intake's next pass.
 */
export function rulesShipmentCarrier(
  entity: string,
  subject: string,
  decisions: readonly RecordDecision[],
) {
  return (
    entity === "shipment" &&
    decisions.some(
      (decision) =>
        decision.channel === "assignment" &&
        (decision.kind === "set" || decision.kind === "none") &&
        (decision.subject ?? subject) === subject &&
        decision.field === "carrierId",
    )
  );
}
