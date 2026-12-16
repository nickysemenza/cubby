import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { getRouteApi } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  HealthReadChoice,
  useAppHealthAccess,
} from "~/domains/account/ui/app-health-access";
import { AuthEntryFrame } from "~/domains/auth/ui/auth-entry-frame";
import {
  canAllowConsent,
  type PublicClientLookupState,
  verifyPublicClient,
} from "~/domains/auth/ui/oauth-consent-client";
import { authClient } from "~/lib/auth-client";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

const route = getRouteApi("/oauth/consent");

/** What each advertised scope actually grants, in plain language. */
const SCOPE_DESCRIPTIONS = {
  openid: "Confirm who you are",
  profile: "Read your name and avatar",
  email: "Read your email address",
  offline_access: "Stay signed in without re-authorizing",
} satisfies Record<"openid" | "profile" | "email" | "offline_access", string>;

const SCOPE_LABELS = {
  openid: "Sign-in identity",
  profile: "Profile",
  email: "Email address",
  offline_access: "Keep access active",
} satisfies Record<keyof typeof SCOPE_DESCRIPTIONS, string>;

const isKnownScope = (
  scopeName: string,
): scopeName is keyof typeof SCOPE_DESCRIPTIONS =>
  Object.hasOwn(SCOPE_DESCRIPTIONS, scopeName);

const scopeLabel = (scopeName: string): string =>
  isKnownScope(scopeName) ? SCOPE_LABELS[scopeName] : "Unrecognized permission";

const scopeDescription = (scopeName: string): string =>
  isKnownScope(scopeName)
    ? SCOPE_DESCRIPTIONS[scopeName]
    : "Cubby does not have a description for this permission.";

export function OAuthConsentPage() {
  const { client_id: clientId, scope } = route.useSearch();
  const hydrated = useHydrated();
  const [clientSnapshot, setClientSnapshot] = useState<{
    clientId: string | undefined;
    state: PublicClientLookupState;
  }>({
    clientId,
    state: { kind: "loading" },
  });
  const clientLookupVersion = useRef(0);
  const [submitting, setSubmitting] = useState<"accept" | "deny" | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);

  const scopes = scope?.split(" ").filter(Boolean) ?? [];

  const loadClient = useCallback(async () => {
    const requestVersion = ++clientLookupVersion.current;
    setClientSnapshot({ clientId, state: { kind: "loading" } });
    const nextState = await verifyPublicClient(clientId, (requestedClientId) =>
      // $fetch rather than a generated method: this endpoint is only ever
      // called from this one screen, and the explicit path avoids depending on
      // how the client proxy camelCases `/oauth2/public-client`.
      authClient.$fetch("/oauth2/public-client", {
        query: { client_id: requestedClientId },
      }),
    );
    if (requestVersion === clientLookupVersion.current) {
      setClientSnapshot({ clientId, state: nextState });
    }
  }, [clientId]);

  useEffect(() => {
    void loadClient();
  }, [loadClient]);

  useEffect(() => {
    return () => {
      clientLookupVersion.current += 1;
    };
  }, []);

  const [choice, setChoice] = useState<{ client: string; read: boolean }>();
  const [callback, setCallback] = useState<string>();
  async function decide(accept: boolean) {
    setSubmitting(accept ? "accept" : "deny");
    setDecisionError(null);
    try {
      const res = await authClient.oauth2.consent({ accept });
      if (res.error) throw new Error(res.error.message ?? "Consent failed");
      const url = res.data?.url;
      if (!url) throw new Error("No redirect returned");
      if (
        accept &&
        grant &&
        choice?.client === grant.client &&
        choice.read !== grant.read &&
        !new URL(url).searchParams.has("error")
      ) {
        try {
          await save.mutateAsync({ ...grant, read: choice.read });
        } catch {
          // SILENT: Show the recovery message below without disclosing the OAuth callback.
          setCallback(url);
          return;
        }
      }
      // A full navigation, not router.navigate — the destination is the OAuth
      // client's callback, which is off-origin.
      window.location.href = url;
    } catch (err) {
      setDecisionError(getErrorMessage(err));
      setSubmitting(null);
    }
  }

  const clientState: PublicClientLookupState =
    clientSnapshot.clientId === clientId
      ? clientSnapshot.state
      : { kind: "loading" };
  const client = clientState.kind === "verified" ? clientState.client : null;
  const { grant, save } = useAppHealthAccess(client?.client_id);
  const appName = client?.client_name ?? "Requested application";
  const allowEnabled = canAllowConsent(
    hydrated,
    clientId,
    clientState,
    submitting !== null,
  );

  return (
    <AuthEntryFrame>
      <Panel
        tone="default"
        headingAs="h1"
        title={
          <>
            <span className="block text-xs/4.5 font-normal text-muted-foreground">
              Authorize access
            </span>
            {appName}
          </>
        }
        caption={
          clientState.kind === "loading"
            ? "Verifying the requesting application…"
            : client?.client_uri
              ? `${client.client_uri} wants to access your Cubby account.`
              : "This application wants to access your Cubby account."
        }
      >
        <Stack gap="md">
          {clientState.kind === "verified" && clientId && (
            <div className="font-mono text-2xs text-muted-foreground">
              {clientId}
            </div>
          )}
          {clientState.kind === "invalid" && (
            <p role="alert" className="text-sm text-destructive">
              {clientState.message}
            </p>
          )}
          {clientState.kind === "error" && (
            <Stack gap="sm">
              <p role="alert" className="text-sm text-destructive">
                {clientState.message}
              </p>
              <p className="text-sm text-muted-foreground">
                {clientState.detail}
              </p>
              <div>
                <Button variant="outline" onClick={() => void loadClient()}>
                  Retry verification
                </Button>
              </div>
            </Stack>
          )}
          {scopes.length > 0 && (
            <Stack gap="sm">
              <div className="text-sm font-medium">Permissions requested</div>
              <Stack gap="xs" as="ul">
                {scopes.map((s) => (
                  <Row key={s} align="center" gap="sm" as="li">
                    <Badge variant={isKnownScope(s) ? "secondary" : "outline"}>
                      {scopeLabel(s)}
                    </Badge>
                    {!isKnownScope(s) && (
                      <code className="font-mono text-2xs">{s}</code>
                    )}
                    <span className="text-sm text-muted-foreground">
                      {scopeDescription(s)}
                    </span>
                  </Row>
                ))}
              </Stack>
            </Stack>
          )}

          <Description>
            Approving also lets this application read and modify your inventory,
            recipes, and other Cubby data through the MCP API.
          </Description>

          {grant && !callback && (
            <HealthReadChoice
              name={appName}
              checked={
                choice?.client === grant.client ? choice.read : grant.read
              }
              disabled={submitting !== null}
              onChange={(read) => setChoice({ client: grant.client, read })}
            />
          )}
          {callback && (
            <Stack gap="sm">
              <Description role="alert">
                Cubby connected the app but couldn’t confirm Health access.
                Check Settings → Connected apps before using it.
              </Description>
              <Button
                onClick={() => {
                  window.location.href = callback;
                }}
              >
                Continue to {appName}
              </Button>
            </Stack>
          )}
          {decisionError && (
            <p role="alert" className="text-sm text-destructive">
              {decisionError}
            </p>
          )}

          {!callback && (
            <Row gap="sm" justify="end">
              <Button
                variant="outline"
                onClick={() => decide(false)}
                disabled={!hydrated || submitting !== null}
              >
                {submitting === "deny" ? "Denying…" : "Deny"}
              </Button>
              <Button onClick={() => decide(true)} disabled={!allowEnabled}>
                {submitting === "accept" ? "Authorizing…" : "Allow"}
              </Button>
            </Row>
          )}
        </Stack>
      </Panel>
    </AuthEntryFrame>
  );
}
