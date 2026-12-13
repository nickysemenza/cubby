/**
 * Pages the extension never reads, clips, badges or describes to Cubby.
 *
 * The built-in list covers banks and brokerages, mail, sign-in and OAuth
 * screens, work and internal tools, and healthcare portals. Cubby's
 * `effectiveDeniedDomains` (the member's own list merged with Cubby's) is
 * added on top. Every feature checks `isDeniedUrl` before it runs a script in
 * a tab or sends a URL to Cubby; a page that fails the check is invisible to
 * the extension.
 */
const BUILT_IN_DENIED_DOMAINS = [
  // Banks, cards, brokerages and payment apps.
  "chase.com",
  "bankofamerica.com",
  "wellsfargo.com",
  "citi.com",
  "citibank.com",
  "capitalone.com",
  "usbank.com",
  "pnc.com",
  "tdbank.com",
  "schwab.com",
  "fidelity.com",
  "vanguard.com",
  "americanexpress.com",
  "discover.com",
  "ally.com",
  "sofi.com",
  "marcus.com",
  "synchrony.com",
  "barclaycardus.com",
  "navyfederal.org",
  "etrade.com",
  "robinhood.com",
  "wealthfront.com",
  "betterment.com",
  "coinbase.com",
  "paypal.com",
  "venmo.com",
  "zellepay.com",
  "cash.app",
  "monarchmoney.com",
  "mint.intuit.com",
  "card.apple.com",
  // Mail.
  "mail.google.com",
  "outlook.live.com",
  "outlook.office.com",
  "outlook.office365.com",
  "mail.yahoo.com",
  "mail.aol.com",
  "icloud.com",
  "proton.me",
  "protonmail.com",
  "fastmail.com",
  "hey.com",
  // Sign-in and identity providers.
  "accounts.google.com",
  "login.microsoftonline.com",
  "login.live.com",
  "appleid.apple.com",
  "idmsa.apple.com",
  "okta.com",
  "oktapreview.com",
  "auth0.com",
  "onelogin.com",
  "duosecurity.com",
  "1password.com",
  "lastpass.com",
  "bitwarden.com",
  // Work and internal tools.
  "slack.com",
  "atlassian.net",
  "atlassian.com",
  "notion.so",
  "docs.google.com",
  "drive.google.com",
  "calendar.google.com",
  "zoom.us",
  "myworkday.com",
  "workday.com",
  "salesforce.com",
  "cloudflareaccess.com",
  "github.com",
  "gitlab.com",
  // Healthcare and insurance portals.
  "mychart.com",
  "mychart.org",
  "kp.org",
  "epic.com",
  "anthem.com",
  "aetna.com",
  "uhc.com",
  "myuhc.com",
  "cigna.com",
  "bcbs.com",
  "healthcare.gov",
  "zocdoc.com",
  "onemedical.com",
  "labcorp.com",
  "questdiagnostics.com",
  "followmyhealth.com",
  "patientportal.com",
] as const;

/** Leading host labels that mark a sign-in or internal host anywhere. */
const DENIED_HOST_PREFIXES = [
  "login.",
  "signin.",
  "auth.",
  "sso.",
  "accounts.",
  "id.",
  "idp.",
  "mail.",
  "webmail.",
  "intranet.",
  "internal.",
  "vpn.",
  "mychart.",
];
const DENIED_HOST_SUFFIXES = [
  ".internal",
  ".local",
  ".corp",
  ".lan",
  ".intranet",
];
/** Sign-in, OAuth and account-security paths on any host. */
const DENIED_PATH =
  /\/(?:oauth2?|authorize|saml|sso|openid|signin|sign-in|login|logon|mfa|2fa|password|account\/security)(?:[/?#.]|$)/iu;

export function hostOf(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/\.$/u, "");
  } catch {
    return null;
  }
}

/** True when `host` is `domain` or one of its subdomains. */
export function hostMatches(host: string, domain: string): boolean {
  const normalized = domain.toLowerCase().replace(/^\*?\./u, "");
  return host === normalized || host.endsWith("." + normalized);
}

/** The registrable-ish domain shown to the member, e.g. `www.shop.com` → `shop.com`. */
export function displayDomain(rawUrl: string): string {
  const host = hostOf(rawUrl) ?? "";
  return host.replace(/^www\./u, "");
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/u;

/**
 * Whether the extension must leave `rawUrl` alone. Non-https pages, IP and
 * private hosts, the built-in list and `extraDenied` (Cubby's effective list)
 * are all denied.
 */
export function isDeniedUrl(
  rawUrl: string | undefined,
  extraDenied: readonly string[] = [],
): boolean {
  if (!rawUrl) return true;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return true;
  }
  if (url.protocol !== "https:" || url.username || url.password) return true;
  const host = url.hostname.toLowerCase().replace(/\.$/u, "");
  if (!host.includes(".") || IPV4.test(host) || host.startsWith("["))
    return true;
  if (DENIED_HOST_PREFIXES.some((prefix) => host.startsWith(prefix)))
    return true;
  if (DENIED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  if (
    [...BUILT_IN_DENIED_DOMAINS, ...extraDenied].some((domain) =>
      hostMatches(host, domain),
    )
  )
    return true;
  return DENIED_PATH.test(url.pathname);
}
