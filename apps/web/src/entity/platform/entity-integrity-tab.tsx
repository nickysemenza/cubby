import type { Entity } from "@cubby/schemas/entity";
import type {
  IntegrityCatalog,
  LifecycleOperation,
  OperationEffect,
  PhysicalEdge,
  ReferentialLivenessViolation,
  RelationshipProvenance,
} from "@cubby/schemas/entity-integrity";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useCallback, useMemo, useRef, useState } from "react";

import {
  entities,
  entityLabel,
  isBrowserRoutedEntity,
} from "~/entity/entities";
import { entityIntegrity } from "~/integrations/tanstack-query/generated/domains/entityIntegrity.gen";
import { integrityProblems } from "~/integrations/tanstack-query/generated/domains/integrityProblems.gen";
import { formatCount } from "~/lib/number-format";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { HealthIcon } from "~/ui/icons/health.gen";
import { PathIcon } from "~/ui/icons/path.gen";
import { RecordsIcon } from "~/ui/icons/records.gen";
import { Badge, type BadgeVariant } from "~/ui/primitives/badge";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QueryError } from "~/ui/primitives/error-display";
import { Eyebrow } from "~/ui/primitives/eyebrow";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Grid } from "~/ui/surfaces/grid";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import {
  type EntityGraphLens,
  EntityReferenceGraph,
} from "./entity-reference-graph";
import { IntegrityScorecard } from "./integrity-scorecard";

type EntityRow = IntegrityCatalog["entities"][number];
type EntityRelationship = EntityRow["relationships"][number];
type IntegrityLens = EntityGraphLens | "physical";

const LENS_OPTIONS: readonly (PickerOption & { value: IntegrityLens })[] = [
  { value: "logical", label: "Logical", icon: <PathIcon className="size-4" /> },
  {
    value: "physical",
    label: "Physical",
    icon: <RecordsIcon className="size-4" />,
  },
  {
    value: "health",
    label: "Health",
    icon: <HealthIcon className="size-4" />,
  },
];

const EMPTY_REFERENTIAL_LIVENESS_VIOLATIONS: ReferentialLivenessViolation[] =
  [];

/** Raw `effect` slug → the badge tone that reads correctly for it. */
const EFFECT_VARIANT = {
  block: "destructive",
  "soft-delete": "warning",
  "hard-delete": "destructive",
  detach: "outline",
  repoint: "default",
  "move-dedupe": "plum",
  preserve: "positive",
} satisfies Record<OperationEffect, BadgeVariant>;

/**
 * `/system/quality?view=integrity` — the unified integrity scorecard backed by
 * `problems.report({ countsOnly: true })` alongside the static entity-integrity
 * graph (`entityIntegrity.catalog`) cross-referenced with live referential
 * liveness findings.
 */
function scrollElementIntoView(element: HTMLElement | null) {
  if (!element) return;
  const reduced =
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  element.scrollIntoView({ behavior: reduced ? "auto" : "smooth" });
}

export function EntityIntegrityTab() {
  const catalogQuery = useQuery(entityIntegrity.catalog.queryOptions(null));
  const catalog = catalogQuery.data;
  const referentialLivenessQuery = useQuery({
    ...integrityProblems.getByType.queryOptions({
      key: "referentialLivenessViolations",
    }),
    select: (result) => result.items,
  });
  const violations =
    referentialLivenessQuery.data ?? EMPTY_REFERENTIAL_LIVENESS_VIOLATIONS;

  const [selected, setSelected] = useState<Entity | null>(null);
  const [lens, setLens] = useState<IntegrityLens>("logical");
  const graphSectionRef = useRef<HTMLElement>(null);

  const unhealthyEntities = useMemo(
    () => new Set(violations.map((v) => v.targetEntity)),
    [violations],
  );

  const handleInspectReferentialLiveness = useCallback(() => {
    setLens("health");
    const firstViolation = violations[0];
    if (firstViolation) setSelected(firstViolation.targetEntity);
    scrollElementIntoView(graphSectionRef.current);
  }, [violations]);

  const { refetch: refetchLiveness } = referentialLivenessQuery;
  const handleRepaired = useCallback(() => {
    void refetchLiveness();
  }, [refetchLiveness]);

  const selectedRow =
    selected && catalog
      ? catalog.entities.find((e) => e.entity === selected)
      : undefined;
  const selectedOps =
    selected && catalog
      ? catalog.operations.filter((o) => o.entity === selected)
      : [];
  const selectedViolations = selected
    ? violations.filter((v) => v.targetEntity === selected)
    : [];

  return (
    <Stack gap="lg">
      <IntegrityScorecard
        onInspectReferentialLiveness={handleInspectReferentialLiveness}
        onRepaired={handleRepaired}
      />

      <Section
        ref={graphSectionRef}
        headingAs="h2"
        title="Entity integrity graph"
        caption="Declared relationships, physical FK edges, and delete/merge dispositions."
      >
        {catalogQuery.isError && !catalog ? (
          <QueryError query={catalogQuery} title="integrity catalog" />
        ) : !catalog ? (
          <LoadingLine align="center" label="Loading the integrity catalog…" />
        ) : (
          <Stack gap="lg">
            <KeyNumbers
              layout="strip"
              label="Integrity coverage"
              items={[
                {
                  label: "Relationships",
                  value: catalog.coverage.relationships,
                },
                {
                  label: "Physical edges",
                  value: catalog.coverage.incomingEdges,
                },
                {
                  label: "Audited edges",
                  value: catalog.coverage.auditedEdges,
                },
                { label: "Exempt edges", value: catalog.coverage.exemptEdges },
                { label: "Operations", value: catalog.coverage.operations },
                {
                  label: "Live violations",
                  value: referentialLivenessQuery.isSuccess
                    ? violations.length
                    : "—",
                  tone: referentialLivenessQuery.isSuccess
                    ? violations.length > 0
                      ? "destructive"
                      : "positive"
                    : undefined,
                },
              ]}
            />

            {referentialLivenessQuery.isError ? (
              <QueryError
                query={referentialLivenessQuery}
                title="live violations"
              />
            ) : referentialLivenessQuery.isPending ? (
              <LoadingLine label="Loading live violations…" />
            ) : null}
            <Row justify="between" align="center" wrap gap="md">
              <Description>
                One node per entity — click a node (or a chip below) to inspect
                its relationships, incoming edges, and lifecycle dispositions.
              </Description>
              <Picker
                mode="segmented"
                label="Graph lens"
                value={lens}
                onValueChange={(value) => {
                  const choice = LENS_OPTIONS.find(
                    (option) => option.value === value,
                  );
                  if (choice) setLens(choice.value);
                }}
                options={LENS_OPTIONS}
              />
            </Row>

            <Grid cols="pair">
              {lens === "physical" ? (
                <PhysicalRelationshipGraph catalog={catalog} />
              ) : lens === "health" && !referentialLivenessQuery.isSuccess ? (
                <Description>
                  Health requires a successful live-violation read.
                </Description>
              ) : (
                <EntityReferenceGraph
                  selected={selected}
                  onSelect={setSelected}
                  lens={lens}
                  unhealthyEntities={unhealthyEntities}
                />
              )}
              <EntityDetailPanel
                row={selectedRow}
                operations={selectedOps}
                violations={
                  referentialLivenessQuery.isSuccess ? selectedViolations : []
                }
                onSelect={setSelected}
              />
            </Grid>
          </Stack>
        )}
      </Section>
    </Stack>
  );
}

/**
 * A dense hairline row — the repeated unit of the detail panel's lists.
 *
 * The sub-scale vertical padding lives here, once, instead of a density-escape
 * comment repeated on every list that needs it. See the Spacing note in
 * apps/web/AGENTS.md: encapsulate density in a component rather than scattering
 * the escape hatch.
 */
function HairlineRow({ children }: { children: ReactNode }) {
  return (
    <div className="border-b border-border py-1 last:border-b-0">
      {children}
    </div>
  );
}

function PhysicalRelationshipGraph({ catalog }: { catalog: IntegrityCatalog }) {
  const rows = catalog.entities.flatMap((entity) =>
    entity.incomingEdges.map((edge) => ({ entity: entity.entity, edge })),
  );
  return (
    <div className="h-104 overflow-y-auto overscroll-contain rounded-sheet border border-border p-3">
      <Stack gap="tight">
        <Description size="xs">
          Physical FK/join edges <span aria-hidden="true">→</span> target entity
          · operation-specific lifecycle effects
        </Description>
        {rows.map(({ entity, edge }) => {
          const dispositions = catalog.operations.flatMap((operation) =>
            operation.entity === entity
              ? operation.dispositions
                  .filter((item) => item.edgeKey === edge.edgeKey)
                  .map((item) => ({
                    operation: operation.operation,
                    owner: operation.owner,
                    effect: item.disposition.effect,
                  }))
              : [],
          );
          return (
            <HairlineRow key={edge.edgeKey}>
              <Row justify="between" align="center" gap="sm" wrap>
                <span className="font-mono text-2xs">
                  {edge.sourceTable}.{edge.sourceColumn}{" "}
                  <span aria-hidden="true">→</span> {entity}
                </span>
                <Row gap="xs" align="center" wrap>
                  <Badge variant="secondary">{edge.semantics.role}</Badge>
                  {dispositions.map((item) => (
                    <Badge
                      key={`${item.operation}-${item.owner}`}
                      variant={EFFECT_VARIANT[item.effect]}
                    >
                      {item.operation}:{item.effect} · {item.owner}
                    </Badge>
                  ))}
                </Row>
              </Row>
            </HairlineRow>
          );
        })}
      </Stack>
    </div>
  );
}

/** One step of an FK path (column plus direction) — a dense inline token. */
function PathStepChip({ children }: { children: ReactNode }) {
  return (
    <span className="rounded-chip border border-border px-1 py-0.5 font-mono text-2xs">
      {children}
    </span>
  );
}

function EntityChip({
  entity,
  onClick,
}: {
  entity: Entity;
  onClick: () => void;
}) {
  const def = isBrowserRoutedEntity(entity) ? entities[entity] : null;
  const Icon = def?.icon ?? PathIcon;
  const label = entityLabel(entity);
  return (
    <Badge
      variant="outline"
      className="font-sans tracking-normal normal-case"
      render={
        <button
          type="button"
          aria-label={`${label}, filter graph`}
          onClick={onClick}
        />
      }
    >
      <Icon aria-hidden="true" className="size-3" />
      {label}
    </Badge>
  );
}

function RelationshipProvenanceView({
  provenance,
}: {
  provenance: RelationshipProvenance;
}) {
  if (provenance.kind === "local-path") {
    return (
      <Row gap="xs" wrap align="center">
        {provenance.steps.map((step, i) => (
          <Row key={step.edge} gap="xs" align="center">
            {i > 0 && (
              <span aria-hidden="true" className="text-muted-foreground">
                →
              </span>
            )}
            <PathStepChip>
              {step.edge}
              <span className="text-muted-foreground"> ({step.direction})</span>
            </PathStepChip>
          </Row>
        ))}
      </Row>
    );
  }
  if (provenance.kind === "unconstrained") {
    return (
      <Row gap="xs" align="center" wrap>
        <Badge variant="outline">no FK</Badge>
        <span className="font-mono text-2xs text-muted-foreground">
          {provenance.edge}
        </span>
      </Row>
    );
  }
  if (provenance.kind === "derived") {
    return (
      <Row gap="xs" align="center" wrap>
        <Badge variant="outline">derived · {provenance.filter}</Badge>
        {provenance.evidence.map((source) => (
          <span
            key={source}
            className="font-mono text-2xs text-muted-foreground"
          >
            {source}
          </span>
        ))}
      </Row>
    );
  }
  if (provenance.kind === "query") {
    return (
      <Badge variant="outline">
        evidence · {provenance.query}
        {provenance.reverse ? " (inverse)" : ""}
      </Badge>
    );
  }
  return (
    <Row gap="xs" align="center" wrap>
      <Badge variant="outline">external · {provenance.system}</Badge>
      {provenance.sourceColumns.map((col) => (
        <span key={col} className="font-mono text-2xs text-muted-foreground">
          {col}
        </span>
      ))}
    </Row>
  );
}

function RelationshipRow({
  relationship,
  onSelect,
}: {
  relationship: EntityRelationship;
  onSelect: (entity: Entity) => void;
}) {
  return (
    <div className="border-b border-border py-2 last:border-b-0">
      <Row justify="between" align="center" gap="sm" wrap>
        <span className="text-xs font-medium">{relationship.label}</span>
        <Row gap="xs" align="center">
          <Badge variant="secondary">{relationship.cardinality}</Badge>
          <EntityChip
            entity={relationship.target}
            onClick={() => onSelect(relationship.target)}
          />
        </Row>
      </Row>
      <Stack gap="tight" className="mt-1">
        <Row gap="xs" align="center" wrap>
          <Badge variant="outline">
            {relationship.sourceKey ?? relationship.key}
          </Badge>
          <RelationshipProvenanceView provenance={relationship.provenance} />
        </Row>
        {relationship.sources.map((source) => (
          <Row key={source.key} gap="xs" align="center" wrap>
            <Badge variant="outline">{source.key}</Badge>
            <RelationshipProvenanceView provenance={source.provenance} />
          </Row>
        ))}
        {relationship.mutation && (
          <Row gap="xs" align="center" wrap>
            <Badge variant="plum">mutable</Badge>
            <span className="text-2xs text-muted-foreground">
              {relationship.mutation.audiences.join(" + ")} · source{" "}
              {relationship.mutation.source}
            </span>
          </Row>
        )}
      </Stack>
    </div>
  );
}

function IncomingEdgeRow({ edge }: { edge: PhysicalEdge }) {
  const liveness = edge.semantics.liveness;
  const exempt = liveness.kind === "allow-target-deleted";
  return (
    <HairlineRow>
      <Row gap="xs" align="center" wrap>
        <span className="font-mono text-2xs">
          {edge.sourceTable}.{edge.sourceColumn}
        </span>
        <Badge variant="secondary">{edge.semantics.role}</Badge>
        {!edge.constrained && <Badge variant="outline">unconstrained</Badge>}
        {exempt && <Badge variant="warning">exempt</Badge>}
      </Row>
      <p className="text-xs text-muted-foreground">
        {edge.semantics.description}
      </p>
      {exempt && (
        <p className="text-2xs text-muted-foreground">{liveness.reason}</p>
      )}
    </HairlineRow>
  );
}

function OperationBlock({ operation }: { operation: LifecycleOperation }) {
  return (
    <Stack gap="sm">
      <Row gap="xs" align="center">
        <Eyebrow>{operation.operation}</Eyebrow>
        <Badge variant="outline">{operation.owner}</Badge>
      </Row>
      <Stack gap="tight">
        {operation.dispositions.map((d) => (
          <HairlineRow key={d.edgeKey}>
            <Row justify="between" align="start" gap="sm" wrap>
              <span className="font-mono text-2xs">{d.edgeKey}</span>
              <Badge variant={EFFECT_VARIANT[d.disposition.effect]}>
                {d.disposition.effect}
              </Badge>
            </Row>
            <p className="text-xs">{d.disposition.description}</p>
            <p className="font-mono text-2xs text-muted-foreground">
              {d.disposition.code}
            </p>
          </HairlineRow>
        ))}
      </Stack>
    </Stack>
  );
}

function ViolationRow({
  violation,
}: {
  violation: ReferentialLivenessViolation;
}) {
  return (
    <HairlineRow>
      <Row gap="xs" align="center" wrap>
        <Badge variant="destructive">{violation.role}</Badge>
        <span className="font-mono text-2xs">
          {violation.sourceTable} <span aria-hidden="true">→</span>{" "}
          {violation.edgeKey}
        </span>
      </Row>
      <p className="text-xs">{violation.description}</p>
    </HairlineRow>
  );
}

function EntityDetailPanel({
  row,
  operations,
  violations,
  onSelect,
}: {
  row: EntityRow | undefined;
  operations: LifecycleOperation[];
  violations: ReferentialLivenessViolation[];
  onSelect: (entity: Entity) => void;
}) {
  if (!row) {
    return (
      <Panel tone="default" className="flex h-104 items-center justify-center">
        <Description>Select an entity in the graph to inspect it.</Description>
      </Panel>
    );
  }

  const label = entityLabel(row.entity);

  return (
    <Panel
      tone="default"
      headingAs="h3"
      title={label}
      caption={
        <>
          {row.dbTable ? (
            <span className="font-mono">{row.dbTable}</span>
          ) : (
            "No local table"
          )}
          {row.lifecycle.delete
            ? ` · ${row.lifecycle.delete.mode} delete${row.lifecycle.delete.bulk ? " · bulk" : " · single"}`
            : " · not deletable"}
          {row.lifecycle.merge ? " · mergeable" : ""}
        </>
      }
      className="h-104 overflow-y-auto overscroll-contain"
    >
      <Stack gap="lg">
        {violations.length > 0 && (
          <Stack gap="sm">
            <Eyebrow className="tabular-nums">
              Live findings ({formatCount(violations.length)})
            </Eyebrow>
            <Stack gap="tight">
              {violations.map((v) => (
                <ViolationRow
                  key={`${v.edgeKey}-${v.sourceId}`}
                  violation={v}
                />
              ))}
            </Stack>
          </Stack>
        )}

        <Stack gap="sm">
          <Eyebrow className="tabular-nums">
            Relationships ({formatCount(row.relationships.length)})
          </Eyebrow>
          {row.relationships.length === 0 ? (
            <EmptyState size="inline">No outgoing relationships.</EmptyState>
          ) : (
            <Stack gap="tight">
              {row.relationships.map((rel) => (
                <RelationshipRow
                  key={rel.key}
                  relationship={rel}
                  onSelect={onSelect}
                />
              ))}
            </Stack>
          )}
        </Stack>

        <Stack gap="sm">
          <Eyebrow className="tabular-nums">
            Incoming edges ({formatCount(row.incomingEdges.length)})
          </Eyebrow>
          {row.incomingEdges.length === 0 ? (
            <Description size="xs">Nothing points at this entity.</Description>
          ) : (
            <Stack gap="tight">
              {row.incomingEdges.map((edge) => (
                <IncomingEdgeRow key={edge.edgeKey} edge={edge} />
              ))}
            </Stack>
          )}
        </Stack>

        <Stack gap="sm">
          <Eyebrow>Lifecycle operations</Eyebrow>
          {operations.length === 0 ? (
            <EmptyState size="inline">
              No delete or merge operation declared.
            </EmptyState>
          ) : (
            <Stack gap="md">
              {operations.map((op) => (
                <OperationBlock key={op.operation} operation={op} />
              ))}
            </Stack>
          )}
        </Stack>
      </Stack>
    </Panel>
  );
}
