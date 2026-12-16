import { startPurchaseRepairInput } from "@cubby/schemas/browser-repair";
import { createFileRoute } from "@tanstack/react-router";

import {
  createRequestContext,
  requireActor,
} from "~/server/http/request-context";

export const Route = createFileRoute("/api/import/purchase-repair")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const context = requireActor(
          await createRequestContext({ headers: request.headers }),
        );
        const party = await context.currentParty();
        if (!party) {
          return Response.json(
            { error: "Member identity is required" },
            { status: 403 },
          );
        }
        const parsed = startPurchaseRepairInput.safeParse(
          await request.json().catch(() => null),
        );
        if (!parsed.success) {
          return Response.json(
            { error: parsed.error.message },
            { status: 400 },
          );
        }
        const { startPurchaseRepairRun } =
          await import("~/domains/retailer-capture/server/operations/browser-repair");
        const result = await startPurchaseRepairRun(
          context.db,
          {
            userId: context.auth.userId,
            name: party.name,
            email: null,
          },
          party,
          parsed.data,
        );
        return Response.json(result, { status: 201 });
      },
    },
  },
});
