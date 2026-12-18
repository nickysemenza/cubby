import type { ChartTokens } from "~/lib/chart-theme";

/** Deterministic tokens for option-builder tests: CSS expressions resolve to
 * themselves, so assertions name the token a mark uses. */
export const TEST_CHART_TOKENS: ChartTokens = {
  epoch: 0,
  background: "rgb(251, 252, 248)",
  card: "rgb(255, 255, 255)",
  foreground: "rgb(28, 36, 30)",
  foregroundStrong: "rgb(20, 26, 22)",
  mutedForeground: "rgb(97, 105, 95)",
  border: "rgb(226, 230, 222)",
  positive: "rgb(24, 110, 74)",
  destructive: "rgb(186, 38, 57)",
  neutral: "rgb(97, 105, 95)",
  fontSans: "system-ui",
  fontMono: "ui-monospace",
  palette: ["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8"],
  seq: ["s1", "s2", "s3", "s4", "s5"],
  resolveColor: (css) => css,
};
