import { z } from "zod";

import { safeToJsonSchema } from "~/server/mcp/tools/tool-json-schema";
import type { CompiledTool } from "~/server/mcp/tools/tool-registration";

type JsonObject = Record<string, unknown>;

/** The `input` of a compact tool's `describe` call. */
export const describeInputSchema = z.object({
  actions: z.array(z.string()).min(1),
  entity: z.string().min(1).optional(),
  includeOutputSchema: z.boolean().optional(),
});

export type DescribeMcpOptions = {
  entity?: string;
  includeOutputSchema?: boolean;
};

export const describeToolOutputSchema = z.object({
  actions: z.array(
    z.object({
      action: z.string(),
      description: z.string(),
      inputSchema: z.json(),
      outputSchema: z.json().optional(),
    }),
  ),
});

const shortName = (action: { name: string }) => action.name.split(".")[1]!;

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const resolveDef = (
  node: unknown,
  defs: JsonObject | undefined,
): JsonObject | null => {
  if (!isRecord(node)) return null;
  if (typeof node.$ref === "string" && defs) {
    const match = /^#\/(?:\$defs|definitions)\/(.+)$/.exec(node.$ref);
    const target = match?.[1] ? defs[match[1]] : undefined;
    if (isRecord(target)) return target;
  }
  return node;
};

/** Whether a JSON Schema branch declares a literal or enum `properties.entity`. */
const branchEntities = (
  node: unknown,
  defs: JsonObject | undefined,
): string[] | null => {
  const obj = resolveDef(node, defs);
  if (!obj) return null;
  const props = isRecord(obj.properties) ? obj.properties : null;
  const entityProp = props ? resolveDef(props.entity, defs) : null;
  if (!entityProp) return null;
  if (typeof entityProp.const === "string") return [entityProp.const];
  if (
    Array.isArray(entityProp.enum) &&
    entityProp.enum.every((v: unknown): v is string => typeof v === "string")
  )
    return entityProp.enum;
  return null;
};

const collectRefs = (node: unknown, seen: Set<string>): void => {
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, seen);
    return;
  }
  if (!isRecord(node)) return;
  if (typeof node.$ref === "string") {
    const match = /^#\/(?:\$defs|definitions)\/(.+)$/.exec(node.$ref);
    if (match?.[1]) seen.add(match[1]);
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "$defs" || key === "definitions") continue;
    collectRefs(value, seen);
  }
};

const pruneDefs = (schema: JsonObject): JsonObject => {
  const defsEntry: readonly ["$defs" | "definitions", JsonObject] | null =
    isRecord(schema.$defs)
      ? ["$defs", schema.$defs]
      : isRecord(schema.definitions)
        ? ["definitions", schema.definitions]
        : null;
  if (!defsEntry) return schema;
  const [defsKey, allDefs] = defsEntry;
  const reachable = new Set<string>();
  const queue: string[] = [];
  const rootRefs = new Set<string>();
  collectRefs(schema, rootRefs);
  for (const ref of rootRefs) {
    if (!reachable.has(ref) && ref in allDefs) {
      reachable.add(ref);
      queue.push(ref);
    }
  }
  while (queue.length > 0) {
    const current = queue.pop()!;
    const nested = new Set<string>();
    collectRefs(allDefs[current], nested);
    for (const ref of nested) {
      if (!reachable.has(ref) && ref in allDefs) {
        reachable.add(ref);
        queue.push(ref);
      }
    }
  }
  const kept: JsonObject = {};
  for (const key of Object.keys(allDefs)) {
    if (reachable.has(key)) kept[key] = allDefs[key];
  }
  const next: JsonObject = { ...schema };
  if (Object.keys(kept).length > 0) next[defsKey] = kept;
  else delete next[defsKey];
  return next;
};

/**
 * Narrow an entity-polymorphic JSON Schema to one entity kind, pruning
 * unreachable `$defs` so the returned schema contains only that entity.
 */
function narrowSchemaToEntity(
  schema: JsonObject,
  entity: string,
  actionName: string,
  output = false,
): JsonObject {
  const defs = isRecord(schema.$defs)
    ? schema.$defs
    : isRecord(schema.definitions)
      ? schema.definitions
      : undefined;

  const narrowCombinator = (
    node: JsonObject,
    key: "anyOf" | "oneOf",
  ): JsonObject | null => {
    const branches = node[key];
    if (!Array.isArray(branches) || branches.length === 0) return null;
    const perBranch = branches.map((branch) => branchEntities(branch, defs));
    if (!perBranch.every((list): list is string[] => list !== null))
      return null;
    const supported = [...new Set(perBranch.flat())];
    const matched = branches.filter((_, idx) =>
      perBranch[idx]!.includes(entity),
    );
    if (matched.length === 0) {
      throw new Error(
        `Action ${JSON.stringify(actionName)} does not support entity ${JSON.stringify(entity)}. Supported entities: ${supported.join(", ")}.`,
      );
    }
    const base: JsonObject = { ...node };
    delete base[key];
    if (matched.length === 1 && isRecord(matched[0])) {
      return { ...base, ...matched[0] };
    }
    return { ...base, [key]: matched };
  };

  const narrowNode = (
    node: JsonObject,
    active: Set<JsonObject> = new Set(),
  ): JsonObject => {
    if (active.has(node)) return node;
    active.add(node);
    try {
      const fromAny = narrowCombinator(node, "anyOf");
      if (fromAny) return fromAny;
      const fromOne = narrowCombinator(node, "oneOf");
      if (fromOne) return fromOne;

      if (Array.isArray(node.allOf)) {
        let changed = false;
        const nextAllOf = node.allOf.map((member: unknown) => {
          if (!isRecord(member)) return member;
          const narrowed = narrowNode(member, active);
          if (narrowed !== member) changed = true;
          return narrowed;
        });
        if (changed) return { ...node, allOf: nextAllOf };
      }

      const props = isRecord(node.properties) ? node.properties : null;
      const entityProp = props && isRecord(props.entity) ? props.entity : null;
      if (
        entityProp &&
        Array.isArray(entityProp.enum) &&
        entityProp.enum.every(
          (v: unknown): v is string => typeof v === "string",
        )
      ) {
        if (!entityProp.enum.includes(entity)) {
          throw new Error(
            `Action ${JSON.stringify(actionName)} does not support entity ${JSON.stringify(entity)}. Supported entities: ${entityProp.enum.join(", ")}.`,
          );
        }
        const narrowedEntity: JsonObject = { ...entityProp, const: entity };
        delete narrowedEntity.enum;
        return {
          ...node,
          properties: { ...props, entity: narrowedEntity },
        };
      }

      // Batch input envelopes (`{ items: [...] }`) wrap an entity-scoped item schema.
      const itemsProp = props ? resolveDef(props.items, defs) : null;
      if (itemsProp && isRecord(itemsProp.items)) {
        const itemNode = resolveDef(itemsProp.items, defs);
        if (itemNode) {
          const narrowedItem = narrowNode(itemNode, active);
          if (narrowedItem !== itemNode) {
            return {
              ...node,
              properties: {
                ...props,
                items: { ...itemsProp, items: narrowedItem },
              },
            };
          }
        }
      }

      // Input unions that pair a single form with a batch `{ items: [...] }` form.
      if (!output && Array.isArray(node.anyOf)) {
        let changed = false;
        const nextAnyOf = node.anyOf.map((member: unknown) => {
          const resolved = resolveDef(member, defs);
          if (!resolved) return member;
          const narrowed = narrowNode(resolved, active);
          if (narrowed !== resolved) {
            changed = true;
            return narrowed;
          }
          return member;
        });
        if (changed) return { ...node, anyOf: nextAnyOf };
      }

      return node;
    } finally {
      active.delete(node);
    }
  };

  const narrowOutputVariants = (branches: unknown[]): unknown[] | null => {
    const variants = branches.map((branch) => {
      const resolved = resolveDef(branch, defs);
      if (!resolved) return branch;
      return (
        narrowCombinator(resolved, "oneOf") ??
        narrowCombinator(resolved, "anyOf") ??
        branch
      );
    });
    if (!variants.some((branch, i) => branch !== branches[i])) return null;
    return variants.map((branch, i) => {
      if (branch !== branches[i]) return branch;
      const resolved = resolveDef(branch, defs);
      const props = resolved?.properties;
      if (
        isRecord(props) &&
        isRecord(props.entity) &&
        props.entity.type === "string"
      ) {
        return {
          ...resolved,
          properties: {
            ...props,
            entity: { ...props.entity, const: entity },
          },
        };
      }
      // Batch output envelopes (`{ summary, results: [{ status, item }] }`) carry
      // the same per-item union inside the succeeded branch's `item` property.
      const resultsProp = isRecord(props)
        ? resolveDef(props.results, defs)
        : null;
      const resultItems = resultsProp
        ? resolveDef(resultsProp.items, defs)
        : null;
      const resultKey = Array.isArray(resultItems?.anyOf)
        ? "anyOf"
        : Array.isArray(resultItems?.oneOf)
          ? "oneOf"
          : null;
      const resultBranches = resultKey ? resultItems?.[resultKey] : null;
      if (
        resolved &&
        isRecord(props) &&
        resultsProp &&
        resultItems &&
        resultKey &&
        Array.isArray(resultBranches)
      ) {
        let changed = false;
        const nextResults = resultBranches.map((entry) => {
          const entryObj = resolveDef(entry, defs);
          const entryProps =
            entryObj && isRecord(entryObj.properties)
              ? entryObj.properties
              : null;
          const itemSchema = entryProps
            ? resolveDef(entryProps.item, defs)
            : null;
          const itemKey = Array.isArray(itemSchema?.anyOf)
            ? "anyOf"
            : Array.isArray(itemSchema?.oneOf)
              ? "oneOf"
              : null;
          const itemBranches = itemKey ? itemSchema?.[itemKey] : null;
          if (
            entryObj &&
            entryProps &&
            itemSchema &&
            itemKey &&
            Array.isArray(itemBranches)
          ) {
            const narrowedItemVariants = narrowOutputVariants(itemBranches);
            if (narrowedItemVariants) {
              changed = true;
              return {
                ...entryObj,
                properties: {
                  ...entryProps,
                  item: { ...itemSchema, [itemKey]: narrowedItemVariants },
                },
              };
            }
          }
          return entry;
        });
        if (changed) {
          return {
            ...resolved,
            properties: {
              ...props,
              results: {
                ...resultsProp,
                items: { ...resultItems, [resultKey]: nextResults },
              },
            },
          };
        }
      }
      return branch;
    });
  };

  // A full result union can sit beside summary, selected-field, and batch projections.
  // Only specialize the top-level result. Related records keep their own types.
  const alternatives = schema.anyOf;
  if (output && Array.isArray(alternatives)) {
    const projections = narrowOutputVariants(alternatives);
    if (projections) {
      return pruneDefs({ ...schema, anyOf: projections });
    }
  }
  const narrowed = narrowNode(schema);
  return narrowed === schema ? schema : pruneDefs(narrowed);
}

/** Full schema details for requested actions in a generated capability tool. */
export function describeMcpActions(
  tool: Pick<CompiledTool, "actions" | "actionInputJson">,
  names: readonly string[],
  sibling?: Pick<CompiledTool, "name" | "actionNames">,
  options: DescribeMcpOptions = {},
) {
  if (names.length === 0)
    throw new Error(
      "describe needs input.actions with at least one action name",
    );
  const { entity, includeOutputSchema = false } = options;
  return {
    actions: names.map((name) => {
      const action = tool.actions.get(name);
      if (!action) {
        const available = [...tool.actions.values()].map(shortName).join(", ");
        const moved = sibling?.actionNames.includes(name)
          ? ` It is an action of ${sibling.name}.`
          : "";
        throw new Error(
          `Unknown action ${JSON.stringify(name)}.${moved} Available actions: ${available}.`,
        );
      }
      const rawInput = tool.actionInputJson(name)!;
      const inputSchema = entity
        ? narrowSchemaToEntity(rawInput, entity, name)
        : rawInput;
      return {
        action: shortName(action),
        description: action.spec.description,
        inputSchema,
        ...(includeOutputSchema
          ? {
              outputSchema: (() => {
                const rawOutput = safeToJsonSchema(action.output, "output");
                return entity
                  ? narrowSchemaToEntity(rawOutput, entity, name, true)
                  : rawOutput;
              })(),
            }
          : {}),
      };
    }),
  };
}
