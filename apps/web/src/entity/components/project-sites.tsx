import { parseShortcode } from "@cubby/schemas/values/shortcode";

import { EntityRefLink } from "./entity-ref-link";

/** The stored list can mix site names and Location shortcodes. Keep both
 * spellings intact and resolve only the latter for display. */
export function projectSite(site: string) {
  const code = parseShortcode(site);
  return code?.type === "location" ? (
    <EntityRefLink entity="location" id={code.shortcode} />
  ) : (
    <span className="wrap-anywhere whitespace-normal">{site}</span>
  );
}

export function ProjectSiteList({ names }: { names: readonly string[] }) {
  return (
    <span className="inline-flex max-w-full flex-wrap items-center gap-1 align-middle">
      {names.map((name) => (
        <span key={name} className="min-w-0">
          {projectSite(name)}
        </span>
      ))}
    </span>
  );
}
