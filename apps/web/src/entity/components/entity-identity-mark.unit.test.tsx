import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";

import { EntityIdentityMark } from "./entity-identity-mark";

const SAMPLE_IMAGE = {
  url: "https://images.example/vendor-logo.png",
};

describe("EntityIdentityMark entityBadge", () => {
  it("layers an entity-type corner badge when showing a cover image, emoji, avatar, option glyph, or foreign entity icon", () => {
    const coverView = render(
      <EntityIdentityMark
        entity="purchase"
        id="PUR-AAAAA"
        name="Synthetic order"
        displayImage={SAMPLE_IMAGE}
        pixels={28}
        entityBadge
        preview={false}
      />,
    );
    expect(
      coverView.container.querySelector('[data-entity-badge="purchase"]'),
    ).not.toBeNull();
    coverView.unmount();

    const emojiView = render(
      <EntityIdentityMark
        entity="project"
        id="PRJ-AAAAA"
        name="Kitchen update"
        displayImage={null}
        emoji="🏠"
        pixels={28}
        entityBadge
      />,
    );
    expect(
      emojiView.container.querySelector('[data-entity-badge="project"]'),
    ).not.toBeNull();
    emojiView.unmount();

    const personView = render(
      <EntityIdentityMark
        entity="ledgerParty"
        id="LPY-AAAAA"
        name="Alex Morgan"
        displayImage={null}
        pixels={28}
        entityBadge
      />,
    );
    expect(
      personView.container.querySelector('[data-entity-badge="ledgerParty"]'),
    ).not.toBeNull();
    personView.unmount();

    const transferView = render(
      <EntityIdentityMark
        entity="ledgerTransfer"
        id="LTR-AAAAA"
        name="Alex → Morgan"
        displayImage={null}
        pixels={28}
        entityBadge
      />,
    );
    expect(
      transferView.container.querySelector(
        '[data-entity-badge="ledgerTransfer"]',
      ),
    ).not.toBeNull();
    transferView.unmount();

    const glyphView = render(
      <EntityIdentityMark
        entity="productCategory"
        id="PCT-AAAAA"
        name="Pantry staples"
        displayImage={null}
        record={{ effectiveFeature: "food" }}
        pixels={28}
        entityBadge
      />,
    );
    expect(
      glyphView.container.querySelector(
        '[data-entity-badge="productCategory"]',
      ),
    ).not.toBeNull();
    glyphView.unmount();

    const runView = render(
      <EntityIdentityMark
        entity="run"
        id="RUN-AAAAA"
        name="Purchase import"
        displayImage={null}
        record={{ iconEntity: "purchase" }}
        pixels={28}
        entityBadge
      />,
    );
    expect(
      runView.container.querySelector('[data-entity-badge="run"]'),
    ).not.toBeNull();
    runView.unmount();
  });

  it("omits the corner badge when the primary mark is already the bare entity icon or an image degrades to it", () => {
    const bareView = render(
      <EntityIdentityMark
        entity="email"
        id="EML-AAAAA"
        name="Order receipt"
        displayImage={null}
        pixels={28}
        entityBadge
      />,
    );
    expect(bareView.container.querySelector("[data-entity-badge]")).toBeNull();
    bareView.unmount();

    const sameIconRunView = render(
      <EntityIdentityMark
        entity="run"
        id="RUN-AAAAA"
        name="Maintenance"
        displayImage={null}
        record={{ iconEntity: "run" }}
        pixels={28}
        entityBadge
      />,
    );
    expect(
      sameIconRunView.container.querySelector("[data-entity-badge]"),
    ).toBeNull();
    sameIconRunView.unmount();

    const brokenImageView = render(
      <EntityIdentityMark
        entity="purchase"
        id="PUR-AAAAA"
        name="Broken cover order"
        displayImage={SAMPLE_IMAGE}
        pixels={28}
        entityBadge
        preview={false}
      />,
    );
    expect(
      brokenImageView.container.querySelector('[data-entity-badge="purchase"]'),
    ).not.toBeNull();
    const img = brokenImageView.container.querySelector("img");
    expect(img).not.toBeNull();
    // First error retries original URL when transform was applied; trigger twice if needed.
    fireEvent.error(img!);
    const retryImg = brokenImageView.container.querySelector("img");
    if (retryImg) fireEvent.error(retryImg);
    expect(
      brokenImageView.container.querySelector("[data-entity-badge]"),
    ).toBeNull();
    brokenImageView.unmount();
  });
});
