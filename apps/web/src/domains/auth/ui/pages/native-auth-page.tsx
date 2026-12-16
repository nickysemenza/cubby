import type { NativeCallbackScheme } from "@cubby/schemas/values/apple-app-identity";
import { getRouteApi } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { AuthEntryFrame } from "~/domains/auth/ui/auth-entry-frame";
import { createCubbyAuthClient } from "~/lib/auth-client";
import { getAppErrorDetails } from "~/lib/error-utils";
import {
  GMAIL_READONLY_SCOPE,
  GOOGLE_CALENDAR_READONLY_SCOPE,
} from "~/lib/google-auth-constants";
import { nativeAuthCallbackURLs } from "~/lib/native-auth";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Panel } from "~/ui/surfaces/panel";

const route = getRouteApi("/auth/native");

export function NativeAuthPage() {
  const search = route.useSearch();
  const authClient = useMemo(
    () => createCubbyAuthClient(search.callback_scheme),
    [search.callback_scheme],
  );

  return (
    <AuthEntryFrame>
      {search.complete ? (
        <NativeAuthCompletion authClient={authClient} />
      ) : (
        <NativeAuthStart
          state={search.state}
          codeChallenge={search.code_challenge}
          codeChallengeMethod={search.code_challenge_method}
          googleError={search.google_error === true}
          authClient={authClient}
          callbackScheme={search.callback_scheme}
        />
      )}
    </AuthEntryFrame>
  );
}

function NativeAuthCompletion({
  authClient,
}: {
  authClient: ReturnType<typeof createCubbyAuthClient>;
}) {
  useEffect(() => {
    const interval = authClient.ensureElectronRedirect();
    return () => clearInterval(interval);
  }, [authClient]);

  return (
    <Panel
      tone="default"
      headingAs="h1"
      title="Returning to Cubby"
      caption="Google sign-in is complete. Cubby should reopen automatically."
    >
      <Description>You can close this window after the app opens.</Description>
    </Panel>
  );
}

function NativeAuthStart({
  state,
  codeChallenge,
  codeChallengeMethod,
  googleError,
  authClient,
  callbackScheme,
}: {
  state: string | undefined;
  codeChallenge: string | undefined;
  codeChallengeMethod: string | undefined;
  googleError: boolean;
  authClient: ReturnType<typeof createCubbyAuthClient>;
  callbackScheme: NativeCallbackScheme;
}) {
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const started = useRef(false);
  const validRequest =
    Boolean(state && codeChallenge) && codeChallengeMethod === "S256";

  const signIn = useCallback(async () => {
    if (!state || !codeChallenge || codeChallengeMethod !== "S256") return;
    setBusy(true);
    setError(undefined);
    try {
      const callbackURLs = nativeAuthCallbackURLs(
        callbackScheme,
        state,
        codeChallenge,
      );
      const result = await authClient.signIn.social(
        {
          provider: "google",
          ...callbackURLs,
          requestSignUp: false,
          scopes: [GMAIL_READONLY_SCOPE, GOOGLE_CALENDAR_READONLY_SCOPE],
        },
        {
          query: {
            client_id: "cubby-native",
            state,
            code_challenge: codeChallenge,
            code_challenge_method: "S256",
          },
        },
      );
      if (result.error) {
        setError(
          result.error.message || "Google sign-in could not be started.",
        );
      }
    } catch (error) {
      setError(getAppErrorDetails(error).message);
    } finally {
      setBusy(false);
    }
  }, [authClient, callbackScheme, codeChallenge, codeChallengeMethod, state]);

  useEffect(() => {
    if (!validRequest || googleError || started.current) return;
    started.current = true;
    void signIn();
  }, [googleError, signIn, validRequest]);

  return (
    <Panel
      tone="default"
      headingAs="h1"
      title="Sign in to the Cubby app"
      caption="Continue with Google to sign in and grant read-only Gmail access for matching orders and receipts."
    >
      <div className="space-y-3">
        {googleError ? (
          <p role="alert" className="text-sm text-destructive">
            Google sign-in requires read-only Gmail access. Try again and
            approve the Gmail permission.
          </p>
        ) : null}
        {validRequest && (googleError || error) ? (
          <Button
            type="button"
            className="w-full"
            disabled={busy}
            onClick={() => void signIn()}
          >
            {busy ? "Opening Google…" : "Try Google again"}
          </Button>
        ) : !validRequest ? (
          <p role="alert" className="text-sm text-destructive">
            This sign-in request is invalid. Return to the Cubby app and try
            again.
          </p>
        ) : (
          <Description>Opening Google…</Description>
        )}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
      </div>
    </Panel>
  );
}
