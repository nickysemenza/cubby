export type EntityOverrideComparison = Readonly<{
  path: string;
  declared: string;
  without: string | null;
  status: "changed" | "unchanged" | "invalid";
  reason: string | null;
}>;
