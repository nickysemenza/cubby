import { BROWSER_COMPANION_BUILT_IN_DENIED_DOMAINS } from "@cubby/schemas/browser-companion";

import { browserCompanionContract } from "~/contracts/browser-companion.contract";
import { APP_ORIGIN } from "~/lib/auth-constants";
import { createAppError } from "~/server/errors/app-error";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import {
  captureTokenHash,
  connectionCode,
  mintCaptureToken,
} from "../policy/capture-token";
import { listHandoffs, resumeHandoff } from "../repo/coordination";
import {
  grantSummary,
  insertMemberGrant,
  revokeMemberGrant,
} from "../repo/grants";
import { readMemberPolicies } from "../repo/member-policies";
import { readMemberSettings, updateMemberSettings } from "../repo/settings";
import { directCaptureMember, readCaptureMember } from "./session-member";

/**
 * The Cubby origin a connection code points the extension at: the host this
 * request addressed, so local dev and preview deploys hand out codes for
 * themselves.
 */
function requestAppOrigin(headers: Headers): string {
  const host = headers.get("x-forwarded-host") ?? headers.get("host");
  if (!host) return APP_ORIGIN;
  const protocol =
    headers.get("x-forwarded-proto") ??
    (/^(localhost|127\.0\.0\.1)(:|$)/u.test(host) ? "http" : "https");
  const candidate = `${protocol}://${host}`;
  return URL.canParse(candidate) ? new URL(candidate).origin : APP_ORIGIN;
}

export const browserCompanionHandlers = implementOperationDomain(
  browserCompanionContract,
  {
    overview: async (context) => {
      const member = await readCaptureMember(context);
      const settings = await readMemberSettings(context.db, member);
      const [{ grants, policies }, handoffs] = await Promise.all([
        readMemberPolicies(context.db, member, settings),
        listHandoffs(context.db, member),
      ]);
      return {
        settings,
        builtInDeniedDomains: [...BROWSER_COMPANION_BUILT_IN_DENIED_DOMAINS],
        grants: grants.map(grantSummary),
        vendorAccounts: policies,
        handoffs,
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
    listHandoffs: async (context) => ({
      handoffs: await listHandoffs(
        context.db,
        await readCaptureMember(context),
      ),
    }),
    resumeHandoff: async (context, input) => {
      const member = await directCaptureMember(context);
      if (!(await resumeHandoff(context.db, member, input.coordinationId)))
        throw createAppError(
          "BROWSER_HANDOFF_NOT_FOUND",
          "No open handoff with that id.",
        );
      return { resumed: true };
    },
  },
);
