# Data sources synced by hand

Cubby does not fetch these on a schedule. Ask a Claude or Codex session to sync
one. Each sync starts from the newest record already in Cubby.

| Source               | What it brings                         | How a session reads it                     | Suggested rhythm              | Overlap   |
| -------------------- | -------------------------------------- | ------------------------------------------ | ----------------------------- | --------- |
| Monarch              | Bank and card transactions             | Monarch MCP                                | Weekly                        | Two weeks |
| Home Assistant       | Daily electricity and gas use          | Home Assistant MCP, recorder statistics    | Monthly, after the power bill | 45 days   |
| Water utility portal | Daily water use                        | Member signs in, then the daily-use export | Monthly, after the water bill | 45 days   |
| Utility bills        | Charges, billed use, rates and the PDF | Downloaded PDFs                            | Monthly                       | None      |

The overlap reloads recent days because sources revise them. Loading the same
day twice replaces it.

- **Monarch:** follow the
  [financial evidence import skill](../../.agents/skills/financial-evidence-import/SKILL.md).
- **Home Assistant:** its power import sometimes writes a full-day total into
  the day's first hour. When the first hour is at least the sum of the other
  hours, use it as the day's total. Otherwise add the hours up. Then compare
  each billing period with its bill.
- **Water portal:** the export omits the year, so check the first and last dates.
  Convert units to gallons (748 each).
  Cubby stores no portal password.

- **Readings and bills:** write both with `utility.record`, dry run first, then
  read `utility_read.bills` to compare each bill with the readings. Split the
  payment's Expense by service with `finance.split_with_delta`;
  keep the `splitId` it returns, since `finance.undo_split` needs it.

When a source gets a scheduled sync, remove its row.
