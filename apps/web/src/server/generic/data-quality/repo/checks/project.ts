import { project } from "~/server/db/retained-tables";
import { qualityRecords } from "~/server/generic/data-quality/repo/builders";
import { present } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const loadProjectQualityRecords = qualityRecords("project", project, {
  kind: project.kind,
  status: project.status,
  startDate: project.startDate,
  endDate: project.endDate,
});

/** Bump when the rules or their declared scoring metadata change. */
const PROJECT_QUALITY_RULES_VERSION = 2;

type ProjectDate = Date | string | null;

const dateValue = (value: Exclude<ProjectDate, null>) =>
  value instanceof Date ? value.getTime() : Date.parse(value);

export const projectChecks = defineStoredEntityChecks({
  entity: "project",
  table: project,
  rulesVersion: PROJECT_QUALITY_RULES_VERSION,
  load: loadProjectQualityRecords,
  checks: {
    project_display_image: { pass: { hasDisplayImage: true } },
    project_kind: { pass: { kind: present } },
    // Planning and not-started projects have no actual start to record.
    project_start_date: {
      when: { status: ["in_progress", "done"] },
      pass: { startDate: present },
    },
    project_end_date: { when: { status: "done" }, pass: { endDate: present } },
    project_date_order: {
      when: { startDate: present, endDate: present },
      pass: {
        custom: {
          label: "end date on or after start date",
          test: (r) => dateValue(r.endDate!) >= dateValue(r.startDate!),
        },
      },
    },
  },
});
