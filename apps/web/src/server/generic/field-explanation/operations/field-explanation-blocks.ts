import type { Entity } from "@cubby/schemas/entity";
import type { entityFieldModels } from "@cubby/schemas/entity-fields";
import type {
  ReportBlock,
  ReportChecklist,
  ReportChecklistItem,
  StagePatchAction,
} from "@cubby/schemas/entity-report";
import { entityRoster } from "@cubby/schemas/entity-roster";
import {
  fieldDecisionOf,
  fieldValueOf,
  type ReadableFieldEnvelope,
} from "@cubby/schemas/field-envelope";
import {
  dataQualityLabel,
  FIELD_STALE_LABEL,
  FIELD_WAITING_LABEL,
  fieldAssignmentActions,
  fieldDefaultLabel,
  fieldEmptyLabel,
  fieldLabelledDefault,
  fieldMatchesReset,
  fieldNoneLabel,
} from "@cubby/schemas/field-envelope-presentation";
import type { FieldExplanationOutput } from "@cubby/schemas/field-explanation";
import { parseShortcode } from "@cubby/schemas/values/shortcode";

import { formatInstant } from "~/lib/date-format";
import { formatCount, formatCurrency } from "~/lib/number-format";

type ExplainedField = (typeof entityFieldModels)[Entity]["fields"][number];
type QualityBreakdown = NonNullable<FieldExplanationOutput["qualityBreakdown"]>;
type QualityCheck = QualityBreakdown["checks"][number];
type FieldOrigin = NonNullable<FieldExplanationOutput["origin"]>;
type Source = FieldExplanationOutput["sources"][number];
type ResolutionEvidence = NonNullable<
  FieldExplanationOutput["resolutionEvidence"]
>;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const READONLY_REASON_COPY: Record<string, string> = {
  computed: "Calculated from other records; not set directly.",
  allocated: "Allocated across contributing records; not set directly.",
  not_allowed: "Not applicable to this record.",
};

function isRawEntityIdentifier(text: string): boolean {
  return parseShortcode(text) !== null || UUID_RE.test(text);
}

function entityKindLabel(entityKind: string | null | undefined): string {
  if (!entityKind) return "linked record";
  const rosterEntry = entityRoster[entityKind as keyof typeof entityRoster];
  return rosterEntry ? rosterEntry.singular : "linked record";
}

function recordEntityName(
  names: Map<string, string>,
  id: string | null | undefined,
  name: string | null | undefined,
): void {
  if (!id || !name) return;
  const trimmed = name.trim();
  if (!trimmed || isRawEntityIdentifier(trimmed)) return;
  if (!names.has(id)) names.set(id, trimmed);
}

function recordProvenanceSourceName(
  names: Map<string, string>,
  provenance:
    | NonNullable<ReturnType<typeof fieldDecisionOf>>["provenance"]
    | undefined,
): void {
  if (
    !provenance ||
    (provenance.kind !== "inherited" && provenance.kind !== "default") ||
    !provenance.source
  ) {
    return;
  }
  recordEntityName(names, provenance.source.entityId, provenance.source.name);
}

function recordSourceObjectNames(
  names: Map<string, string>,
  source: Source,
): void {
  if (
    !source.value ||
    typeof source.value !== "object" ||
    Array.isArray(source.value)
  ) {
    return;
  }
  const obj = source.value as Record<string, unknown>;
  const valName =
    typeof obj.name === "string"
      ? obj.name
      : typeof obj.label === "string"
        ? obj.label
        : typeof obj.title === "string"
          ? obj.title
          : null;
  if (typeof obj.id === "string") recordEntityName(names, obj.id, valName);
  recordEntityName(names, source.entity?.entityId, valName);
}

function collectEntityNameLookup(params: {
  envelope: ReadableFieldEnvelope;
  sources?: readonly Source[];
  resolutionEvidence?: ResolutionEvidence | null;
  currentQualityValues?: FieldExplanationOutput["currentQualityValues"];
}): Map<string, string> {
  const names = new Map<string, string>();
  recordProvenanceSourceName(
    names,
    fieldDecisionOf(params.envelope)?.provenance,
  );
  const { controls } = params.envelope.current;
  if (
    controls.kind === "editable" &&
    controls.reset.kind === "available" &&
    controls.reset.preview.kind === "ready"
  ) {
    recordProvenanceSourceName(
      names,
      controls.reset.preview.result.decision.provenance,
    );
  }
  for (const row of params.resolutionEvidence?.chain.rows ?? []) {
    recordEntityName(names, row.id, row.title);
  }
  for (const source of params.sources ?? []) {
    recordSourceObjectNames(names, source);
  }
  for (const reading of params.currentQualityValues ?? []) {
    for (const ref of reading.references) {
      recordEntityName(names, ref.entityId, ref.name);
    }
  }
  return names;
}

function formatObjectValue(
  obj: Record<string, unknown>,
  names: ReadonlyMap<string, string>,
): string | null {
  for (const key of ["name", "label", "title"] as const) {
    const candidate = obj[key];
    if (typeof candidate === "string") {
      const formatted = formatPlainValue(candidate, names);
      if (formatted) return formatted;
    }
  }
  if (typeof obj.amount === "number" && Number.isFinite(obj.amount)) {
    return formatCurrency(obj.amount);
  }
  if (typeof obj.id === "string") {
    const resolved = names.get(obj.id);
    if (resolved) return resolved;
  }
  return Object.keys(obj).length > 0 ? "Recorded value" : null;
}

function formatPlainValue(
  value: unknown,
  names: ReadonlyMap<string, string> = new Map(),
): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") return formatCount(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const named = names.get(trimmed);
    if (named) return named;
    if (isRawEntityIdentifier(trimmed)) return null;
    return trimmed;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return null;
    const formatted = value
      .map((entry) => formatPlainValue(entry, names))
      .filter((entry): entry is string => entry !== null);
    if (formatted.length === value.length && formatted.length <= 5) {
      return formatted.join(", ");
    }
    return `${formatCount(value.length)} ${value.length === 1 ? "item" : "items"}`;
  }
  if (typeof value === "object") {
    return formatObjectValue(value as Record<string, unknown>, names);
  }
  return null;
}

function resetPreviewSummary(
  envelope: ReadableFieldEnvelope,
  labels: NonNullable<ExplainedField["resolution"]>["labels"] | undefined,
  names: ReadonlyMap<string, string> = new Map(),
): { redundant: boolean; line: string } | null {
  const { controls } = envelope.current;
  if (
    controls.kind !== "editable" ||
    controls.reset.kind !== "available" ||
    controls.reset.preview.kind !== "ready"
  ) {
    return null;
  }
  const previewResult = controls.reset.preview.result;
  const redundant = fieldMatchesReset(envelope, labels);
  const empty = fieldEmptyLabel({ result: previewResult }, labels);
  const valText =
    empty ??
    formatPlainValue(fieldValueOf({ result: previewResult }), names) ??
    "Inherited value";
  const provenance = previewResult.decision.provenance;
  const source =
    provenance?.kind === "inherited" || provenance?.kind === "default"
      ? provenance.source
      : null;
  const sourceLabel = source
    ? (source.name ??
      names.get(source.entityId) ??
      entityKindLabel(source.entityKind))
    : null;
  const sourceSuffix = sourceLabel
    ? ` from ${sourceLabel}`
    : (() => {
        const labelled = fieldLabelledDefault(
          { result: previewResult },
          labels,
        );
        return labelled ? ` (${labelled})` : "";
      })();
  const prefix = redundant ? "Redundant override. " : "";
  return {
    redundant,
    line: `${prefix}Let Cubby decide: ${valText}${sourceSuffix}`,
  };
}

/**
 * Draft-staging actions owned by the open editor's Save (`useInherited`,
 * `keepValue`, `setNone`, `setValue`). Never immediate server mutations.
 */
export function buildFieldExplanationDraftActions(
  field: Pick<ExplainedField, "key" | "resolution">,
  envelope: ReadableFieldEnvelope,
  names: ReadonlyMap<string, string> = collectEntityNameLookup({ envelope }),
): StagePatchAction[] {
  if (envelope.current.controls.kind !== "editable") return [];
  const actions: StagePatchAction[] = [];
  const labels = field.resolution?.labels;
  const preview = resetPreviewSummary(envelope, labels, names);
  const assigned = fieldAssignmentActions(
    envelope,
    field.resolution,
    field.key,
  );
  for (const action of assigned) {
    if (action.kind === "use-inherited") {
      actions.push({
        kind: "stagePatch",
        field: field.key,
        mode: "useInherited",
        label: action.label,
        ...(preview ? { description: preview.line } : {}),
      });
    } else if (action.kind === "keep-value") {
      actions.push({
        kind: "stagePatch",
        field: field.key,
        mode: "keepValue",
        label: action.label,
      });
    } else if (action.kind === "set-none") {
      actions.push({
        kind: "stagePatch",
        field: field.key,
        mode: "setNone",
        label: action.label,
        destructive: true,
      });
    }
  }
  actions.push({
    kind: "stagePatch",
    field: field.key,
    mode: "setValue",
    label: "Set value…",
    description: "Choose a value in the editor.",
  });
  return actions;
}

function checkRank(check: QualityCheck): number {
  if (check.state === "gap") return 0;
  if (check.state === "excepted") return 1;
  return 2;
}

function checkContribution(check: QualityCheck, totalWeight: number): string {
  if (check.weight <= 0 || totalWeight <= 0) return "0 pts";
  if (check.state === "excepted") return "Exempt";
  const share = Math.round((check.weight / totalWeight) * 100);
  return check.state === "satisfied" ? `+${share} pts` : `0/${share} pts`;
}

function qualityChecklistState(
  check: QualityCheck,
): ReportChecklistItem["state"] {
  if (check.state === "satisfied") return "pass";
  if (check.state === "excepted") return "exempt";
  return check.kind === "defect" ? "fail" : "warning";
}

function qualityChecklistTone(
  check: QualityCheck,
): ReportChecklistItem["tone"] {
  if (check.state === "satisfied") return "positive";
  if (check.state === "excepted") return "muted";
  return check.kind === "defect" ? "destructive" : "warning";
}

function checkDetailText(
  check: QualityCheck,
  readingValue: string | null,
): string {
  const parts: string[] = [];
  if (readingValue) parts.push(`Current: ${readingValue}`);
  parts.push(check.description);
  if (check.exception) {
    const header =
      check.exception.state === "stale"
        ? "Exception needs review"
        : "Recorded exception";
    const reasonLabel =
      check.exceptionReasons.find(
        (reason) => reason.reason === check.exception?.reason,
      )?.label ?? check.exception.reason.replaceAll("_", " ");
    parts.push(`${header} (${reasonLabel}): ${check.exception.note}`);
  }
  return parts.join(" · ");
}

function qualityReadingSummary(
  check: string,
  values: FieldExplanationOutput["currentQualityValues"],
  names: ReadonlyMap<string, string>,
): string | null {
  const reading = values?.find((item) => item.check === check);
  if (!reading) return null;
  if (reading.references.length > 0) {
    return reading.references
      .map(
        (ref) =>
          ref.name ??
          names.get(ref.entityId) ??
          entityKindLabel(ref.entityKind),
      )
      .join(", ");
  }
  return formatPlainValue(reading.value, names);
}

function toChecklistItem(
  check: QualityCheck,
  totalWeight: number,
  values: FieldExplanationOutput["currentQualityValues"],
  names: ReadonlyMap<string, string>,
): ReportChecklistItem {
  const readingSummary = qualityReadingSummary(check.check, values, names);
  const badge =
    check.exception?.state === "stale"
      ? { label: "Exception needs review", tone: "warning" as const }
      : check.state === "gap" && check.scoreAfterExemption != null
        ? {
            label: `After exemption · ${check.scoreAfterExemption}/100`,
            tone: "muted" as const,
          }
        : undefined;
  return {
    id: check.check,
    label: check.label,
    state: qualityChecklistState(check),
    stateLabel: check.stateLabel,
    tone: qualityChecklistTone(check),
    detail: checkDetailText(check, readingSummary),
    value: checkContribution(check, totalWeight),
    weight: check.weight,
    tier: check.tier ?? check.kind,
    ...(badge ? { badge } : {}),
  };
}

function qualityGateBanner(
  breakdown: QualityBreakdown,
  counted: readonly QualityCheck[],
  defects: readonly QualityCheck[],
): Extract<ReportBlock, { kind: "note" }> | null {
  const openDefects = defects.filter((check) => check.state === "gap");
  if (openDefects.length > 0) {
    return {
      kind: "note",
      strong: true,
      tone: "destructive",
      text: `Problem: ${openDefects.map((check) => check.label).join(", ")} · Band → Problem`,
    };
  }
  const openEssential = counted.filter(
    (check) => check.state === "gap" && check.tier === "essential",
  );
  const isHalved = breakdown.scoreHalved === true || openEssential.length > 0;
  if (isHalved && counted.length > 0) {
    const rawPct =
      breakdown.expectedWeight > 0
        ? Math.round(
            (breakdown.satisfiedWeight / breakdown.expectedWeight) * 100,
          )
        : null;
    const eq =
      rawPct != null && breakdown.score != null
        ? `${rawPct} × ½ = ${breakdown.score}`
        : "×½";
    return {
      kind: "note",
      strong: true,
      tone: "warning",
      text: `Essential check open: ${openEssential.map((check) => check.label).join(", ")} — score halved (${eq})`,
    };
  }
  const capped =
    !isHalved &&
    openDefects.length === 0 &&
    (breakdown.scoreCap === 99 ||
      (breakdown.status === "complete_with_exceptions" &&
        breakdown.score === 99));
  if (capped) {
    const noun = breakdown.exempt === 1 ? "exception" : "exceptions";
    return {
      kind: "note",
      tone: "muted",
      text: `Capped at 99: ${formatCount(breakdown.exempt)} accepted ${noun} (Max 99)`,
    };
  }
  return null;
}

function qualityScoreTone(
  breakdown: QualityBreakdown,
  isHalved: boolean,
): "positive" | "warning" | "destructive" | undefined {
  if (breakdown.status === "defect") return "destructive";
  if (isHalved || (breakdown.score != null && breakdown.score < 60))
    return "warning";
  if (breakdown.status === "complete") return "positive";
  return undefined;
}

function buildQualityExplanationBlocks(
  breakdown: QualityBreakdown,
  currentQualityControls: FieldExplanationOutput["currentQualityControls"],
  currentQualityValues: FieldExplanationOutput["currentQualityValues"],
  names: ReadonlyMap<string, string>,
): ReportBlock[] {
  const counted = breakdown.checks
    .filter((check) => check.weight > 0)
    .toSorted((a, b) => checkRank(a) - checkRank(b));
  const defects = breakdown.checks
    .filter((check) => check.weight <= 0)
    .toSorted((a, b) => checkRank(a) - checkRank(b));
  const isHalved =
    breakdown.scoreHalved === true ||
    counted.some(
      (check) => check.state === "gap" && check.tier === "essential",
    );
  const blocks: ReportBlock[] = [];

  const scoreText =
    breakdown.score != null
      ? `${breakdown.score}/100`
      : breakdown.exempt > 0
        ? "All exempt"
        : "Not assessed";
  const checksParts = [
    counted.length > 0
      ? `${formatCount(breakdown.passed)}/${formatCount(counted.length)}`
      : null,
    breakdown.exempt > 0 ? `${formatCount(breakdown.exempt)} exempt` : null,
  ].filter(Boolean);

  blocks.push({
    kind: "stats",
    title: "Quality checks",
    figures: [
      {
        id: "score",
        label: "Score",
        value: breakdown.score,
        format: "text",
        text: scoreText,
        tone: qualityScoreTone(breakdown, isHalved),
      },
      {
        id: "status",
        label: "Status",
        value: null,
        format: "text",
        text: dataQualityLabel(breakdown.status),
        tone:
          breakdown.status === "defect"
            ? "destructive"
            : isHalved
              ? "warning"
              : breakdown.status === "complete"
                ? "positive"
                : "muted",
      },
      ...(checksParts.length > 0
        ? [
            {
              id: "checks",
              label: "Checks passed",
              value: breakdown.passed,
              format: "text" as const,
              text: checksParts.join(" · "),
            },
          ]
        : []),
      ...(breakdown.expectedWeight > 0
        ? [
            {
              id: "weight",
              label: "Weight",
              value: breakdown.satisfiedWeight,
              format: "text" as const,
              text: `${formatCount(breakdown.satisfiedWeight)}/${formatCount(breakdown.expectedWeight)}`,
            },
          ]
        : []),
    ],
  });

  const banner = qualityGateBanner(breakdown, counted, defects);
  if (banner) blocks.push(banner);

  if (breakdown.checks.length === 0) {
    blocks.push({ kind: "note", text: breakdown.summary });
  }

  const tierGroups: ReadonlyArray<{
    tier: "essential" | "core" | "polish";
    title: string;
  }> = [
    {
      tier: "essential",
      title: "Essential · 3× weight · halves score if open",
    },
    { tier: "core", title: "Core · 2× weight" },
    { tier: "polish", title: "Polish · 1× weight" },
  ];
  for (const group of tierGroups) {
    const items = counted.filter((check) => check.tier === group.tier);
    if (items.length === 0) continue;
    const passed = items.filter((check) => check.state === "satisfied").length;
    const checklist: ReportChecklist = {
      kind: "checklist",
      title: group.title,
      summary: `${formatCount(passed)}/${formatCount(items.length)}`,
      items: items.map((check) =>
        toChecklistItem(
          check,
          breakdown.expectedWeight,
          currentQualityValues,
          names,
        ),
      ),
    };
    blocks.push(checklist);
  }

  if (defects.length > 0) {
    const openDefects = defects.filter((check) => check.state === "gap");
    blocks.push({
      kind: "checklist",
      title: "Problem checks · 0 pts",
      ...(openDefects.length === 0
        ? {
            disclosureLabel: `Problem checks · 0 pts · All clean (${formatCount(defects.length)})`,
          }
        : {}),
      items: defects.map((check) =>
        toChecklistItem(
          check,
          breakdown.expectedWeight,
          currentQualityValues,
          names,
        ),
      ),
    });
  }

  const listed = new Set(breakdown.checks.map((check) => check.check));
  const unlisted = (currentQualityControls ?? []).filter(
    (check) =>
      !listed.has(check.check) &&
      (check.exception != null ||
        (check.state === "gap" && check.exceptionReasons.length > 0)),
  );
  if (unlisted.length > 0) {
    blocks.push({
      kind: "checklist",
      title: "Current exception controls",
      items: unlisted.map((check) =>
        toChecklistItem(
          check,
          breakdown.expectedWeight,
          currentQualityValues,
          names,
        ),
      ),
    });
  }

  return blocks;
}

function personOriginLine(origin: FieldOrigin, when: string): string {
  if (origin.keptAt) {
    return `Set by Cubby · kept by you ${formatInstant(origin.keptAt, "monthDay")}`;
  }
  if (origin.writer?.kind === "agent") return `Set by an agent${when}`;
  if (origin.writer?.kind === "import") return `Set by an import${when}`;
  if (origin.writer?.kind === "member") {
    return `Set by ${origin.writer.name ?? "you"}${when}`;
  }
  return "Set here";
}

const OPEN_APPLY_COPY: Record<string, string> = {
  auto: "Not set. Saves automatically at 85% confidence.",
  review: "Not set. Predictions wait for review.",
  offer: "Not set. Predictions are offered in the picker.",
};

function openOriginLine(
  origin: FieldOrigin,
  envelope: ReadableFieldEnvelope,
): string | null {
  if (fieldValueOf(envelope) !== null) return null;
  if (!origin.guess) return "Not set.";
  return OPEN_APPLY_COPY[origin.apply] ?? "Not set.";
}

/** Matches Swift `WhyThisValueView.originLine` and Web `FieldOriginLine`. */
export function buildOriginSummaryLine(
  origin: FieldOrigin,
  envelope: ReadableFieldEnvelope,
): string | null {
  const when = origin.at ? ` · ${formatInstant(origin.at, "monthDay")}` : "";
  if (origin.released) return `You let Cubby decide${when}`;
  if (origin.holder === "cubby") {
    const sure =
      origin.confidence != null
        ? ` · ${Math.round(origin.confidence * 100)}% sure`
        : "";
    return `Set by Cubby${when}${sure}`;
  }
  if (origin.holder === "person") return personOriginLine(origin, when);
  if (origin.holder === "open") return openOriginLine(origin, envelope);
  return null;
}

function buildReviewPredictionBlock(
  origin: FieldOrigin,
  names: ReadonlyMap<string, string>,
): ReportBlock | null {
  const guess = origin.guess;
  if (!guess || guess.value === null || guess.value === undefined) {
    return null;
  }
  const heading =
    origin.apply === "review" ? "Review prediction" : "Prediction";
  const metadata: string[] = [];
  if (guess.predictedAt)
    metadata.push(formatInstant(guess.predictedAt, "monthDay"));
  if (guess.model) metadata.push(guess.model);
  if (
    guess.unscored !== true &&
    Number.isFinite(guess.confidence) &&
    guess.confidence >= 0 &&
    guess.confidence <= 1
  ) {
    metadata.push(`${Math.round(guess.confidence * 100)}% sure`);
  }
  if (typeof guess.value === "string") {
    const trimmed = guess.value.trim();
    if (!trimmed) return null;
    const parsedCode = parseShortcode(trimmed);
    if (parsedCode) {
      return {
        kind: "records",
        key: "review-prediction",
        title: heading,
        rows: [
          {
            entity: parsedCode.type,
            id: parsedCode.shortcode,
            title:
              names.get(parsedCode.shortcode) ??
              entityKindLabel(parsedCode.type),
            trailing: metadata.length > 0 ? metadata.join(" · ") : null,
            badges: [],
            lines: [],
          },
        ],
        empty: "",
      };
    }
    if (UUID_RE.test(trimmed)) {
      const resolvedName = names.get(trimmed);
      const suffix = metadata.length > 0 ? ` (${metadata.join(" · ")})` : "";
      return {
        kind: "note",
        tone: "muted",
        text: `${heading}: ${resolvedName ?? "Suggested record"}${suffix}`,
      };
    }
  }
  const displayVal = formatPlainValue(guess.value, names);
  if (!displayVal) return null;
  const suffix = metadata.length > 0 ? ` (${metadata.join(" · ")})` : "";
  return {
    kind: "note",
    tone: "muted",
    text: `${heading}: ${displayVal}${suffix}`,
  };
}

function effectiveStateLabel(
  envelope: ReadableFieldEnvelope,
  labels: NonNullable<ExplainedField["resolution"]>["labels"] | undefined,
): string {
  if (envelope.result.kind === "missing") return FIELD_WAITING_LABEL;
  if (fieldMatchesReset(envelope, labels)) return "Redundant override";
  const decision = fieldDecisionOf(envelope);
  const provenance = decision?.provenance;
  if (provenance?.kind === "own") return "Set here";
  if (provenance?.kind === "inherited") return "Inherited";
  if (provenance?.kind === "default") return fieldDefaultLabel(labels);
  if (provenance?.kind === "allocated") return "Allocated";
  if (provenance?.kind === "computed") return "Calculated";
  if (envelope.current.assignment?.kind === "none")
    return fieldNoneLabel(labels);
  return "Unset";
}

function assignmentSummaryText(
  envelope: ReadableFieldEnvelope,
  labels: NonNullable<ExplainedField["resolution"]>["labels"] | undefined,
  names: ReadonlyMap<string, string>,
): string {
  const { assignment } = envelope.current;
  if (assignment === null) return "Nothing stored on this record";
  if (assignment.kind === "inherit") return "Follow the source";
  if (assignment.kind === "none") return fieldNoneLabel(labels);
  return formatPlainValue(assignment.value, names) ?? "Set here";
}

function parseSingleAllocationShareRow(
  source: Source,
): Extract<ReportBlock, { kind: "records" }>["rows"][number] | null {
  if (
    source.label !== "Category share" &&
    source.label !== "Unclassified share"
  ) {
    return null;
  }
  if (
    !source.value ||
    typeof source.value !== "object" ||
    Array.isArray(source.value)
  ) {
    return null;
  }
  const obj = source.value as Record<string, unknown>;
  const amount = typeof obj.amount === "number" ? obj.amount : null;
  const basis = typeof obj.basis === "string" ? obj.basis : null;
  const flag =
    obj.suggested === true
      ? "Suggested"
      : obj.incomplete === true
        ? "Partly unclassified"
        : null;
  const title =
    typeof obj.name === "string" && obj.name
      ? obj.name
      : source.entity
        ? source.label
        : "Unclassified";
  return {
    entity: source.entity?.entityKind ?? null,
    id: source.entity?.entityId ?? null,
    title,
    trailing: amount !== null ? formatCurrency(amount) : null,
    badges: flag ? [{ label: flag, tone: "muted" }] : [],
    lines: basis ? [{ text: basis, tone: "muted" }] : [],
  };
}

function parseAllocationShareRows(
  sources: readonly Source[],
): Extract<ReportBlock, { kind: "records" }>["rows"] {
  return sources
    .map(parseSingleAllocationShareRow)
    .filter(
      (row): row is Extract<ReportBlock, { kind: "records" }>["rows"][number] =>
        row !== null,
    );
}

function buildControlsAndFreshnessNotes(
  envelope: ReadableFieldEnvelope,
  labels: NonNullable<ExplainedField["resolution"]>["labels"] | undefined,
  names: ReadonlyMap<string, string>,
): ReportBlock[] {
  const blocks: ReportBlock[] = [];
  const preview = resetPreviewSummary(envelope, labels, names);
  if (preview) {
    blocks.push({
      kind: "note",
      tone: preview.redundant ? "warning" : "muted",
      strong: preview.redundant,
      text: preview.line,
    });
  } else if (envelope.current.controls.kind === "readonly") {
    const copy = READONLY_REASON_COPY[envelope.current.controls.reason];
    if (copy) blocks.push({ kind: "note", tone: "muted", text: copy });
  }
  if (envelope.result.kind === "cached") {
    blocks.push({
      kind: "note",
      tone: "muted",
      text: "Sources below describe current inputs. The cached result keeps its recorded provenance until it is recalculated.",
    });
  }
  return blocks;
}

function buildInterpretationNotes(
  interpretation: FieldExplanationOutput["interpretation"],
  ruleDescription: string,
  hasResolutionEvidence: boolean,
): ReportBlock[] {
  if (!interpretation) return [];
  const blocks: ReportBlock[] = [];
  const showSummary =
    !hasResolutionEvidence || interpretation.summary !== ruleDescription;
  if (showSummary && interpretation.summary) {
    blocks.push({ kind: "note", text: interpretation.summary });
  }
  for (const caveat of interpretation.caveats) {
    blocks.push({ kind: "note", tone: "muted", text: caveat });
  }
  for (const step of interpretation.nextSteps) {
    blocks.push({ kind: "note", text: step });
  }
  return blocks;
}

function resolveEffectiveText(params: {
  envelope: ReadableFieldEnvelope;
  labels: NonNullable<ExplainedField["resolution"]>["labels"] | undefined;
  interpretation?: FieldExplanationOutput["interpretation"];
  names: ReadonlyMap<string, string>;
}): string {
  const { envelope, labels, interpretation, names } = params;
  const rawResult = interpretation?.result;
  if (rawResult) {
    const trimmed = rawResult.trim();
    if (trimmed) {
      const named = names.get(trimmed);
      if (named) return named;
      if (!isRawEntityIdentifier(trimmed)) return trimmed;
    }
  }
  const empty = fieldEmptyLabel(envelope, labels);
  if (empty) return empty;
  const rawValue = fieldValueOf(envelope);
  const formatted = formatPlainValue(rawValue, names);
  if (formatted) return formatted;
  if (typeof rawValue === "string") {
    const parsedCode = parseShortcode(rawValue.trim());
    if (parsedCode) return entityKindLabel(parsedCode.type);
    if (UUID_RE.test(rawValue.trim())) return "Linked record";
  }
  return rawValue !== null && rawValue !== undefined
    ? "Recorded value"
    : "No value determined";
}

function buildValueExplanationBlocks(params: {
  field: Pick<ExplainedField, "key" | "label" | "resolution">;
  envelope: ReadableFieldEnvelope;
  ruleDescription: string;
  interpretation?: FieldExplanationOutput["interpretation"];
  origin?: FieldOrigin;
  sources: readonly Source[];
  resolutionEvidence?: ResolutionEvidence | null;
  names: ReadonlyMap<string, string>;
}): ReportBlock[] {
  const {
    field,
    envelope,
    ruleDescription,
    interpretation,
    origin,
    sources,
    resolutionEvidence,
    names,
  } = params;
  const labels = field.resolution?.labels;
  const effectiveText = resolveEffectiveText({
    envelope,
    labels,
    interpretation,
    names,
  });
  const freshnessSuffix =
    envelope.result.kind === "cached" && envelope.result.freshness === "stale"
      ? ` · ${FIELD_STALE_LABEL}`
      : "";

  const blocks: ReportBlock[] = [
    {
      kind: "stats",
      title: "Effective result",
      figures: [
        {
          id: "effectiveValue",
          label: field.label,
          value: null,
          format: "text",
          text: effectiveText,
        },
        {
          id: "state",
          label: "State",
          value: null,
          format: "text",
          text: `${effectiveStateLabel(envelope, labels)}${freshnessSuffix}`,
          tone: fieldMatchesReset(envelope, labels) ? "warning" : "muted",
        },
        {
          id: "assignment",
          label: "Your choice",
          value: null,
          format: "text",
          text: assignmentSummaryText(envelope, labels, names),
        },
      ],
    },
  ];

  if (origin) {
    const originLine = buildOriginSummaryLine(origin, envelope);
    if (originLine)
      blocks.push({ kind: "note", tone: "muted", text: originLine });
    const prediction = buildReviewPredictionBlock(origin, names);
    if (prediction) blocks.push(prediction);
  }

  blocks.push(
    ...buildControlsAndFreshnessNotes(envelope, labels, names),
    ...buildInterpretationNotes(
      interpretation,
      ruleDescription,
      Boolean(resolutionEvidence),
    ),
  );

  const shareRows = parseAllocationShareRows(sources);
  if (shareRows.length > 0) {
    blocks.push({
      kind: "records",
      key: "allocation-shares",
      title: "Allocation shares",
      rows: shareRows,
      empty: "",
    });
  }
  if (resolutionEvidence && resolutionEvidence.chain.rows.length > 0) {
    blocks.push(resolutionEvidence.chain);
  }
  return blocks;
}

/** Attaches additive `blocks` and `draftActions` to a parsed explanation payload. */
export function attachFieldExplanationPresentation(
  field: Pick<ExplainedField, "key" | "label" | "resolution">,
  output: FieldExplanationOutput,
): FieldExplanationOutput {
  const names = collectEntityNameLookup({
    envelope: output.envelope,
    sources: output.sources,
    resolutionEvidence: output.resolutionEvidence,
    currentQualityValues: output.currentQualityValues,
  });
  return {
    ...output,
    blocks: buildFieldExplanationBlocks({
      field,
      envelope: output.envelope,
      ruleDescription: output.rule.description,
      publication: output.publication,
      interpretation: output.interpretation,
      origin: output.origin,
      qualityBreakdown: output.qualityBreakdown,
      currentQualityControls: output.currentQualityControls,
      currentQualityValues: output.currentQualityValues,
      sources: output.sources,
      resolutionEvidence: output.resolutionEvidence,
      truncated: output.truncated,
    }),
    draftActions: buildFieldExplanationDraftActions(
      field,
      output.envelope,
      names,
    ),
  };
}

/**
 * Server-composed `ReportBlock[]` for `fieldExplanation.explain` so Web and
 * native share one presentation for quality checks, provenance summaries,
 * origin lines, reset previews, and allocation shares.
 */
export function buildFieldExplanationBlocks(params: {
  field: Pick<ExplainedField, "key" | "label" | "resolution">;
  envelope: ReadableFieldEnvelope;
  ruleDescription: string;
  publication?: FieldExplanationOutput["publication"];
  interpretation?: FieldExplanationOutput["interpretation"];
  origin?: FieldOrigin;
  qualityBreakdown?: QualityBreakdown;
  currentQualityControls?: FieldExplanationOutput["currentQualityControls"];
  currentQualityValues?: FieldExplanationOutput["currentQualityValues"];
  sources: readonly Source[];
  resolutionEvidence?: ResolutionEvidence | null;
  truncated: boolean;
}): ReportBlock[] {
  const names = collectEntityNameLookup({
    envelope: params.envelope,
    sources: params.sources,
    resolutionEvidence: params.resolutionEvidence,
    currentQualityValues: params.currentQualityValues,
  });
  const blocks: ReportBlock[] = [];
  if (params.publication?.kind === "superseded") {
    blocks.push({
      kind: "note",
      strong: true,
      tone: "warning",
      text: params.publication.reason,
    });
  } else if (params.publication?.kind === "unavailable") {
    blocks.push({
      kind: "note",
      tone: "muted",
      text: params.publication.reason,
    });
  }

  if (params.qualityBreakdown) {
    blocks.push(
      ...buildQualityExplanationBlocks(
        params.qualityBreakdown,
        params.currentQualityControls,
        params.currentQualityValues,
        names,
      ),
    );
  } else {
    blocks.push(
      ...buildValueExplanationBlocks({
        field: params.field,
        envelope: params.envelope,
        ruleDescription: params.ruleDescription,
        interpretation: params.interpretation,
        origin: params.origin,
        sources: params.sources,
        resolutionEvidence: params.resolutionEvidence,
        names,
      }),
    );
  }

  if (params.truncated) {
    blocks.push({
      kind: "note",
      tone: "muted",
      text: "Evidence is bounded; the displayed sources are not an exhaustive list.",
    });
  }

  return blocks;
}
