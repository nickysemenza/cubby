import {
  CAPTURE_CONNECTION_PREFIX,
  CAPTURE_TOKEN_PATTERN,
} from "@cubby/schemas/retailer-intake";
import { decodeBase64UrlText, encodeBase64Url } from "@cubby/shared/base64";
import { sha256Hex } from "@cubby/shared/sha256";

/** 32 random bytes; only the SHA-256 is stored. */
export function mintCaptureToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `cct_${encodeBase64Url(bytes)}`;
}

export const captureTokenHash = (token: string) => sha256Hex(token);

/** The capture token an `Authorization: CubbyCapture <token>` header carries. */
export function presentedCaptureToken(headers: Headers): string | null {
  const match = /^CubbyCapture (\S+)$/u.exec(
    headers.get("authorization") ?? "",
  );
  const token = match?.[1];
  return token && CAPTURE_TOKEN_PATTERN.test(token) ? token : null;
}

export function connectionCode(origin: string, token: string): string {
  return [CAPTURE_CONNECTION_PREFIX, encodeBase64Url(origin), token].join(".");
}

export function parseConnectionCode(
  code: string,
): { origin: string; token: string } | null {
  const [prefix, encodedOrigin, token, ...rest] = code.trim().split(".");
  if (
    prefix !== CAPTURE_CONNECTION_PREFIX ||
    !encodedOrigin ||
    !token ||
    rest.length > 0 ||
    !CAPTURE_TOKEN_PATTERN.test(token)
  )
    return null;
  try {
    const origin = new URL(decodeBase64UrlText(encodedOrigin)).origin;
    return { origin, token };
  } catch {
    return null;
  }
}
