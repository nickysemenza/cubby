import type { DataCheckOf, ScoredEntity } from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import type { ProblemKey } from "@cubby/schemas/problems";

type RowQualityCheck = {
  [E in ScoredEntity]: { entity: E; check: DataCheckOf<E> };
}[ScoredEntity];

/** Diagnostic presentation is unscored; hard defects cannot accept exemptions. */
type ProblemQualityPolicy = {
  scoring: "unscored";
  exceptions: "forbidden" | "inherit";
  /** Row predicates reused by richer group/edge presenters. */
  rowChecks: readonly RowQualityCheck[];
};

/**
 * A dependency-light description of how a Problem gets its population.
 *
 * This is deliberately data, not a query builder.  Entity sources reuse the
 * list module's filter vocabulary; derived sources name an adapter which owns
 * its SQL/graph/enrichment implementation.  That keeps the Problems surface
 * honest about a result's grain without turning this registry into a second
 * database DSL.
 */
export type FilterAssembly = readonly {
  id: string;
  value: string | string[];
}[];

type ProblemOperation = {
  label: string;
  detail?: string;
};

type ProblemGrain =
  | "row"
  | "group"
  | "pair"
  | "edge"
  | "polymorphic"
  | "aggregate"
  | "proposal";

export type DiagnosticKey =
  | "duplicate-product-identities"
  | "orphaned-products"
  | "unconnected-entities"
  | "partially-imported-cookbooks"
  | "tools-used-outside-ownership"
  | "image-metadata-outcomes"
  | "weight-sold-products"
  | "duplicate-vendors"
  | "referential-liveness-violations"
  | "dependency-cycles"
  | "products-with-better-upc-data"
  | "product-identifiers-outside-issuer"
  | "invalid-financial-json"
  | "incomplete-transaction-imports"
  | "duplicate-settled-money"
  | "record-key-liveness-violations"
  | "duplicate-issuer-order-ids"
  | "shipment-fulfillment-anomalies"
  | "cancellation-conservation-violations"
  | "expense-label-and-category-anomalies"
  | "cookbook-source-coverage-gaps"
  | "title-derivable-unit-size"
  | "project-date-window-drift";

export type EntityProblemSource = {
  kind: "entity";
  entity: Entity;
  filters: FilterAssembly;
  sort?: readonly { id: string; desc: boolean }[];
  columnVisibility?: Readonly<Record<string, boolean>>;
};

type DerivedProblemSource = {
  kind: "derived";
  diagnostic: DiagnosticKey;
  grain: ProblemGrain;
  inputs?: readonly {
    entity: Entity;
    filters: FilterAssembly;
  }[];
  operations: readonly ProblemOperation[];
};

export type ProblemSource = EntityProblemSource | DerivedProblemSource;

type ProblemExecutionLane = "fast" | "coverage" | "upc" | "tracker";

type ProblemContinuation =
  | { kind: "entity-list" }
  | { kind: "none"; reason: string };

export type ProblemFreshness =
  | { kind: "live" }
  | { kind: "projection"; label: string }
  | { kind: "external"; provider: string };

/**
 * A remediation the Problems UI actually exposes. These describe capability,
 * not membership: changing a button must never change the canonical query.
 * Item actions act on one row or open its guided flow; group actions either
 * re-run this Problem's registered entity query, or are deliberately global
 * maintenance/backfill jobs that must never be labelled as acting on the
 * group's count.
 */
export type ProblemAction = {
  id: string;
  label: string;
  destructive?: boolean;
} & (
  | { scope: "item"; target: "item" | "guided-flow" }
  | { scope: "group"; target: "canonical-query" | "global-backfill" }
);

type ProblemPresenter = {
  /** Registered presenter adapter; defaults to the Problem key. */
  key: ProblemKey;
  detailRouting: "entity" | "diagnostic";
};

export interface ProblemQuery {
  key: ProblemKey;
  problemClass: "defect" | "coverage";
  executionLane: ProblemExecutionLane;
  continuation: ProblemContinuation;
  title: string;
  description: string;
  emptyMessage: string;
  source: ProblemSource;
  freshness: ProblemFreshness;
  presenter: ProblemPresenter;
  quality: ProblemQualityPolicy;
}

type ProblemDefinitionInput = Omit<ProblemQuery, "presenter" | "quality"> & {
  presenter?: ProblemPresenter;
  quality?: Pick<ProblemQualityPolicy, "rowChecks">;
};

/**
 * The seam for Problem declarations.  It intentionally does validation that
 * is possible without importing React, a router, or a database.  Adapter and
 * filter-schema validation live beside their respective implementations.
 */
export const defineProblem = <T extends ProblemDefinitionInput>(
  definition: T,
): T & Pick<ProblemQuery, "presenter" | "quality"> => {
  if (
    definition.source.kind === "entity" &&
    definition.source.filters == null
  ) {
    throw new Error(`Entity problem "${definition.key}" must declare filters`);
  }
  if (
    definition.source.kind === "derived" &&
    definition.source.operations.length === 0
  ) {
    throw new Error(
      `Derived problem "${definition.key}" must describe its operation`,
    );
  }
  return {
    ...definition,
    quality: {
      scoring: "unscored",
      exceptions:
        definition.source.kind === "derived" ||
        definition.problemClass === "defect"
          ? "forbidden"
          : "inherit",
      rowChecks: definition.quality?.rowChecks ?? [],
    },
    presenter: definition.presenter ?? {
      key: definition.key,
      detailRouting:
        definition.source.kind === "entity" ? "entity" : "diagnostic",
    },
  };
};

/** Fail early when a registry accidentally declares a Problem twice. */
export const validateProblemQueries = (
  definitions: readonly ProblemQuery[],
  expectedKeys?: readonly ProblemKey[],
): void => {
  const seen = new Set<ProblemKey>();
  for (const definition of definitions) {
    if (seen.has(definition.key)) {
      throw new Error(`Duplicate Problem declaration "${definition.key}"`);
    }
    seen.add(definition.key);
  }
  if (expectedKeys) {
    const missing = expectedKeys.filter((key) => !seen.has(key));
    const unexpected = [...seen].filter((key) => !expectedKeys.includes(key));
    if (missing.length || unexpected.length) {
      throw new Error(
        `Problem registry mismatch: missing [${missing.join(", ")}], unexpected [${unexpected.join(", ")}]`,
      );
    }
  }
};
