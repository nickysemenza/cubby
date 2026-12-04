---
name: Cubby Dense Utility
description: Dense, flat desktop workspaces in light or dark appearance, on a white or near-black surface with cool grey panels, one blue for links and primary controls, colour only for meaning, and record context beside every list.
---

# Design System: Cubby

## Overview

Cubby is a very dense desktop utility, because vertical space is the scarce resource on a desktop record tool and width is not. A flat white working surface (#FFFFFF), a cool grey sidebar (#F7F8FA), 1px dividers, aligned facts and state marks make household records easy to scan and edit. Colour carries meaning only: state, progress, links and the primary action, money direction, and the area marker in the sidebar and breadcrumb. Mobile web remains usable; native Swift apps own fieldwork. Web follows the system light or dark appearance unless this browser's Settings → Appearance picks Light or Dark; hosted native workspaces always follow the system. The resolved scheme is `data-theme` on `<html>`, set before first paint; the dark palette is defined in the design tokens and `src/styles.css`, and components take dark colour only from those tokens.

**Key Characteristics:**

- Dense desktop workspaces with visible information and actions: 12px body, 24px navigation items, 22px table rows (54px with a second line) and 22px column headers.
- Density belongs to fine-pointer desktops. Below 768px, on coarse pointers and in hosted native workspaces (`:root[data-hosted-workspace]`), the base scale stays: 13px body, 28px navigation, 32px rows (54px with a second line), 44px phone targets, and those hosted workspaces keep their shipped colors and radii. One block in `src/styles.css` owns the switch; components consume `--table-row-height`, `--table-header-height`, `--nav-row-height`, `--pill-height`, `--record-pill-height`, `--fact-row-height`, `--control-height*`, `--input-height` and `--section-gap` rather than fixed heights.
- Lists open records in a side inspector; the full record page is one sheet on a cool grey canvas: figures run across, properties run down the side, and records fill the middle.
- Restrained color, the system sans with system mono figures, and flat 1px separators; record pages, the inspector, Settings, Today and the Work queue group their content in flat bordered cards on the page canvas.

The canonical token source, `packages/design-tokens/tokens.json`, owns the palette, spacing, fonts, and separate web geometry (`packages/design-tokens/brand.css` is generated from it). Change tokens and CSS sources rather than generated outputs.

## Colors

### Primary

One blue (#2563EB, dark #58A6FF) marks links, focus rings, primary controls and needs-you pills; ink (#1F2328, dark #E6EDF3) carries text and secondary ink (#656D76, dark #9198A1) carries labels. Work state uses meaning-only colours (`running`, `done`, `failed`, `stalled`, hollow `queued`, `paused`, completed progress). Every text pair maintains at least 4.5:1 contrast and every mark or fill at least 3:1 in both appearances. Citron remains one cell of the ink shelf-grid logo and a sparse focus mark; it never means success or warning.

### Secondary

Domain hues mark wayfinding across Plan (purple), Cook (ochre), Pantry (teal), Garden (olive), House (terracotta), Purchases (rose), and Finance (blue), plus calendar event edges. Identity glyphs and category pills outside navigation stay neutral ink and quiet tints. Positive, warning, destructive, info, and neutral status tokens communicate condition with text or icons rather than decorative colour.

### Action

Action color marks pending decisions: create is blue, link/attach is neutral graphite, change is muted ochre, and remove is destructive.

### Neutral

The white working surface (#FFFFFF / #0D1117), page canvas (#F5F6F8 / #010409), sidebar (#F7F8FA / #10151C), inset (#F4F5F7 / #181E26), and 1px hairlines (#E5E7EB / #2A3038) separate regions without decorating every record. Hosted native workspaces keep warm dark values from the native dark tokens.

## Typography

System sans (`system-ui`, SF Pro on Apple platforms) serves identity, body, labels, controls, and tables; system mono (`ui-monospace`, SF Mono) serves shortcodes, money, counts, and tabular figures. Desktop scales 11/12/13/15/20px (`text-xs` 11px captions/headers, `text-sm` 12px body, `text-base` 13px row titles/facts, `text-lg` 15px section titles, `text-xl` 20px page/record titles, `text-md` 12px controls; phone/coarse base raises body to 13px and captions to 12px). Nothing renders under 11px. Hierarchy comes from size and weight with sentence-case labels.

## Layout & Elevation

- Collapsible desktop sidebar (`176px` expanded / `40px` rail) owns global search and create (`Cmd+K`); there is no global desktop command header. Hub pages share one `36px` header row with underline tabs (`44px` on phone).
- Width adapts to pane width (stepping around `912px`/`1100px`), never wrapping whole pages horizontally; only wide tables scroll horizontally inside their band.
- Resting sections are open and flat, separated by 1px hairlines and whitespace; record cards use a 1px border and no shadow. Shadows belong only to floating layers (`Overlay`, popovers, menus, dialogs).
- Motion marks arrival and consequence (`--brand-motion-exit` 100ms, `-fast` 120ms, `-standard` 180ms, `-slow` 240ms), respects reduced motion, animates only opacity/transform, and never slows keyboard navigation (`J`/`K`, `Enter`, `Esc`) or adds staggered row entrances, skeleton shimmer, or `transition-all`.

## Shapes

Web controls use 6px radii, chips 4px, floating panels 8px, and record cards 12px. Inputs use the surface color and a hairline border; record pills keep a hairline outline and fill on hover.

## Do's and Don'ts

### Do:

- **Do** show a fact once: every singular fact reads in its fact band, never repeated in another section, with quiet add/dash affordances when empty.
- **Do** draw state with `StateBadge`, progress with `ProgressMeter`, kind with `KindTag`, money with `CurrencyValue` / `formatCurrency`, and ordinary overlays with `Overlay`.
- **Do** preserve continuous section navigation, mounted drafts, and URL history, keeping Edit and the primary workflow visible and keyboard accessible.

### Don't:

- **Don't** restore a global desktop header, wrap resting analytical sections in cards, or add tabs to detail pages.
- **Don't** expand desktop rows past 22px (54px in two-line mode) or add decorative cards, invented metrics, or placeholder illustrations.
- **Don't** trade readable text, visible focus, or 44px phone touch targets for density.
