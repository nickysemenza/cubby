/** Visual entities require displayable media as a polish check before earning 100. */
export const displayImageQualityCheck = (entity: string) => ({
  id: `${entity.toLowerCase()}_display_image`,
  facet: "provenance" as const,
  kind: "missing" as const,
  scoring: "weighted" as const,
  tier: "polish" as const,
  exceptions: "forbidden" as const,
  satisfiedLabel: "Display image available",
  placement: { section: "images" },
  label: "No display image",
  message:
    "No displayable image is available, directly or through related records.",
});
