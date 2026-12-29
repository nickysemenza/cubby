import type {
  CookbookEdge,
  CookbookExtraction,
  CookbookRecipe,
} from "@cubby/schemas/cookbook";

/** A recipe item with the chapter it sits in. */
export type FlatRecipe = {
  recipe: CookbookRecipe;
  chapter: string | null;
};

/** Every recipe item in reading order, with its chapter title. */
export const flattenRecipes = (extraction: CookbookExtraction): FlatRecipe[] =>
  extraction.chapters.flatMap((chapter) =>
    chapter.items.flatMap((item) =>
      item.kind === "recipe"
        ? [{ recipe: item, chapter: chapter.title ?? null }]
        : [],
    ),
  );

/**
 * The dependency edges: `from` uses `to` as an ingredient or is a variation
 * of it. Step and note mentions are cross-references, not dependencies.
 */
export const dependencyEdges = (
  extraction: CookbookExtraction,
): CookbookEdge[] =>
  extraction.edges.filter(
    (edge) => edge.kind === "ingredient" || edge.kind === "variation",
  );

/** `id → ids it depends on`, restricted to recipes in the tree. */
const dependencyMap = (
  extraction: CookbookExtraction,
): Map<string, Set<string>> => {
  const recipeIds = new Set(flattenRecipes(extraction).map((f) => f.recipe.id));
  const deps = new Map<string, Set<string>>();
  for (const edge of dependencyEdges(extraction)) {
    if (!recipeIds.has(edge.from) || !recipeIds.has(edge.to)) continue;
    if (edge.from === edge.to) continue;
    let set = deps.get(edge.from);
    if (!set) {
      set = new Set();
      deps.set(edge.from, set);
    }
    set.add(edge.to);
  }
  return deps;
};

/**
 * Add `id` to `selected` along with every recipe it depends on,
 * transitively, so its sub-recipe lines can link on import. Mutates
 * `selected`.
 */
export const addWithDependencies = (
  extraction: CookbookExtraction,
  selected: Set<string>,
  id: string,
): void => {
  const deps = dependencyMap(extraction);
  const queue = [id];
  const visited = new Set([id]);
  selected.add(id);
  for (let cur = queue.pop(); cur !== undefined; cur = queue.pop()) {
    for (const dep of deps.get(cur) ?? []) {
      if (!visited.has(dep)) {
        visited.add(dep);
        selected.add(dep);
        queue.push(dep);
      }
    }
  }
};

/** Map each recipe to its strongly connected component using Tarjan's algorithm. */
function findComponents(
  ids: readonly string[],
  deps: ReadonlyMap<string, readonly string[]>,
): Map<string, string> {
  const componentOf = new Map<string, string>();
  const indices = new Map<string, number>();
  const stack: string[] = [];

  function visit(id: string): number {
    const index = indices.size;
    indices.set(id, index);
    stack.push(id);
    let low = index;
    for (const dep of deps.get(id) ?? []) {
      const depIndex = indices.get(dep);
      if (depIndex === undefined) low = Math.min(low, visit(dep));
      else if (!componentOf.has(dep)) low = Math.min(low, depIndex);
    }
    if (low === index) {
      let member: string;
      do {
        member = stack.pop()!;
        componentOf.set(member, id);
      } while (member !== id);
    }
    return low;
  }

  for (const id of ids) {
    if (!indices.has(id)) visit(id);
  }
  return componentOf;
}

/**
 * Group the selected recipe ids into topological dependency levels so every
 * dependency sits in an earlier level than any recipe that uses it, while
 * independent recipes in the same level can safely import concurrently.
 * Each cycle runs in book order, after its external dependencies.
 */
export const topoLevels = (
  extraction: CookbookExtraction,
  selected: readonly string[],
): string[][] => {
  const bookOrder = new Map(
    flattenRecipes(extraction).map((f, i) => [f.recipe.id, i] as const),
  );
  const wanted = [...new Set(selected)].sort(
    (a, b) => (bookOrder.get(a) ?? Infinity) - (bookOrder.get(b) ?? Infinity),
  );
  const wantedSet = new Set(wanted);
  const allDeps = dependencyMap(extraction);
  const deps = new Map(
    wanted.map((id) => [
      id,
      [...(allDeps.get(id) ?? [])].filter((dep) => wantedSet.has(dep)),
    ]),
  );
  const componentOf = findComponents(wanted, deps);
  const components = new Map<
    string,
    { members: string[]; deps: Set<string> }
  >();
  for (const id of wanted) {
    const key = componentOf.get(id)!;
    let component = components.get(key);
    if (!component) {
      component = { members: [], deps: new Set() };
      components.set(key, component);
    }
    component.members.push(id);
    for (const dep of deps.get(id) ?? []) {
      const dependency = componentOf.get(dep)!;
      if (dependency !== key) component.deps.add(dependency);
    }
  }

  const levels: string[][] = [];
  const placed = new Set<string>();
  while (placed.size < components.size) {
    const ready = [...components].filter(
      ([key, component]) =>
        !placed.has(key) && [...component.deps].every((dep) => placed.has(dep)),
    );
    const independent = ready.flatMap(([, { members }]) =>
      members.length === 1 ? members : [],
    );
    if (independent.length > 0) levels.push(independent);
    for (const [key, { members }] of ready) {
      // Serialize a cycle so later members can resolve earlier imports.
      if (members.length > 1) {
        for (const id of members) levels.push([id]);
      }
      placed.add(key);
    }
  }
  return levels;
};

/**
 * Order the selected recipe ids so a dependency imports BEFORE the recipe
 * that uses it: the sub-recipe link resolves on the first insert, with no
 * plain-ingredient placeholder and no second pass. A cycle (two recipes each
 * using the other) runs in book order and the unresolved back-edge stays
 * a plain ingredient line.
 */
export const topoOrder = (
  extraction: CookbookExtraction,
  selected: readonly string[],
): string[] => topoLevels(extraction, selected).flat();
