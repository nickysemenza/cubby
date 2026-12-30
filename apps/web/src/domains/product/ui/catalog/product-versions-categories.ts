import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";

import { formatCount } from "~/lib/number-format";
import type { OutlineNode } from "~/ui/data-ink/tree-outline";
import type { PickerOption } from "~/ui/forms/picker-option";

import type { VersionsSection } from "./product-versions-model";

export const ALL_VERSION_CATEGORIES = "all";

interface VersionCategory {
  id: string;
  name: string;
  parentId: string | null;
}

type CategoryCount = { count: number };

function versionCategoryAncestors(categories: readonly VersionCategory[]) {
  const parents = new Map(categories.map(({ id, parentId }) => [id, parentId]));
  const ancestors = (id: string) => {
    const path = new Set([id]);
    let parent = parents.get(id);
    while (parent && !path.has(parent)) {
      path.add(parent);
      parent = parents.get(parent);
    }
    return path;
  };
  return ancestors;
}

export function versionCategoryNavigation(
  categories: readonly VersionCategory[],
  sections: readonly VersionsSection[],
  selectedId: string | null,
  includeCategoryDescendants: boolean,
) {
  const categoriesById = new Map(
    categories.map((category) => [category.id, category]),
  );
  for (const section of sections) {
    if (!categoriesById.has(section.id))
      categoriesById.set(section.id, {
        id: section.id,
        name: section.title,
        parentId: null,
      });
  }
  const ancestors = versionCategoryAncestors([...categoriesById.values()]);
  const counts = new Map<string, number>();
  let total = 0;
  let selectedDirectCount = 0;
  for (const section of sections) {
    const versionCount = section.entries.length - section.groupCount;
    total += versionCount;
    if (section.id === selectedId) selectedDirectCount = versionCount;
    for (const id of ancestors(section.id)) {
      counts.set(id, (counts.get(id) ?? 0) + versionCount);
    }
  }

  const selectedPath = selectedId ? ancestors(selectedId) : new Set<string>();
  const nodesById = new Map<string, OutlineNode<CategoryCount>>();
  for (const { id, name } of categoriesById.values()) {
    const subtreeCount = counts.get(id) ?? 0;
    if (subtreeCount > 0 || selectedPath.has(id)) {
      const count =
        id === selectedId && !includeCategoryDescendants
          ? selectedDirectCount
          : subtreeCount;
      nodesById.set(id, { id, name, data: { count }, children: [] });
    }
  }

  const nodes: OutlineNode<CategoryCount>[] = [
    {
      id: ALL_VERSION_CATEGORIES,
      name: "All categories",
      data: { count: total },
    },
  ];
  for (const node of nodesById.values()) {
    const parentId = categoriesById.get(node.id)?.parentId;
    const parent = parentId ? nodesById.get(parentId) : undefined;
    if (parent && !ancestors(parent.id).has(node.id))
      parent.children?.push(node);
    else if (node.id !== FILTER_NONE) nodes.push(node);
  }
  const uncategorized = nodesById.get(FILTER_NONE);
  if (uncategorized) nodes.push(uncategorized);

  const options: PickerOption[] = [];
  const branches = new Set<string>();
  const visit = (node: OutlineNode<CategoryCount>, path: string[]) => {
    const next = [...path, node.name];
    const count = formatCount(node.data.count);
    options.push({
      value: node.id,
      label: next.join(" › "),
      hint: count,
      hintSpoken: `${count} versions`,
    });
    if (node.children?.length) {
      branches.add(node.id);
      for (const child of node.children) visit(child, next);
    }
  };
  for (const node of nodes) visit(node, []);
  return { nodes, options, branches, ancestors };
}

export function searchVersionCategories<T>(
  nodes: OutlineNode<T>[],
  term: string,
) {
  const expandedIds = new Set<string>();
  const filter = (items: OutlineNode<T>[]): OutlineNode<T>[] =>
    items.flatMap((node) => {
      const children = node.children ? filter(node.children) : [];
      if (!children.length && !node.name.toLocaleLowerCase().includes(term))
        return [];
      if (children.length) expandedIds.add(node.id);
      return [{ ...node, children }];
    });
  return { nodes: filter(nodes), expandedIds };
}
