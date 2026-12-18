import tokens from "@cubby/design-tokens/tokens.json";
import { describe, expect, it } from "vite-plus/test";

import {
  countTokenTweaks,
  EMPTY_TOKEN_TWEAKS,
  normalizeHex,
  renderTokenDiffText,
  renderTokenOverridesCss,
  TWEAKABLE_MOTIONS,
  TWEAKABLE_RADII,
  withColorTweak,
  withMetricTweak,
} from "./token-tweaker-state";

describe("token-tweaker-state", () => {
  it("emits empty CSS and diff when untouched", () => {
    expect(countTokenTweaks(EMPTY_TOKEN_TWEAKS)).toBe(0);
    expect(renderTokenOverridesCss(EMPTY_TOKEN_TWEAKS)).toBe("");
    expect(renderTokenDiffText(EMPTY_TOKEN_TWEAKS)).toBe("");
  });

  it("tracks independent light/dark color overrides and clears back to default", () => {
    let tweaks = withColorTweak(
      EMPTY_TOKEN_TWEAKS,
      "canvas",
      "light",
      "#F0F2EC",
    );
    tweaks = withColorTweak(tweaks, "canvas", "dark", "101511");
    expect(countTokenTweaks(tweaks)).toBe(2);

    const css = renderTokenOverridesCss(tweaks);
    expect(css).toContain(':root,\n[data-theme="light"]');
    expect(css).toContain("--brand-canvas: #f0f2ec;");
    expect(css).toContain(':root[data-theme="dark"],\n[data-theme="dark"]');
    expect(css).toContain("--brand-canvas: #101511;");

    const diff = renderTokenDiffText(tweaks);
    expect(diff).toContain(
      `- colors.canvas.light: ${tokens.colors.canvas.light} -> #F0F2EC`,
    );
    expect(diff).toContain(
      `- colors.canvas.dark: ${tokens.colors.canvas.dark} -> #101511`,
    );

    // Setting back to the original token value removes the override.
    tweaks = withColorTweak(
      tweaks,
      "canvas",
      "light",
      tokens.colors.canvas.light,
    );
    tweaks = withColorTweak(tweaks, "canvas", "dark", null);
    expect(countTokenTweaks(tweaks)).toBe(0);
    expect(renderTokenOverridesCss(tweaks)).toBe("");
  });

  it("clamps metric overrides and formats units in CSS and diff", () => {
    const sheetRadius = TWEAKABLE_RADII.find(
      (spec) => spec.token === "radius-sheet",
    );
    const fastMotion = TWEAKABLE_MOTIONS.find(
      (spec) => spec.token === "motion-fast",
    );
    expect(sheetRadius).toBeDefined();
    expect(fastMotion).toBeDefined();
    if (!sheetRadius || !fastMotion) return;

    const nextSheetRadius = sheetRadius.defaultValue === 18 ? 10 : 18;
    let tweaks = withMetricTweak(
      EMPTY_TOKEN_TWEAKS,
      sheetRadius,
      nextSheetRadius,
    );
    tweaks = withMetricTweak(tweaks, fastMotion, 999);
    expect(countTokenTweaks(tweaks)).toBe(2);

    const css = renderTokenOverridesCss(tweaks);
    expect(css).toContain(`--brand-radius-sheet: ${nextSheetRadius}px;`);
    expect(css).toContain("--brand-motion-fast: 500ms;");

    const diff = renderTokenDiffText(tweaks);
    expect(diff).toContain(
      `- values.radius-sheet: ${tokens.values["radius-sheet"]} -> ${nextSheetRadius}px`,
    );
    expect(diff).toContain(
      `- values.motion-fast: ${tokens.values["motion-fast"]} -> 500ms`,
    );
  });

  it("validates 6-digit hex inputs", () => {
    expect(normalizeHex("abc123")).toBe("#abc123");
    expect(normalizeHex("#ABCDEF")).toBe("#abcdef");
    expect(normalizeHex("#123")).toBeNull();
    expect(normalizeHex("not-a-color")).toBeNull();
  });
});
