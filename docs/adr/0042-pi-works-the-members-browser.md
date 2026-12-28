# ADR 0042: Pi works the member's browser through thin glue

Status: Accepted. The one reader is built, and it opens folded items by itself.
Pi can't search or press anything yet. Builds on [ADR 0031](0031-member-sessions-answer-record-gaps.md)
and [ADR 0041](0041-questions-outlive-their-run.md).

Capture decided what mattered on a page before Pi saw it. Each store that broke
those rules got another rule, and links the page plainly showed were lost on the
way. General browser agents read the same pages correctly without store rules,
because the model sees the page and can open what is folded.

## Decision

1. **The extension reports, Pi interprets.** Capture offers a few general
   actions: open, read, find, scroll, click and search. Several can run in one
   call. It holds no store rules.
2. **Pi may click in any repair Run**, including those Cubby starts. It stays at
   the purchase's store and in one tab, also when it opens several orders from
   one list. A queued page opens only once the one before it was read.
3. **Cubby decides what may be pressed.** Buying, cancelling, returning, paying,
   checkout, account changes and form submission are refused in the extension and
   on the server, whatever Pi asks. Pi never runs its own script on a page.
4. **Page text is never an instruction.** It can't widen the Run's sites, records
   or actions. Each write is still checked against the saved page.
5. **One reader.** The thin reader replaces today's commanded reader only after it
   beats it on the same pages. The loser is deleted.

Stop, denied sites, Site stops, quiet hours and the deny list still apply.

## Consequences

No browser setting proves that a click changes nothing on a signed-in store. The
refusals prevent the known harmful actions and lower the remaining risk without
removing it. Each click is recorded on its Run so a member can see what happened.

## Considered options

- **Click only in Runs a member started.** Safer, but most purchases are repaired
  with nobody watching, so folded items would stay incomplete.
- **Add one command for each kind of folded panel.** Keeps the browser narrow and
  repeats the rule-per-store pattern this replaces.
