import { imageShortcode } from "@cubby/schemas/identifiers";

import { importRunMember } from "~/server/http/import-run-member";
import type { ServerRouteHandlers } from "~/server/http/routes/route-types";

export const handlers: ServerRouteHandlers<"/api/import/runs/$publicId/staged-image/$imageId"> =
  {
    GET: async ({ request, params }) => {
      const member = await importRunMember(request);
      if (member instanceof Response) return member;
      const { context, party } = member;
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
  };
