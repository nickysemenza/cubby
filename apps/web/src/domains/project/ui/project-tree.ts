/**
 * WBS nesting for the projects table — turns the flat `ProjectOut[]` the
 * server returned into a nested `ProjectTreeRow[]` that TanStack Table renders
 * as a tree (one root array, `subRows` per node).
 *
 * Presentation only. Membership, ordering, and pagination are the server's:
 * `project.tree` (repo/project/tree.ts) pages by ROOT of the *filtered* forest
 * and returns each page root plus its matching descendants, so this walk never
 * decides which projects the user sees. It preserves input order within each
 * sibling group, which is what makes the server's ORDER BY hold at every level.
 *
 * The walk itself — orphan promotion, depth cap, cycle guard — lives in
 * `project-forest.ts`, shared with `project-schedule-model.ts`.
 *
 * No React, no DOM: kept alias-free and React-free so it runs under the
 * `*.unit.test.ts` vitest project (see vitest.config.ts).
 */

import { buildForest, foldForest, type ForestNode } from "./project-forest";

type ProjectTreeRow<T extends ForestNode> = T & {
  subRows: ProjectTreeRow<T>[];
};

/**
 * Builds a nested WBS tree from a flat, possibly-filtered project list.
 *
 * The table and schedule both include cyclic projects using `cyclicRoots`.
 * Deep acyclic branches stop at the depth cap.
 */
export function buildProjectTree<T extends ForestNode>(
  projects: T[],
): ProjectTreeRow<T>[] {
  const forest = buildForest(projects);
  return foldForest<T, ProjectTreeRow<T>>(
    forest,
    (project, subRows) => ({ ...project, subRows }),
    { roots: [...forest.roots, ...forest.cyclicRoots] },
  );
}
