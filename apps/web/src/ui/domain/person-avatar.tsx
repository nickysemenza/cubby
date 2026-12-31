import { cn } from "cn";

import { useDenseCell } from "~/ui/data-ink/stacked-value";
import { Avatar, AvatarFallback, AvatarImage } from "~/ui/primitives/avatar";
import { LazyTooltip } from "~/ui/primitives/tooltip";

/**
 * Accessible category orbs: `--category-1..8` pair with `--brand-on-accent`
 * (`text-primary-foreground`) at >=4.5:1 across light and dark, and each tone
 * sets a matching solid `bg-category-*` so `AvatarFallback`'s `bg-muted` never
 * leaks under the radial gradient.
 */
const AVATAR_TONES = [
  "bg-category-1 bg-[image:radial-gradient(circle_at_30%_28%,var(--category-1)_24%,color-mix(in_srgb,var(--category-1)_88%,black)_100%)] text-primary-foreground",
  "bg-category-2 bg-[image:radial-gradient(circle_at_30%_28%,var(--category-2)_24%,color-mix(in_srgb,var(--category-2)_88%,black)_100%)] text-primary-foreground",
  "bg-category-3 bg-[image:radial-gradient(circle_at_30%_28%,var(--category-3)_24%,color-mix(in_srgb,var(--category-3)_88%,black)_100%)] text-primary-foreground",
  "bg-category-4 bg-[image:radial-gradient(circle_at_30%_28%,var(--category-4)_24%,color-mix(in_srgb,var(--category-4)_88%,black)_100%)] text-primary-foreground",
  "bg-category-5 bg-[image:radial-gradient(circle_at_30%_28%,var(--category-5)_24%,color-mix(in_srgb,var(--category-5)_88%,black)_100%)] text-primary-foreground",
  "bg-category-6 bg-[image:radial-gradient(circle_at_30%_28%,var(--category-6)_24%,color-mix(in_srgb,var(--category-6)_88%,black)_100%)] text-primary-foreground",
  "bg-category-7 bg-[image:radial-gradient(circle_at_30%_28%,var(--category-7)_24%,color-mix(in_srgb,var(--category-7)_88%,black)_100%)] text-primary-foreground",
  "bg-category-8 bg-[image:radial-gradient(circle_at_30%_28%,var(--category-8)_24%,color-mix(in_srgb,var(--category-8)_88%,black)_100%)] text-primary-foreground",
] as const;

/**
 * A stable category slot for a person: the same party keeps its color on
 * every surface and across reloads, independent of list order. Pinned with
 * Apple `PeopleMark.toneIndex(for:)` by `golden-vectors/person-avatar-tone.json`.
 */
export function avatarToneIndex(id: string): number {
  let hash = 0;
  for (let index = 0; index < id.length; index += 1)
    hash = (Math.imul(hash, 31) + id.charCodeAt(index)) | 0;
  return Math.abs(hash) % AVATAR_TONES.length;
}

/**
 * "Alex Rivera" → "AR"; "Sam" → "SA"; "Sam · Household" → "SA"; empty → "?".
 * A " · " qualifier and punctuation-only tokens never contribute a letter.
 * Pinned with Apple `PeopleMark.initials(for:)` by `golden-vectors/person-avatar-tone.json`.
 */
export function personInitials(name: string): string {
  const words = (name.split(" · ")[0] ?? name)
    .trim()
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word));
  if (words.length === 0) return "?";
  const letters =
    words.length === 1
      ? Array.from(words[0] ?? "").slice(0, 2)
      : [Array.from(words[0] ?? "")[0], Array.from(words.at(-1) ?? "")[0]];
  return letters.join("").toUpperCase();
}

export type PersonAvatarSize = "compact" | "pill" | "default" | "sm" | "lg";

const PERSON_AVATAR_SIZE = {
  compact: "size-3.5",
  pill: "size-(--record-pill-mark)",
  default: "size-5",
  sm: "size-6",
  lg: "size-10",
} as const satisfies Record<PersonAvatarSize, string>;

const PERSON_AVATAR_TEXT = {
  compact: "text-2xs",
  pill: "text-2xs",
  default: "text-2xs",
  sm: "text-2xs",
  lg: "text-sm",
} as const satisfies Record<PersonAvatarSize, string>;

/**
 * A person's photo or stable colored initials disc, shared by calendar cells,
 * record pills, audit feeds, the account menu, and settings.
 */
export function PersonAvatar({
  id,
  name,
  image,
  size = "default",
  title,
  className,
}: {
  /** Stable person identifier (ledgerParty shortcode, user ID, or email). When omitted, draws plain initials without hashing the bare name. */
  id?: string | null;
  name: string;
  image?: string | null;
  size?: PersonAvatarSize;
  title?: string;
  className?: string;
}) {
  const initials = personInitials(name);
  const stableId = id?.trim() || null;
  const toneIndex = stableId ? avatarToneIndex(stableId) : null;
  const scaled = size === "compact" || size === "pill";
  return (
    <Avatar
      aria-hidden
      title={title}
      className={cn(
        "inline-flex shrink-0 rounded-full after:hidden",
        PERSON_AVATAR_SIZE[size],
        className,
      )}
    >
      {image ? <AvatarImage src={image} alt="" /> : null}
      <AvatarFallback
        aria-hidden
        data-person-avatar={toneIndex === null ? undefined : toneIndex + 1}
        className={cn(
          "rounded-full leading-none font-semibold tracking-tight shadow-sheet",
          PERSON_AVATAR_TEXT[size],
          toneIndex === null
            ? "bg-well text-foreground-secondary"
            : AVATAR_TONES[toneIndex],
        )}
      >
        {scaled ? (
          <span className="inline-block scale-[0.76] leading-none whitespace-nowrap">
            {initials}
          </span>
        ) : (
          initials
        )}
      </AvatarFallback>
    </Avatar>
  );
}

/**
 * A person reference no evidence resolves: a hollow dashed avatar and a muted
 * label, so "nobody known" reads as a person slot rather than a stray dash.
 */
export function UnknownPersonValue({ label = "Unknown" }: { label?: string }) {
  const dense = useDenseCell();
  if (dense) {
    return (
      <LazyTooltip content={label}>
        {/* Focusable so keyboard users can reach the tooltip's label too. */}
        <span
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a tooltip trigger must take focus; the sr-only label names it.
          tabIndex={0}
          className="inline-flex items-center rounded-full text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span
            aria-hidden
            className="inline-flex size-5 shrink-0 rounded-full border border-dashed border-hairline-strong"
          />
          <span className="sr-only">{label}</span>
        </span>
      </LazyTooltip>
    );
  }
  return (
    <span className="inline-flex min-w-0 items-center gap-1 text-muted-foreground">
      <span
        aria-hidden
        className="inline-flex size-5 shrink-0 rounded-full border border-dashed border-hairline-strong"
      />
      <span className="min-w-0 truncate">{label}</span>
    </span>
  );
}
