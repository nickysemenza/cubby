import { GET } from "~/server/http/apple-app-site-association";
import type { ServerRouteHandlers } from "~/server/http/routes/route-types";

// Apple universal links: iOS/macOS fetch this unauthenticated, unversioned
// path over HTTPS before opening a `cubby.nickysemenza.com/<SHORTCODE>` link
// from a printed label QR code, to decide whether to hand it to the native
// app instead of Safari.

export const handlers: ServerRouteHandlers<"/.well-known/apple-app-site-association"> =
  {
    GET,
  };
