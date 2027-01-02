const credentialFields = new Set([
  "accesskey",
  "accesstoken",
  "apikey",
  "auth",
  "authorization",
  "authtoken",
  "bearer",
  "clientsecret",
  "credential",
  "credentials",
  "hmac",
  "idtoken",
  "key",
  "orderstatustoken",
  "password",
  "privatekey",
  "pushregistration",
  "pushtoken",
  "refreshtoken",
  "secret",
  "sessiontoken",
  "sessionkey",
  "signingkey",
  "shopifyaccesstoken",
  "shopifyorderstatustoken",
  "sig",
  "signature",
  "token",
  "xamzcredential",
  "xamzsecuritytoken",
  "xamzsignature",
  "xgoogcredential",
  "xgoogsignature",
]);

function normalizeRecordField(field: string): string {
  return field.toLowerCase().replace(/[_-]/gu, "");
}

export function isCredentialField(field: string): boolean {
  return credentialFields.has(normalizeRecordField(field));
}

const orderLinkFields = new Set([
  "orderurl",
  "permalinkurl",
  "orderstatusurl",
  "statusurl",
]);

export function isPrivateOrderLinkField(field: string): boolean {
  return orderLinkFields.has(normalizeRecordField(field));
}

function redactQuery(query: string): string {
  const parts = query.slice(1).split(/&(?:amp;)?/iu);
  const kept = parts.filter((part) => {
    const [name] = new URLSearchParams(part).keys();
    return name === undefined || !isCredentialField(name);
  });
  return kept.length === 0 ? "" : query[0] + kept.join("&");
}

export function redactRecordText(text: string): string {
  return text
    .replace(
      /(?:https?:\/\/|\/|\b(?:orders|order[-_]?status)\/)[^\s"'<>]*/giu,
      (link) => {
        const decoded = link.replace(/%[0-9a-f]{2}/giu, (part) =>
          String.fromCharCode(parseInt(part.slice(1), 16)),
        );
        if (
          /(?:^|\/)(?:orders|order[-_]?status|checkouts)\/[^/?#&]+/iu.test(
            decoded,
          )
        ) {
          return "[Redacted]";
        }
        return link.replace(/^((?:https?:)?\/\/)[^/@?#\s]+@/iu, "$1");
      },
    )
    .replace(/[?&#][^?#\s"'<>]*/gu, redactQuery)
    .replace(/\b(?:Bearer|Basic)\s+[\w.~+/=-]+/giu, "[Redacted]")
    .replace(
      /\b([\w-]+)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gu,
      (entry, field: string) =>
        isCredentialField(field) ? `${field}=[Redacted]` : entry,
    );
}
