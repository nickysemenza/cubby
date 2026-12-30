import { captureHandlers } from "~/domains/retailer-capture/server/operations/capture-routes";
import type { ServerRouteHandlers } from "~/server/http/routes/route-types";

export const handlers: ServerRouteHandlers<"/api/capture/research-handoffs/$id/resume"> =
  captureHandlers.researchHandoffResume;
