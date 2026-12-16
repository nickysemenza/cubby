import { plotContract } from "~/domains/plot/plot.contract";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import { executePlotQuery, getPlotCatalog } from "~/server/plot/engine";

export const plotHandlers = implementOperationDomain(plotContract, {
  catalog: (context, input) => getPlotCatalog(context, input),
  query: (context, input) => executePlotQuery(context, input),
});
