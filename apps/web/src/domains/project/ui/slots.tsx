import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";

import { ProjectScheduleDetail } from "./project-schedule";

export const ProjectSchedule: DetailSlotComponent<"project"> = ({
  record: project,
}) => <ProjectScheduleDetail projectId={project.id} name={project.name} />;
