import { projectSchemaBindings } from "~/entity/generated/entity-schema-bindings.project.gen";
import {
  asActor,
  defineRepository,
} from "~/server/entity-kernel/repo/repository";

import { createProject, updateProject } from "./crud";
import { projectScaffold } from "./lookup";

export const projectRepository = defineRepository("project", {
  schemas: projectSchemaBindings,
  scaffold: projectScaffold,
  create: asActor(createProject.read),
  update: asActor(updateProject.read),
});
