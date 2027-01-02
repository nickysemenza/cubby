import { evidenceRouteLabel } from "@cubby/schemas/data-sources";
import type { ReportBlock } from "@cubby/schemas/entity-report";
import type {
  RecordTrace,
  RecordTracePresentation,
} from "@cubby/schemas/observability";

import { formatInstant } from "~/lib/date-format";
import {
  cleanText,
  entityKindLabel,
  isRawEntityIdentifier,
} from "~/server/generic/presentation-format";

const HOP_KIND_FALLBACK_LABELS: Record<
  RecordTrace["hops"][number]["kind"],
  string
> = {
  creation: "Created",
  evidence: "Evidence recorded",
  update: "Updated",
  settlement: "Settled",
  undo: "Undone",
};

const SHORTCODE_WITH_DIGIT = /^[A-Z]{1,6}-(?=[A-Z0-9]*\d)[A-Z0-9]{2,}$/;

/** Returns true when `text` looks like a raw Cubby shortcode rather than a human title. */
export function isRawShortcodeText(
  text: string,
  knownShortcodes: ReadonlySet<string> = new Set(),
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (
    knownShortcodes.has(trimmed) ||
    knownShortcodes.has(trimmed.toUpperCase())
  ) {
    return true;
  }
  return isRawEntityIdentifier(trimmed) || SHORTCODE_WITH_DIGIT.test(trimmed);
}

const sameLinkRef = (
  a: { entity: string; shortcode: string } | null,
  b: { entity: string; shortcode: string } | null,
): boolean =>
  a != null &&
  b != null &&
  a.entity === b.entity &&
  a.shortcode === b.shortcode;

function buildLinkedItem(
  item: NonNullable<RecordTrace["hops"][number]["record"]>,
  role: "record" | "run",
  rootEntity: string,
  rootShortcode: string,
) {
  const shortcode = item.shortcode.trim();
  const known = new Set(shortcode ? [shortcode.toUpperCase()] : []);
  const cleaned = cleanText(item.label);
  const rawTitle =
    cleaned && !isRawShortcodeText(cleaned, known) ? cleaned : null;
  return {
    id: `${role}:${item.entity}:${shortcode}`,
    role,
    entity: item.entity,
    shortcode,
    rawTitle,
    displayLabel:
      rawTitle ??
      entityKindLabel(
        item.entity,
        role === "run" ? "Linked run" : "Linked record",
      ),
    isCurrentRecord:
      item.entity === rootEntity &&
      shortcode.length > 0 &&
      shortcode.toUpperCase() === rootShortcode.toUpperCase(),
  };
}

function buildAccessibilitySentence(
  step: Omit<RecordTracePresentation["steps"][number], "accessibilitySentence">,
): string {
  const actorInLabel =
    step.actor != null &&
    step.label.toLowerCase().includes(`by ${step.actor.toLowerCase()}`);
  const head = [
    `Step ${step.stepNumber}: ${step.label}`,
    !actorInLabel && step.actor && `by ${step.actor}`,
    step.clientName && `in ${step.clientName}`,
    step.at && `on ${formatInstant(step.at, "monthDayTime")}`,
  ]
    .filter(Boolean)
    .join(" ");
  const sentence = [
    head,
    step.routeLabel,
    step.reason,
    step.isInferred && "inferred",
    step.record && `from ${step.record.displayLabel}`,
    step.run &&
      !sameLinkRef(step.record, step.run) &&
      `via ${step.run.displayLabel}`,
  ]
    .filter(Boolean)
    .join(", ");
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}

function buildTraceStep(
  hop: RecordTrace["hops"][number],
  index: number,
  rootEntity: string,
  rootShortcode: string,
): RecordTracePresentation["steps"][number] {
  const known = new Set(
    [rootShortcode, hop.record?.shortcode, hop.run?.shortcode]
      .map((code) => code?.trim().toUpperCase())
      .filter((code): code is string => Boolean(code)),
  );
  const cleanedLabel = cleanText(hop.label);
  const routeText = hop.route ? evidenceRouteLabel(hop.route) : null;
  const label =
    cleanedLabel && !isRawShortcodeText(cleanedLabel, known)
      ? cleanedLabel
      : (routeText ?? HOP_KIND_FALLBACK_LABELS[hop.kind]);

  const actor = cleanText(hop.actor);
  const rawClientName = cleanText(hop.clientName);
  const clientName = rawClientName === actor ? null : rawClientName;
  const routeLabel = routeText === label ? null : routeText;
  const rawReason = cleanText(hop.reason);
  const reason = rawReason === label ? null : rawReason;
  const isInferred = hop.link === "inferred";
  const record = hop.record
    ? buildLinkedItem(hop.record, "record", rootEntity, rootShortcode)
    : null;
  const run = hop.run
    ? buildLinkedItem(hop.run, "run", rootEntity, rootShortcode)
    : null;
  const links = [
    ...(record ? [record] : []),
    ...(run && !sameLinkRef(record, run) ? [run] : []),
  ];
  const metadataParts = [actor, clientName, routeLabel, reason].filter(
    (part): part is string => part !== null,
  );
  const base: Omit<
    RecordTracePresentation["steps"][number],
    "accessibilitySentence"
  > = {
    id: `${index}:${hop.key}`,
    key: hop.key,
    stepNumber: index + 1,
    kind: hop.kind,
    label,
    at: hop.at,
    actor,
    clientName,
    routeLabel,
    reason,
    metadataParts,
    metadataLine: metadataParts.join(" · ") || null,
    isInferred,
    incomingConnector: index === 0 ? "none" : isInferred ? "dashed" : "solid",
    record,
    run,
    links,
  };
  return { ...base, accessibilitySentence: buildAccessibilitySentence(base) };
}

function buildTraceBlocks(
  steps: RecordTracePresentation["steps"],
  purchaseEvidence: RecordTrace["purchaseEvidence"],
): ReportBlock[] {
  const blocks: ReportBlock[] = [];
  if (steps.length > 0) {
    blocks.push({
      kind: "records",
      presentation: "timeline",
      title: "Provenance trace",
      empty: "No provenance trace recorded.",
      rows: steps.map((step) => {
        const primary = step.links.find((link) => !link.isCurrentRecord);
        return {
          entity: primary?.entity ?? null,
          id: primary?.shortcode ?? null,
          title: step.label,
          trailing: null,
          key: step.key,
          ...(step.at ? { at: step.at } : {}),
          badges: step.isInferred
            ? [{ label: "Inferred", tone: "muted" as const }]
            : [],
          lines: [
            ...(step.metadataLine
              ? [{ text: step.metadataLine, tone: "muted" as const }]
              : []),
            ...step.links.map((link) => ({
              text: link.displayLabel,
              tone: "muted" as const,
              ref: { entity: link.entity, id: link.shortcode },
            })),
          ],
        };
      }),
    });
  }
  if (purchaseEvidence?.intake.length) {
    blocks.push({
      kind: "records",
      presentation: "timeline",
      title: "Purchase intake timeline",
      empty: "",
      rows: purchaseEvidence.intake.map((moment, idx) => ({
        entity: moment.record.entity,
        id: moment.record.shortcode,
        title: moment.label,
        trailing: null,
        key: `intake:${idx}:${moment.kind}`,
        at: moment.at,
        lines: [{ text: moment.record.label, tone: "muted" as const }],
      })),
    });
  }
  return blocks;
}

/**
 * Pure server-composed provenance trace presentation matching Swift's
 * `RecordTracePresentation` and Web's `RecordTraceStrip`.
 */
export function buildRecordTracePresentation(
  trace: Pick<RecordTrace, "root" | "hops" | "purchaseEvidence">,
): RecordTracePresentation {
  const rootShortcode = trace.root.shortcode.trim();
  const steps = trace.hops.map((hop, index) =>
    buildTraceStep(hop, index, trace.root.entity, rootShortcode),
  );
  const foldHiddenCount = Math.max(0, steps.length - 3);
  const stepRow = (step: (typeof steps)[number]) => ({
    kind: "step" as const,
    id: step.id,
    stepKey: step.key,
  });
  return {
    steps,
    foldHiddenCount,
    compactRows:
      foldHiddenCount > 0
        ? [
            stepRow(steps[0]!),
            {
              kind: "fold",
              id: `__fold__:${foldHiddenCount}`,
              hiddenCount: foldHiddenCount,
              label: `+${foldHiddenCount} more`,
            },
            stepRow(steps[steps.length - 2]!),
            stepRow(steps[steps.length - 1]!),
          ]
        : steps.map(stepRow),
    blocks: buildTraceBlocks(steps, trace.purchaseEvidence),
  };
}
