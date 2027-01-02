import { Buffer } from "node:buffer";

const BASE64URL_PART = /^[A-Za-z0-9_-]+$/u;
const JWKS_CACHE_MAX_AGE_MS = 10 * 60_000;
const JWKS_COOLDOWN_MS = 30_000;

interface JwkKey extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
  kty?: string;
  crv?: string;
}

type SupportedAlg =
  | "RS256"
  | "RS384"
  | "RS512"
  | "PS256"
  | "PS384"
  | "PS512"
  | "ES256"
  | "ES384"
  | "ES512";

const ALGORITHM_PARAMS: Record<
  SupportedAlg,
  {
    kty: "RSA" | "EC";
    crv?: string;
    importParams: RsaHashedImportParams | EcKeyImportParams;
    verifyParams: AlgorithmIdentifier | RsaPssParams | EcdsaParams;
  }
> = {
  RS256: {
    kty: "RSA",
    importParams: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    verifyParams: { name: "RSASSA-PKCS1-v1_5" },
  },
  RS384: {
    kty: "RSA",
    importParams: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-384" },
    verifyParams: { name: "RSASSA-PKCS1-v1_5" },
  },
  RS512: {
    kty: "RSA",
    importParams: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-512" },
    verifyParams: { name: "RSASSA-PKCS1-v1_5" },
  },
  PS256: {
    kty: "RSA",
    importParams: { name: "RSA-PSS", hash: "SHA-256" },
    verifyParams: { name: "RSA-PSS", saltLength: 32 },
  },
  PS384: {
    kty: "RSA",
    importParams: { name: "RSA-PSS", hash: "SHA-384" },
    verifyParams: { name: "RSA-PSS", saltLength: 48 },
  },
  PS512: {
    kty: "RSA",
    importParams: { name: "RSA-PSS", hash: "SHA-512" },
    verifyParams: { name: "RSA-PSS", saltLength: 64 },
  },
  ES256: {
    kty: "EC",
    crv: "P-256",
    importParams: { name: "ECDSA", namedCurve: "P-256" },
    verifyParams: { name: "ECDSA", hash: "SHA-256" },
  },
  ES384: {
    kty: "EC",
    crv: "P-384",
    importParams: { name: "ECDSA", namedCurve: "P-384" },
    verifyParams: { name: "ECDSA", hash: "SHA-384" },
  },
  ES512: {
    kty: "EC",
    crv: "P-521",
    importParams: { name: "ECDSA", namedCurve: "P-521" },
    verifyParams: { name: "ECDSA", hash: "SHA-512" },
  },
};

function isSupportedAlg(alg: unknown): alg is SupportedAlg {
  return typeof alg === "string" && Object.hasOwn(ALGORITHM_PARAMS, alg);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function decodeBase64UrlJson(part: string): Record<string, unknown> {
  if (!BASE64URL_PART.test(part)) throw new Error("Invalid JWT encoding");
  const parsed: unknown = JSON.parse(
    Buffer.from(part, "base64url").toString("utf8"),
  );
  if (!isRecord(parsed)) {
    throw new Error("Invalid JWT JSON segment");
  }
  return parsed;
}

function matchesJwk(
  jwk: JwkKey,
  alg: SupportedAlg,
  kid: string | undefined,
): boolean {
  const spec = ALGORITHM_PARAMS[alg];
  if (jwk.kty !== spec.kty) return false;
  if (spec.crv && jwk.crv !== spec.crv) return false;
  if (jwk.use !== undefined && jwk.use !== "sig") return false;
  if (jwk.alg !== undefined && jwk.alg !== alg) return false;
  if (kid !== undefined && jwk.kid !== kid) return false;
  return true;
}

interface VerifyOidcIdTokenOptions {
  issuer: string;
  audience: string;
  requiredClaims: readonly string[];
}

const MIN_RSA_MODULUS_BITS = 2048;

function rsaModulusBits(jwk: JwkKey): number | null {
  if (typeof jwk.n !== "string" || !BASE64URL_PART.test(jwk.n)) return null;
  const bytes = Buffer.from(jwk.n, "base64url");
  let firstNonZero = 0;
  while (firstNonZero < bytes.length && bytes[firstNonZero] === 0) {
    firstNonZero += 1;
  }
  if (firstNonZero === bytes.length) return 0;
  const topByte = bytes[firstNonZero]!;
  const leadingZeroBits = Math.clz32(topByte) - 24;
  return (bytes.length - firstNonZero) * 8 - leadingZeroBits;
}

function parseJwtEnvelope(token: string) {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Invalid JWT format");
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  if (!encodedHeader || !encodedPayload || !encodedSignature) {
    throw new Error("Invalid JWT format");
  }
  if (!BASE64URL_PART.test(encodedSignature)) {
    throw new Error("Invalid JWT signature encoding");
  }
  const header = decodeBase64UrlJson(encodedHeader);
  if (header.crit !== undefined) {
    throw new Error("Unsupported critical JWT header extension");
  }
  if (!isSupportedAlg(header.alg)) {
    throw new Error(`Unsupported JWT algorithm: ${String(header.alg)}`);
  }
  return {
    encodedHeader,
    encodedPayload,
    encodedSignature,
    alg: header.alg,
    kid: typeof header.kid === "string" ? header.kid : undefined,
  };
}

async function verifySignatureAgainstCandidates(params: {
  candidates: readonly JwkKey[];
  alg: keyof typeof ALGORITHM_PARAMS;
  encodedHeader: string;
  encodedPayload: string;
  encodedSignature: string;
}): Promise<void> {
  const { candidates, alg, encodedHeader, encodedPayload, encodedSignature } =
    params;
  const signingInput = new TextEncoder().encode(
    `${encodedHeader}.${encodedPayload}`,
  );
  const sigBuf = Buffer.from(encodedSignature, "base64url");
  const signature = new Uint8Array(
    sigBuf.buffer,
    sigBuf.byteOffset,
    sigBuf.byteLength,
  );
  const spec = ALGORITHM_PARAMS[alg];

  let triedValidCandidate = false;
  let weakRsaError: Error | null = null;
  for (const jwk of candidates) {
    if (jwk.kty === "RSA") {
      const bits = rsaModulusBits(jwk);
      if (bits === null || bits < MIN_RSA_MODULUS_BITS) {
        weakRsaError = new Error(
          `RSA JWK modulus length must be at least ${MIN_RSA_MODULUS_BITS} bits`,
        );
        continue;
      }
    }
    triedValidCandidate = true;
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      spec.importParams,
      false,
      ["verify"],
    );
    const verified = await crypto.subtle.verify(
      spec.verifyParams,
      key,
      signature,
      signingInput,
    );
    if (verified) return;
  }
  if (!triedValidCandidate && weakRsaError) throw weakRsaError;
  throw new Error("ID token signature verification failed");
}

function isFiniteClaimNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validateIdTokenClaims(
  payload: Record<string, unknown>,
  options: VerifyOidcIdTokenOptions,
): void {
  for (const claim of options.requiredClaims) {
    if (payload[claim] === undefined) {
      throw new Error(`ID token missing required claim: ${claim}`);
    }
  }
  if (payload.iss !== options.issuer) {
    throw new Error("ID token issuer mismatch");
  }
  const aud = payload.aud;
  const audValid =
    aud === options.audience ||
    (Array.isArray(aud) && aud.includes(options.audience));
  if (!audValid) {
    throw new Error("ID token audience mismatch");
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (!isFiniteClaimNumber(payload.exp) || nowSeconds >= payload.exp) {
    throw new Error("ID token has expired");
  }
  if (
    payload.nbf !== undefined &&
    (!isFiniteClaimNumber(payload.nbf) || nowSeconds < payload.nbf)
  ) {
    throw new Error("ID token is not yet valid");
  }
  if (payload.iat !== undefined && !isFiniteClaimNumber(payload.iat)) {
    throw new Error("ID token has invalid iat claim");
  }
}

/**
 * Remote JWKS verifier for OIDC ID tokens using WebCrypto `crypto.subtle`.
 * Keeps `jose` off the Cloudflare Worker entry bundle while enforcing strict
 * asymmetric algorithm allowlisting and standard OIDC claim checks.
 */
export function createOidcJwksVerifier(jwksUrl: URL) {
  let cachedKeys: JwkKey[] | null = null;
  let fetchedAt = 0;

  async function loadKeys(force: boolean): Promise<JwkKey[]> {
    const now = Date.now();
    if (!force && cachedKeys && now - fetchedAt < JWKS_CACHE_MAX_AGE_MS) {
      return cachedKeys;
    }
    if (force && cachedKeys && now - fetchedAt < JWKS_COOLDOWN_MS) {
      return cachedKeys;
    }
    // Avoid sharing an in-flight fetch across Cloudflare Worker invocations.
    const response = await fetch(jwksUrl, {
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new Error(`JWKS fetch failed (HTTP ${response.status})`);
    }
    const body: unknown = await response.json();
    if (!isRecord(body) || !Array.isArray(body.keys)) {
      throw new Error("Invalid JWKS response");
    }
    const keys = body.keys.filter((entry): entry is JwkKey => isRecord(entry));
    cachedKeys = keys;
    fetchedAt = Date.now();
    return keys;
  }

  return async function verifyIdToken(
    token: string,
    options: VerifyOidcIdTokenOptions,
  ): Promise<{ payload: Record<string, unknown> }> {
    const { encodedHeader, encodedPayload, encodedSignature, alg, kid } =
      parseJwtEnvelope(token);

    let keys = await loadKeys(false);
    let candidates = keys.filter((jwk) => matchesJwk(jwk, alg, kid));
    if (candidates.length === 0) {
      keys = await loadKeys(true);
      candidates = keys.filter((jwk) => matchesJwk(jwk, alg, kid));
    }
    if (candidates.length === 0) {
      throw new Error("No matching JWK found for ID token");
    }
    if (kid === undefined && candidates.length > 1) {
      throw new Error("Multiple JWKs matched an ID token without kid");
    }

    await verifySignatureAgainstCandidates({
      candidates,
      alg,
      encodedHeader,
      encodedPayload,
      encodedSignature,
    });

    const payload = decodeBase64UrlJson(encodedPayload);
    validateIdTokenClaims(payload, options);
    return { payload };
  };
}
