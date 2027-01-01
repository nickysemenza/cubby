/**
 * Failures: a Vendor discovery query searches the Vendor's name as free text
 * or lets a stored sender carry Gmail operators.
 */
import { vendorId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import { vendorSearchGap, vendorSearchTerms } from "./vendor-identity";
import {
  genericSenderMailQueries,
  openMailSearchDefect,
  vendorMailQueries,
} from "./vendor-mail-scope";

const id = vendorId.parse("00000000-0000-4000-8000-00000000000a");

describe("vendor mail queries", () => {
  it("searches only verified senders and the website domain", () => {
    const queries = vendorMailQueries(
      id,
      vendorSearchTerms({
        website: "https://www.kettle.example.co.uk/shop",
        orderEmailSenders: ["Orders@Kettle-Mail.example.test"],
      }),
    );
    expect(queries).toEqual([
      { key: `vendor:${id}:domain:example.co.uk`, query: '"example.co.uk"' },
      {
        key: `vendor:${id}:from:orders@kettle-mail.example.test`,
        query: "from:orders@kettle-mail.example.test",
      },
    ]);
  });

  it("never turns a stored sender with Gmail operators into a query", () => {
    expect(
      vendorMailQueries(id, [
        "orders@kettle.example.test",
        "shop.example.test OR in:anywhere",
        '"quoted@example.test"',
        "{a.example.test b.example.test}",
        "-from:me",
      ]),
    ).toEqual([
      {
        key: `vendor:${id}:from:orders@kettle.example.test`,
        query: "from:orders@kettle.example.test",
      },
    ]);
  });

  it("produces no query for a Vendor without a sender or website", () => {
    expect(
      vendorMailQueries(
        id,
        vendorSearchTerms({ website: null, orderEmailSenders: [] }),
      ),
    ).toEqual([]);
    expect(
      vendorSearchTerms({
        website: "https://shopifyemail.com",
        orderEmailSenders: [
          "store+100001@t.shopifyemail.com",
          "store+200002@t.shopifyemail.com",
          "NOREPLY@ORDER.ONLINE",
        ],
      }),
    ).toEqual([
      "store+100001@t.shopifyemail.com",
      "store+200002@t.shopifyemail.com",
    ]);
    expect(
      vendorSearchGap(
        {
          website: "https://shopifyemail.com",
          orderEmailSenders: ["noreply@order.online"],
        },
        () => false,
      ),
    ).toMatchObject({ fix: "add_identity" });
  });
});

describe("generic sender mail queries", () => {
  it("requires the Vendor's name or alias beside the generic senders", () => {
    const [search] = genericSenderMailQueries({
      id,
      name: 'Kettle "&" Co',
      aliases: ["Kettle Press", "K."],
    });
    expect(search?.query).toMatch(
      /^\{from:\S+(?: from:\S+)*\} \{"Kettle & Co" "Kettle Press"\}$/u,
    );
    expect(search?.query).toContain("from:no-reply@squarespace.info");
    expect(openMailSearchDefect(search?.query ?? "")).toBe(null);
  });

  it("does not search all generic mail for a name without words", () => {
    expect(
      genericSenderMailQueries({ id, name: '"!"', aliases: ["..."] }),
    ).toEqual([]);
  });
});

describe("controlled mail search closure", () => {
  it("accepts a self-contained query", () => {
    expect(openMailSearchDefect('"123-4567890" OR (subject:{a b})')).toBe(null);
  });

  it("names the defect that would let a query escape the Vendor scope", () => {
    expect(openMailSearchDefect(") OR in:anywhere OR (")).toBe(
      "it closes an unopened or mismatched )",
    );
    expect(openMailSearchDefect("receipt OR")).toBe(
      "it starts or ends with OR/AND",
    );
    expect(openMailSearchDefect('"order 1')).toBe('it leaves a " quote open');
    expect(openMailSearchDefect("(order {1")).toBe("it leaves ({ open");
    expect(openMailSearchDefect("order\\ 1")).toBe("it contains a backslash");
  });
});
