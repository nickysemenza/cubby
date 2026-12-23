import {
  DEFAULT_BROWSER_COMPANION_SETTINGS,
  isDeniedBrowserHost,
  normalizeBrowserDomain,
  type BrowserCompanionSettings,
} from "@cubby/schemas/browser-companion";
import { sha256Hex } from "@cubby/schemas/values/sha256";

/** A stored settings row, or none: a missing row reads as the defaults. */
export type SettingsRow = Partial<BrowserCompanionSettings> | null | undefined;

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

const domainList = (values: unknown): string[] =>
  Array.isArray(values)
    ? [
        ...new Set(
          values.flatMap((value) => {
            const domain =
              typeof value === "string" ? normalizeBrowserDomain(value) : null;
            return domain ? [domain] : [];
          }),
        ),
      ].sort()
    : [];

/** The member's normalized Browser Companion settings. */
export function resolveBrowserSettings(
  row: SettingsRow,
): BrowserCompanionSettings {
  const merged = { ...DEFAULT_BROWSER_COMPANION_SETTINGS, ...row };
  return {
    deniedDomains: domainList(merged.deniedDomains),
  };
}

/** The member's own denied domains, sorted and deduplicated. */
export function effectiveDeniedDomains(
  settings: BrowserCompanionSettings,
): string[] {
  return [...new Set(settings.deniedDomains)].sort();
}

/** Whether a page host is valid and not excluded by the member's denied list. */
export function isAllowedBrowserHost(
  host: string,
  settings: BrowserCompanionSettings,
): boolean {
  const normalized = normalizeBrowserDomain(host);
  if (!normalized) return false;
  return !isDeniedBrowserHost(normalized, effectiveDeniedDomains(settings));
}

const ADDRESS = /https?:\/\/([a-z\d-]+(?:\.[a-z\d-]+)*)[^\s"'\\<>`)\]]*/giu;

const isBlockedSite = (host: string, settings: BrowserCompanionSettings) =>
  normalizeBrowserDomain(host) !== null &&
  !isAllowedBrowserHost(host, settings);

/**
 * Whether anything in `value` is an address at a site its member blocks now.
 * What a Run stored about a page stays stored. Every reader that shows it to
 * the member asks this first, so blocking a site also hides what was read there.
 */
export function namesBlockedSite(
  value: unknown,
  settings: BrowserCompanionSettings,
): boolean {
  if (!settings.deniedDomains.length) return false;
  const text = JSON.stringify(value) ?? "";
  return [...text.matchAll(ADDRESS)].some(([, host]) =>
    isBlockedSite(host!, settings),
  );
}

/** `value` with each such address replaced by one that leads nowhere, for a
 * record that has to stay, such as a change the member can undo. */
export const maskBlockedSites = <T>(
  value: T,
  settings: BrowserCompanionSettings,
): T =>
  namesBlockedSite(value, settings)
    ? (JSON.parse(
        JSON.stringify(value).replace(ADDRESS, (address, host: string) =>
          isBlockedSite(host, settings) ? "https://blocked.invalid/" : address,
        ),
      ) as T)
    : value;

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
