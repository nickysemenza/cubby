import { cookbookContract } from "~/domains/cookbook/cookbook.contract";
import { listCookbooks } from "~/domains/cookbook/server/repo/cookbook";
import { readPublicEntityRows } from "~/server/generic/derived/service/public-read";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const cookbookHandlers = implementOperationDomain(cookbookContract, {
  list: async (context) =>
    readPublicEntityRows({
      db: context.db,
      entity: "cookbook",
      projection: "output",
      rows: await listCookbooks(context.db),
    }),
});
