import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";

import { PersonAvatar } from "./person-avatar";

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-theme");
});

function parseRgb(color: string): [number, number, number] {
  const probe = document.createElement("span");
  probe.style.color = color;
  document.body.append(probe);
  const resolved = getComputedStyle(probe).color;
  probe.remove();
  const srgb = /color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/.exec(resolved);
  if (srgb) {
    return [
      Number(srgb[1]) * 255,
      Number(srgb[2]) * 255,
      Number(srgb[3]) * 255,
    ];
  }
  const rgb = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/.exec(resolved);
  if (!rgb) throw new Error(`Could not parse color: ${color} -> ${resolved}`);
  return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const linear = (channel: number) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

function contrastRatio(
  fg: [number, number, number],
  bg: [number, number, number],
): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

// Deterministic ids covering all 8 avatar tone slots (1..8).
const TONE_SAMPLE_IDS = Array.from(
  { length: 40 },
  (_, i) => `member-tone-${i}`,
);

it("reaches at least 4.5:1 contrast for member initials across all 8 tones in light and dark", () => {
  for (const theme of ["light", "dark"] as const) {
    document.documentElement.setAttribute("data-theme", theme);
    const { container } = render(
      <div>
        {TONE_SAMPLE_IDS.map((id, index) => (
          <PersonAvatar key={id} id={id} name={`Member ${index}`} />
        ))}
      </div>,
    );

    const seenTones = new Set<string>();
    const fallbacks = container.querySelectorAll<HTMLElement>(
      "[data-person-avatar]",
    );
    for (const fallback of fallbacks) {
      const tone = fallback.getAttribute("data-person-avatar");
      if (!tone || seenTones.has(tone)) continue;
      seenTones.add(tone);

      const style = getComputedStyle(fallback);
      const fg = parseRgb(style.color);
      const bg = parseRgb(style.backgroundColor);
      expect(
        contrastRatio(fg, bg),
        `${theme} tone ${tone} backgroundColor (${style.color} on ${style.backgroundColor})`,
      ).toBeGreaterThanOrEqual(4.5);

      // Also verify every resolved color stop inside the radial gradient.
      const stops = style.backgroundImage.match(
        /rgb\([^)]+\)|color\(srgb[^)]+\)/g,
      );
      expect(
        stops?.length ?? 0,
        `${theme} tone ${tone} gradient`,
      ).toBeGreaterThanOrEqual(2);
      for (const stop of stops ?? []) {
        const stopRgb = parseRgb(stop);
        expect(
          contrastRatio(fg, stopRgb),
          `${theme} tone ${tone} gradient stop (${style.color} on ${stop})`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }

    expect(seenTones.size).toBe(8);
    cleanup();
  }
});
