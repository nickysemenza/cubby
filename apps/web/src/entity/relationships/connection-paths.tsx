import type {
  ConnectedPathNode,
  ConnectedRecordsOutput,
} from "@cubby/schemas/connected-records";
import type { EntityRef } from "@cubby/schemas/entity";
import { cn } from "cn";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { isBrowserRoutedEntity } from "~/entity/entities";
import { RecordPillHost } from "~/ui/records/record-pill";

type ConnectedItem = ConnectedRecordsOutput["items"][number];

/**
 * Unique witnessed records for one batched cover request across a page of paths.
 */
export function connectionRefs(items: readonly ConnectedItem[]): EntityRef[] {
  const refs = items.flatMap((item) => item.paths.flat());
  return [
    ...new Map(
      refs.map((ref) => [`${ref.entityKind}:${ref.entityId}`, ref]),
    ).values(),
  ];
}

/** A shared record identity; equal labels retain distinct shortcodes when needed. */
export function ConnectionRecordLink({
  node,
  disambiguate = false,
}: {
  node: ConnectedPathNode;
  disambiguate?: boolean;
}) {
  if (!isBrowserRoutedEntity(node.entityKind))
    return (
      <span className="min-w-0 truncate" title={node.label}>
        {disambiguate ? `${node.label} · ${node.entityId}` : node.label}
      </span>
    );
  return (
    <RecordPillHost host="mixed">
      <EntityRefLink
        entity={node.entityKind}
        id={node.entityId}
        name={disambiguate ? `${node.label} · ${node.entityId}` : node.label}
        displayImage={node.image ?? null}
        // A missing cover still joins the page batch. A per-chip emoji lookup
        // would spend one request per path node.
        emoji={null}
      />
    </RecordPillHost>
  );
}

/**
 * The declared steps of a record's first route through an intermediate
 * record: "Purchases → Expenses". A direct link has no route.
 */
export function connectionRoute(paths: ConnectedItem["paths"]) {
  const first = paths[0];
  if (!first || first.length <= 2) return undefined;
  const labels = [
    ...new Set(first.flatMap((node) => (node.via ? [node.via.label] : []))),
  ];
  return labels.length ? labels.join(" → ") : undefined;
}

/** A record's route as one line of text, for a dense cell; the spill shows the rest. */
export function ConnectionRoute({ paths }: { paths: ConnectedItem["paths"] }) {
  const route = connectionRoute(paths) ?? "Direct connection";
  const label = paths.length > 1 ? `${route} · ${paths.length} paths` : route;
  return (
    <span className="block max-w-full truncate text-muted-foreground">
      {label}
    </span>
  );
}

/** Every path, in full: its actual records and the declared steps between them. */
export function ConnectionPaths({
  paths,
  compact = false,
}: {
  paths: ConnectedItem["paths"];
  compact?: boolean;
}) {
  if (paths.length === 0) return null;
  return (
    <ul
      className={cn(
        "max-w-full min-w-0 space-y-1",
        compact ? "text-xs" : "text-sm",
      )}
    >
      {paths.map((path) => (
        <li key={JSON.stringify(path)}>
          <ol className="flex flex-wrap items-center gap-1">
            {path.map((node, index) => (
              <li
                key={JSON.stringify(path.slice(0, index + 1))}
                className="flex max-w-full min-w-0 flex-wrap items-center gap-1"
              >
                {index > 0 ? (
                  <span className="text-muted-foreground">
                    {node.via ? `→ ${node.via.label} →` : "→"}
                  </span>
                ) : null}
                <ConnectionRecordLink node={node} />
              </li>
            ))}
          </ol>
        </li>
      ))}
    </ul>
  );
}

/** A collision is about identity, never merely repeated rows for the same record. */
export function ambiguousConnectionLabels(
  nodes: readonly ConnectedPathNode[],
): ReadonlySet<string> {
  const identities = new Map<string, Set<string>>();
  for (const node of nodes) {
    const refs = identities.get(node.label) ?? new Set<string>();
    refs.add(`${node.entityKind}:${node.entityId}`);
    identities.set(node.label, refs);
  }
  return new Set(
    [...identities].flatMap(([label, refs]) => (refs.size > 1 ? [label] : [])),
  );
}
