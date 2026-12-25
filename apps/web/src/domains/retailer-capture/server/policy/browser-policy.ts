import { normalizeBrowserDomain } from "@cubby/schemas/browser-companion";
import type { EvidenceRoute } from "@cubby/schemas/data-sources";
import { sha256Hex } from "@cubby/schemas/values/sha256";

const CUBBY_FORBIDDEN_HOSTS = new Set([
  "cubby.nickysemenza.com",
  "localhost",
  "127.0.0.1",
]);

export function isForbiddenBrowserHost(host: string): boolean {
  const normalized = normalizeBrowserDomain(host);
  if (!normalized) return true;
  if (CUBBY_FORBIDDEN_HOSTS.has(normalized)) return true;
  if (normalized.endsWith(".localhost")) return true;
  return false;
}

/** Starts the task of a page a member's own agent asked for, not Pi. */
export const MEMBER_COMMAND = "member:";

export const isMemberCommand = (piTaskId: string) =>
  piTaskId.startsWith(MEMBER_COMMAND);

/** The task of a page the member's own Capture press sent along. */
export const SEED_COMMAND = "seed";

/** Who had a command's page read. Null when the command is not on record. */
export function pageRouteOf(piTaskId: string | null): EvidenceRoute | null {
  if (piTaskId === null) return null;
  if (piTaskId === SEED_COMMAND) return "browser_capture";
  return isMemberCommand(piTaskId) ? "agent_page" : "pi_browser_read";
}

/** Stable weak ETag over a JSON-serializable config body. */
export async function configEtag(body: unknown): Promise<string> {
  return `W/"${(await sha256Hex(JSON.stringify(body))).slice(0, 32)}"`;
}

/** Whether an `If-None-Match` header names this ETag. */
export function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  const bare = (value: string) => value.trim().replace(/^W\//u, "");
  return header
    .split(",")
    .some(
      (candidate) => candidate.trim() === "*" || bare(candidate) === bare(etag),
    );
}

/** The domains a Vendor's recorded website and browser domains name. */
export function vendorDomainsOf(vendor: {
  website: string | null;
  browserDomains: readonly string[] | null;
}): string[] {
  return [
    ...new Set(
      [...(vendor.browserDomains ?? []), vendor.website ?? ""].flatMap(
        (value) => {
          const domain = value ? normalizeBrowserDomain(value) : null;
          return domain ? [domain] : [];
        },
      ),
    ),
  ].sort();
}

// A short, non-authorizing reference distinguishes profiles with the same
// platform label. Re-registering a profile gets a new reference.
export async function browserDisplayLabel(grant: {
  id: string;
  deviceLabel: string;
}) {
  const tag = (await sha256Hex("browser-display:" + grant.id))
    .slice(0, 8)
    .toUpperCase();
  return browserBaseLabel(grant.deviceLabel) + " #" + tag;
}

// Older clients echo their last display label when registering again.
export function browserBaseLabel(label: string) {
  return label.replace(/ #[A-F0-9]{8}$/u, "");
}
