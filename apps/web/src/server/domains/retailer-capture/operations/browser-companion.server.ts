import { browserCompanionContract } from "~/contracts/browser-companion.contract";
import { APP_ORIGIN } from "~/lib/auth-constants";
import { createAppError } from "~/server/errors/app-error";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import {
  captureTokenHash,
  connectionCode,
  mintCaptureToken,
} from "../policy/capture-token";
import {
  grantSummary,
  insertMemberGrant,
  listMemberGrants,
  revokeMemberGrant,
} from "../repo/grants";
import { readMemberSettings, updateMemberSettings } from "../repo/settings";
import { directCaptureMember, readCaptureMember } from "./session-member";

/**
 * The Cubby origin a connection code points the extension at: the server's
 * own authenticated request origin established by `authenticate.ts` (never
 * trusting forwarded host headers).
 */
function requestAppOrigin(headers: Headers): string {
  const origin = headers.get("origin");
  if (origin && URL.canParse(origin)) {
    const parsed = new URL(origin);
    if (parsed.protocol === "https:" || parsed.protocol === "http:")
      return parsed.origin;
  }
  return APP_ORIGIN;
}

export const browserCompanionHandlers = implementOperationDomain(
  browserCompanionContract,
  {
    overview: async (context) => {
      const member = await readCaptureMember(context);
      const [settings, grants] = await Promise.all([
        readMemberSettings(context.db, member),
        listMemberGrants(context.db, member.userId),
      ]);
      return {
        settings,
        grants: grants.map(grantSummary),
      };
    },
    createGrant: async (context, input) => {
      const member = await directCaptureMember(context);
      const token = mintCaptureToken();
      const grant = await insertMemberGrant(
        context.db,
        member,
        input.deviceLabel,
        await captureTokenHash(token),
      );
      return {
        grant,
        connectionCode: connectionCode(
          requestAppOrigin(context.headers),
          token,
        ),
      };
    },
    revokeGrant: async (context, input) => {
      const member = await directCaptureMember(context);
      if (!(await revokeMemberGrant(context.db, member.userId, input.grantId)))
        throw createAppError(
          "BROWSER_GRANT_NOT_FOUND",
          "No live browser key with that id.",
        );
      return { revoked: true };
    },
    updateSettings: async (context, input) =>
      updateMemberSettings(
        context.db,
        await directCaptureMember(context),
        input,
      ),
  },
);
