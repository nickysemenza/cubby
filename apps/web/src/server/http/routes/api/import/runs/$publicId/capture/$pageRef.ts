import { runShortcode } from "@cubby/schemas/purchase-import";

import { importRunMember } from "~/server/http/import-run-member";
import type { ServerRouteHandlers } from "~/server/http/routes/route-types";

const headers = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};
export const handlers: ServerRouteHandlers<"/api/import/runs/$publicId/capture/$pageRef"> =
  {
    GET: async ({ request, params }) => {
      const member = await importRunMember(request);
      if (member instanceof Response) return member;
      const { context, party } = member;
      const id = runShortcode.safeParse(params.publicId);
      if (!id.success || !/^page_[a-f0-9]{32}$/u.test(params.pageRef))
        return new Response(null, { status: 400, headers });
      const { readCaptureExchange } =
        await import("~/domains/retailer-capture/server/repo/browser-repair-state");
      const data = await readCaptureExchange(
        context.db,
        { userId: context.auth.userId, ledgerPartyId: party.id },
        id.data,
        params.pageRef,
      );
      return data
        ? Response.json(data, { headers })
        : new Response(null, { status: 404, headers });
    },
  };
