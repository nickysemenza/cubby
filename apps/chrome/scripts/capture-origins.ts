/** Parse the canonical HTTPS origins used by direct builds and release packaging. */
export function parseCaptureOrigins(value: string): URL[] {
  return value
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean)
    .map((origin) => {
      const url = URL.parse(origin);
      if (!url || url.origin !== origin)
        throw new Error(`CUBBY_CAPTURE_ORIGINS: ${origin} is not an origin`);
      if (url.protocol !== "https:")
        throw new Error(`CUBBY_CAPTURE_ORIGINS: ${origin} is not https`);
      return url;
    });
}
