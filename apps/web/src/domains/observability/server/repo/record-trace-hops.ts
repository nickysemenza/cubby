import { entityRefKey } from "@cubby/schemas/entity";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import {
  shortcodeEntities,
  type ShortcodeEntity,
} from "@cubby/schemas/entity-manifest";
import {
  parseEntityRef,
  type EntityRef,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import { z } from "zod";

import {
  OWNER_ONLY,
  readRecordTraceInputs,
  type TraceChange,
  type TraceEvent,
  type TraceFieldHop,
  type TraceHop,
  type TraceRef,
  type TraceRoot,
} from "~/domains/observability/server/repo/record-trace-hop-reads";
import type { Database } from "~/server/db/database";
import { lookupEntityLabels } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

export type { TraceEvent };

const MAX_HOPS = 40;
const RECEIPT_MARKERS = new Set([
  "itemized",
  "itemizationUndone",
  "repairWrite",
]);
const KIND_RANK: Record<TraceHop["kind"], number> = {
  evidence: 0,
  creation: 1,
  update: 2,
  settlement: 3,
  undo: 4,
};
const UUID_SCHEMA = z.uuid();
const SHORTCODE_SET = new Set<string>(shortcodeEntities);

const isShortcodeEntity = (value: string): value is ShortcodeEntity =>
  SHORTCODE_SET.has(value);

function mergeChanges(
  target: Record<string, TraceChange>,
  incoming: Record<string, TraceChange>,
) {
  for (const [field, diff] of Object.entries(incoming)) {
    const existing = target[field];
    target[field] = { from: existing ? existing.from : diff.from, to: diff.to };
  }
}

export function valuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left == null || right == null) return false;
  if (typeof left === "object" && typeof right === "object") {
    return (
      canonicalJson(jsonSnapshot.parse(left)) ===
      canonicalJson(jsonSnapshot.parse(right))
    );
  }
  return false;
}

function hasRecordedLink(previous: TraceEvent, current: TraceEvent): boolean {
  if (!previous.ids.length) return false;
  const previousIds = new Set(previous.ids);
  return (
    current.follows.some((id) => previousIds.has(id)) ||
    current.ids.some((id) => previousIds.has(id))
  );
}

function dedupeEvents(rawEvents: TraceEvent[]): TraceEvent[] {
  const events = rawEvents.map((event) => ({
    ...event,
    changes: { ...event.changes },
    ids: [...event.ids],
    follows: [...event.follows],
  }));

  const receipts = events.filter(
    (event) => event.source === "receipt" && event.kind === "update",
  );
  const receiptRefs = new Set(
    receipts.map((event) => event.receiptRef).filter(Boolean),
  );
  const consumedObs = new Set(
    receipts
      .filter((event) => event.visible)
      .map((event) => event.consumedObservationId)
      .filter(Boolean),
  );
  const creation = events.find((event) => event.kind === "creation");
  const absorbedReceipt = receipts.find((event) => event.createdRoot);

  if (creation && absorbedReceipt?.visible) {
    creation.route = absorbedReceipt.route;
    creation.record = absorbedReceipt.record;
    creation.reason = absorbedReceipt.reason;
    creation.ids = [...new Set([...creation.ids, ...absorbedReceipt.ids])];
    creation.follows = [
      ...new Set([...creation.follows, ...absorbedReceipt.follows]),
    ];
  }

  const seenEmails = new Set<string>();
  const kept: TraceEvent[] = [];
  for (const event of events) {
    if (event === absorbedReceipt && creation) continue;
    if (event.source === "audit" && event.kind !== "creation") {
      const keys = Object.keys(event.changes);
      const isMarker =
        keys.length > 0 &&
        keys.every((key) => RECEIPT_MARKERS.has(key)) &&
        keys.some(
          (key) =>
            receiptRefs.has(String(event.changes[key]?.to ?? "")) ||
            receiptRefs.has(String(event.changes[key]?.from ?? "")),
        );
      if (isMarker) continue;
      const previous = kept.at(-1);
      if (
        event.kind === "update" &&
        event.foldKey &&
        previous?.source === "audit" &&
        previous.kind === "update" &&
        previous.foldKey === event.foldKey &&
        previous.at === event.at &&
        previous.visible === event.visible
      ) {
        mergeChanges(previous.changes, event.changes);
        previous.ids = [...new Set([...previous.ids, ...event.ids])];
        previous.follows = [
          ...new Set([...previous.follows, ...event.follows]),
        ];
        continue;
      }
    }
    if (event.source === "evidence") {
      if (event.observationId && consumedObs.has(event.observationId)) continue;
      if (event.visible && event.record?.entity === "email") {
        if (seenEmails.has(event.record.id)) continue;
        seenEmails.add(event.record.id);
      }
    }
    kept.push(event);
  }
  return kept;
}

const byOrder = (left: TraceEvent, right: TraceEvent) =>
  left.at.localeCompare(right.at) ||
  KIND_RANK[left.kind] - KIND_RANK[right.kind];

type FieldWrite = {
  at: string;
  hidden: boolean;
  isCreation: boolean;
  hopKey: string | null;
  from: unknown;
  to: unknown;
};

/** The one write that surely left the stored value, or null when unsure. */
function decidingWrite(
  writes: readonly FieldWrite[],
  storedValue: unknown,
  complete: boolean,
): FieldWrite | null {
  const latestAt = writes.at(-1)?.at;
  // Same-time writes have no known order, so exactly one must fit.
  const latest = writes.filter((write) => write.at === latestAt);
  if (latest.some((write) => write.hidden)) return null;
  const [match, ...others] = latest.filter((write) =>
    valuesEqual(write.to, storedValue),
  );
  if (!match || others.length > 0) return null;
  return match.isCreation && !complete ? null : match;
}

/**
 * Where each stored field's value came from. Reads every event, hidden and
 * capped ones too, so a write the viewer can't see blocks a wrong answer
 * instead of being skipped over.
 */
function buildFieldHops(input: {
  entity: ShortcodeEntity;
  events: readonly TraceEvent[];
  hopKeys: ReadonlyMap<TraceEvent, string>;
  rootRow: Record<string, unknown>;
  complete: boolean;
  trackLabel: (
    entity: ShortcodeEntity,
    id: string,
    apply: (label: string) => void,
  ) => void;
}): TraceFieldHop[] {
  const { events, hopKeys, rootRow, complete } = input;
  const model = entityFieldModels[input.entity];
  const storageByKey = new Map(
    model.storage.map((entry) => [entry.key, entry]),
  );
  const creation = events.find((event) => event.kind === "creation");
  const creationKey = creation?.visible ? hopKeys.get(creation) : undefined;
  const fieldHops: TraceFieldHop[] = [];

  for (const fieldKey of model.audit) {
    const storage = storageByKey.get(fieldKey);
    if (!storage) continue;
    const storedValue = rootRow[fieldKey];
    const writes = events.flatMap((event): FieldWrite[] => {
      const diff = event.changes[fieldKey];
      if (!diff || (event.visible && !("to" in diff))) return [];
      return [
        {
          at: event.at,
          hidden: !event.visible,
          isCreation: event.kind === "creation",
          hopKey: hopKeys.get(event) ?? null,
          from: diff.from,
          to: diff.to,
        },
      ];
    });

    if (writes.length === 0) {
      const hasOwnValue =
        storedValue != null &&
        !(Array.isArray(storedValue) && storedValue.length === 0);
      if (hasOwnValue && complete && creationKey) {
        fieldHops.push({
          field: fieldKey,
          hop: creationKey,
          link: "inferred",
          replaced: [],
        });
      }
      continue;
    }

    const last = decidingWrite(writes, storedValue, complete);
    if (!last?.hopKey) continue;

    const refEntity =
      storage.reference && isShortcodeEntity(storage.reference)
        ? storage.reference
        : null;
    const replacedEntry = (
      write: FieldWrite,
      prior: FieldWrite | undefined,
    ): TraceFieldHop["replaced"][number] => {
      const entry: TraceFieldHop["replaced"][number] = {
        hop: prior?.hopKey ?? null,
        text: null,
      };
      if (UUID_SCHEMA.safeParse(write.from).success) {
        if (refEntity && !OWNER_ONLY.has(refEntity)) {
          input.trackLabel(refEntity, String(write.from), (label) => {
            entry.text = label;
          });
        }
      } else if (typeof write.from === "string") {
        entry.text =
          write.from.length > 160 ? `${write.from.slice(0, 159)}…` : write.from;
      } else if (
        typeof write.from === "number" ||
        typeof write.from === "boolean"
      ) {
        entry.text = String(write.from);
      }
      return entry;
    };
    const replaced = writes.flatMap((write, index) => {
      if (write.hidden || write.from == null) return [];
      if (valuesEqual(write.from, write.to)) return [];
      const prior = writes[index - 1];
      // Shown only when a visible write set the old value, or it is the
      // original one: anything else may be a value a hidden write set.
      const known = prior
        ? !prior.hidden &&
          (complete || !prior.isCreation) &&
          valuesEqual(prior.to, write.from)
        : complete && creation?.visible !== false;
      const nearHidden = writes.some(
        (other) =>
          other.hidden && (other.at === write.at || other.at === prior?.at),
      );
      return known && !nearHidden ? [replacedEntry(write, prior)] : [];
    });
    fieldHops.push({
      field: fieldKey,
      hop: last.hopKey,
      link: "recorded",
      replaced,
    });
  }
  return fieldHops;
}

export function assembleRecordHops(input: {
  entity: ShortcodeEntity;
  events: TraceEvent[];
  rootRow: Record<string, unknown>;
  auditsTruncated: boolean;
}) {
  const ordered = dedupeEvents(input.events.toSorted(byOrder));
  // A step the viewer may not see is left out, not shown as a gap.
  const visible = ordered.filter((event) => event.visible);
  const created = visible.find((event) => event.kind === "creation");
  const kept =
    visible.length <= MAX_HOPS
      ? visible
      : created
        ? [
            created,
            ...visible
              .filter((event) => event !== created)
              .slice(-(MAX_HOPS - 1)),
          ].sort(byOrder)
        : visible.slice(-MAX_HOPS);
  const hopKeys = new Map(kept.map((event, index) => [event, `h${index + 1}`]));

  const labelRefs: EntityRef[] = [];
  const labelSetters: ((labels: ReadonlyMap<string, string>) => void)[] = [];
  const trackLabel = (
    entity: ShortcodeEntity,
    id: string,
    apply: (label: string) => void,
  ) => {
    const ref = parseEntityRef(entity, id);
    labelRefs.push(ref);
    labelSetters.push((labels) => {
      const label = labels.get(entityRefKey(ref.entity, ref.id));
      if (label) apply(label);
    });
  };
  const toRecord = (ref: TraceRef | null) => {
    if (!ref) return undefined;
    const value = {
      entity: ref.entity,
      shortcode: ref.shortcode,
      label: ref.shortcode,
    };
    trackLabel(ref.entity, ref.id, (label) => {
      value.label = label;
    });
    return value;
  };

  const hops: TraceHop[] = kept.map((event, index) => {
    const record = toRecord(event.record);
    const run = toRecord(event.run);
    return {
      key: hopKeys.get(event)!,
      kind: event.kind,
      at: event.at,
      label: event.label,
      actor: event.actor,
      clientName: event.clientName,
      route: event.route,
      reason: event.reason,
      fields: Object.keys(event.changes),
      link:
        index === 0
          ? "none"
          : hasRecordedLink(kept[index - 1]!, event)
            ? "recorded"
            : "inferred",
      ...(record ? { record } : {}),
      ...(run ? { run } : {}),
    };
  });

  const fieldHops = buildFieldHops({
    entity: input.entity,
    events: ordered,
    hopKeys,
    rootRow: input.rootRow,
    complete: !input.auditsTruncated,
    trackLabel,
  });

  const applyLabels = (labels: ReadonlyMap<string, string>) => {
    for (const setter of labelSetters) setter(labels);
  };
  return { hops, fieldHops, labelRefs, applyLabels };
}

/**
 * Shared hop + field-origin reader for one record. Follows stored links only;
 * events the viewer may not see never reach hops or fieldHops.
 */
export async function readRecordHops(
  db: Database,
  root: TraceRoot,
  member: LedgerPartyId | null,
  options: { resolveLabels?: boolean } = {},
) {
  const inputs = await readRecordTraceInputs(db, root, member);
  const assembled = assembleRecordHops({ entity: root.entity, ...inputs });
  if (options.resolveLabels !== false && assembled.labelRefs.length > 0) {
    assembled.applyLabels(await lookupEntityLabels(db, assembled.labelRefs));
  }
  return assembled;
}
