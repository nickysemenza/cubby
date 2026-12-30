import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { ICONS } from "@cubby/schemas/values/icons";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { optionGlyphName } from "~/ui/domain/option-glyph";
import { OPTION_GLYPH_NAMES } from "~/ui/domain/option-glyphs.gen";

import {
  FloatingInspectorLayout,
  SIDE_PANEL_WIDTH_VAR,
} from "./floating-inspector";
import { usePanelDrill } from "./panel-drill";
import { SidePanel } from "./side-panel";

afterEach(() => {
  cleanup();
  document.documentElement.style.removeProperty(SIDE_PANEL_WIDTH_VAR);
  sessionStorage.clear();
});

function renderPanel() {
  const keys = { onPrev: vi.fn(), onNext: vi.fn(), onClose: vi.fn() };
  render(
    <>
      <input aria-label="Search" />
      <SidePanel
        label="Task inspector"
        title="Book cabin"
        code="TSK-TEST"
        {...keys}
      >
        <p>Body</p>
      </SidePanel>
    </>,
  );
  return keys;
}

describe("SidePanel", () => {
  it("steps with J/K and closes with Esc, but not while typing", () => {
    const keys = renderPanel();
    fireEvent.keyDown(document.body, { key: "j" });
    fireEvent.keyDown(document.body, { key: "k" });
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(keys.onNext).toHaveBeenCalledOnce();
    expect(keys.onPrev).toHaveBeenCalledOnce();
    expect(keys.onClose).toHaveBeenCalledOnce();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Search" }), {
      key: "j",
    });
    expect(keys.onNext).toHaveBeenCalledOnce();
  });
});

function DrillButton() {
  const drill = usePanelDrill();
  return (
    <button
      type="button"
      onClick={() =>
        drill?.push({
          key: "related",
          title: "Related record",
          content: (
            <SidePanel label="Project inspector" title="Holiday hosting">
              <p>Related body</p>
            </SidePanel>
          ),
        })
      }
    >
      Open related
    </button>
  );
}

// Regression: each SidePanel bound its own Esc listener, so a drilled panel
// closed the whole inspector (or both levels) on one press.
describe("FloatingInspectorLayout", () => {
  it("pops one level on Esc, then closes; J/K stay with the root", () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((media: string) => ({
        media,
        matches: true,
        addEventListener() {},
        removeEventListener() {},
      })),
    );
    const keys = { onPrev: vi.fn(), onNext: vi.fn(), onClose: vi.fn() };
    render(
      <FloatingInspectorLayout
        title="Fix hall closet hinge"
        onClose={keys.onClose}
        panel={
          <SidePanel
            label="Task inspector"
            title="Fix hall closet hinge"
            code="TSK-TEST"
            onClose={keys.onClose}
            onPrev={keys.onPrev}
            onNext={keys.onNext}
          >
            <DrillButton />
          </SidePanel>
        }
      >
        <p>Content</p>
      </FloatingInspectorLayout>,
    );
    expect(
      screen.getByRole("complementary", { name: "Task inspector" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open related" }));
    expect(screen.getByText("Related body")).toBeVisible();
    expect(
      screen.getByRole("navigation", { name: "Panel path" }),
    ).toHaveTextContent("Fix hall closet hingeRelated record");
    fireEvent.keyDown(document.body, { key: "j" });
    expect(keys.onNext).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(keys.onClose).not.toHaveBeenCalled();
    expect(screen.queryByText("Related body")).toBeNull();
    fireEvent.keyDown(document.body, { key: "j" });
    expect(keys.onNext).toHaveBeenCalledOnce();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(keys.onClose).toHaveBeenCalledOnce();
  });
});

describe("declared option glyphs", () => {
  it("names only glyphs the web glyph map can draw", () => {
    const declared = Object.values(entityFieldModels).flatMap((model) =>
      model.fields.flatMap((field) =>
        [
          ...(field.control?.options ?? []),
          ...(field.display.valueOptions ?? []),
        ].flatMap((option) =>
          "glyph" in option && option.glyph ? [option.glyph] : [],
        ),
      ),
    );
    expect(declared.length).toBeGreaterThan(0);
    expect(declared.filter((name) => optionGlyphName(name) === null)).toEqual(
      [],
    );
  });

  it("declares web and native icon metadata for every option and entity", () => {
    const names = [
      ...OPTION_GLYPH_NAMES,
      ...Object.values(entityRoster).map((roster) => roster.icon),
    ];
    expect(
      names.filter((name) => {
        const spec: { iconify?: string; sfSymbol?: string } = ICONS[name];
        return !spec.iconify || !spec.sfSymbol;
      }),
    ).toEqual([]);
  });
});
