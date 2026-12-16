import { financialTransactionSettlementViolation } from "@cubby/schemas/financial-transaction";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { describe, expect, it } from "vite-plus/test";

import {
  decideStatementKind as decideStatementKindMinor,
  isLoanPayment,
  kindAgreed,
  ownAccountNamed,
  statementTransactionKind as statementTransactionKindMinor,
} from "~/domains/transaction-import/server/policy/statement-transaction-kind";

const statementTransactionKind = ({
  amount,
  ...rest
}: Omit<Parameters<typeof statementTransactionKindMinor>[0], "amountMinor"> & {
  amount: number;
}) =>
  statementTransactionKindMinor({ ...rest, amountMinor: moneyToMinor(amount) });

const decideStatementKind = ({
  amount,
  ...rest
}: Omit<Parameters<typeof decideStatementKindMinor>[0], "amountMinor"> & {
  amount: number;
}) => decideStatementKindMinor({ ...rest, amountMinor: moneyToMinor(amount) });

describe("statementTransactionKind", () => {
  it("recognizes earned bank interest filed under a generic income category", () => {
    expect(
      statementTransactionKind({
        sourceCategory: "Other Income",
        amount: -8,
        accountKind: "bank_account",
        rawDescription: "INTEREST PAYMENT",
      }),
    ).toEqual({ kind: "interest", kindSource: "rule" });
  });
  it("recognizes the loan payment entry without treating escrow tax as a payment", () => {
    expect(
      isLoanPayment(
        { kind: "loan" },
        { rawDescription: "PAYMENT", merchant: null },
      ),
    ).toBe(true);
    expect(
      isLoanPayment(
        { kind: "loan" },
        { rawDescription: "COUNTY TAX PMT", merchant: null },
      ),
    ).toBe(false);
    expect(
      isLoanPayment(
        { kind: "other" },
        { rawDescription: "PAYMENT", merchant: null },
      ),
    ).toBe(false);
  });
  it.each([
    ["Paychecks", -2500, "income", "rule"],
    ["Interest", 1.25, "interest", "rule"],
    ["Interest", -8.66, "interest", "rule"],
    ["Financial Fees", -35, "adjustment", "rule"],
    ["Transfer", 500, "account_transfer", "rule"],
    ["Transfer", -500, "account_transfer", "rule"],
    ["Credit Card Payment", 900, "credit_card_payment", "rule"],
    ["Balance Adjustments", 3, "adjustment", "rule"],
    ["Financial Fees", 35, "fee", "rule"],
    ["Groceries", 42.1, "purchase", "rule"],
    ["Payment", -74.38, "credit_card_payment", "rule"],
    ["Credit", -12, "refund", "rule"],
    ["Dividends & Capital Gains", -10, "income", "rule"],
  ] as const)("maps %s at %d to %s", (category, amount, kind, source) => {
    expect(
      statementTransactionKind({ sourceCategory: category, amount }),
    ).toEqual({ kind, kindSource: source });
  });

  it("falls back to the amount's direction when no category speaks", () => {
    expect(
      statementTransactionKind({ sourceCategory: null, amount: 20 }),
    ).toEqual({ kind: "purchase", kindSource: "sign" });
    expect(
      statementTransactionKind({ sourceCategory: null, amount: -20 }),
    ).toEqual({ kind: "refund", kindSource: "sign" });
  });

  // A card payment under a provider's own "Payment" category was once read as a
  // spending refund and offered for bulk acceptance.
  it("leaves an inflow under an unrecognized category for a label", () => {
    expect(
      statementTransactionKind({ sourceCategory: "Groceries", amount: -12 }),
    ).toEqual({ kind: "refund", kindSource: "sign" });
    expect(
      statementTransactionKind({ sourceCategory: "Other", amount: -74.38 }),
    ).toEqual({ kind: "refund", kindSource: "sign" });
  });

  it("never proposes a kind the settlement sign rule refuses", () => {
    const categories = [
      "Paychecks",
      "Other Income",
      "Business Income",
      "Income",
      "Dividends & Capital Gains",
      "Interest",
      "Transfer",
      "Transfers",
      "Internal Transfer",
      "Credit Card Payment",
      "Payment",
      "Payments",
      "Credit",
      "Balance Adjustments",
      "Financial Fees",
      "Fees",
      "Groceries",
      "Loan Repayment",
      "Mortgage",
      "Mortgage & Rent",
      "Cash & ATM",
      "Checks",
    ];
    for (const sourceCategory of [...categories, null])
      for (const amount of [12.5, -12.5]) {
        const { kind } = statementTransactionKind({ sourceCategory, amount });
        expect(
          financialTransactionSettlementViolation({
            linked: false,
            kind,
            amount,
          }),
          `${sourceCategory} at ${amount} → ${kind}`,
        ).toBeNull();
      }
  });

  it("does not call an outgoing paycheck income", () => {
    expect(
      statementTransactionKind({ sourceCategory: "Paychecks", amount: 100 }),
    ).toEqual({ kind: "purchase", kindSource: "sign" });
  });

  // #4870: a mortgage or loan payment from checking was booked as spending.
  it.each([
    "Loan Repayment",
    "Mortgage",
    "Mortgage Payment",
    "Student Loans",
    "Student Loan",
    "Auto Loan",
    "Car Loan",
  ])("books a checking payment under %s as an account transfer", (category) => {
    expect(
      statementTransactionKind({
        sourceCategory: category,
        amount: 1850,
        accountKind: "bank_account",
        rawDescription: "SYNTHETIC LENDER AUTOPAY",
      }),
    ).toEqual({ kind: "account_transfer", kindSource: "rule" });
  });

  it.each(["Mortgage & Rent", "Cash & ATM", "ATM", "Check", "Checks"])(
    "holds an outflow under the ambiguous %s category for a label",
    (category) => {
      expect(
        statementTransactionKind({ sourceCategory: category, amount: 400 }),
      ).toEqual({ kind: "purchase", kindSource: "sign" });
      expect(
        statementTransactionKind({ sourceCategory: category, amount: -400 }),
      ).toEqual({ kind: "refund", kindSource: "sign" });
    },
  );

  it.each([
    ["loan_payment", -1850, "account_transfer"],
    ["escrow_interest", -3.12, "interest"],
    ["escrow_refund", -220, "adjustment"],
    ["escrow_disbursement", 2400, "purchase"],
  ] as const)(
    "reads a loan statement's %s movement as %s",
    (movementClass, amount, kind) => {
      expect(
        statementTransactionKind({
          sourceCategory: "Loan Repayment",
          amount,
          accountKind: "loan",
          movementClass,
        }),
      ).toEqual({ kind, kindSource: "rule" });
    },
  );

  it.each([
    ["Withdrawal", "Cash & ATM", 120],
    ["Instant Transfer", "Other", 75],
    ["Transfer to Bank", null, 40],
    ["Add Money", "Cash & ATM", -60],
  ])(
    "reads a stored-value %s row as an account transfer",
    (rawDescription, sourceCategory, amount) => {
      expect(
        statementTransactionKind({
          sourceCategory,
          amount,
          accountKind: "stored_value",
          rawDescription,
        }),
      ).toEqual({ kind: "account_transfer", kindSource: "rule" });
    },
  );

  it("leaves stored-value 'Money received' as sign-only so peer payments are not forced into transfers", () => {
    expect(
      statementTransactionKind({
        sourceCategory: null,
        amount: -120,
        accountKind: "stored_value",
        rawDescription: "Money received",
      }),
    ).toEqual({ kind: "refund", kindSource: "sign" });
  });

  it.each([
    "REQUESTED TRANSFER TO SYNTHETIC SAVINGS",
    "ONLINE TRANSFER FROM CHECKING XXXX0000",
    "TRANSFER TO SYNTHETIC BANK",
  ])("reads the bank self-transfer %s as an account transfer", (desc) => {
    for (const amount of [300, -300])
      expect(
        statementTransactionKind({
          sourceCategory: "Shopping",
          amount,
          accountKind: "bank_account",
          rawDescription: desc,
        }),
      ).toEqual({ kind: "account_transfer", kindSource: "rule" });
  });

  it("classifies explicit bank ATM withdrawals as transfers and ATM fees as fees", () => {
    expect(
      statementTransactionKind({
        sourceCategory: "Cash & ATM",
        amount: 200,
        accountKind: "bank_account",
        rawDescription: "NON-BANK ATM WITHDRAWAL AUTHORIZED ON MAIN ST",
        merchant: "Synthetic Bank",
      }),
    ).toEqual({ kind: "account_transfer", kindSource: "rule" });
    expect(
      statementTransactionKind({
        sourceCategory: "Cash & ATM",
        amount: 80,
        accountKind: "bank_account",
        rawDescription: "PAI ISO 100 MAIN ST SYNTHETIC CA US",
        merchant: "Pai Iso 100 Main St",
      }),
    ).toEqual({ kind: "account_transfer", kindSource: "rule" });
    expect(
      statementTransactionKind({
        sourceCategory: "Cash & ATM",
        amount: 3,
        accountKind: "bank_account",
        rawDescription: "PAI ISO 100 MAIN ST SYNTHETIC CA US",
        merchant: "ATM Fee",
      }),
    ).toEqual({ kind: "fee", kindSource: "rule" });
  });

  it("classifies bank marketplace seller payouts as income", () => {
    for (const rawDescription of [
      "Ebay Payout Trn*1*tx**synthetic",
      "Ebay Edi Pymnts Ref*tn*tx",
      "Ebay Com123456 Payments Nte*zzz*p",
    ]) {
      expect(
        statementTransactionKind({
          sourceCategory: "Other",
          amount: -95,
          accountKind: "bank_account",
          rawDescription,
        }),
      ).toEqual({ kind: "income", kindSource: "rule" });
    }
  });

  it.each([
    ["VENMO CASHOUT", "Venmo", "Other"],
    ["APPLE CASH TRANSFER", null, null],
    ["PAYPAL", "PayPal", "Uncategorized"],
    ["CASH APP DEPOSIT SYNTHETIC", "Cash App Deposit", "Transfers"],
  ])(
    "reads a bank inflow from %s as a payment-app cash-out",
    (rawDescription, merchant, sourceCategory) => {
      expect(
        statementTransactionKind({
          sourceCategory,
          amount: -85,
          accountKind: "bank_account",
          rawDescription,
          merchant,
        }),
      ).toEqual({ kind: "account_transfer", kindSource: "rule" });
    },
  );

  it("leaves a payment-app row naming a seller, or under a spending category, alone", () => {
    expect(
      statementTransactionKind({
        sourceCategory: "Other",
        amount: -85,
        accountKind: "bank_account",
        rawDescription: "PAYPAL *SYNTHETIC GOODS",
        merchant: "Synthetic Goods",
      }),
    ).toEqual({ kind: "refund", kindSource: "sign" });
    expect(
      statementTransactionKind({
        sourceCategory: "Shopping",
        amount: -85,
        accountKind: "bank_account",
        rawDescription: "VENMO CASHOUT",
        merchant: "Venmo",
      }),
    ).toEqual({ kind: "refund", kindSource: "sign" });
  });

  it.each([
    "IRS USATAXPYMT SYNTHETIC",
    "INTERNAL REVENUE SERVICE",
    "FRANCHISE TAX BO PAYMENTS",
  ])("books the tax payment %s as a purchase with no category", (desc) => {
    expect(
      statementTransactionKind({
        sourceCategory: null,
        amount: 1200,
        accountKind: "bank_account",
        rawDescription: desc,
      }),
    ).toEqual({ kind: "purchase", kindSource: "rule" });
    // A tax refund coming in is not spending.
    expect(
      statementTransactionKind({
        sourceCategory: null,
        amount: -1200,
        accountKind: "bank_account",
        rawDescription: desc,
      }).kindSource,
    ).toBe("sign");
  });

  it.each(["Shopping", "Clothing", "Groceries", "Restaurants & Bars", "Home"])(
    "reads a credit-card inflow under %s as a retail refund",
    (sourceCategory) => {
      expect(
        statementTransactionKind({
          sourceCategory,
          amount: -42,
          accountKind: "credit_card",
          rawDescription: "SYNTHETIC OUTFITTERS RETURN",
        }),
      ).toEqual({ kind: "refund", kindSource: "rule" });
    },
  );

  it("keeps a generic card credit and a bank credit under a spending category for a label", () => {
    for (const sourceCategory of ["Other", "Uncategorized", "Miscellaneous"])
      expect(
        statementTransactionKind({
          sourceCategory,
          amount: -42,
          accountKind: "credit_card",
        }),
      ).toEqual({ kind: "refund", kindSource: "sign" });
    expect(
      statementTransactionKind({
        sourceCategory: "Shopping",
        amount: -42,
        accountKind: "bank_account",
      }),
    ).toEqual({ kind: "refund", kindSource: "sign" });
  });

  it("classifies credit-card bill payments as credit_card_payment even under income categories", () => {
    for (const [merchant, rawDescription, sourceCategory] of [
      ["Payment", "Payment Thank You - Web", "Other Income"],
      ["Issuer", "Payment Thank You-Mobile", "Other Income"],
      ["Issuer - Cards", "Payment Received", "Business Income"],
      ["Autopay", "Automatic Payment - Thank You", null],
    ] as const) {
      expect(
        statementTransactionKind({
          sourceCategory,
          amount: -1250,
          accountKind: "credit_card",
          merchant,
          rawDescription,
        }),
      ).toEqual({ kind: "credit_card_payment", kindSource: "rule" });
    }
  });

  it("refuses income category rules for non-reward retail returns on credit cards", () => {
    expect(
      statementTransactionKind({
        sourceCategory: "Paychecks",
        amount: -240,
        accountKind: "credit_card",
        merchant: "Harbor Outfitters",
        rawDescription: "SP HARBOR OUTFITTERS RETURN",
      }),
    ).toEqual({ kind: "refund", kindSource: "sign" });

    expect(
      statementTransactionKind({
        sourceCategory: "Other Income",
        amount: -50,
        accountKind: "credit_card",
        merchant: "Card Perk",
        rawDescription: "Platinum Dining Credit",
      }),
    ).toEqual({ kind: "income", kindSource: "rule" });

    expect(
      statementTransactionKind({
        sourceCategory: "Other Income",
        amount: -5,
        accountKind: "credit_card",
        merchant: "Deals Cashback",
        rawDescription: "DEALS CASHBACK",
      }),
    ).toEqual({ kind: "income", kindSource: "rule" });
  });

  it("never books an unclassified loan movement as spending", () => {
    for (const movementClass of [undefined, "loan_unknown"] as const)
      for (const sourceCategory of [null, "Groceries", "Mortgage & Rent"])
        for (const amount of [125, -125])
          expect(
            statementTransactionKind({
              sourceCategory,
              amount,
              accountKind: "loan",
              rawDescription: "PAYMENT",
              movementClass,
            }).kindSource,
            `${movementClass} ${sourceCategory} ${amount}`,
          ).toBe("sign");
  });
});

const noVotes = { rule: null, label: null, history: null } as const;
const card = { rawDescription: "SYNTHETIC STORE", merchant: "Synthetic Store" };
const p2p = {
  rawDescription: "VENMO PAYMENT SYNTHETIC FRIEND",
  merchant: "Venmo",
};
const noCounterparty = {
  label: null,
  history: null,
  storedValue: false,
} as const;

describe("decideStatementKind and kindAgreed", () => {
  // A provider category alone once made a friend's payment-app credit a clean
  // `income` suggestion.
  it("never cleans a payment-app credit from a person filed under Paychecks", () => {
    const create = decideStatementKind({
      amount: -40,
      votes: { ...noVotes, rule: "income", label: "income" },
      counterparty: { ...noCounterparty, label: "person" },
      transfer: null,
      descriptor: p2p,
    });
    expect(create).toMatchObject({ kind: "income", kindSource: "model" });
    expect(kindAgreed(create, null)).toBe(false);
  });

  it("reads an outgoing payment to a person as a purchase, never clean", () => {
    const create = decideStatementKind({
      amount: 25,
      votes: { rule: "purchase", label: "account_transfer", history: null },
      counterparty: { ...noCounterparty, label: "person" },
      transfer: null,
      descriptor: p2p,
    });
    expect(create).toMatchObject({ kind: "purchase", kindSource: "model" });
    expect(kindAgreed(create, null)).toBe(false);
  });

  it("cleans a kind only when two sources agree and none disagrees", () => {
    const agreed = decideStatementKind({
      amount: 12,
      votes: { ...noVotes, rule: "purchase", label: "purchase" },
      counterparty: { ...noCounterparty, label: "business" },
      transfer: null,
      descriptor: card,
    });
    expect(agreed).toMatchObject({ kind: "purchase", kindSource: "rule" });
    expect(kindAgreed(agreed, null)).toBe(true);

    const alone = decideStatementKind({
      amount: 12,
      votes: { ...noVotes, rule: "purchase" },
      counterparty: { ...noCounterparty, label: "business" },
      transfer: null,
      descriptor: card,
    });
    expect(kindAgreed(alone, null)).toBe(false);

    const disputed = decideStatementKind({
      amount: -12,
      votes: { rule: "income", label: "refund", history: "refund" },
      counterparty: { ...noCounterparty, label: "business" },
      transfer: null,
      descriptor: card,
    });
    expect(disputed).toMatchObject({ kind: "refund", kindSource: "model" });
    expect(kindAgreed(disputed, null)).toBe(false);

    const mixed = decideStatementKind({
      amount: 12,
      votes: { rule: "purchase", label: "purchase", history: "mixed" },
      counterparty: { ...noCounterparty, label: "business" },
      transfer: null,
      descriptor: card,
    });
    expect(kindAgreed(mixed, null)).toBe(false);
  });

  it("lets a label and history settle a kind no category spoke to", () => {
    const create = decideStatementKind({
      amount: -900,
      votes: {
        rule: null,
        label: "credit_card_payment",
        history: "credit_card_payment",
      },
      counterparty: { ...noCounterparty, label: "business" },
      transfer: null,
      descriptor: card,
    });
    expect(create).toMatchObject({
      kind: "credit_card_payment",
      kindSource: "model",
    });
    expect(kindAgreed(create, null)).toBe(true);
    expect(kindAgreed(create, { ledgerTransfer: true })).toBe(false);
  });

  it("holds a stored-value payment back until history names a business", () => {
    // Payment-app payees are people with merchant-like notes ("Burma",
    // "bottega"), which the labeller reads as a business.
    const create = decideStatementKind({
      amount: 67.8,
      votes: { rule: "purchase", label: "purchase", history: null },
      counterparty: { ...noCounterparty, label: "business", storedValue: true },
      transfer: null,
      descriptor: p2p,
    });
    expect(kindAgreed(create, null)).toBe(false);
    const known = decideStatementKind({
      amount: 67.8,
      votes: { rule: "purchase", label: "purchase", history: "purchase" },
      counterparty: {
        label: "business",
        history: "business",
        storedValue: true,
      },
      transfer: null,
      descriptor: p2p,
    });
    expect(kindAgreed(known, null)).toBe(true);
  });

  it("holds an unlabelled counterparty back from bulk acceptance", () => {
    const create = decideStatementKind({
      amount: 12,
      votes: { rule: "purchase", label: null, history: "purchase" },
      counterparty: noCounterparty,
      transfer: null,
      descriptor: p2p,
    });
    expect(kindAgreed(create, null)).toBe(false);
  });

  // A card seller named like a person (a Square shop, a bill naming the
  // member) once sat in review as a repayment that could never exist.
  it("reads a counterparty off a peer-payment rail as a business", () => {
    const seller = decideStatementKind({
      amount: 69,
      votes: { rule: "purchase", label: "purchase", history: null },
      counterparty: { label: "person", history: "person", storedValue: false },
      transfer: null,
      descriptor: { rawDescription: "SQ *SAMPLE PERSON", merchant: null },
    });
    expect(seller.counterparty).toMatchObject({
      label: "business",
      history: null,
    });
    expect(kindAgreed(seller, null)).toBe(true);
    const friend = decideStatementKind({
      amount: 69,
      votes: { rule: "purchase", label: "purchase", history: null },
      counterparty: { ...noCounterparty, label: "person" },
      transfer: null,
      descriptor: { rawDescription: "ZELLE TO SAMPLE PERSON", merchant: null },
    });
    expect(friend.counterparty.label).toBe("person");
    for (const rawDescription of [
      "PAYPAL *SAMPLE FRIEND",
      "APPLE CASH SENT SAMPLE FRIEND",
      "CHECK 1042",
    ])
      expect(
        decideStatementKind({
          amount: 69,
          votes: { rule: "purchase", label: "purchase", history: null },
          counterparty: { ...noCounterparty, label: "person" },
          transfer: null,
          descriptor: { rawDescription, merchant: null },
        }).counterparty.label,
      ).toBe("person");
  });

  it("records an own-account move as a transfer whatever the category says", () => {
    const create = decideStatementKind({
      amount: -150,
      votes: {
        rule: "account_transfer",
        label: "account_transfer",
        history: null,
      },
      counterparty: noCounterparty,
      transfer: { accountId: crypto.randomUUID(), ledgerTransfer: false },
      descriptor: card,
    });
    expect(create).toMatchObject({ kind: "account_transfer" });
    // Failure mode: a descriptor naming an own account made a transfer clean
    // although no opposite leg was ever seen arriving.
    expect(kindAgreed(create, { ledgerTransfer: false })).toBe(false);
    // Between two owners the move is also a LedgerTransfer, a reviewed write.
    expect(kindAgreed(create, { ledgerTransfer: true })).toBe(false);
  });
});

describe("ownAccountNamed", () => {
  const bank = {
    id: "bank",
    kind: "bank_account" as const,
    names: ["Example Bank"],
    ledgerPartyId: "member-a",
  };
  const wallet = {
    id: "wallet",
    kind: "stored_value" as const,
    names: ["PayFriend"],
    ledgerPartyId: "member-a",
  };
  const otherWallet = { ...wallet, id: "wallet-b", ledgerPartyId: "member-b" };
  const card = {
    id: "card",
    kind: "credit_card" as const,
    names: ["Example Card Co"],
    ledgerPartyId: "member-a",
  };

  it("matches a cash-out on the bank side and the transfer on the wallet side", () => {
    expect(
      ownAccountNamed("PAYFRIEND CASHOUT 8812", bank, [bank, wallet, card]),
    ).toEqual({ accountId: "wallet", ledgerTransfer: false });
    expect(
      ownAccountNamed("Standard transfer to EXAMPLE BANK", wallet, [
        bank,
        wallet,
      ]),
    ).toEqual({ accountId: "bank", ledgerTransfer: false });
  });

  it("ignores a payment through the app to someone else", () => {
    expect(
      ownAccountNamed("PAYFRIEND *SAMPLE PERSON", card, [bank, wallet, card]),
    ).toBeNull();
    expect(
      ownAccountNamed("PAYFRIEND PAYMENT 1234", bank, [bank, wallet]),
    ).toBeNull();
  });

  it("prefers the same owner and flags a move between owners", () => {
    expect(
      ownAccountNamed("PAYFRIEND CASHOUT", bank, [bank, wallet, otherWallet]),
    ).toEqual({ accountId: "wallet", ledgerTransfer: false });
    expect(
      ownAccountNamed("PAYFRIEND CASHOUT", bank, [bank, otherWallet]),
    ).toEqual({ accountId: "wallet-b", ledgerTransfer: true });
    // Several fits under other owners name no account but still owe one.
    expect(
      ownAccountNamed("PAYFRIEND CASHOUT", bank, [
        bank,
        otherWallet,
        { ...otherWallet, id: "wallet-c", ledgerPartyId: "member-c" },
      ]),
    ).toEqual({ accountId: null, ledgerTransfer: true });
  });
});

describe("decideStatementKind sign rules", () => {
  it("accepts earned interest without permitting it as purchase settlement", () => {
    const create = decideStatementKind({
      amount: -1.25,
      votes: { rule: null, label: "interest", history: "interest" },
      counterparty: { ...noCounterparty, label: "business" },
      transfer: null,
      descriptor: card,
    });
    expect(create).toMatchObject({ kind: "interest", kindSource: "model" });
    expect(kindAgreed(create, null)).toBe(true);
    expect(
      financialTransactionSettlementViolation({
        linked: false,
        kind: "interest",
        amount: -1.25,
      }),
    ).toBeNull();
    expect(
      financialTransactionSettlementViolation({
        linked: true,
        kind: "interest",
        amount: -1.25,
      }),
    ).not.toBeNull();
  });
});
