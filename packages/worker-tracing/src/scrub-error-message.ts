const VALUE = String.raw`[^\s,;}&"'<>]`;
const PAGINATION_TOKEN = String.raw`[\w-]*(?:page|next|prev|previous|continuation|pagination|sync|cursor)[_-]?token`;
const SECRET_QUERY_PARAMETER = String.raw`(?:key|sig|(?:[\w.-]*[_-])?(?:api_?key|token|secret|password|passwd|signature|credential|cookie))`;
const API_KEY_LABEL = String.raw`(?:[\w-]*[_-])?api[_-]?key`;
const CLIENT_SECRET_LABEL = String.raw`client[_-]?secret`;
/** Header, property, and `label: value` names; camelCase matches case-insensitively. */
const CREDENTIAL_LABEL = String.raw`(?:password|passwd|secret|${CLIENT_SECRET_LABEL}|${API_KEY_LABEL}|token|access_?token|refresh_?token|authorization|(?:set-)?cookie)`;
const CREDENTIAL_PROPERTY = new RegExp(String.raw`^${CREDENTIAL_LABEL}$`, "iu");
/** Labels whose `label: value` is a credential whatever the value looks like. */
const ANY_VALUE_LABEL = new RegExp(
  String.raw`^(?:pass(?:word|wd)|${API_KEY_LABEL}|${CLIENT_SECRET_LABEL})$`,
  "iu",
);
/** SQL literals in `SET client_secret = NULL` diagnostics. */
const SQL_LITERAL = /^(?:null|default|true|false)$/iu;
const LIKELY_TOKEN_VALUE = /^(?=.*[\d_.+/=-]).{6,}$/u;
const LABELLED_VALUE = new RegExp(
  String.raw`(?<![\w-])(${CREDENTIAL_LABEL})(["']?[^\S\r\n]*([:=])[^\S\r\n]*)(?:(["'])((?:\\[^\r\n]|(?!\4)[^\\\r\n])*)\4|(${VALUE}+))`,
  "giu",
);
const CREDENTIAL_QUERY_NAME = new RegExp(
  String.raw`^(?!${PAGINATION_TOKEN}$)${SECRET_QUERY_PARAMETER}$`,
  "iu",
);

// `code` and `state` are ordinary words in most URLs, so they are credentials
// only in an OAuth callback: on a redirect path (the purchase agent, a Better
// Auth provider, a loopback sign-in), a query carrying both, `state` beside an
// OAuth `error`, `iss`, `session_state` or the native sign-in's
// `code_challenge`, or `code` beside `iss` or `session_state`. A fragment needs
// the path or a marker: `#code=…&state=…` is also an ordinary anchor.
const OAUTH_CALLBACK_PATH = /\/o?auth\/callback(?:\/[\w-]+)?\/?$/u;
const OAUTH_VALUE_NAME = /^(?:code|state)$/u;
const OAUTH_STATE_MARKERS = ["error", "iss", "session_state", "code_challenge"];
const OAUTH_CODE_MARKERS = ["iss", "session_state"];

function decodeName(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    // SILENT: a malformed %-sequence must not throw out of a scrubber; credential names are plain ASCII.
    return name;
  }
}

/** A path's segments with encoded and literal dot segments resolved, lower-cased. */
function normalizedPath(path: string): string {
  const segments: string[] = [];
  for (const segment of decodeName(path).toLowerCase().split("/")) {
    if (segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return segments.join("/");
}

/** A query parameter name as the scrubber classifies it. */
function queryName(raw: string): string {
  return decodeName(raw).toLowerCase();
}

/** Whether these (classified) names, under `path`, make an OAuth callback. */
export function isOAuthQuery(
  names: ReadonlySet<string>,
  path = "",
  { fragment = false }: { fragment?: boolean } = {},
): boolean {
  const any = (markers: readonly string[]) =>
    markers.some((marker) => names.has(marker));
  return (
    OAUTH_CALLBACK_PATH.test(normalizedPath(path)) ||
    (!fragment && names.has("code") && names.has("state")) ||
    (names.has("state") && any(OAUTH_STATE_MARKERS)) ||
    (names.has("code") && any(OAUTH_CODE_MARKERS))
  );
}

/** Whether a query parameter's value is a credential, given the query's OAuth context. */
export function isCredentialQueryName(
  rawName: string,
  oauth: boolean,
): boolean {
  const name = queryName(rawName);
  return (
    CREDENTIAL_QUERY_NAME.test(name) ||
    CREDENTIAL_PROPERTY.test(name) ||
    (oauth && OAUTH_VALUE_NAME.test(name))
  );
}

/** Classified names of query pairs, for {@link isOAuthQuery}. */
export function queryNames(rawNames: Iterable<string>): Set<string> {
  return new Set([...rawNames].map(queryName));
}

const QUERY_SEPARATOR = /(&(?:amp;)?)/u;

/** Classified parameter names of a query string or fragment. */
export function queryStringNames(query: string): Set<string> {
  return queryNames(
    query
      .split(QUERY_SEPARATOR)
      .filter((_part, index) => index % 2 === 0)
      .map((pair) => pair.split("=", 1)[0] ?? ""),
  );
}

/**
 * Optional native/WASM backend registered by the Worker (`~/server/wasm`) so
 * Worker requests run through Rust's linear-time `regex` engine while the
 * browser shell (`sentry-scrub.ts`) remains WASM-free before WASM loads.
 */
export interface ScrubBackend {
  /** Optional readiness gate so lazy Worker isolates never instantiate WASM for logging alone. */
  isReady?(): boolean;
  isCredentialProperty(name: string): boolean;
  redactQueryString(
    query: string,
    path: string,
    contextNames: string[],
    fragment: boolean,
  ): string;
  redactUrlQueryParts(url: string, contextNames: string[]): UrlParts;
  scrubCredentialValues(message: string): string;
  scrubErrorMessage(message: string): string;
}

let activeBackend: ScrubBackend | null = null;

/** Register a Rust/WASM scrubber backend for Worker execution, returning the prior backend. */
export function registerScrubBackend(
  backend: ScrubBackend | null,
): ScrubBackend | null {
  const previous = activeBackend;
  activeBackend = backend;
  return previous;
}

function readyBackend(): ScrubBackend | null {
  if (!activeBackend) return null;
  if (activeBackend.isReady && !activeBackend.isReady()) return null;
  return activeBackend;
}

/**
 * Redact credential values in a query string or parameter-shaped fragment (no
 * leading `?` or `#`), keeping every other field and each separator's
 * spelling (`&` or an HTML-escaped `&amp;`). `path` is the URL path it follows;
 * `contextNames` are names seen elsewhere in the same request.
 */
export function redactQueryString(
  query: string,
  path = "",
  contextNames: Iterable<string> = [],
  options: { fragment?: boolean } = {},
): string {
  const backend = readyBackend();
  if (backend) {
    try {
      return backend.redactQueryString(
        query,
        path,
        [...contextNames],
        Boolean(options.fragment),
      );
    } catch {
      // SILENT: a WASM trap/instantiation failure must never break logging or error scrubbing.
    }
  }
  const oauth = isOAuthQuery(
    new Set([...contextNames, ...queryStringNames(query)]),
    path,
    options,
  );
  return query
    .split(QUERY_SEPARATOR)
    .map((part, index) => {
      if (index % 2 === 1) return part;
      const equals = part.indexOf("=");
      return equals >= 0 && isCredentialQueryName(part.slice(0, equals), oauth)
        ? `${part.slice(0, equals)}=[REDACTED]`
        : part;
    })
    .join("");
}

/** A URL's path, query and fragment. */
export interface UrlParts {
  path: string;
  query?: string;
  fragment?: string;
}

/** Splits a URL at its first `?` and first `#`. */
export function splitUrl(url: string): UrlParts {
  const hash = url.indexOf("#");
  const beforeHash = hash >= 0 ? url.slice(0, hash) : url;
  const fragment = hash >= 0 ? url.slice(hash + 1) : undefined;
  const mark = beforeHash.indexOf("?");
  return mark >= 0
    ? {
        path: beforeHash.slice(0, mark),
        query: beforeHash.slice(mark + 1),
        fragment,
      }
    : { path: beforeHash, fragment };
}

/**
 * Redact a URL's query and parameter-shaped fragment together, classifying
 * every name it carries (plus `contextNames` from the same request) once.
 */
export function redactUrlQueryParts(
  url: string,
  contextNames: Iterable<string> = [],
): UrlParts {
  const backend = readyBackend();
  if (backend) {
    try {
      return backend.redactUrlQueryParts(url, [...contextNames]);
    } catch {
      // SILENT: fall back to the TS scrubber if WASM is unavailable or trapped.
    }
  }
  const { path, query, fragment } = splitUrl(url);
  // An anchor's names never make the query OAuth; the query's can make the fragment.
  const names = new Set([
    ...contextNames,
    ...(query === undefined ? [] : queryStringNames(query)),
  ]);
  return {
    path,
    query:
      query === undefined ? undefined : redactQueryString(query, path, names),
    fragment:
      fragment !== undefined && fragment.includes("=")
        ? redactQueryString(fragment, path, names, { fragment: true })
        : fragment,
  };
}

function redactUrlToken(token: string): string {
  if (!token.includes("?") && !token.includes("#")) return token;
  const { path, query, fragment } = redactUrlQueryParts(token);
  return `${path}${query === undefined ? "" : `?${query}`}${fragment === undefined ? "" : `#${fragment}`}`;
}

/** Whether a structured field or JSON property name labels a credential value. */
export function isCredentialProperty(name: string): boolean {
  const backend = readyBackend();
  if (backend) {
    try {
      return backend.isCredentialProperty(name);
    } catch {
      // SILENT: fall back to the TS scrubber if WASM is unavailable or trapped.
    }
  }
  return CREDENTIAL_PROPERTY.test(name);
}

/** `SET client_secret = excluded.client_secret` (quoted or bare) names the upsert source column. */
function isExcludedColumn(label: string, value: string): boolean {
  const column = (part: string) =>
    part.replace(/^"(.*)"$/u, "$1").toLowerCase();
  const [table, name, ...rest] = value.split(".");
  return (
    rest.length === 0 &&
    table !== undefined &&
    name !== undefined &&
    column(table) === "excluded" &&
    column(name) === label.replace(/^"|"$/gu, "").toLowerCase()
  );
}

/**
 * Scan labelled values forward with no variable-length lookbehind, so whitespace
 * runs cannot backtrack quadratically. A declined match resumes at its value, so
 * the value can still be the next label (`Secret: password: hunter`).
 */
function scrubLabelledValues(message: string): string {
  const pattern = new RegExp(LABELLED_VALUE.source, LABELLED_VALUE.flags);
  let output = "";
  let copied = 0;
  for (
    let match = pattern.exec(message);
    match;
    match = pattern.exec(message)
  ) {
    const [whole, label = "", separator = "", delimiter, quote, quoted, bare] =
      match;
    const valueStart = match.index + label.length + separator.length;
    const redacted = (q = "") => `${label}${separator}${q}[REDACTED]${q}`;
    let replacement: string | undefined;
    if (quote !== undefined) {
      const rest = message.slice(match.index + whole.length);
      const identifier =
        delimiter === "=" &&
        rest.startsWith(".") &&
        isExcludedColumn(
          label,
          `${quote}${quoted}${quote}${rest.match(/^\.(?:"[^"]*"|\w+)/u)?.[0] ?? ""}`,
        );
      if (!identifier && !/^\$\d+$/u.test(quoted ?? ""))
        replacement = redacted(quote);
    } else {
      const value = bare ?? "";
      const sql =
        /^\$\d+\b/u.test(value) ||
        (delimiter === "=" &&
          (SQL_LITERAL.test(value) || isExcludedColumn(label, value)));
      // A `label: value` must be token-shaped (prose such as "Secret: order" is
      // not), except labels that only ever carry credentials; `label=value` and
      // quoted values are assignments.
      if (
        !sql &&
        (delimiter === "=" ||
          ANY_VALUE_LABEL.test(label) ||
          LIKELY_TOKEN_VALUE.test(value))
      )
        replacement = redacted();
    }
    if (replacement === undefined) {
      pattern.lastIndex = Math.max(valueStart, match.index + 1);
      continue;
    }
    output += message.slice(copied, match.index) + replacement;
    copied = match.index + whole.length;
  }
  return output + message.slice(copied);
}

/**
 * Preserve SQL text, parameters, and upstream bodies; redact only credential-shaped
 * values: labelled secrets, URL userinfo, secret query parameters and OAuth
 * callback `code`/`state`, and
 * vendor-prefixed keys or JWTs wherever they appear unlabelled. Labels alone are
 * not enough: transcripts carry product names and prose ("Basic Tee",
 * "Cookie: Chocolate Chip"), so each value must also look like a credential.
 */
/** `Basic` is prose ("Basic Tee") unless its value decodes to `user:password`. */
function isBasicCredential(value: string): boolean {
  try {
    return atob(value).includes(":");
  } catch {
    return false;
  }
}

export function scrubCredentialValues(message: string): string {
  const backend = readyBackend();
  if (backend) {
    try {
      return backend.scrubCredentialValues(message);
    } catch {
      // SILENT: fall back to the TS scrubber if WASM is unavailable or trapped.
    }
  }
  return scrubLabelledValues(
    message
      .replace(
        new RegExp(
          String.raw`(^|[\s"'{,])(authorization["']?\s*:\s*["']?)(?:[A-Za-z\d-]+\s+[^\s"']+|[\w.+/=~-]{16,})[^\r\n"']*`,
          "giu",
        ),
        "$1$2[REDACTED]",
      )
      .replace(
        /(^|[\s"'{,])((?:set-)?cookie["']?\s*:\s*["']?)[^\s=;"']+=[^\r\n"']*/giu,
        "$1$2[REDACTED]",
      )
      // Bounded scheme: an unbounded `[a-z\d+.-]*` before `://` is quadratic on long hyphen runs.
      .replace(
        /(?<![\w.-])([a-z][a-z\d+.-]{0,30}:\/\/)[^\s/@]+:[^\s/@]+@/giu,
        "$1[REDACTED]@",
      )
      .replace(/\b(Bearer)\s+[\w.+/=-]{16,}/giu, "$1 [REDACTED]")
      .replace(
        /\b(Basic)\s+([A-Za-z\d+/]{4,}={0,2})(?![\w-])/giu,
        (match, scheme: string, value: string) =>
          isBasicCredential(value) ? `${scheme} [REDACTED]` : match,
      )
      .replace(
        new RegExp(
          String.raw`([?&](?!${PAGINATION_TOKEN}=)${SECRET_QUERY_PARAMETER}=)[^\s&#"'<>]*`,
          "giu",
        ),
        "$1[REDACTED]",
      )
      // Each whitespace-delimited token is split once, so a fragment keeps the
      // path its query followed and the pass stays linear.
      .replace(/[^\s"'<>]+/gu, redactUrlToken)
      .replace(
        /\b(?:sk-(?:[A-Za-z\d]{20,}|(?:ant|proj)-[\w-]{20,})|[sr]k_(?:live|test)_[A-Za-z\d]{16,}|gh[pousr]_[A-Za-z\d]{30,}|github_pat_\w{30,}|AKIA[\dA-Z]{16}(?![\w-])|AIza[\w-]{35}(?![\w-])|xox[abprs]-[A-Za-z\d-]{10,}|eyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]+)/gu,
        "[REDACTED]",
      ),
  );
}

/** Preserve complete diagnostics while redacting credential-shaped values. */
export function scrubErrorMessage(message: string): string {
  const backend = readyBackend();
  if (backend) {
    try {
      return backend.scrubErrorMessage(message);
    } catch {
      // SILENT: fall back to the TS scrubber if WASM is unavailable or trapped.
    }
  }
  const scrubStrings = (text: string): string =>
    text.replace(/"(?:[^"\\]|\\[\s\S])*"/gu, (encoded) => {
      try {
        const decoded: unknown = JSON.parse(encoded);
        if (typeof decoded !== "string") return encoded;
        const scrubbed = scrubErrorMessage(decoded);
        return scrubbed === decoded ? encoded : JSON.stringify(scrubbed);
      } catch {
        // SILENT: diagnostic prose can contain invalid JSON strings; retain the literal scrubbed text.
        return encoded;
      }
    });
  // Decode property names too: an escaped credential label is still a label.
  try {
    const parsed: unknown = JSON.parse(message);
    if (parsed !== null && typeof parsed === "object") {
      const canonical = JSON.stringify(parsed);
      const credentialProperties = JSON.stringify(
        parsed,
        (key, value: unknown) =>
          typeof value === "string" &&
          CREDENTIAL_PROPERTY.test(key) &&
          !/^\$\d+$/u.test(value)
            ? "[REDACTED]"
            : value,
      );
      const scrubbed = scrubStrings(
        scrubCredentialValues(credentialProperties),
      );
      if (scrubbed !== canonical) return scrubbed;
    }
  } catch {
    // SILENT: most diagnostics are plain text; JSON decoding is optional.
  }
  return scrubStrings(scrubCredentialValues(message));
}
