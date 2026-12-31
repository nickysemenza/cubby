import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useMemo } from "react";

import type { BaseListRow } from "../hooks/use-entity-list";
import { entityMetadata, useEntityMetadata } from "../metadata";
import {
  EntityRelationTable,
  type RelationSectionPlan,
} from "./entity-relation-table";

const NONE: readonly string[] = [];

/**
 * Another record type's rows inside a custom section: the relation table, over
 * the columns that type declares for detail pages, for rows no declared
 * relation section can name.
 */
export function ScopedRecordTable({
  source,
  recordId,
  target,
  filterKey,
  filterValue = recordId,
  title,
  sort,
  omit = NONE,
  also = NONE,
  rows = null,
  rowAction,
}: {
  source: RelationSectionPlan["source"];
  recordId: string;
  target: RelationSectionPlan["target"];
  /** The target's list filter that picks these rows. */
  filterKey: string;
  filterValue?: string | readonly string[];
  title: string;
  sort: { field: string; direction: "asc" | "desc" };
  /** Declared columns this page already states. */
  omit?: readonly string[];
  /** Columns only this page needs. */
  also?: readonly string[];
  /** The section's overview limit; null draws every row. */
  rows?: number | null;
  rowAction?: (row: BaseListRow) => ReactNode;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata(target);
  const plan = useMemo<RelationSectionPlan>(() => {
    const declared =
      entityMetadata(queryClient, target).summary.list.embeddedColumns ?? [];
    return {
      source,
      relation: `scoped:${target}`,
      target,
      descriptorId: filterKey,
      filterKey,
      urlKey: filterKey,
      subtree: null,
      seed: null,
      seedMultiple: false,
      columns: [...declared.filter((id) => !omit.includes(id)), ...also],
      sort: { field: sort.field, direction: sort.direction },
      limit: null,
      pageSize: 50,
      groupBy: null,
      backReferenceColumn: null,
      derived: true,
    };
  }, [
    also,
    filterKey,
    omit,
    queryClient,
    sort.direction,
    sort.field,
    source,
    target,
  ]);
  return (
    <EntityRelationTable
      plan={plan}
      recordId={recordId}
      filterValue={filterValue}
      title={title}
      overviewLimit={rows}
      rowAction={rowAction}
      declaredOnly
      standalone
    />
  );
}
