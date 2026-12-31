import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_DENSE_CELL,
  DenseCellContext,
} from "~/ui/data-ink/stacked-value";
import { PageHeader } from "~/ui/surfaces/page-header";

import { Facts } from "./facts";
import { KeyNumbers } from "./key-numbers";
import { RecordPill, RecordPillHost } from "./record-pill";

const mark = <span aria-hidden="true">•</span>;

describe("shared record layout components", () => {
  it("truncates RecordPill to one line by default and exposes full name on title while keeping amounts atomic", () => {
    render(
      <RecordPillHost host="mixed">
        <RecordPill
          type="PUR"
          name="Sample Neighborhood Grocer Order"
          qualifier="ORDER-000123456789"
          fact={{ text: "$1,234.56" }}
          mark={mark}
        />
      </RecordPillHost>,
    );

    const name = screen.getByText("Sample Neighborhood Grocer Order");
    const qualifier = screen.getByText("ORDER-000123456789");
    const fact = screen.getByText("$1,234.56");
    const pill = name.closest("[data-entity-pill]");

    expect(name.className).toContain("truncate");
    expect(qualifier.className).toContain("truncate");
    expect(pill).toHaveAttribute(
      "title",
      "Sample Neighborhood Grocer Order · ORDER-000123456789",
    );
    expect(pill).toHaveAttribute("data-wrap", "truncate");
    expect(fact.className).toContain("shrink-0");
    expect(fact.className).toContain("whitespace-nowrap");
  });

  it("wraps RecordPill on word boundaries when opt-in wrap='words' is set outside dense cells", () => {
    const { rerender } = render(
      <RecordPillHost host="default" wrap="words">
        <RecordPill
          type="PUR"
          name="Sample Neighborhood Grocer Order"
          qualifier="ORDER-000123456789"
          fact={{ text: "$1,234.56" }}
          mark={mark}
        />
      </RecordPillHost>,
    );

    const name = screen.getByText("Sample Neighborhood Grocer Order");
    const qualifier = screen.getByText("ORDER-000123456789");
    const pill = name.closest("[data-entity-pill]");

    expect(name.className).not.toContain("truncate");
    expect(qualifier.className).not.toContain("truncate");
    expect(name.parentElement?.className).toContain("break-words");
    expect(pill).toHaveAttribute("data-wrap", "words");

    // Dense table cells keep single-line truncation even if wrap="words" is requested.
    rerender(
      <DenseCellContext.Provider value={DEFAULT_DENSE_CELL}>
        <RecordPill
          wrap="words"
          type="PUR"
          name="Compact Table Record"
          qualifier="REF-999"
          fact={{ text: "$42.00" }}
          mark={mark}
        />
      </DenseCellContext.Provider>,
    );

    expect(screen.getByText("Compact Table Record").className).toContain(
      "truncate",
    );
    expect(screen.getByText("REF-999").className).toContain("truncate");
  });

  it("preserves single-line truncation when explicit oneLine overrides wrap='words'", () => {
    render(
      <RecordPillHost host="default" wrap="words">
        <RecordPill
          oneLine
          type="VEN"
          name="Explicit One Line Record"
          qualifier="SUB-100"
          mark={mark}
        />
      </RecordPillHost>,
    );

    expect(screen.getByText("Explicit One Line Record").className).toContain(
      "truncate",
    );
    expect(screen.getByText("SUB-100").className).toContain("truncate");
  });

  it("sets title on RecordPill when ancestors are elided in strip mode", () => {
    render(
      <RecordPillHost host="strip">
        <RecordPill
          oneLine
          name="Tune-up"
          title="Mobility / Vehicle / Tune-up"
          mark={mark}
        />
      </RecordPillHost>,
    );

    const name = screen.getByText("Tune-up");
    const pill = name.closest("[data-entity-pill]");
    expect(name.className).toContain("truncate");
    expect(pill).toHaveAttribute("title", "Mobility / Vehicle / Tune-up");
  });

  it("wraps long IDs in Facts while keeping money elements atomic", () => {
    const checksum =
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    render(
      <>
        <Facts
          layout="list"
          facts={[
            {
              label: "Checksum",
              value: <code>{checksum}</code>,
            },
          ]}
        />
        <Facts
          layout="inline"
          facts={[
            {
              label: "Message",
              value: "msg_0000000000000000000000",
            },
          ]}
        />
      </>,
    );

    const listValue = screen.getByText(checksum).parentElement;
    expect(listValue?.className).toContain("wrap-anywhere");
    expect(listValue?.className).toContain("[&_.money]:whitespace-nowrap");

    const inlineValue = screen.getByText("msg_0000000000000000000000");
    expect(inlineValue.className).toContain("wrap-anywhere");
    expect(inlineValue.className).toContain("[&_.money]:whitespace-nowrap");
    expect(inlineValue.parentElement?.className).toContain("max-w-full");
  });

  it("keeps glance money atomic with fluid sizing and wraps unbroken KeyNumbers text", () => {
    render(
      <KeyNumbers
        label="Summary figures"
        layout="strip"
        glance
        items={[
          { label: "Total", value: "$12,345.67", money: true },
          {
            label: "Identifier",
            value: "RUN-AAAAAAAAAAAAAAAAAAAAAA",
            context: "ctx_bbbbbbbbbbbbbbbbbbbbbb",
          },
        ]}
      />,
    );

    const total = screen.getByText("$12,345.67");
    expect(total.className).toContain("whitespace-nowrap");
    expect(total.className).toContain("clamp(0.9375rem,9.5cqi,1.125rem)");

    const identifier = screen.getByText("RUN-AAAAAAAAAAAAAAAAAAAAAA");
    expect(identifier.className).toContain("wrap-anywhere");

    const context = screen.getByText("ctx_bbbbbbbbbbbbbbbbbbbbbb");
    expect(context.className).toContain("wrap-anywhere");
  });

  it("reserves label min-content width and wraps long column KeyNumbers values", () => {
    const { container } = render(
      <KeyNumbers
        label="Product figures"
        layout="column"
        items={[
          {
            id: "field:unitPrice",
            label: "Unit price",
            value: "$2.50/oz · $0.088/g · average of 3 estimated prices",
          },
        ]}
      />,
    );

    const row = container.querySelector('[data-key-number="field:unitPrice"]');
    expect(row?.className).toContain(
      "grid-cols-[minmax(min-content,1fr)_minmax(0,auto)]",
    );
    const value = screen.getByText(
      "$2.50/oz · $0.088/g · average of 3 estimated prices",
    );
    expect(value.className).toContain("wrap-break-word");
    expect(value.className).toContain("text-balance");
  });

  it("constrains wrapped PageHeader actions and wraps long titles, breadcrumbs, and facts", () => {
    const { rerender } = render(
      <PageHeader
        layout="stacked"
        breadcrumb="Category / Section / Long Unbroken Segment 000000000000000"
        title="Synthetic_Record_Title_Without_Spaces_0000000000"
        facts={["sender.example <alerts@example.test>", "Owner"]}
        description="Description_Without_Spaces_00000000000000000"
        actions={<button type="button">Primary action</button>}
      />,
    );

    expect(
      screen.getByRole("heading", {
        name: "Synthetic_Record_Title_Without_Spaces_0000000000",
      }).className,
    ).toContain("wrap-anywhere");
    expect(
      screen.getByText("sender.example <alerts@example.test>").className,
    ).toContain("wrap-anywhere");
    expect(
      screen.getByText("Description_Without_Spaces_00000000000000000")
        .className,
    ).toContain("wrap-anywhere");
    const stackedActionWrapper = screen.getByRole("button", {
      name: "Primary action",
    }).parentElement?.parentElement;
    expect(stackedActionWrapper?.className).toContain("max-w-full");
    expect(stackedActionWrapper?.className).toContain("min-w-0");

    rerender(
      <PageHeader
        layout="inline"
        title="Inline Header"
        actions={<button type="button">Inline action</button>}
      />,
    );
    const inlineActionWrapper = screen.getByRole("button", {
      name: "Inline action",
    }).parentElement?.parentElement;
    expect(inlineActionWrapper?.className).toContain("max-w-full");
    expect(inlineActionWrapper?.className).toContain("min-w-0");
  });
});
