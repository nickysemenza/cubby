import { dataCheck, dataCheckPresentation } from "@cubby/schemas/data-quality";
import type { EntityRef } from "@cubby/schemas/entity";
import type {
  EntityProvenanceGraphOutput,
  ProvenanceFactCandidate,
  ProvenanceFactRow,
} from "@cubby/schemas/field-explanation";
import type { RecordTrace } from "@cubby/schemas/observability";

import {
  contributionOf,
  type ExplainedCheck,
} from "~/entity/display/quality-segments";
import {
  PRECEDENCE_LAYERS,
  type PrecedenceLayer,
} from "~/ui/machinery/precedence-layers";
import type { ContributionState } from "~/ui/machinery/score-contribution";

export type ProvenanceSupportedEntity =
  | "product"
  | "purchase"
  | "expense"
  | "inventory";

export function isProvenanceSupportedEntity(
  entity: string,
): entity is ProvenanceSupportedEntity {
  return (
    entity === "product" ||
    entity === "purchase" ||
    entity === "expense" ||
    entity === "inventory"
  );
}

/**
 * The shared five-layer rank of one candidate. A policy candidate that names
 * another record (a Category, a Vendor default) is inherited from that
 * parent; a policy with no record behind it is derived.
 */
export function precedenceLayerOf(
  candidate: Pick<ProvenanceFactCandidate, "layerKey" | "entityRef">,
): PrecedenceLayer {
  switch (candidate.layerKey) {
    case "manual":
      return "member";
    case "photo":
    case "order":
      return "evidence";
    case "bank":
      return "bank";
    case "policy":
      return candidate.entityRef ? "inherited" : "derived";
  }
}

const usable = (candidate: ProvenanceFactCandidate) =>
  candidate.status !== "unset" && candidate.status !== "blocked";

/**
 * The candidate that decides a fact once the peeled layers are removed: the
 * recorded winner while its layer stands, else the highest-ranked usable
 * candidate below it.
 */
export function resolvePeeledFact(
  fact: ProvenanceFactRow,
  peeled: ReadonlySet<PrecedenceLayer>,
): {
  effectiveCandidate: ProvenanceFactCandidate | null;
  effectiveValue: string | null;
  changedByPeel: boolean;
} {
  const winner =
    fact.candidates.find((candidate) => candidate.status === "won") ?? null;
  if (peeled.size === 0 || (winner && !peeled.has(precedenceLayerOf(winner))))
    return {
      effectiveCandidate: winner,
      effectiveValue: winner?.value ?? fact.effectiveValue,
      changedByPeel: false,
    };
  const next =
    fact.candidates
      .filter(
        (candidate) =>
          usable(candidate) && !peeled.has(precedenceLayerOf(candidate)),
      )
      .toSorted(
        (a, b) =>
          PRECEDENCE_LAYERS[precedenceLayerOf(a)].rank -
          PRECEDENCE_LAYERS[precedenceLayerOf(b)].rank,
      )[0] ?? null;
  return {
    effectiveCandidate: next,
    effectiveValue: next?.value ?? null,
    changedByPeel: winner?.id !== next?.id,
  };
}

/** The checks a fact's field carries, by the check's declared placement. */
export function checksForFact(
  fact: Pick<ProvenanceFactRow, "whyField">,
  checks: readonly ExplainedCheck[],
): ExplainedCheck[] {
  if (!fact.whyField) return [];
  return checks.filter((check) => {
    const parsed = dataCheck.safeParse(check.check);
    if (!parsed.success) return false;
    const placement = dataCheckPresentation[parsed.data].placement;
    return Boolean(
      placement && "field" in placement && placement.field === fact.whyField,
    );
  });
}

/** A fact's combined contribution: what its checks earn or hold back. */
export function factContribution(
  checks: readonly ExplainedCheck[],
  counts: { passed: number; missing: number; expectedWeight?: number },
): { state: ContributionState; points: number } | null {
  const parts = checks.map((check) => contributionOf(check, counts));
  const counted = parts.filter((part) => part.state !== "diagnostic");
  if (counted.length === 0) return null;
  const points = counted.reduce((sum, part) => sum + part.points, 0);
  const state: ContributionState = counted.some(
    (part) => part.state === "defect",
  )
    ? "defect"
    : counted.some((part) => part.state === "essential_gap")
      ? "essential_gap"
      : counted.some((part) => part.state === "gap")
        ? "gap"
        : counted.every((part) => part.state === "exempt")
          ? "exempt"
          : "pass";
  return { state, points };
}

export type ProvenanceSource = {
  id: string;
  label: string;
  layer: PrecedenceLayer;
  entityRef: EntityRef | null;
  detail: string | null;
  /** Facts this source decides. */
  supplies: Set<string>;
  /** Facts where it stands but a higher layer wins. */
  shadows: Set<string>;
};

/**
 * One source's identity: its layer, the record or label behind it, and the
 * evidence it cites. The same record under two layers, or one record's two
 * pieces of evidence, stay two sources.
 */
const sourceKey = (
  candidate: Pick<
    ProvenanceFactCandidate,
    "entityRef" | "sourceLabel" | "evidenceRef"
  >,
  layer: PrecedenceLayer,
) =>
  [
    layer,
    candidate.entityRef
      ? `${candidate.entityRef.entityKind}:${candidate.entityRef.entityId}`
      : candidate.sourceLabel,
    candidate.evidenceRef,
  ]
    .filter(Boolean)
    .join(":");

/**
 * Every source behind the loaded facts, top layer first: the graph's own
 * source nodes, plus any candidate source they do not name. What a source
 * supplies or shadows follows the peeled resolution, so it matches the fact
 * rows; a source on a peeled layer neither supplies nor shadows.
 */
export function sourcesOf(
  graph: Pick<EntityProvenanceGraphOutput, "facts" | "sources">,
  peeled: ReadonlySet<PrecedenceLayer> = new Set(),
): ProvenanceSource[] {
  const byKey = new Map<string, ProvenanceSource>();
  const present = new Set<string>();
  for (const node of graph.sources) {
    const layer = precedenceLayerOf(node);
    const key = sourceKey(
      {
        entityRef: node.entityRef,
        sourceLabel: node.label,
        evidenceRef: node.evidenceRef,
      },
      layer,
    );
    byKey.set(key, {
      id: key,
      label: node.label,
      layer,
      entityRef: node.entityRef,
      detail: node.detail,
      supplies: new Set(),
      shadows: new Set(),
    });
  }
  for (const fact of graph.facts) {
    const winner = resolvePeeledFact(fact, peeled).effectiveCandidate;
    for (const candidate of fact.candidates) {
      if (candidate.status === "unset") continue;
      const layer = precedenceLayerOf(candidate);
      const key = sourceKey(candidate, layer);
      const source = byKey.get(key) ?? {
        id: key,
        label: candidate.sourceLabel,
        layer,
        entityRef: candidate.entityRef,
        detail: null,
        supplies: new Set<string>(),
        shadows: new Set<string>(),
      };
      byKey.set(key, source);
      present.add(key);
      if (peeled.has(layer)) continue;
      if (winner?.id === candidate.id) source.supplies.add(fact.id);
      else source.shadows.add(fact.id);
    }
  }
  return [...byKey.values()]
    .filter((source) => present.has(source.id))
    .toSorted(
      (a, b) =>
        PRECEDENCE_LAYERS[a.layer].rank - PRECEDENCE_LAYERS[b.layer].rank ||
        b.supplies.size - a.supplies.size,
    );
}

export type ReplacedTraceValue = {
  hopKey: string | null;
  stepNumber: number | null;
  text: string | null;
};

type TraceValueOrigin =
  | {
      kind: "step";
      hopKey: string;
      stepNumber: number;
      link: "recorded" | "inferred";
      replaced: readonly ReplacedTraceValue[];
    }
  | { kind: "rule" | "linked" | "unrecorded" };

export type TraceValueRow = {
  fact: ProvenanceFactRow;
  origin: TraceValueOrigin;
  /** Hop keys tied to this value: its supplying step plus any replaced steps present in `hops`. */
  relatedHopKeys: readonly string[];
};

/**
 * Join loaded provenance graph facts to `recordTrace.fieldHops` by field key.
 * A matching fieldHop wins, since the graph's `policy` layer also covers plain
 * stored values. Without one, a value no field of this record stores is
 * `"linked"`, a default, inherited or computed value is `"rule"`, and the rest
 * stay `"unrecorded"`. Never guesses a step.
 */
export function mapFactsToTraceValues(
  facts: readonly ProvenanceFactRow[],
  hops: readonly RecordTrace["hops"][number][],
  fieldHops: readonly RecordTrace["fieldHops"][number][],
): TraceValueRow[] {
  const stepNumberByHop = new Map<string, number>();
  for (let index = 0; index < hops.length; index += 1) {
    stepNumberByHop.set(hops[index]!.key, index + 1);
  }
  const fieldHopByField = new Map<string, RecordTrace["fieldHops"][number]>();
  for (const entry of fieldHops) {
    fieldHopByField.set(entry.field, entry);
  }

  return facts.map((fact) => {
    const matched = fact.whyField
      ? fieldHopByField.get(fact.whyField)
      : undefined;
    const stepNumber = matched ? stepNumberByHop.get(matched.hop) : undefined;
    if (matched && stepNumber !== undefined) {
      const replaced: ReplacedTraceValue[] = matched.replaced.map((item) => ({
        hopKey: item.hop,
        stepNumber: item.hop ? (stepNumberByHop.get(item.hop) ?? null) : null,
        text: item.text,
      }));
      const relatedSet = new Set<string>([matched.hop]);
      for (const item of replaced) {
        if (item.hopKey && item.stepNumber !== null)
          relatedSet.add(item.hopKey);
      }
      return {
        fact,
        origin: {
          kind: "step",
          hopKey: matched.hop,
          stepNumber,
          link: matched.link,
          replaced,
        },
        relatedHopKeys: [...relatedSet],
      };
    }

    const hasValue = fact.state !== "unset" && fact.effectiveValue !== null;
    // `winningLayer` is the winning candidate's own layer.
    const kind = !hasValue
      ? "unrecorded"
      : fact.whyField === null
        ? "linked"
        : fact.winningLayer === "policy"
          ? "rule"
          : "unrecorded";
    return { fact, origin: { kind }, relatedHopKeys: [] };
  });
}
