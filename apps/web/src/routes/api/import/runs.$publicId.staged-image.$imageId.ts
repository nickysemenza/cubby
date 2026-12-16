import { imageShortcode } from "@cubby/schemas/identifiers";
import { createFileRoute } from "@tanstack/react-router";

import {
  createRequestContext,
  requireActor,
} from "~/server/http/request-context";

export const Route = createFileRoute(
  "/api/import/runs/$publicId/staged-image/$imageId",
)({
  server: {
    handlers: {
      GET: async ({ request, params }) => {
        const context = requireActor(
          await createRequestContext({ headers: request.headers }),
        );
        const party = await context.currentParty();
        if (!party) {
          return new Response("Member identity is required", { status: 403 });
        }
        const parsedKey = imageShortcode.safeParse(params.imageId);
        if (!parsedKey.success) {
          return new Response("Invalid image identifier", { status: 400 });
        }
        const { loadAuthorizedStagedImageBytes } =
          await import("~/domains/retailer-capture/server/operations/browser-repair");
        const bytes = await loadAuthorizedStagedImageBytes(
          context.db,
          { userId: context.auth.userId },
          party,
          params.publicId,
          parsedKey.data,
        );
        if (!bytes) {
          return new Response("Staged image not found", { status: 404 });
        }
        return new Response(bytes.body, {
          status: 200,
          headers: {
            "content-type": bytes.contentType,
            "cache-control": "private, no-store",
            "x-content-type-options": "nosniff",
          },
        });
      },
    },
  },
});
