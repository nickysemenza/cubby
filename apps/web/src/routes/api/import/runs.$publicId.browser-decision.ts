import {
  browserApprovalDecisionInput,
  browserInterventionDecisionInput,
  browserUndoDecisionInput,
} from "@cubby/schemas/browser-repair";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import {
  createRequestContext,
  requireActor,
} from "~/server/http/request-context";

const decisionRequestSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("approval"),
    payload: browserApprovalDecisionInput,
  }),
  z.object({
    kind: z.literal("intervention"),
    taskId: z.string().trim().min(1).max(256),
    payload: browserInterventionDecisionInput,
  }),
  z.object({
    kind: z.literal("undo"),
    payload: browserUndoDecisionInput,
  }),
]);

export const Route = createFileRoute(
  "/api/import/runs/$publicId/browser-decision",
)({
  server: {
    handlers: {
      POST: async ({ request, params }) => {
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
        const parsed = decisionRequestSchema.safeParse(
          await request.json().catch(() => null),
        );
        if (!parsed.success) {
          return Response.json(
            { error: parsed.error.message },
            { status: 400 },
          );
        }
        const {
          decideBrowserRepairProposal,
          respondBrowserIntervention,
          undoBrowserRepairProposal,
        } =
          await import("~/domains/retailer-capture/server/operations/browser-repair");
        if (parsed.data.kind === "approval") {
          const result = await decideBrowserRepairProposal(
            context.db,
            { userId: context.auth.userId },
            party,
            params.publicId,
            parsed.data.payload,
          );
          return Response.json(result, { status: 200 });
        }
        if (parsed.data.kind === "undo") {
          const result = await undoBrowserRepairProposal(
            context.db,
            { userId: context.auth.userId },
            party,
            params.publicId,
            parsed.data.payload,
          );
          return Response.json(result, { status: 200 });
        }
        const result = await respondBrowserIntervention(
          context.db,
          { userId: context.auth.userId },
          party,
          params.publicId,
          parsed.data.taskId,
          parsed.data.payload,
        );
        return Response.json(result, { status: 200 });
      },
    },
  },
});
