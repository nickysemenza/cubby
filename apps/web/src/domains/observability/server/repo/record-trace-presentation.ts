import type { EvidenceRoute } from "@cubby/schemas/data-sources";
import type {
  ReportBlock,
  ReportRecordRow,
} from "@cubby/schemas/entity-report";
import { entitySummary } from "@cubby/schemas/entity-summary";
import type {
  RecordTrace,
  RecordTracePresentation,
} from "@cubby/schemas/observability";
import { parseShortcode } from "@cubby/schemas/values/shortcode";

import { formatInstant } from "~/lib/date-format";

const EVIDENCE_ROUTE_LABELS: Record<EvidenceRoute, string> = {
  order_export: "Order export",
  browser_capture: "Browser capture",
  pi_browser_read: "Page read by Pi",
  agent_page: "Page read by an agent",
  message_receipt: "Text message receipt",
};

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

const SHORTCODE_SHAPE = /^[A-Z]{1,6}-[A-Z0-9]{2,}$/;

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
  if (/\s/.test(trimmed) || !SHORTCODE_SHAPE.test(trimmed)) return false;
  const suffix = trimmed.split("-")[1] ?? "";
  if (/\d/.test(suffix)) return true;
  return parseShortcode(trimmed) !== null;
}

function cleanText(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function linkedRecordLabel(entity: string, role: "record" | "run"): string {
  const summary = Object.entries(entitySummary).find(
    ([key]) => key === entity,
  )?.[1];
  if (summary?.singular) return summary.singular;
  return role === "run" ? "Linked run" : "Linked record";
}

function buildLinkedItem(params: {
  entity: string;
  shortcode: string;
  label: string;
  role: "record" | "run";
  rootEntity: string;
  rootShortcode: string;
}) {
  const trimmedCode = params.shortcode.trim();
  const isCurrentRecord =
    params.entity === params.rootEntity &&
    trimmedCode.length > 0 &&
    trimmedCode.toUpperCase() === params.rootShortcode.toUpperCase();
  const known = new Set(trimmedCode ? [trimmedCode.toUpperCase()] : []);
  const cleanedLabel = cleanText(params.label);
  const rawTitle =
    cleanedLabel && !isRawShortcodeText(cleanedLabel, known)
      ? cleanedLabel
      : null;
  const displayLabel =
    rawTitle ?? linkedRecordLabel(params.entity, params.role);
  return {
    id: `${params.role}:${params.entity}:${trimmedCode}`,
    role: params.role,
    entity: params.entity,
    shortcode: trimmedCode,
    rawTitle,
    displayLabel,
    isCurrentRecord,
  };
}

function resolveStepLabel(
  hop: RecordTrace["hops"][number],
  knownShortcodes: ReadonlySet<string>,
): string {
  const cleaned = cleanText(hop.label);
  if (cleaned && !isRawShortcodeText(cleaned, knownShortcodes)) return cleaned;
  if (hop.route) return EVIDENCE_ROUTE_LABELS[hop.route];
  return HOP_KIND_FALLBACK_LABELS[hop.kind];
}

function buildAccessibilitySentence(step: {
  stepNumber: number;
  label: string;
  actor: string | null;
  clientName: string | null;
  at: string | null;
  routeLabel: string | null;
  reason: string | null;
  isInferred: boolean;
  record: { entity: string; shortcode: string; displayLabel: string } | null;
  run: { entity: string; shortcode: string; displayLabel: string } | null;
}): string {
  let sentence = `Step ${step.stepNumber}: ${step.label}`;
  const actorAlreadyInLabel =
    step.actor != null &&
    step.label.toLowerCase().includes(`by ${step.actor.toLowerCase()}`);
  const spokenActor = actorAlreadyInLabel ? null : step.actor;

  if (spokenActor && step.clientName) {
    sentence += ` by ${spokenActor} in ${step.clientName}`;
  } else if (spokenActor) {
    sentence += ` by ${spokenActor}`;
  } else if (step.clientName) {
    sentence += ` in ${step.clientName}`;
  }

  if (step.at) {
    sentence += ` on ${formatInstant(step.at, "monthDayTime")}`;
  }
  if (step.routeLabel) sentence += `, ${step.routeLabel}`;
  if (step.reason) sentence += `, ${step.reason}`;
  if (step.isInferred) sentence += ", inferred";
  if (step.record) sentence += `, from ${step.record.displayLabel}`;
  if (step.run) {
    const sameAsRecord =
      step.record?.entity === step.run.entity &&
      step.record?.shortcode === step.run.shortcode;
    if (!sameAsRecord) sentence += `, via ${step.run.displayLabel}`;
  }
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}

function buildTraceStep(
  hop: RecordTrace["hops"][number],
  index: number,
  rootEntity: string,
  rootShortcode: string,
): RecordTracePresentation["steps"][number] {
  const knownShortcodes = new Set<string>();
  if (rootShortcode) knownShortcodes.add(rootShortcode.toUpperCase());
  if (hop.record?.shortcode.trim())
    knownShortcodes.add(hop.record.shortcode.trim().toUpperCase());
  if (hop.run?.shortcode.trim())
    knownShortcodes.add(hop.run.shortcode.trim().toUpperCase());

  const label = resolveStepLabel(hop, knownShortcodes);
  const actor = cleanText(hop.actor);
  const rawClient = cleanText(hop.clientName);
  const clientName = rawClient === actor ? null : rawClient;
  const routeText = hop.route ? EVIDENCE_ROUTE_LABELS[hop.route] : null;
  const routeLabel = routeText === label ? null : routeText;
  const rawReason = cleanText(hop.reason);
  const reason = rawReason === label ? null : rawReason;
  const isInferred = hop.link === "inferred";
  const incomingConnector =
    index === 0 ? "none" : isInferred ? "dashed" : "solid";

  const record = hop.record
    ? buildLinkedItem({
        ...hop.record,
        role: "record",
        rootEntity,
        rootShortcode,
      })
    : null;
  const run = hop.run
    ? buildLinkedItem({
        ...hop.run,
        role: "run",
        rootEntity,
        rootShortcode,
      })
    : null;

  const links = [
    ...(record ? [record] : []),
    ...(run &&
    (!record ||
      record.entity !== run.entity ||
      record.shortcode !== run.shortcode)
      ? [run]
      : []),
  ];
  const metadataParts = [actor, clientName, routeLabel, reason].filter(
    (part): part is string => part !== null,
  );
  const metadataLine =
    metadataParts.length > 0 ? metadataParts.join(" · ") : null;

  return {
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
    metadataLine,
    isInferred,
    incomingConnector,
    record,
    run,
    links,
    accessibilitySentence: buildAccessibilitySentence({
      stepNumber: index + 1,
      label,
      actor,
      clientName,
      at: hop.at,
      routeLabel,
      reason,
      isInferred,
      record,
      run,
    }),
  };
}

function buildTraceBlocks(
  steps: RecordTracePresentation["steps"],
  purchaseEvidence: RecordTrace["purchaseEvidence"],
): ReportBlock[] {
  const blocks: ReportBlock[] = [];
  if (steps.length > 0) {
    const rows: ReportRecordRow[] = steps.map((step) => {
      const primaryLink = step.links.find((link) => !link.isCurrentRecord);
      return {
        entity: primaryLink?.entity ?? null,
        id: primaryLink?.shortcode ?? null,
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
    });
    blocks.push({
      kind: "records",
      presentation: "timeline",
      title: "Provenance trace",
      rows,
      empty: "No provenance trace recorded.",
    });
  }

  if (purchaseEvidence && purchaseEvidence.intake.length > 0) {
    blocks.push({
      kind: "records",
      presentation: "timeline",
      title: "Purchase intake timeline",
      rows: purchaseEvidence.intake.map((moment, idx) => ({
        entity: moment.record.entity,
        id: moment.record.shortcode,
        title: moment.label,
        trailing: null,
        key: `intake:${idx}:${moment.kind}`,
        at: moment.at,
        lines: [{ text: moment.record.label, tone: "muted" as const }],
      })),
      empty: "",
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
  const foldHiddenCount = steps.length > 3 ? steps.length - 3 : 0;
  const compactRows: RecordTracePresentation["compactRows"] =
    foldHiddenCount > 0
      ? [
          { kind: "step", id: steps[0]!.id, stepKey: steps[0]!.key },
          {
            kind: "fold",
            id: `__fold__:${foldHiddenCount}`,
            hiddenCount: foldHiddenCount,
            label: `+${foldHiddenCount} more`,
          },
          {
            kind: "step",
            id: steps[steps.length - 2]!.id,
            stepKey: steps[steps.length - 2]!.key,
          },
          {
            kind: "step",
            id: steps[steps.length - 1]!.id,
            stepKey: steps[steps.length - 1]!.key,
          },
        ]
      : steps.map((step) => ({
          kind: "step",
          id: step.id,
          stepKey: step.key,
        }));

  return {
    steps,
    compactRows,
    foldHiddenCount,
    blocks: buildTraceBlocks(steps, trace.purchaseEvidence),
  };
}
