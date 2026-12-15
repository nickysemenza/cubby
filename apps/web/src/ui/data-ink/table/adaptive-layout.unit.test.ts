import { describe, expect, it } from "vite-plus/test";

import {
  adaptiveVisibility,
  type AdaptiveMeasurement,
} from "./adaptive-layout";

const transaction = (width: number): AdaptiveMeasurement => ({
  width,
  columns: [
    { id: "select", width: 32, required: true },
    { id: "image", width: 35, required: true },
    { id: "name", width: 240, required: true },
    { id: "amount", width: 104, required: false },
    { id: "transactionDate", width: 88, required: false },
    { id: "accountId", width: 168, required: false },
    { id: "status", width: 104, required: false },
    { id: "dataQuality", width: 104, required: false },
    { id: "actions", width: 40, required: true },
  ],
});

describe("adaptive table presentation", () => {
  it("budgets priority facts ahead of incidental group siblings", () => {
    expect(
      adaptiveVisibility(transaction(520), {}, {}, ["accountId"]),
    ).toMatchObject({
      accountId: true,
      amount: false,
      transactionDate: false,
    });
  });
  it("keeps the transaction essentials first at audit widths", () => {
    expect(adaptiveVisibility(transaction(1111), {}, {})).toMatchObject({
      name: true,
      amount: true,
      transactionDate: true,
      accountId: true,
      status: true,
    });
    expect(adaptiveVisibility(transaction(631), {}, {})).toMatchObject({
      name: true,
      amount: true,
      transactionDate: true,
      accountId: false,
      status: false,
    });
    expect(adaptiveVisibility(transaction(791), {}, {})).toMatchObject({
      name: true,
      amount: true,
      transactionDate: true,
      accountId: true,
      status: false,
    });
  });

  it("keeps explicit choices and preserves structural and identity columns even when narrow", () => {
    expect(
      adaptiveVisibility(
        transaction(420),
        { status: false },
        { dataQuality: true },
      ),
    ).toMatchObject({
      name: true,
      select: true,
      actions: true,
      dataQuality: true,
      status: false,
    });
    expect(
      adaptiveVisibility(transaction(1111), { accountId: false }, {}),
    ).toMatchObject({ accountId: false });
    expect(
      adaptiveVisibility(transaction(631), {}, { accountId: true }),
    ).toMatchObject({ accountId: true });
  });
});
