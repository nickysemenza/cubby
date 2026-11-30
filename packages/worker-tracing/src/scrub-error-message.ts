const VALUE = String.raw`[^\s,;}&"'<>]`;
const PAGINATION_TOKEN = String.raw`[\w-]*(?:page|next|prev|previous|continuation|pagination|sync|cursor)[_-]?token`;
const SECRET_QUERY_PARAMETER = String.raw`(?:key|sig|(?:[\w.-]*[_-])?(?:api_?key|token|secret|password|signature|credential))`;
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
// Auth provider, a loopback sign-in), beside each other, or beside an OAuth
// response or request marker (`iss`, `session_state`, `error`, the native
// sign-in's `code_challenge`). A bare `scope` is too common to count.
const OAUTH_CALLBACK_PATH = /\/o?auth\/callback(?:\/[\w-]+)?\/?$/u;
const OAUTH_VALUE_NAME = /^(?:code|state)$/u;
const OAUTH_MARKER_NAME = /^(?:iss|session_state|error|code_challenge)$/u;

function decodeName(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    // SILENT: a malformed %-sequence must not throw out of a scrubber; credential names are plain ASCII.
    return name;
  }
}

/** The path a `?` query or `#` fragment follows; a fragment drops its query. */
function pathBefore(mark: string, window: string): string {
  const query = mark === "#" ? window.lastIndexOf("?") : -1;
  return query >= 0 ? window.slice(0, query) : window;
}

/** A query parameter name as the scrubber classifies it. */
function queryName(raw: string): string {
  return decodeName(raw).toLowerCase();
}

/** Whether these (classified) names, under `path`, make an OAuth callback. */
export function isOAuthQuery(names: ReadonlySet<string>, path = ""): boolean {
  const normalizedPath = path.toLowerCase().replace(/\/\.(?=\/|$)/gu, "");
  const hasValue = names.has("code") || names.has("state");
  return (
    OAUTH_CALLBACK_PATH.test(normalizedPath) ||
    (names.has("code") && names.has("state")) ||
    (hasValue && [...names].some((name) => OAUTH_MARKER_NAME.test(name)))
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

/**
 * Redact credential values in a query string or parameter-shaped fragment (no
 * leading `?` or `#`), keeping every other field and each separator's
 * spelling (`&` or an HTML-escaped `&amp;`). `path` is whatever precedes it;
 * `contextNames` are names seen beside it (the same request's URL query).
 */
export function redactQueryString(
  query: string,
  path = "",
  contextNames: Iterable<string> = [],
): string {
  const parts = query.split(/(&(?:amp;)?)/u);
  const pairs = parts.map((part, index) => {
    if (index % 2 === 1) return { part };
    const equals = part.indexOf("=");
    return {
      part,
      rawName: equals >= 0 ? part.slice(0, equals) : part,
      valued: equals >= 0,
    };
  });
  const oauth = isOAuthQuery(
    new Set([
      ...contextNames,
      ...queryNames(pairs.flatMap(({ rawName }) => (rawName ? [rawName] : []))),
    ]),
    path,
  );
  return pairs
    .map(({ part, rawName, valued }) =>
      rawName !== undefined && valued && isCredentialQueryName(rawName, oauth)
        ? `${rawName}=[REDACTED]`
        : part,
    )
    .join("");
}

/** Whether a structured field or JSON property name labels a credential value. */
export function isCredentialProperty(name: string): boolean {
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
      // The path is read from a bounded window, so the pass stays linear.
      .replace(
        /([?#])([^\s#"'<>]+)/gu,
        (match, mark: string, query: string, offset: number, text: string) =>
          mark === "#" && !query.includes("=")
            ? match
            : `${mark}${redactQueryString(query, pathBefore(mark, text.slice(Math.max(0, offset - 200), offset)))}`,
      )
      .replace(
        /\b(?:sk-(?:[A-Za-z\d]{20,}|(?:ant|proj)-[\w-]{20,})|[sr]k_(?:live|test)_[A-Za-z\d]{16,}|gh[pousr]_[A-Za-z\d]{30,}|github_pat_\w{30,}|AKIA[\dA-Z]{16}(?![\w-])|AIza[\w-]{35}(?![\w-])|xox[abprs]-[A-Za-z\d-]{10,}|eyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]+)/gu,
        "[REDACTED]",
      ),
  );
}

/** Preserve complete diagnostics while redacting credential-shaped values. */
export function scrubErrorMessage(message: string): string {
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
