import { AuthView } from "@daveyplate/better-auth-ui";
import { getRouteApi } from "@tanstack/react-router";
import { cn } from "cn";

import { AuthEntryFrame } from "~/domains/auth/ui/auth-entry-frame";
import { AuthUIProvider } from "~/domains/auth/ui/auth-ui-provider";
import { Alert } from "~/ui/primitives/alert";
import { buttonVariants } from "~/ui/primitives/button";

const route = getRouteApi("/auth/$authView");

export function AuthViewPage() {
  const { authView } = route.useParams();
  const { google_error: googleError, redirect } = route.useSearch();

  return (
    <AuthEntryFrame>
      {/* AuthView's card is a fixed max-w-sm without centering; share its
          column so the alert aligns with the card's edges. */}
      <div className="mx-auto w-full max-w-sm">
        {googleError ? (
          <Alert variant="destructive" className="mb-3">
            Google sign-in requires read-only Gmail access. Try again and
            approve the Gmail permission.
          </Alert>
        ) : null}
        <AuthUIProvider>
          <AuthView
            pathname={authView}
            cardFooter={
              /* Statically false in every build, so the link never reaches a
                 production bundle (enforced by tooling/checks/check-client-bundle.ts).
                 The route itself exists only in tooling/dev/worker.ts. */
              import.meta.env.DEV && authView === "sign-in" ? (
                <a
                  href={`/__dev/login?${new URLSearchParams({ next: redirect ?? "/" })}`}
                  className={cn(
                    buttonVariants({ variant: "outline" }),
                    // Match better-auth-ui's h-9 text-sm card buttons.
                    "h-9 w-full text-sm",
                  )}
                >
                  Continue as local dev user
                </a>
              ) : undefined
            }
          />
        </AuthUIProvider>
      </div>
    </AuthEntryFrame>
  );
}
