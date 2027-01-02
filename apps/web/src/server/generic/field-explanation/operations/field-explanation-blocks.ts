import {
  QUALITY_TIER_GROUPS,
  isQualityScoreCapped,
  isQualityScoreHalved,
  qualityCheckTierOf,
} from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import type { entityFieldModels } from "@cubby/schemas/entity-fields";
import type {
  ReportBlock,
  ReportChecklistItem,
  StagePatchAction,
} from "@cubby/schemas/entity-report";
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
import {
  asRecord,
  cleanText,
  entityKindLabel,
  isRawEntityIdentifier,
  UUID_RE,
} from "~/server/generic/presentation-format";

type ExplainedField = (typeof entityFieldModels)[Entity]["fields"][number];
type ResolutionLabels = NonNullable<ExplainedField["resolution"]>["labels"];
type QualityBreakdown = NonNullable<FieldExplanationOutput["qualityBreakdown"]>;
type QualityCheck = QualityBreakdown["checks"][number];
type FieldOrigin = NonNullable<FieldExplanationOutput["origin"]>;
type Source = FieldExplanationOutput["sources"][number];
type ReportNote = Extract<ReportBlock, { kind: "note" }>;
type ReportFigure = Extract<ReportBlock, { kind: "stats" }>["figures"][number];
type ReportRow = Extract<ReportBlock, { kind: "records" }>["rows"][number];

type ExplanationBlockInput = Pick<
  FieldExplanationOutput,
  | "envelope"
  | "publication"
  | "interpretation"
  | "origin"
  | "qualityBreakdown"
  | "currentQualityControls"
  | "currentQualityValues"
  | "sources"
  | "resolutionEvidence"
  | "truncated"
> & {
  field: Pick<ExplainedField, "key" | "label" | "resolution">;
  ruleDescription: string;
  names?: ReadonlyMap<string, string>;
};

const READONLY_REASON_COPY: Record<string, string> = {
  computed: "Calculated from other records; not set directly.",
  allocated: "Allocated across contributing records; not set directly.",
  not_allowed: "Not applicable to this record.",
};

const OPEN_APPLY_COPY: Record<string, string> = {
  auto: "Not set. Saves automatically at 85% confidence.",
  review: "Not set. Predictions wait for review.",
  offer: "Not set. Predictions are offered in the picker.",
};

const WRITER_ORIGIN_PREFIX: Record<string, string> = {
  agent: "Set by an agent",
  import: "Set by an import",
};

const PROVENANCE_STATE_LABELS: Record<string, string> = {
  own: "Set here",
  inherited: "Inherited",
  allocated: "Allocated",
  computed: "Calculated",
};

const DRAFT_ACTION_MODES = {
  "use-inherited": "useInherited",
  "keep-value": "keepValue",
  "set-none": "setNone",
} as const;

const CHECK_STATE_STYLE = {
  satisfied: { rank: 2, state: "pass", tone: "positive" },
  excepted: { rank: 1, state: "exempt", tone: "muted" },
  defectGap: { rank: 0, state: "fail", tone: "destructive" },
  missingGap: { rank: 0, state: "warning", tone: "warning" },
} as const;

const noteBlock = (
  text: string,
  opts?: { tone?: ReportNote["tone"]; strong?: boolean },
): ReportNote => ({ kind: "note", text, ...opts });

const textFigure = (
  id: string,
  label: string,
  text: string,
  opts?: { value?: number | null; tone?: ReportFigure["tone"] },
): ReportFigure => ({
  id,
  label,
  value: opts?.value ?? null,
  format: "text",
  text,
  ...(opts?.tone ? { tone: opts.tone } : {}),
});

function readyResetResult(envelope: ReadableFieldEnvelope) {
  const { controls } = envelope.current;
  return controls.kind === "editable" &&
    controls.reset.kind === "available" &&
    controls.reset.preview.kind === "ready"
    ? controls.reset.preview.result
    : null;
}

function provenanceSourceOf(
  provenance:
    | NonNullable<ReturnType<typeof fieldDecisionOf>>["provenance"]
    | undefined,
) {
  return provenance?.kind === "inherited" || provenance?.kind === "default"
    ? provenance.source
    : null;
}

function collectEntityNameLookup(
  params: Pick<
    FieldExplanationOutput,
    "envelope" | "resolutionEvidence" | "currentQualityValues"
  > & { sources?: readonly Source[] },
): Map<string, string> {
  const names = new Map<string, string>();
  const add = (
    id: string | null | undefined,
    name: string | null | undefined,
  ) => {
    const trimmed = cleanText(name);
    if (id && trimmed && !isRawEntityIdentifier(trimmed) && !names.has(id)) {
      names.set(id, trimmed);
    }
  };
  for (const prov of [
    fieldDecisionOf(params.envelope)?.provenance,
    readyResetResult(params.envelope)?.decision.provenance,
  ]) {
    const src = provenanceSourceOf(prov);
    if (src) add(src.entityId, src.name);
  }
  for (const row of params.resolutionEvidence?.chain.rows ?? []) {
    add(row.id, row.title);
  }
  for (const source of params.sources ?? []) {
    const obj = asRecord(source.value);
    if (!obj) continue;
    const valName =
      cleanText(obj.name) ?? cleanText(obj.label) ?? cleanText(obj.title);
    if (typeof obj.id === "string") add(obj.id, valName);
    add(source.entity?.entityId, valName);
  }
  for (const reading of params.currentQualityValues ?? []) {
    for (const ref of reading.references) add(ref.entityId, ref.name);
  }
  return names;
}

function formatObjectValue(
  obj: Record<string, unknown>,
  names: ReadonlyMap<string, string>,
): string | null {
  for (const key of ["name", "label", "title"] as const) {
    const formatted = formatPlainValue(obj[key], names);
    if (formatted) return formatted;
  }
  if (typeof obj.amount === "number" && Number.isFinite(obj.amount)) {
    return formatCurrency(obj.amount);
  }
  if (typeof obj.id === "string" && names.has(obj.id))
    return names.get(obj.id)!;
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
    const trimmed = cleanText(value);
    if (!trimmed) return null;
    return (
      names.get(trimmed) ?? (isRawEntityIdentifier(trimmed) ? null : trimmed)
    );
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
  const obj = asRecord(value);
  return obj ? formatObjectValue(obj, names) : null;
}

function resetPreviewSummary(
  envelope: ReadableFieldEnvelope,
  labels: ResolutionLabels | undefined,
  names: ReadonlyMap<string, string> = new Map(),
): { redundant: boolean; line: string } | null {
  const previewResult = readyResetResult(envelope);
  if (!previewResult) return null;
  const redundant = fieldMatchesReset(envelope, labels);
  const valText =
    fieldEmptyLabel({ result: previewResult }, labels) ??
    formatPlainValue(fieldValueOf({ result: previewResult }), names) ??
    "Inherited value";
  const source = provenanceSourceOf(previewResult.decision.provenance);
  const sourceLabel = source
    ? (source.name ??
      names.get(source.entityId) ??
      entityKindLabel(source.entityKind))
    : null;
  const labelled = sourceLabel
    ? null
    : fieldLabelledDefault({ result: previewResult }, labels);
  const suffix = sourceLabel
    ? ` from ${sourceLabel}`
    : labelled
      ? ` (${labelled})`
      : "";
  return {
    redundant,
    line: `${redundant ? "Redundant override. " : ""}Let Cubby decide: ${valText}${suffix}`,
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
  const preview = resetPreviewSummary(
    envelope,
    field.resolution?.labels,
    names,
  );
  return [
    ...fieldAssignmentActions(envelope, field.resolution, field.key).map(
      (a) => ({
        kind: "stagePatch" as const,
        field: field.key,
        mode: DRAFT_ACTION_MODES[a.kind],
        label: a.label,
        ...(a.kind === "use-inherited" && preview
          ? { description: preview.line }
          : {}),
        ...(a.kind === "set-none" ? { destructive: true } : {}),
      }),
    ),
    {
      kind: "stagePatch",
      field: field.key,
      mode: "setValue",
      label: "Set value…",
      description: "Choose a value in the editor.",
    },
  ];
}

function checkStyle(check: QualityCheck) {
  if (check.state === "satisfied") return CHECK_STATE_STYLE.satisfied;
  if (check.state === "excepted") return CHECK_STATE_STYLE.excepted;
  return check.kind === "defect"
    ? CHECK_STATE_STYLE.defectGap
    : CHECK_STATE_STYLE.missingGap;
}

function checkContribution(check: QualityCheck, totalWeight: number): string {
  if (check.weight <= 0 || totalWeight <= 0) return "0 pts";
  if (check.state === "excepted") return "Exempt";
  const share = Math.round((check.weight / totalWeight) * 100);
  return check.state === "satisfied" ? `+${share} pts` : `0/${share} pts`;
}

function toChecklistItem(
  check: QualityCheck,
  totalWeight: number,
  values: FieldExplanationOutput["currentQualityValues"],
  names: ReadonlyMap<string, string>,
): ReportChecklistItem {
  const reading = values?.find((item) => item.check === check.check);
  const readingText = reading
    ? reading.references.length > 0
      ? reading.references
          .map(
            (r) =>
              r.name ?? names.get(r.entityId) ?? entityKindLabel(r.entityKind),
          )
          .join(", ")
      : formatPlainValue(reading.value, names)
    : null;
  const style = checkStyle(check);
  const exc = check.exception;
  const excLine = exc
    ? `${exc.state === "stale" ? "Exception needs review" : "Recorded exception"} (${check.exceptionReasons.find((r) => r.reason === exc.reason)?.label ?? exc.reason.replaceAll("_", " ")}): ${exc.note}`
    : null;
  const badge =
    exc?.state === "stale"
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
    state: style.state,
    stateLabel: check.stateLabel,
    tone: style.tone,
    detail: [
      readingText ? `Current: ${readingText}` : null,
      check.description,
      excLine,
    ]
      .filter(Boolean)
      .join(" · "),
    value: checkContribution(check, totalWeight),
    weight: check.weight,
    tier: check.tier ?? check.kind,
    ...(badge ? { badge } : {}),
  };
}

function qualityGateBanner(
  breakdown: QualityBreakdown,
  counted: readonly QualityCheck[],
  openDefects: readonly QualityCheck[],
  openEssential: readonly QualityCheck[],
  isHalved: boolean,
): ReportNote | null {
  if (openDefects.length > 0) {
    return noteBlock(
      `Problem: ${openDefects.map((c) => c.label).join(", ")} · Band → Problem`,
      { strong: true, tone: "destructive" },
    );
  }
  if (isHalved && counted.length > 0) {
    const totalWeight = breakdown.totalWeight ?? 0;
    const earnedWeight = breakdown.earnedWeight ?? 0;
    const rawPct =
      totalWeight > 0 ? Math.round((earnedWeight / totalWeight) * 100) : null;
    const eq =
      rawPct != null && breakdown.score != null
        ? `${rawPct} × ½ = ${breakdown.score}`
        : "×½";
    return noteBlock(
      `Essential check open: ${openEssential.map((c) => c.label).join(", ")} — score halved (${eq})`,
      { strong: true, tone: "warning" },
    );
  }
  if (isQualityScoreCapped(breakdown, isHalved, openDefects.length)) {
    const noun = breakdown.exempt === 1 ? "exception" : "exceptions";
    return noteBlock(
      `Capped at 99: ${formatCount(breakdown.exempt)} accepted ${noun} (Max 99)`,
      { tone: "muted" },
    );
  }
  return null;
}

function buildQualityExplanationBlocks(
  breakdown: QualityBreakdown,
  currentQualityControls: FieldExplanationOutput["currentQualityControls"],
  currentQualityValues: FieldExplanationOutput["currentQualityValues"],
  names: ReadonlyMap<string, string>,
): ReportBlock[] {
  const byRank = (a: QualityCheck, b: QualityCheck) =>
    checkStyle(a).rank - checkStyle(b).rank;
  const counted = breakdown.checks.filter((c) => c.weight > 0).toSorted(byRank);
  const defects = breakdown.checks
    .filter((c) => c.weight <= 0)
    .toSorted(byRank);
  const openDefects = defects.filter((c) => c.state === "gap");
  const openEssential = counted.filter(
    (c) => c.state === "gap" && qualityCheckTierOf(c) === "essential",
  );
  const isHalved = isQualityScoreHalved(breakdown, openEssential.length);
  const totalWeight = breakdown.totalWeight ?? 0;
  const earnedWeight = breakdown.earnedWeight ?? 0;
  const mapItems = (items: readonly QualityCheck[]) =>
    items.map((c) =>
      toChecklistItem(c, totalWeight, currentQualityValues, names),
    );
  const statusTone = (fallback?: ReportFigure["tone"]): ReportFigure["tone"] =>
    breakdown.status === "defect"
      ? "destructive"
      : isHalved ||
          (!fallback && breakdown.score != null && breakdown.score < 60)
        ? "warning"
        : breakdown.status === "complete"
          ? "positive"
          : fallback;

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

  const figures: ReportFigure[] = [
    textFigure("score", "Score", scoreText, {
      value: breakdown.score,
      tone: statusTone(),
    }),
    textFigure("status", "Status", dataQualityLabel(breakdown.status), {
      tone: statusTone("muted"),
    }),
    ...(checksParts.length > 0
      ? [
          textFigure("checks", "Checks passed", checksParts.join(" · "), {
            value: breakdown.passed,
          }),
        ]
      : []),
    ...(totalWeight > 0
      ? [
          textFigure(
            "weight",
            "Weight",
            `${formatCount(earnedWeight)}/${formatCount(totalWeight)}`,
            { value: earnedWeight },
          ),
        ]
      : []),
  ];

  const blocks: ReportBlock[] = [
    { kind: "stats", title: "Quality checks", figures },
  ];
  const banner = qualityGateBanner(
    breakdown,
    counted,
    openDefects,
    openEssential,
    isHalved,
  );
  if (banner) blocks.push(banner);
  if (breakdown.checks.length === 0) blocks.push(noteBlock(breakdown.summary));

  for (const group of QUALITY_TIER_GROUPS) {
    const items = counted.filter((c) => qualityCheckTierOf(c) === group.tier);
    if (items.length === 0) continue;
    const passed = items.filter((c) => c.state === "satisfied").length;
    blocks.push({
      kind: "checklist",
      title: group.title,
      summary: `${formatCount(passed)}/${formatCount(items.length)}`,
      items: mapItems(items),
    });
  }
  if (defects.length > 0) {
    blocks.push({
      kind: "checklist",
      title: "Problem checks · 0 pts",
      ...(openDefects.length === 0
        ? {
            disclosureLabel: `Problem checks · 0 pts · All clean (${formatCount(defects.length)})`,
          }
        : {}),
      items: mapItems(defects),
    });
  }
  const listed = new Set(breakdown.checks.map((c) => c.check));
  const unlisted = (currentQualityControls ?? []).filter(
    (c) =>
      !listed.has(c.check) &&
      (c.exception != null ||
        (c.state === "gap" && c.exceptionReasons.length > 0)),
  );
  if (unlisted.length > 0) {
    blocks.push({
      kind: "checklist",
      title: "Current exception controls",
      items: mapItems(unlisted),
    });
  }
  return blocks;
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
  if (origin.holder === "person") {
    if (origin.keptAt) {
      return `Set by Cubby · kept by you ${formatInstant(origin.keptAt, "monthDay")}`;
    }
    const kind = origin.writer?.kind;
    if (kind && kind in WRITER_ORIGIN_PREFIX)
      return `${WRITER_ORIGIN_PREFIX[kind]}${when}`;
    return kind === "member"
      ? `Set by ${origin.writer?.name ?? "you"}${when}`
      : "Set here";
  }
  if (origin.holder === "open") {
    if (fieldValueOf(envelope) !== null) return null;
    return origin.guess
      ? (OPEN_APPLY_COPY[origin.apply] ?? "Not set.")
      : "Not set.";
  }
  return null;
}

function buildReviewPredictionBlock(
  origin: FieldOrigin,
  names: ReadonlyMap<string, string>,
): ReportBlock | null {
  const guess = origin.guess;
  if (!guess || guess.value === null || guess.value === undefined) return null;
  const heading =
    origin.apply === "review" ? "Review prediction" : "Prediction";
  const metadata = [
    guess.predictedAt ? formatInstant(guess.predictedAt, "monthDay") : null,
    guess.model ?? null,
    guess.unscored !== true &&
    Number.isFinite(guess.confidence) &&
    guess.confidence >= 0 &&
    guess.confidence <= 1
      ? `${Math.round(guess.confidence * 100)}% sure`
      : null,
  ].filter((part): part is string => Boolean(part));
  const suffix = metadata.length > 0 ? ` (${metadata.join(" · ")})` : "";

  if (typeof guess.value === "string") {
    const trimmed = cleanText(guess.value);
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
      return noteBlock(
        `${heading}: ${names.get(trimmed) ?? "Suggested record"}${suffix}`,
        { tone: "muted" },
      );
    }
  }
  const displayVal = formatPlainValue(guess.value, names);
  return displayVal
    ? noteBlock(`${heading}: ${displayVal}${suffix}`, { tone: "muted" })
    : null;
}

function effectiveStateLabel(
  envelope: ReadableFieldEnvelope,
  labels: ResolutionLabels | undefined,
): string {
  if (envelope.result.kind === "missing") return FIELD_WAITING_LABEL;
  if (fieldMatchesReset(envelope, labels)) return "Redundant override";
  const kind = fieldDecisionOf(envelope)?.provenance?.kind;
  if (kind === "default") return fieldDefaultLabel(labels);
  if (kind && kind in PROVENANCE_STATE_LABELS)
    return PROVENANCE_STATE_LABELS[kind]!;
  return envelope.current.assignment?.kind === "none"
    ? fieldNoneLabel(labels)
    : "Unset";
}

function assignmentSummaryText(
  envelope: ReadableFieldEnvelope,
  labels: ResolutionLabels | undefined,
  names: ReadonlyMap<string, string>,
): string {
  const { assignment } = envelope.current;
  if (assignment === null) return "Nothing stored on this record";
  if (assignment.kind === "inherit") return "Follow the source";
  if (assignment.kind === "none") return fieldNoneLabel(labels);
  return formatPlainValue(assignment.value, names) ?? "Set here";
}

function parseAllocationShareRows(sources: readonly Source[]): ReportRow[] {
  const rows: ReportRow[] = [];
  for (const source of sources) {
    if (
      source.label !== "Category share" &&
      source.label !== "Unclassified share"
    )
      continue;
    const obj = asRecord(source.value);
    if (!obj) continue;
    const flag =
      obj.suggested === true
        ? "Suggested"
        : obj.incomplete === true
          ? "Partly unclassified"
          : null;
    rows.push({
      entity: source.entity?.entityKind ?? null,
      id: source.entity?.entityId ?? null,
      title:
        cleanText(obj.name) ?? (source.entity ? source.label : "Unclassified"),
      trailing:
        typeof obj.amount === "number" ? formatCurrency(obj.amount) : null,
      badges: flag ? [{ label: flag, tone: "muted" }] : [],
      lines:
        typeof obj.basis === "string"
          ? [{ text: obj.basis, tone: "muted" }]
          : [],
    });
  }
  return rows;
}

function resolveEffectiveText(
  envelope: ReadableFieldEnvelope,
  labels: ResolutionLabels | undefined,
  interpretation: FieldExplanationOutput["interpretation"],
  names: ReadonlyMap<string, string>,
): string {
  const rawResult = cleanText(interpretation?.result);
  if (rawResult) {
    const named = names.get(rawResult);
    if (named) return named;
    if (!isRawEntityIdentifier(rawResult)) return rawResult;
  }
  const empty = fieldEmptyLabel(envelope, labels);
  if (empty) return empty;
  const rawValue = fieldValueOf(envelope);
  const formatted = formatPlainValue(rawValue, names);
  if (formatted) return formatted;
  const rawText = cleanText(rawValue);
  if (rawText) {
    const parsedCode = parseShortcode(rawText);
    if (parsedCode) return entityKindLabel(parsedCode.type);
    if (UUID_RE.test(rawText)) return "Linked record";
  }
  return rawValue !== null && rawValue !== undefined
    ? "Recorded value"
    : "No value determined";
}

function buildValueNotes(
  params: ExplanationBlockInput & { names: ReadonlyMap<string, string> },
  labels: ResolutionLabels | undefined,
): ReportBlock[] {
  const {
    envelope,
    interpretation,
    ruleDescription,
    resolutionEvidence,
    names,
  } = params;
  const blocks: ReportBlock[] = [];
  const preview = resetPreviewSummary(envelope, labels, names);
  if (preview) {
    blocks.push(
      noteBlock(preview.line, {
        tone: preview.redundant ? "warning" : "muted",
        strong: preview.redundant,
      }),
    );
  } else if (envelope.current.controls.kind === "readonly") {
    const copy = READONLY_REASON_COPY[envelope.current.controls.reason];
    if (copy) blocks.push(noteBlock(copy, { tone: "muted" }));
  }
  if (envelope.result.kind === "cached") {
    blocks.push(
      noteBlock(
        "Sources below describe current inputs. The cached result keeps its recorded provenance until it is recalculated.",
        { tone: "muted" },
      ),
    );
  }
  if (interpretation) {
    if (
      interpretation.summary &&
      (!resolutionEvidence || interpretation.summary !== ruleDescription)
    ) {
      blocks.push(noteBlock(interpretation.summary));
    }
    for (const caveat of interpretation.caveats)
      blocks.push(noteBlock(caveat, { tone: "muted" }));
    for (const step of interpretation.nextSteps) blocks.push(noteBlock(step));
  }
  return blocks;
}

function buildValueExplanationBlocks(
  params: ExplanationBlockInput & { names: ReadonlyMap<string, string> },
): ReportBlock[] {
  const {
    field,
    envelope,
    interpretation,
    origin,
    sources,
    resolutionEvidence,
    names,
  } = params;
  const labels = field.resolution?.labels;
  const freshness =
    envelope.result.kind === "cached" && envelope.result.freshness === "stale"
      ? ` · ${FIELD_STALE_LABEL}`
      : "";
  const blocks: ReportBlock[] = [
    {
      kind: "stats",
      title: "Effective result",
      figures: [
        textFigure(
          "effectiveValue",
          field.label,
          resolveEffectiveText(envelope, labels, interpretation, names),
        ),
        textFigure(
          "state",
          "State",
          `${effectiveStateLabel(envelope, labels)}${freshness}`,
          {
            tone: fieldMatchesReset(envelope, labels) ? "warning" : "muted",
          },
        ),
        textFigure(
          "assignment",
          "Your choice",
          assignmentSummaryText(envelope, labels, names),
        ),
      ],
    },
  ];
  if (origin) {
    const originLine = buildOriginSummaryLine(origin, envelope);
    if (originLine) blocks.push(noteBlock(originLine, { tone: "muted" }));
    const prediction = buildReviewPredictionBlock(origin, names);
    if (prediction) blocks.push(prediction);
  }
  blocks.push(...buildValueNotes(params, labels));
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
  const names = collectEntityNameLookup(output);
  return {
    ...output,
    blocks: buildFieldExplanationBlocks({
      ...output,
      field,
      ruleDescription: output.rule.description,
      names,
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
export function buildFieldExplanationBlocks(
  params: ExplanationBlockInput,
): ReportBlock[] {
  const names = params.names ?? collectEntityNameLookup(params);
  const blocks: ReportBlock[] = [];
  if (params.publication?.kind === "superseded") {
    blocks.push(
      noteBlock(params.publication.reason, { strong: true, tone: "warning" }),
    );
  } else if (params.publication?.kind === "unavailable") {
    blocks.push(noteBlock(params.publication.reason, { tone: "muted" }));
  }
  blocks.push(
    ...(params.qualityBreakdown
      ? buildQualityExplanationBlocks(
          params.qualityBreakdown,
          params.currentQualityControls,
          params.currentQualityValues,
          names,
        )
      : buildValueExplanationBlocks({ ...params, names })),
  );
  if (params.truncated) {
    blocks.push(
      noteBlock(
        "Evidence is bounded; the displayed sources are not an exhaustive list.",
        { tone: "muted" },
      ),
    );
  }
  return blocks;
}
