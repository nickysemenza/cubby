import { entitySchema } from "@cubby/schemas/entity";
import { createFileRoute, notFound } from "@tanstack/react-router";

import { EntitySchemaPage } from "#web/route-page/system/ui/pages/entity-schema-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/system/schema_/$entity")({
  params: {
    parse: (params) => {
      const entity = entitySchema.safeParse(params.entity);
      // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
      if (!entity.success) throw notFound();
      return { entity: entity.data };
    },
    stringify: (params) => params,
  },
  component: EntitySchemaPage,
  head: ({ params }) => ({
    meta: [{ title: pageTitle(`${params.entity} schema`) }],
  }),
});
