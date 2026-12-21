import {
  normalizeBrowserDomain,
  type BrowserCompanionSettings,
} from "@cubby/schemas/browser-companion";
import { useId, useState } from "react";

import { CloseIcon } from "~/ui/icons/close.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { ActionFailureNotice } from "~/ui/primitives/error-display";
import { Input } from "~/ui/primitives/input";
import { Label } from "~/ui/primitives/label";
import { StatusText } from "~/ui/primitives/status-text";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { useUpdateBrowserSettings } from "./browser-companion-data";

/**
 * Member-wide Browser Companion exclusions. Everything is active on every
 * HTTPS site by default; add domains here only if you want Cubby Capture to
 * leave a site completely untouched.
 */
export function MemberDefaults({
  settings,
}: {
  settings: BrowserCompanionSettings;
}) {
  const inputId = useId();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const update = useUpdateBrowserSettings();
  const domains = settings.deniedDomains;

  const add = () => {
    const domain = normalizeBrowserDomain(draft);
    if (!domain) {
      setError("Enter a domain such as example.com.");
      return;
    }
    if (domains.includes(domain)) {
      setDraft("");
      setError(null);
      return;
    }
    update.mutate({ deniedDomains: [...domains, domain].sort() });
    setDraft("");
    setError(null);
  };

  return (
    <Stack gap="lg">
      <Section
        headingAs="h3"
        compact
        title="Denied sites"
        caption="Cubby Capture works automatically on every HTTPS site you visit. Add any domains below you want Cubby to leave completely alone."
      >
        <Stack gap="sm">
          {domains.length > 0 ? (
            <ul aria-label="Denied sites" className="flex flex-wrap gap-1.5">
              {domains.map((domain) => (
                <li
                  key={domain}
                  className="inline-flex items-center gap-1 rounded-sm border border-border bg-well/40 py-0.5 pr-1 pl-2 text-xs"
                >
                  <span>{domain}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${domain} from Denied sites`}
                    disabled={update.isPending}
                    className="rounded-xs p-0.5 text-muted-foreground hover:bg-well hover:text-foreground"
                    onClick={() =>
                      update.mutate({
                        deniedDomains: domains.filter(
                          (item) => item !== domain,
                        ),
                      })
                    }
                  >
                    <CloseIcon className="size-3" aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <Description size="xs">
              None — Cubby Capture is enabled on every HTTPS site.
            </Description>
          )}
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              add();
            }}
          >
            <div className="min-w-48 flex-1 basis-48 sm:max-w-72">
              <Label htmlFor={inputId} className="sr-only">
                Add to Denied sites
              </Label>
              <Input
                id={inputId}
                value={draft}
                placeholder="example.com"
                onChange={(event) => {
                  setDraft(event.target.value);
                  if (error) setError(null);
                }}
              />
            </div>
            <Button
              type="submit"
              size="sm"
              variant="outline"
              disabled={update.isPending || !draft.trim()}
            >
              Add
            </Button>
          </form>
          {error ? (
            <StatusText
              as="p"
              tone="destructive"
              className="text-xs"
              role="alert"
            >
              {error}
            </StatusText>
          ) : null}
        </Stack>
      </Section>
      {update.isError ? (
        <ActionFailureNotice
          title="Couldn't update denied sites"
          error={update.error}
        />
      ) : null}
    </Stack>
  );
}
