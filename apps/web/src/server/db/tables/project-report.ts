import type { ProjectId } from "@cubby/schemas/identifiers";
import {
  projectReportDraftKindSchema,
  type ProjectReportDraftKind,
} from "@cubby/schemas/project-report";
import { sql } from "drizzle-orm";
import {
  check,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import {
  baseTimestamps,
  pkUuid,
  softDeletedAt,
} from "~/server/db/schema-primitives";
import { project } from "~/server/generated/entity-table-definitions.gen";

import { sqlEnumList } from "../sql-enum";

/**
 * Saved project report drafts (phase outline, hands-off estimate). Each save
 * appends a revision; the highest live revision per project and kind is
 * current, so undoing one restores the one before it.
 */
export const projectReportDraft = pgTable(
  "ProjectReportDraft",
  {
    id: pkUuid(),
    projectId: uuid("projectId")
      .$type<ProjectId>()
      .notNull()
      .references(() => project.id, {
        onDelete: "cascade",
        name: "ProjectReportDraft_project_fk",
      }),
    kind: text("kind").$type<ProjectReportDraftKind>().notNull(),
    revision: integer("revision").notNull(),
    content: jsonb("content").$type<unknown>().notNull(),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table) => [
    uniqueIndex("ProjectReportDraft_project_kind_revision_uidx").on(
      table.projectId,
      table.kind,
      table.revision,
    ),
    check(
      "ProjectReportDraft_kind_check",
      sql`${table.kind} IN (${sqlEnumList(projectReportDraftKindSchema)})`,
    ),
  ],
);
