import {
  createProject,
  deleteProjects,
  updateProject,
} from "~/domains/project/server/repo/crud";
import { projectScaffold } from "~/domains/project/server/repo/lookup";
import { projectSchemaBindings } from "~/entity/generated/entity-schema-bindings.project.gen";
import {
  asActor,
  defineRepository,
} from "~/server/entity-kernel/repo/repository";
import { DECLARED_EDGE_DELETE_POLICIES } from "~/server/generated/declared-edges.gen";

export const projectRepository = defineRepository("project", {
  schemas: projectSchemaBindings,
  lifecycle: { delete: DECLARED_EDGE_DELETE_POLICIES.project },
  scaffold: projectScaffold,
  create: asActor(createProject),
  update: asActor(updateProject),
  delete: asActor(deleteProjects),
});
