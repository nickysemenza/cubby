import {
  BROWSER_BACKGROUND_DAILY_CAP,
  isDeniedBrowserHost,
  normalizeBrowserDomain,
  type BrowserCompanionSettings,
} from "@cubby/schemas/browser-companion";
import { useId, useState } from "react";

import { NumberInput } from "~/ui/forms/number-input";
import { CloseIcon } from "~/ui/icons/close.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Input } from "~/ui/primitives/input";
import { Label } from "~/ui/primitives/label";
import { ActionFailureNotice } from "~/ui/primitives/load-failure";
import { StatusText } from "~/ui/primitives/status-text";
import { Switch } from "~/ui/primitives/switch";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import {
  BACKGROUND_TOGGLES,
  CAPTURE_TOGGLES,
  useUpdateBrowserSettings,
  type SettingToggle,
} from "./browser-companion-data";

type UpdateSettings = ReturnType<typeof useUpdateBrowserSettings>;

function ToggleRow({
  toggle,
  checked,
  update,
}: {
  toggle: SettingToggle;
  checked: boolean;
  update: UpdateSettings;
}) {
  const id = useId();
  return (
    <label
      htmlFor={id}
      className="flex min-h-11 items-center justify-between gap-4 text-sm"
    >
      <span className="min-w-0">
        <span className="block font-medium">{toggle.label}</span>
        <span className="block text-xs text-muted-foreground">
          {toggle.description}
        </span>
      </span>
      <Switch
        id={id}
        checked={checked}
        onCheckedChange={(next) => update.mutate({ [toggle.key]: next })}
      />
    </label>
  );
}

function DailyCapInput({
  value,
  update,
}: {
  value: number;
  update: UpdateSettings;
}) {
  const id = useId();
  const [draft, setDraft] = useState<number | null>(value);
  const { min, max } = BROWSER_BACKGROUND_DAILY_CAP;
  const valid =
    draft !== null && Number.isInteger(draft) && draft >= min && draft <= max;
  return (
    <div className="flex min-h-11 items-center justify-between gap-4 text-sm">
      <span className="min-w-0">
        <Label htmlFor={id} className="block font-medium">
          Background pages per day
        </Label>
        <span className="block text-xs text-muted-foreground">
          {valid
            ? `At most this many quiet tabs a day, ${min}–${max}.`
            : `Enter a whole number from ${min} to ${max}.`}
        </span>
      </span>
      <NumberInput
        id={id}
        value={draft}
        min={min}
        max={max}
        step={1}
        inputMode="numeric"
        align="right"
        className="w-20"
        aria-invalid={!valid}
        format={{ maximumFractionDigits: 0, useGrouping: false }}
        onValueChange={setDraft}
        onValueCommitted={(next) => {
          if (
            next !== null &&
            Number.isInteger(next) &&
            next >= min &&
            next <= max &&
            next !== value
          )
            update.mutate({ backgroundDailyCap: next });
        }}
      />
    </div>
  );
}

function DomainList({
  label,
  description,
  domains,
  placeholder,
  emptyText = "None yet.",
  check,
  onChange,
  pending,
}: {
  label: string;
  description: string;
  domains: readonly string[];
  placeholder: string;
  emptyText?: string;
  /** Why a normalized domain can't join this list, or null. */
  check?: (domain: string) => string | null;
  onChange: (next: string[]) => void;
  pending: boolean;
}) {
  const id = useId();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const add = () => {
    const domain = normalizeBrowserDomain(draft);
    if (!domain) {
      setError("Enter a domain like example.com.");
      return;
    }
    if (domains.includes(domain)) {
      setError(`${domain} is already on the list.`);
      return;
    }
    const refusal = check?.(domain) ?? null;
    if (refusal) {
      setError(refusal);
      return;
    }
    setError(null);
    setDraft("");
    onChange([...domains, domain].sort());
  };
  return (
    <Stack gap="xs">
      <div>
        <Label htmlFor={id} className="block text-sm font-medium">
          {label}
        </Label>
        <Description size="xs">{description}</Description>
      </div>
      {domains.length > 0 ? (
        <ul aria-label={label} className="flex flex-wrap gap-1.5">
          {domains.map((domain) => (
            <li
              key={domain}
              className="inline-flex items-center gap-1 rounded-chip border border-border bg-sheet py-0.5 pr-0.5 pl-2 font-mono text-xs"
            >
              {domain}
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={`Remove ${domain}`}
                disabled={pending}
                onClick={() =>
                  onChange(domains.filter((entry) => entry !== domain))
                }
              >
                <CloseIcon aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <Description size="xs">{emptyText}</Description>
      )}
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          add();
        }}
      >
        <Input
          id={id}
          value={draft}
          placeholder={placeholder}
          className="min-w-40 flex-1 sm:max-w-64"
          aria-invalid={error !== null}
          onChange={(event) => {
            setDraft(event.target.value);
            setError(null);
          }}
        />
        <Button type="submit" size="sm" variant="outline" disabled={pending}>
          Add
        </Button>
      </form>
      {error ? (
        <StatusText as="p" tone="destructive" className="text-xs" role="alert">
          {error}
        </StatusText>
      ) : null}
    </Stack>
  );
}

/**
 * The member-wide defaults every connected browser reads on its next sync.
 * Each VendorAccount inherits the three capture modes (order pages, missing
 * orders, background order details) and can set its own; everything else is
 * one setting for the member. Nothing captures at a store until it is
 * approved.
 */
export function MemberDefaults({
  settings,
  builtInDeniedDomains,
}: {
  settings: BrowserCompanionSettings;
  builtInDeniedDomains: readonly string[];
}) {
  const update = useUpdateBrowserSettings();
  return (
    <Stack gap="lg">
      <Section
        headingAs="h3"
        compact
        title="Capture and clipping"
        caption="These work the same at every store you approve. A store's Vendor account inherits them, or sets its own for capture, missing orders and background order details."
      >
        <div className="divide-y divide-border/60">
          {CAPTURE_TOGGLES.map((toggle) => (
            <ToggleRow
              key={toggle.key}
              toggle={toggle}
              checked={settings[toggle.key]}
              update={update}
            />
          ))}
        </div>
      </Section>
      <Section
        headingAs="h3"
        compact
        title="Background work and notifications"
        caption="A background tab opens only a verified order or product page on an approved store, reads it, and pauses for you if the store asks you to sign in."
      >
        <div className="divide-y divide-border/60">
          {BACKGROUND_TOGGLES.map((toggle) => (
            <ToggleRow
              key={toggle.key}
              toggle={toggle}
              checked={settings[toggle.key]}
              update={update}
            />
          ))}
          <DailyCapInput
            key={settings.backgroundDailyCap}
            value={settings.backgroundDailyCap}
            update={update}
          />
        </div>
      </Section>
      <Section headingAs="h3" compact title="Sites">
        <Stack gap="md">
          <DomainList
            label="Approved stores"
            description="Automatic order capture and background sync run only on these stores and their subdomains. Saving a page yourself from the extension works on any site that isn't blocked, with no approval needed. Check “Remember … for future captures” when you save from a store's page, or add it here."
            domains={settings.approvedDomains}
            placeholder="example.com"
            emptyText="No stores yet. Nothing is captured automatically until you approve a store."
            pending={update.isPending}
            check={(domain) =>
              isDeniedBrowserHost(domain, [
                ...builtInDeniedDomains,
                ...settings.deniedDomains,
              ])
                ? `${domain} is blocked. Cubby never reads blocked sites.`
                : null
            }
            onChange={(approvedDomains) => update.mutate({ approvedDomains })}
          />
          <DomainList
            label="Blocked sites"
            description="Your additions to the built-in block list. Blocking a site also stops capture there."
            domains={settings.deniedDomains}
            placeholder="example.com"
            pending={update.isPending}
            onChange={(deniedDomains) => update.mutate({ deniedDomains })}
          />
          <Disclosure
            summary="Always blocked"
            meta={
              <span className="font-mono text-xs text-muted-foreground tabular-nums">
                {builtInDeniedDomains.length}
              </span>
            }
          >
            <Description size="xs" className="mb-2">
              Banks, payment apps, mail, work tools, patient portals and
              government accounts. Nothing removes these.
            </Description>
            <ul
              aria-label="Always blocked sites"
              className="flex flex-wrap gap-1.5"
            >
              {builtInDeniedDomains.map((domain) => (
                <li
                  key={domain}
                  className="rounded-chip border border-border bg-well px-2 py-0.5 font-mono text-xs text-muted-foreground"
                >
                  {domain}
                </li>
              ))}
            </ul>
          </Disclosure>
        </Stack>
      </Section>
      {update.isError ? (
        <ActionFailureNotice
          title="Couldn't save the setting"
          error={update.error}
        />
      ) : null}
    </Stack>
  );
}
