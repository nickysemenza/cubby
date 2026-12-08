import { getRouteApi, Link } from "@tanstack/react-router";

import { Page } from "~/entity/page/page";
import { EntitySchemaDetail } from "~/entity/platform/entity-schema-inspector";
import { buttonVariants } from "~/ui/primitives/button";

const route = getRouteApi("/_authenticated/system/schema_/$entity");

export function EntitySchemaPage() {
  const { entity } = route.useParams();
  return (
    <Page
      variant="list"
      listChrome="workbench"
      title="Entity schema"
      bodyGutter="standard"
      actions={
        <Link
          to="/system/schema"
          search={{ entity }}
          className={buttonVariants({ variant: "outline", size: "sm" })}
        >
          Back to schema sheet
        </Link>
      }
    >
      <EntitySchemaDetail entity={entity} />
    </Page>
  );
}
