/**
 * Signs or verifies Cubby Capture release metadata (`latest.json`) with Ed25519.
 *
 * Usage:
 *   # Sign a release manifest (reads PKCS8 PEM from CHROME_RELEASE_SIGNING_KEY):
 *   node scripts/sign-release.ts --sign \
 *     --version 2.72.0.1 \
 *     --commit <40-hex-sha> \
 *     --zip out/cubby-capture-<sha256>.zip \
 *     --out out/latest.json
 *
 *   # Verify a signed latest.json against the committed public key:
 *   node scripts/sign-release.ts --verify out/latest.json
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
} from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";

/** 32-byte raw Ed25519 public key (base64), pinned identically in CubbyCaptureUpdater.swift. */
export const RELEASE_PUBLIC_KEY_BASE64 =
  "g6fXx+d86BsnoXoSG+SnwLqA1dGtaz9JX9MxT4vISL0=";
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export type ReleasePayload = {
  version: string;
  commit: string;
  sha256: string;
  size: number;
  assetName: string;
  minimumUpdaterVersion: number;
};

export type SignedReleaseEnvelope = {
  /** Exact UTF-8 JSON bytes covered by `signature`. */
  payload: string;
  /** Base64 Ed25519 signature over `Buffer.from(payload, "utf8")`. */
  signature: string;
};

function fail(message: string): never {
  console.error(`sign-release: ${message}`);
  process.exit(1);
}

function publicKeyObject() {
  const raw = Buffer.from(RELEASE_PUBLIC_KEY_BASE64, "base64");
  if (raw.length !== 32) fail("pinned Ed25519 public key must be 32 bytes");
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: "der",
    type: "spki",
  });
}

function verifyEnvelope(rawText: string): ReleasePayload {
  const env = JSON.parse(rawText) as Partial<SignedReleaseEnvelope>;
  if (typeof env.payload !== "string" || typeof env.signature !== "string") {
    fail("latest.json missing string payload or signature");
  }
  const ok = verify(
    null,
    Buffer.from(env.payload, "utf8"),
    publicKeyObject(),
    Buffer.from(env.signature, "base64"),
  );
  if (!ok) fail("Ed25519 signature verification failed");
  const parsed = JSON.parse(env.payload) as Partial<ReleasePayload>;
  if (
    typeof parsed.version !== "string" ||
    !/^\d{1,5}(?:\.\d{1,5}){0,3}$/u.test(parsed.version) ||
    typeof parsed.commit !== "string" ||
    !/^[0-9a-f]{40}$/u.test(parsed.commit) ||
    typeof parsed.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/u.test(parsed.sha256) ||
    typeof parsed.size !== "number" ||
    !Number.isSafeInteger(parsed.size) ||
    parsed.size <= 0 ||
    parsed.assetName !== `cubby-capture-${parsed.sha256}.zip` ||
    parsed.minimumUpdaterVersion !== 1
  ) {
    fail("signed payload failed schema validation");
  }
  return parsed as ReleasePayload;
}

function readFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

const args = process.argv.slice(2);
if (args.includes("--verify")) {
  const target = readFlag(args, "--verify");
  if (!target) fail("missing path after --verify");
  const verified = verifyEnvelope(await readFile(target, "utf8"));
  console.log(`verified ${verified.version} (${verified.sha256.slice(0, 12)})`);
  process.exit(0);
}

if (!args.includes("--sign")) {
  fail("expected --sign or --verify");
}

const version = readFlag(args, "--version");
const commit = readFlag(args, "--commit");
const zipPath = readFlag(args, "--zip");
const outPath = readFlag(args, "--out");
if (!version || !commit || !zipPath || !outPath) {
  fail("--sign requires --version, --commit, --zip, and --out");
}

const pemRaw = process.env["CHROME_RELEASE_SIGNING_KEY"]?.trim();
if (!pemRaw) {
  fail("CHROME_RELEASE_SIGNING_KEY env var is required for --sign");
}

const zipBytes = await readFile(zipPath);
const sha256 = createHash("sha256").update(zipBytes).digest("hex");
const expectedAsset = `cubby-capture-${sha256}.zip`;
if (basename(zipPath) !== expectedAsset) {
  fail(`zip filename must be ${expectedAsset}`);
}

const payloadObj: ReleasePayload = {
  assetName: expectedAsset,
  commit,
  minimumUpdaterVersion: 1,
  sha256,
  size: zipBytes.length,
  version,
};
const payload = JSON.stringify(payloadObj);
const privateKey = createPrivateKey({
  key: pemRaw.replace(/\\n/gu, "\n"),
  format: "pem",
});
const signature = sign(null, Buffer.from(payload, "utf8"), privateKey).toString(
  "base64",
);
const envelope: SignedReleaseEnvelope = { payload, signature };
const serialized = JSON.stringify(envelope, null, 2) + "\n";

// Self-verify against the committed public key before writing.
verifyEnvelope(serialized);
await writeFile(outPath, serialized, "utf8");
console.log(`signed ${outPath} (${version}, ${sha256.slice(0, 12)})`);
