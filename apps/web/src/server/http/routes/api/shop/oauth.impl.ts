import { getErrorMessage } from "@cubby/shared";

import { APP_ORIGIN } from "~/lib/auth-constants";
import type { HttpRouteHandlers } from "~/lib/http/route-handler";
import { getAppOrigin } from "~/server/cf-env";
import { memberShopAccount } from "~/server/domains/shop/operations/member-account";
import { SHOP_ISSUER } from "~/server/domains/shop/policy/oauth";
import { AppError } from "~/server/errors/app-error";
import {
  authenticate,
  BROWSER_AUTH,
  isChallenge,
} from "~/server/http/authenticate";

const cookieName = "shop_oauth_state";
export function oauthHandler(
  start: boolean,
  ports: {
    authenticate: typeof authenticate;
    account: typeof memberShopAccount;
  } = { authenticate, account: memberShopAccount },
): HttpRouteHandlers<Record<never, never>, "GET"> {
  return {
    GET: async ({ request }) => {
      const principal = await ports.authenticate(request, BROWSER_AUTH);
      const headers = new Headers(
        isChallenge(principal) ? undefined : principal.responseHeaders,
      );
      headers.set("Cache-Control", "private, no-store");
      headers.set("Referrer-Policy", "no-referrer");
      if (isChallenge(principal))
        return Response.json(
          { error: principal.message },
          { status: principal.status, headers },
        );
      const origin = new URL(getAppOrigin() ?? APP_ORIGIN).origin;
      const cookie = (state: string, age: number) =>
        `${cookieName}=${state}; Path=/api/shop/oauth/callback; HttpOnly; SameSite=Lax; Max-Age=${age}${origin.startsWith("https:") ? "; Secure" : ""}`;
      try {
        const account = await ports.account(principal.context);
        if (start) {
          const url = new URL(await account.startCimd(origin));
          headers.append(
            "Set-Cookie",
            cookie(url.searchParams.get("state")!, 600),
          );
          headers.set("Location", url.href);
        } else {
          const params = new URL(request.url).searchParams;
          const state = params.get("state");
          const code = params.get("code");
          const bound = request.headers
            .get("Cookie")
            ?.split(";")
            .map((item) => item.trim())
            .includes(`${cookieName}=${state}`);
          headers.append("Set-Cookie", cookie("", 0));
          if (
            !bound ||
            !state ||
            (params.has("iss") && params.get("iss") !== SHOP_ISSUER)
          )
            throw new Error("Shop sign-in expired. Start again in Settings.");
          await account.finishCimd(state, code);
          headers.set("Location", new URL("/settings#shop", origin).href);
        }
        return new Response(null, { status: 302, headers });
      } catch (error) {
        return Response.json(
          { error: getErrorMessage(error) },
          {
            status:
              error instanceof AppError && error.code === "FORBIDDEN"
                ? 403
                : 400,
            headers,
          },
        );
      }
    },
  };
}
