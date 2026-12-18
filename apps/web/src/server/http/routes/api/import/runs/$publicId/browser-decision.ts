import {
  browserApprovalDecisionInput,
  browserInterventionDecisionInput,
  browserUndoDecisionInput,
} from "@cubby/schemas/browser-repair";
import { runShortcode } from "@cubby/schemas/purchase-import";
import { z } from "zod";

import { AppError } from "~/server/errors/app-error";
import { importRunMember } from "~/server/http/import-run-member";
import type { ServerRouteHandlers } from "~/server/http/routes/route-types";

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

export const handlers: ServerRouteHandlers<"/api/import/runs/$publicId/browser-decision"> =
  {
    POST: async ({ request, params }) => {
      const member = await importRunMember(request);
      if (member instanceof Response) return member;
      const { context, party } = member;
      const id = runShortcode.safeParse(params.publicId);
      const headers = { "Cache-Control": "private, no-store" };
      if (!id.success)
        return Response.json(
          { error: "Invalid run identifier" },
          { status: 400, headers },
        );
      const parsed = decisionRequestSchema.safeParse(
        await request.json().catch(() => null),
      );
      if (!parsed.success) {
        return Response.json(
          { error: parsed.error.message },
          { status: 400, headers },
        );
      }
      const {
        decideBrowserRepairProposal,
        respondBrowserIntervention,
        undoBrowserRepairProposal,
      } =
        await import("~/domains/retailer-capture/server/operations/browser-repair");
      try {
        if (parsed.data.kind === "approval") {
          const result = await decideBrowserRepairProposal(
            context.db,
            { userId: context.auth.userId },
            party,
            id.data,
            parsed.data.payload,
          );
          return Response.json(result, { status: 200, headers });
        }
        if (parsed.data.kind === "undo") {
          const result = await undoBrowserRepairProposal(
            context.db,
            { userId: context.auth.userId },
            party,
            id.data,
            parsed.data.payload,
          );
          return Response.json(result, { status: 200, headers });
        }
        const result = await respondBrowserIntervention(
          context.db,
          { userId: context.auth.userId },
          party,
          id.data,
          parsed.data.taskId,
          parsed.data.payload,
        );
        return Response.json(result, { status: 200, headers });
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        if (error.reason === "FOREIGN_ORIGIN")
          return Response.json(
            { error: "Run is unavailable" },
            { status: 403, headers },
          );
        if (error.reason === "OPERATION_KIND_UNSUPPORTED")
          return Response.json(
            { error: "Invalid decision" },
            { status: 400, headers },
          );
        if (error.reason === "RUN_CONTROL_REFUSED")
          return Response.json(
            { error: error.message },
            { status: 409, headers },
          );
        throw error;
      }
    },
  };
