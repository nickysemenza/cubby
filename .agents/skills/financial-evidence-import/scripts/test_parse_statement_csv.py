import csv
import json
import math
import tempfile
import unittest
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace

from parse_statement_csv import amount, parse_file


class StatementCsvTests(unittest.TestCase):
    def parse(self, fields, extra_rows=()):
        args = SimpleNamespace(
            id_column=None, account_id_column=None, status_column=None,
            label=None, observed_at=None,
        )
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "synthetic.csv"
            with path.open("w", encoding="utf-8", newline="") as output:
                writer = csv.DictWriter(output, fieldnames=fields)
                writer.writeheader()
                writer.writerow(fields)
                writer.writerows(extra_rows)
            return parse_file(path, args)["batches"][0]["rows"]

    def test_amount_grammar(self):
        for token in ("(12.34", "12.34)", "1(2.34)", "1,2.34", "1 2.34",
                      "12$34", "(-12.34)", "(+12.34)", "((12.34))"):
            with self.subTest(token=token), self.assertRaises(ValueError):
                amount(token)

        for token, expected in (
            (" ($1,234.56) ", "-1234.56"), ("-$12.34", "-12.34"),
            ("$-12.34", "-12.34"), ("+$12.34", "12.34"),
            (".25", "0.25"), ("12.", "12"), ("0", "0"),
        ):
            with self.subTest(token=token):
                self.assertEqual(amount(token), Decimal(expected))

    def test_malformed_amount_rejects_whole_collection(self):
        valid = {"Date": "2025-01-02", "Account": "Sample Account",
                 "Merchant": "Sample Merchant", "Original Statement": "", "Amount": "-12.34"}
        with self.assertRaisesRegex(ValueError, "row 3: invalid"):
            self.parse(valid, [{**valid, "Amount": "(12.34"}])

    def test_merchant_is_separate_from_bank_original(self):
        cases = (
            ({"Date": "2025-01-02", "Account": "Sample Account",
              "Merchant": "Sample Merchant", "Original Statement": "", "Amount": "(12.34)"},
             "Original Statement"),
            ({"Date": "2025-01-02", "Account Name": "Sample Account",
              "Description": "Sample Merchant", "Original Description": "",
              "Amount": "12.34", "Transaction Type": "debit"}, "Original Description"),
            ({"date": "2025-01-02", "account": "Sample Account", "name": "Sample Merchant",
              "amount": "12.34", "type": "regular", "status": "posted"}, None),
            ({"Transaction Date": "2025-01-02", "Description": "", "Merchant": "Sample Merchant",
              "Type": "Purchase", "Amount (USD)": "12.34"}, "Description"),
        )
        for fields, original_column in cases:
            with self.subTest(headers=list(fields)):
                [row] = self.parse(fields)
                self.assertEqual(row["rawDescription"], "")
                self.assertEqual(row["merchant"], "Sample Merchant")
                self.assertEqual(row["providerAmount"], -12.34)
                self.assertEqual(row["providerData"]["fields"], fields)
                if original_column is not None:
                    [row] = self.parse({**fields, original_column: "BANK ORIGINAL"})
                    self.assertEqual(row["rawDescription"], "BANK ORIGINAL")

    def test_nonzero_row_requires_merchant_or_original(self):
        fields = {"Date": "2025-01-02", "Account": "Sample Account", "Merchant": "",
                  "Original Statement": "", "Amount": "-12.34"}
        with self.assertRaisesRegex(ValueError, "row 2: invalid"):
            self.parse(fields)
        [original_only] = self.parse({**fields, "Original Statement": "BANK ORIGINAL"})
        self.assertIsNone(original_only["merchant"])
        self.assertEqual(original_only["rawDescription"], "BANK ORIGINAL")
        [zero] = self.parse({**fields, "Amount": "0"})
        self.assertEqual(zero["providerAmount"], 0)

    def test_zero_amounts_never_emit_negative_zero(self):
        for raw in ("-0", "-$0.00", "($0.00)", "0.00"):
            with self.subTest(raw=raw):
                parsed = amount(raw)
                self.assertEqual(parsed, Decimal(0))
                self.assertFalse(parsed.is_signed())

        cases = (
            {"Date": "2025-01-02", "Account": "Sample Account",
             "Merchant": "Sample Merchant", "Original Statement": "", "Amount": "($0.00)"},
            {"Date": "2025-01-02", "Account Name": "Sample Account",
             "Description": "Sample Merchant", "Original Description": "",
             "Amount": "0.00", "Transaction Type": "debit"},
            {"date": "2025-01-02", "account": "Sample Account", "name": "Sample Merchant",
             "amount": "0", "type": "regular", "status": "posted"},
            {"Transaction Date": "2025-01-02", "Description": "", "Merchant": "Sample Merchant",
             "Type": "Purchase", "Amount (USD)": "0.00"},
        )
        for fields in cases:
            with self.subTest(headers=list(fields)):
                [row] = self.parse(fields)
                self.assertEqual(row["providerAmount"], 0.0)
                self.assertEqual(math.copysign(1.0, row["providerAmount"]), 1.0)
                self.assertNotIn("-0.0", json.dumps(row))
