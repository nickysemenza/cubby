import { createDefaultCoachingService } from "~/domains/coaching/server/service/coaching.service";
import { plotContract } from "~/domains/plot/plot.contract";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import { executePlotQuery, getPlotCatalog } from "./engine";
import { executePlotEvents } from "./events";
import { executePlotExpenseRows } from "./expense-rows";
import { executePlotOutings } from "./outings";
import { executePlotRankings } from "./rankings";
import { executePlotShipmentRows } from "./shipment-rows";
import { executePlotSparklines } from "./sparklines";

export const plotHandlers = implementOperationDomain(plotContract, {
  outings: executePlotOutings,
  expenseRows: executePlotExpenseRows,
  rankings: executePlotRankings,
  events: executePlotEvents,
  shipmentRows: executePlotShipmentRows,
  sparklines: executePlotSparklines,
  catalog: (context, input) => getPlotCatalog(context, input),
  query: (context, input) =>
    executePlotQuery(context, input, {
      loadCoachingOverview: (actor, req) =>
        createDefaultCoachingService(
          context.db,
          context.usdaClient,
        ).getOverview(actor, req),
    }),
});
