/** Pinned Chrome extension ID (`apps/chrome/manifest.json` `key`). */
export const PINNED_CHROME_EXTENSION_ORIGIN =
  "chrome-extension://cpeohldannbiblflkbicnleahmbofmbk";
function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]"
  );
}

export function isCaptureExtensionOrigin(request: Request) {
  const origin = request.headers.get("origin");
  return (
    origin === PINNED_CHROME_EXTENSION_ORIGIN ||
    (!!origin &&
      isLoopbackHost(new URL(request.url).hostname) &&
      /^chrome-extension:\/\/[a-p]{32}$/u.test(origin))
  );
}
