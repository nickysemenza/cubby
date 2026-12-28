import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { ProductColor } from "./product-color";

const render = (value: string, brand?: string | null, name?: string) =>
  renderToStaticMarkup(
    <ProductColor value={value} brand={brand} name={name} />,
  );

describe("ProductColor", () => {
  it("keeps the label and marks the outlined swatch as decorative", () => {
    const html = render("Black with Yellow Lid");
    expect(html).toContain("Black with Yellow Lid");
    expect(html).toContain("linear-gradient(90deg, #171717 50%, #e5c52d 50%)");
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain("border-hairline-strong");
  });

  it("uses the published palette only for identified Bambu PLA Matte", () => {
    expect(render("Bone White", "Bambu Lab", "PLA Matte")).toContain("#CBC6B8");
    expect(render("Grass Green (11500)", "Bambu Lab", "PLA Matte")).toContain(
      "#61C680",
    );
    expect(render("11104", "Bambu Lab", "PLA Matte")).toContain("#757575");
    expect(render("Bone White", "Other", "PLA Matte")).not.toContain(
      "aria-hidden",
    );
    expect(render("Bone White", "Bambu Lab", "PLA Basic")).not.toContain(
      "aria-hidden",
    );
    expect(
      render("Bone White (11500)", "Bambu Lab", "PLA Matte"),
    ).not.toContain("aria-hidden");
  });

  it("recognizes explicit hex and leaves ambiguous or partially unknown colors as text", () => {
    expect(render("#AABBCC")).toContain("#aabbcc");
    expect(render("Moonstone")).not.toContain("aria-hidden");
    expect(render("Black / Moonstone")).not.toContain("aria-hidden");
  });
});
