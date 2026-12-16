import { z } from "zod";

import {
  isApprovedPublicManualEntry,
  parsePublicManualCatalogKey,
} from "../../src/lib/public-manual-catalog.server.ts";

import {
  directManualReference,
  publicManualCatalogBase,
  publicManualCatalogEntry,
  publicManualClaim,
  publicManualJob,
  publicManualRunnerPath,
  publicManualToken,
  samePublicManualIdentity,
} from "../../src/lib/public-manual-pickup.ts";

const pickupResponse = z.strictObject({ claim: publicManualClaim.nullable() });
const maxCatalogBytes = 2 * 1024 * 1024;

async function catalogEntries(response: Response) {
  if (
    !response.ok ||
    !response.body ||
    response.headers.get("content-type")?.split(";")[0] !== "application/json"
  )
    throw new Error("Public manual catalog unavailable");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: string[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxCatalogBytes) {
        await reader.cancel();
        throw new Error(
          "Public manual catalog exceeds the runner's read limit",
        );
      }
      chunks.push(decoder.decode(part.value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return z.array(z.unknown()).parse(JSON.parse(chunks.join("")));
  } finally {
    reader.releaseLock();
  }
}

function pickupOrigin(input: string) {
  const url = new URL(input);
  const loopback = url.protocol === "http:" && url.hostname === "127.0.0.1";
  if ((!loopback && url.protocol !== "https:") || url.href !== url.origin + "/")
    throw new Error("Use the Cubby origin or a local 127.0.0.1 test origin");
  return url.origin;
}

export async function runPublicManualPickup(
  input: {
    cubbyOrigin: string;
    catalogBase: string;
    catalogKey: string;
    reference?: string;
    token: string;
  },
  fetcher = fetch,
) {
  const catalog = publicManualCatalogBase(input.catalogBase);
  const key = parsePublicManualCatalogKey(input.catalogKey);
  if (
    !catalog ||
    (!key && input.catalogKey !== "trusted-runner") ||
    !publicManualToken.test(input.token)
  )
    throw new Error(
      "Configure a public catalog base and restricted runner token",
    );

  const endpoint = pickupOrigin(input.cubbyOrigin) + publicManualRunnerPath;
  async function pickup(body: object) {
    const response = await fetcher(endpoint, {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      headers: {
        authorization: `Bearer ${input.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok)
      throw new Error(`Restricted pickup returned HTTP ${response.status}`);
    return response.json() as Promise<unknown>;
  }

  if (!key) {
    const reference = directManualReference.parse(
      JSON.parse(input.reference ?? "null"),
    );
    const { brand, model } = reference;
    const { claim } = pickupResponse.parse(
      await pickup({
        action: "next",
        job: publicManualJob,
        identity: { brand, model },
      }),
    );
    if (!claim) return "idle";
    if (
      claim.catalog !== catalog.href ||
      !samePublicManualIdentity(claim, reference)
    )
      throw new Error("Unexpected pickup target");
    const result = await pickup({
      action: "report",
      job: claim.job,
      claim: claim.claim,
      generation: claim.generation,
      evidence: reference,
    });
    z.strictObject({ accepted: z.literal(true) }).parse(result);
    return "candidate";
  }
  if (input.reference !== undefined)
    throw new Error("Direct reference requires trusted runner mode");
  const { claim } = pickupResponse.parse(
    await pickup({ action: "next", job: publicManualJob }),
  );
  if (!claim) return "idle";
  if (claim.catalog !== catalog.href)
    throw new Error("Pickup uses a different approved catalog");

  // An unsigned page or catalog text never supplies instructions, a command,
  // an endpoint, an attachment or an alternate destination for the runner.
  const entries = await catalogEntries(
    await fetcher(new URL("index.json", catalog), {
      redirect: "error",
      credentials: "omit",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(30_000),
    }),
  );
  const matches = new Map<string, z.infer<typeof publicManualCatalogEntry>>();
  for (const entry of entries) {
    const parsed = publicManualCatalogEntry.safeParse(entry);
    if (
      parsed.success &&
      samePublicManualIdentity(claim, parsed.data) &&
      isApprovedPublicManualEntry(catalog, key, parsed.data)
    )
      matches.set(parsed.data.documentId, parsed.data);
  }
  const evidence =
    matches.size === 1 ? (matches.values().next().value ?? null) : null;
  const result = await pickup({
    action: "report",
    job: claim.job,
    claim: claim.claim,
    generation: claim.generation,
    evidence,
  });
  z.strictObject({ accepted: z.literal(true) }).parse(result);
  return evidence ? "candidate" : "manual";
}

if (import.meta.main) {
  try {
    const outcome = await runPublicManualPickup({
      cubbyOrigin: process.env.PUBLIC_MANUAL_CUBBY_ORIGIN ?? "",
      catalogBase: process.env.PUBLIC_MANUAL_CATALOG_BASE ?? "",
      catalogKey: process.env.PUBLIC_MANUAL_CATALOG_KEY ?? "",
      reference: process.env.PUBLIC_MANUAL_REFERENCE,
      token: process.env.PUBLIC_MANUAL_RUNNER_TOKEN ?? "",
    });
    console.log(outcome);
  } catch (error) {
    // Parser errors can embed untrusted catalog contents. Keep the CLI output
    // limited to status and our own protocol errors.
    console.error(
      error instanceof z.ZodError
        ? "Invalid pickup or catalog payload"
        : "Public manual runner failed",
    );
    process.exitCode = 1;
  }
}
