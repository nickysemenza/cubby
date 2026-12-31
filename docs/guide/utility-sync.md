# Sync utility readings and bills

Cubby does not fetch utility readings or bills on a schedule. Ask a Claude or
Codex session to sync them; live status, cadence and overdue state appear on
`/system/background?view=providers`.

Each sync starts from the newest record already in Cubby. Daily readings use a
45-day overlap to reload recent days because sources revise them; loading the
same day twice replaces it. Utility bills need no overlap.

- **Home Assistant (daily electricity and gas use):** read recorder statistics
  through Home Assistant MCP after the power bill, with a 45-day overlap. Its
  power import sometimes writes a full-day total into the day's first hour: when
  the first hour is at least the sum of the other hours, use it as the day's
  total; otherwise add the hours up. Then compare each billing period with its
  bill.
- **Water utility portal (daily water use):** a member signs in and downloads
  the daily-use export after the water bill, with a 45-day overlap. Cubby stores
  no portal password. The export omits the year, so check the first and last
  dates, and convert units to gallons (748 each).
- **Utility bills:** read charges, billed use, rates and the PDF from downloaded
  bill PDFs.
- **Record and split:** write both readings and bills with `utility.record`, dry
  run first, then read `utility_read.bills` to compare each bill with the
  readings. Confirm the payment supports a reversible split, then split the
  Expense by service with `finance.split_with_delta`. Keep the returned
  `splitId` for `finance.undo_split`. Missing costs, data exceptions and
  foreign-currency cases can return a null handle.
