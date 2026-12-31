/**
 * Wording that web and Apple both show. Web imports it; `pnpm generate` emits
 * `SharedCopy` into CubbyKit. Text that only one client shows stays with that
 * client. Labels keyed by an enum stay beside their enum (`*_LABELS`).
 *
 * `{name}` marks a value: Swift gets a function with that argument, and web
 * fills it with `fillCopy`.
 */
export const SHARED_COPY = {
  loading: {
    label: "Loading…",
    retrying: "Retrying…",
  },
  failure: {
    couldNotLoad: "Couldn't load {title}.",
    couldNotSave: "Couldn't save",
    retry: "Retry",
  },
  cooking: {
    kitchenMode: "Kitchen mode",
  },
  diagnostics: {
    details: "Details",
    copy: "Copy",
    copied: "Copied",
    sentry: "Sentry",
  },
  recordPreview: {
    deleted: "{label} (deleted)",
  },
} as const satisfies Record<string, Record<string, string>>;

type Slots<Template extends string> =
  Template extends `${string}{${infer Name}}${infer Rest}`
    ? Name | Slots<Rest>
    : never;

/** Fill a shared template's `{name}` slots; a missing or extra name is a type error. */
export const fillCopy = <const Template extends string>(
  template: Template,
  values: Record<Slots<Template>, string | number>,
): string =>
  template.replace(/\{(\w+)\}/g, (slot, name: string) =>
    String(
      (values as Record<string, string | number | undefined>)[name] ?? slot,
    ),
  );
