import { createFileRoute } from "@tanstack/react-router";

import { movedEntityRoute } from "~/entity/routing/moved-entity-route";

export const Route = createFileRoute("/_authenticated/plants/$")(
  movedEntityRoute("plants", "plant"),
);
