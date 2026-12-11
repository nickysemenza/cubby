import { z } from "zod";
import { entitySchema } from "../entity-core";
import {
  edgeRoleSchema,
  operationDispositionSchema,
} from "../entity-integrity";

import {
  entityRelationMetadataSchema,
  entityRelationSourceMetadataSchema,
} from "./relationship-shape";

const text = z.string().min(1);
const column = z
  .templateLiteral([text, ".", text])
  .refine(
    (value) => /^[A-Z][A-Za-z0-9_]*\.[a-z][A-Za-z0-9_]*$/.test(value),
    "Expected Table.column",
  );
const endpoint = z.union([
  entitySchema,
  z.templateLiteral([z.literal("row:"), text]),
  z.literal("identity"),
]);
const liveness = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("must-target-live") }),
  z.strictObject({ kind: z.literal("allow-target-deleted"), reason: text }),
]);
const semantics = z.strictObject({
  role: edgeRoleSchema,
  label: text,
  description: text,
  liveness,
});
const policyReference = z.strictObject({
  module: text,
  member: text.optional(),
  argument: text.optional(),
  export: text.regex(
    /^[A-Za-z_$][A-Za-z0-9_$]*$/,
    "Expected an exported function name",
  ),
});
export type EdgePolicyReference = z.infer<typeof policyReference>;

const operationPolicy = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("disposition"),
    order: z.number().int().nonnegative(),
    disposition: operationDispositionSchema.extend({
      reason: text.optional(),
      label: text.optional(),
    }),
    /** Null means the ordinary disposition executor; custom policy names a function. */
    handler: policyReference.nullable(),
    before: policyReference.optional(),
    after: policyReference.optional(),
    beforeLock: policyReference.optional(),
    expand: policyReference.optional(),
  }),
  z.strictObject({ kind: z.literal("unsupported"), reason: text }),
]);
const endpointPolicies = z.strictObject({
  delete: operationPolicy,
  merge: operationPolicy,
});
const ownership = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("entity"), entity: entitySchema }),
  z.strictObject({ kind: z.literal("column"), column }),
  z.strictObject({ kind: z.literal("identity"), column }),
  z.strictObject({ kind: z.literal("link-from"), column }),
  z.strictObject({
    kind: z.literal("via"),
    column,
    table: text,
    owner: column,
  }),
  z.strictObject({ kind: z.literal("excluded"), reason: text }),
]);
const collision = z.enum([
  "dropLoser",
  "dedupeEqualQuantityElseRefuse",
  "sumQuantity",
]);
const physicalStorage = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("foreign-key"),
    column,
    constrained: z.boolean(),
    partition: z.strictObject({ column, value: text }).optional(),
    ordinary: z.literal(true).optional(),
  }),
  z.strictObject({
    kind: z.literal("link"),
    linkKind: text,
    quantity: z.boolean(),
    forbidSelfLink: z.boolean(),
    acyclic: z.boolean(),
    onMergeCollision: z.strictObject({ from: collision, to: collision }),
  }),
]);
const cardinality = z.enum(["one", "many"]);
const identity = {
  key: text,
  from: endpoint,
  to: endpoint,
  cardinality,
  inverse: z.strictObject({
    key: text,
    from: endpoint,
    to: endpoint,
    cardinality,
  }),
};
const physical = z.strictObject({
  ...identity,
  storage: physicalStorage,
  ownership,
  note: text.optional(),
  fromEnd: semantics,
  toEnd: semantics,
  policies: z.strictObject({ from: endpointPolicies, to: endpointPolicies }),
});
const composition = z.strictObject({
  ...identity,
  navigation: entityRelationMetadataSchema
    .omit({
      key: true,
      target: true,
      cardinality: true,
      provenance: true,
      inverse: true,
      sources: true,
    })
    .optional(),
  storage: z.strictObject({
    kind: z.literal("composition"),
    sources: z.array(entityRelationSourceMetadataSchema).nonempty(),
  }),
  /** Compositions read their physical sources and introduce no second lifecycle policy. */
  ownership: z.strictObject({ kind: z.literal("sources") }),
  policies: z.strictObject({ kind: z.literal("sources") }),
});

export const edgeDefinitionSchema = z.union([physical, composition]);
export type EdgeDefinition = z.infer<typeof edgeDefinitionSchema>;

type EntityKey = z.infer<typeof entitySchema>;
type EdgeColumn = z.infer<typeof column>;
type EdgeLiveness = z.infer<typeof liveness>;
type EdgeSemantics = z.infer<typeof semantics>;
type EdgeOwnership = z.infer<typeof ownership>;
type EdgeCollision = z.infer<typeof collision>;
type EdgeOperationPolicy = z.infer<typeof operationPolicy>;
type EdgeUnsupportedPolicy = Extract<
  EdgeOperationPolicy,
  { kind: "unsupported" }
>;
type EdgeDisposition = Extract<
  EdgeOperationPolicy,
  { kind: "disposition" }
>["disposition"];
type EdgeCardinality = z.infer<typeof cardinality>;

const DEFAULT_UNSUPPORTED_REASON =
  "This operation is not exposed for this endpoint.";
const DEFAULT_LIVENESS: EdgeLiveness = { kind: "must-target-live" };
const DEFAULT_FROM_END: EdgeSemantics = {
  role: "reference",
  label: "target",
  description: "The referenced record.",
  liveness: DEFAULT_LIVENESS,
};

/** Marks an endpoint lifecycle operation unsupported with a reason. */
export const unsupported = (
  reason = DEFAULT_UNSUPPORTED_REASON,
): EdgeUnsupportedPolicy => ({
  kind: "unsupported",
  reason,
});

type EdgeEndInput = Omit<EdgeSemantics, "liveness"> & {
  liveness?: EdgeLiveness;
};

type EdgeDispositionInput = EdgeDisposition & {
  order?: number;
  handler?: EdgePolicyReference | null;
  before?: EdgePolicyReference;
  after?: EdgePolicyReference;
  beforeLock?: EdgePolicyReference;
  expand?: EdgePolicyReference;
};

type EdgePolicyInput = EdgeDispositionInput | EdgeUnsupportedPolicy;

type EdgeInverseInput =
  | string
  | { key?: string; cardinality?: EdgeCardinality };

const resolveEnd = (end: EdgeEndInput): EdgeSemantics => ({
  role: end.role,
  label: end.label,
  description: end.description,
  liveness: end.liveness ?? DEFAULT_LIVENESS,
});

const resolvePolicy = (
  input: EdgePolicyInput | undefined,
  defaultOrder?: number,
): EdgeOperationPolicy => {
  if (!input) return unsupported();
  if ("kind" in input) return input;
  const order = input.order ?? defaultOrder;
  if (order === undefined)
    throw new Error(`Disposition ${input.code} requires an order.`);
  return {
    kind: "disposition",
    order,
    disposition: {
      code: input.code,
      effect: input.effect,
      description: input.description,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.label !== undefined ? { label: input.label } : {}),
    },
    handler: input.handler ?? null,
    ...(input.before !== undefined ? { before: input.before } : {}),
    ...(input.after !== undefined ? { after: input.after } : {}),
    ...(input.beforeLock !== undefined ? { beforeLock: input.beforeLock } : {}),
    ...(input.expand !== undefined ? { expand: input.expand } : {}),
  };
};

type FkEdgeBase = {
  /** Storage column in `Table.column` form; defaults `key` (or `${to}/${column}` when `partitioned`). */
  column: EdgeColumn;
  /** Override the edge key when it differs from the default. */
  key?: string;
  to: EntityKey;
  /** Forward cardinality (defaults to `"one"`). */
  cardinality?: EdgeCardinality;
  /** Inverse edge key (defaults to `${to}.incoming.${column}`) or inverse overrides. */
  inverse?: EdgeInverseInput;
  /** Override whether the database carries a foreign-key constraint (defaults to `true`). */
  constrained?: boolean;
  /** Explicit entity-kind partition when not using `partitioned: true`. */
  partition?: { column: EdgeColumn; value: string };
  ordinary?: true;
  note?: string;
  /** Outgoing end semantics (defaults to a live reference to `"target"`). */
  fromEnd?: EdgeEndInput;
  /** Incoming end semantics (`liveness` defaults to `must-target-live`). */
  toEnd: EdgeEndInput;
  /** Shared execution order for `onDelete` and `onMerge` dispositions on the target end. */
  order?: number;
  /** Target-end delete policy (defaults to unsupported). */
  onDelete?: EdgePolicyInput;
  /** Target-end merge policy (defaults to unsupported). */
  onMerge?: EdgePolicyInput;
  /** Source-end lifecycle policies (both default to unsupported). */
  fromPolicies?:
    | EdgeUnsupportedPolicy
    | { delete?: EdgePolicyInput; merge?: EdgePolicyInput };
};

type FkEdgeInput = FkEdgeBase &
  (
    | {
        from: EntityKey;
        partitioned?: never;
        ownership?: EdgeOwnership;
      }
    | {
        from: `row:${string}` | "identity";
        /** Polymorphic FK partitioned by `${Table}.entityKind = ${to}` (defaults `key` and `identity` ownership). */
        partitioned: true;
        ownership?: EdgeOwnership;
      }
    | {
        from: `row:${string}` | "identity";
        partitioned?: false;
        ownership: EdgeOwnership;
      }
  );

/** Declares a physical foreign-key edge with mechanical defaults for inverse, storage, ownership and endpoints. */
export const fkEdge = (input: FkEdgeInput): EdgeDefinition => {
  const {
    column: storageColumn,
    from,
    to,
    partitioned,
    constrained = true,
    ordinary,
    note,
    order,
    onDelete,
    onMerge,
    fromPolicies,
  } = input;
  const table = storageColumn.slice(0, storageColumn.indexOf("."));
  const resolvedPartition =
    input.partition ??
    (partitioned
      ? { column: `${table}.entityKind` as const, value: to }
      : undefined);
  const resolvedOwnership: EdgeOwnership =
    input.ownership ??
    (partitioned
      ? { kind: "identity", column: storageColumn }
      : { kind: "entity", entity: entitySchema.parse(from) });
  const inverseKey =
    typeof input.inverse === "string"
      ? input.inverse
      : (input.inverse?.key ?? `${to}.incoming.${storageColumn}`);
  const inverseCardinality =
    typeof input.inverse === "object"
      ? (input.inverse.cardinality ?? "many")
      : "many";
  const resolvedFromPolicies = !fromPolicies
    ? { delete: unsupported(), merge: unsupported() }
    : "kind" in fromPolicies
      ? { delete: fromPolicies, merge: fromPolicies }
      : {
          delete: resolvePolicy(fromPolicies.delete),
          merge: resolvePolicy(fromPolicies.merge),
        };
  return defineEdge({
    key: input.key ?? (partitioned ? `${to}/${storageColumn}` : storageColumn),
    from,
    to,
    cardinality: input.cardinality ?? "one",
    inverse: {
      key: inverseKey,
      from: to,
      to: from,
      cardinality: inverseCardinality,
    },
    storage: {
      kind: "foreign-key",
      column: storageColumn,
      constrained,
      ...(resolvedPartition ? { partition: resolvedPartition } : {}),
      ...(ordinary ? { ordinary } : {}),
    },
    ownership: resolvedOwnership,
    ...(note !== undefined ? { note } : {}),
    fromEnd: input.fromEnd ? resolveEnd(input.fromEnd) : DEFAULT_FROM_END,
    toEnd: resolveEnd(input.toEnd),
    policies: {
      from: resolvedFromPolicies,
      to: {
        delete: resolvePolicy(onDelete, order),
        merge: resolvePolicy(onMerge, order),
      },
    },
  });
};

type LinkEndPoliciesInput = {
  order?: number;
  delete?: EdgePolicyInput;
  merge?: EdgePolicyInput;
};

type LinkEdgeInput<
  K extends string = string,
  From extends EntityKey = EntityKey,
  To extends EntityKey = EntityKey,
> = {
  linkKind: K;
  from: From;
  to: To;
  key?: string;
  cardinality?: EdgeCardinality;
  inverse?: EdgeInverseInput;
  quantity?: boolean;
  forbidSelfLink?: boolean;
  acyclic?: boolean;
  onMergeCollision?: { from?: EdgeCollision; to?: EdgeCollision };
  ownership?: EdgeOwnership;
  note?: string;
  fromEnd: EdgeEndInput;
  toEnd: EdgeEndInput;
  policies?: {
    from?: LinkEndPoliciesInput;
    to?: LinkEndPoliciesInput;
  };
};

/** Declares a generic `EntityLink` kind with mechanical defaults for key, inverse, storage and ownership. */
export const linkEdge = <
  const K extends string,
  const From extends EntityKey,
  const To extends EntityKey,
>(
  input: LinkEdgeInput<K, From, To>,
) => {
  const { linkKind, from, to, note } = input;
  const key = input.key ?? `EntityLink[${linkKind}]`;
  const inverseKey =
    typeof input.inverse === "string"
      ? input.inverse
      : (input.inverse?.key ?? `${key}.inverse`);
  const inverseCardinality =
    typeof input.inverse === "object"
      ? (input.inverse.cardinality ?? "many")
      : "many";
  return defineEdge({
    key,
    from,
    to,
    cardinality: input.cardinality ?? "many",
    inverse: {
      key: inverseKey,
      from: to,
      to: from,
      cardinality: inverseCardinality,
    },
    storage: {
      kind: "link",
      linkKind,
      quantity: input.quantity ?? false,
      forbidSelfLink: input.forbidSelfLink ?? false,
      acyclic: input.acyclic ?? false,
      onMergeCollision: {
        from: input.onMergeCollision?.from ?? "dropLoser",
        to: input.onMergeCollision?.to ?? "dropLoser",
      },
    },
    ownership: input.ownership ?? {
      kind: "link-from",
      column: "EntityLink.fromEntityId",
    },
    ...(note !== undefined ? { note } : {}),
    fromEnd: resolveEnd(input.fromEnd),
    toEnd: resolveEnd(input.toEnd),
    policies: {
      from: {
        delete: resolvePolicy(
          input.policies?.from?.delete,
          input.policies?.from?.order,
        ),
        merge: resolvePolicy(
          input.policies?.from?.merge,
          input.policies?.from?.order,
        ),
      },
      to: {
        delete: resolvePolicy(
          input.policies?.to?.delete,
          input.policies?.to?.order,
        ),
        merge: resolvePolicy(
          input.policies?.to?.merge,
          input.policies?.to?.order,
        ),
      },
    },
  });
};

/** A module registers these values directly in its `edges` array. */
export const defineEdge = <const D extends EdgeDefinition>(
  declaration: D & {
    inverse: {
      from: NoInfer<D["to"]>;
      to: NoInfer<D["from"]>;
    };
  },
): D => {
  edgeDefinitionSchema.parse(declaration);
  if (
    declaration.inverse.from !== declaration.to ||
    declaration.inverse.to !== declaration.from
  )
    throw new Error(`${declaration.key}: inverse must reverse the endpoints.`);
  return declaration;
};

/** A typed relationship handle supplies navigation; its physical sources own lifecycle policy. */
export const defineRelationshipEdge = (
  from: z.infer<typeof entitySchema>,
  relation: z.infer<typeof entityRelationMetadataSchema>,
  inverseKey: string,
): EdgeDefinition => {
  const {
    key,
    target,
    cardinality: count,
    provenance,
    inverse: _inverse,
    sources,
    ...navigation
  } = relation;
  return defineEdge({
    key: `${from}.${key}`,
    from,
    to: entitySchema.parse(target),
    cardinality: count,
    inverse: {
      key: inverseKey,
      from: entitySchema.parse(target),
      to: from,
      cardinality:
        provenance.kind === "local-path" &&
        provenance.steps.length === 1 &&
        provenance.steps[0]?.direction === "incoming"
          ? "one"
          : "many",
    },
    navigation,
    storage: {
      kind: "composition",
      sources: [
        {
          key: relation.sourceKey ?? "direct",
          label: relation.label,
          provenance,
          ...(_inverse ? { inverse: _inverse } : {}),
        },
        ...(sources ?? []),
      ],
    },
    ownership: { kind: "sources" },
    policies: { kind: "sources" },
  });
};

/** The manifest relationship is a projection, never another authored graph. */
export const edgeRelationship = (
  edge: EdgeDefinition,
): z.infer<typeof entityRelationMetadataSchema>[] => {
  if (
    edge.storage.kind !== "composition" ||
    !("navigation" in edge) ||
    !edge.navigation
  )
    return [];
  const [primary, ...sources] = edge.storage.sources;
  if (!primary) throw new Error(`${edge.key} requires a primary source.`);
  return [
    {
      ...edge.navigation,
      key: edge.key.slice(edge.from.length + 1),
      target: edge.to,
      cardinality: edge.cardinality,
      provenance: primary.provenance,
      ...(primary.inverse ? { inverse: primary.inverse } : {}),
      ...(sources.length ? { sources } : {}),
    },
  ];
};
