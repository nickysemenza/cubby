# ADR 0028: Cubby acts first; members correct

Status: Superseded in part by [ADR 0029](0029-evidence-facts-and-reconcilers.md). Supersedes the automatic-rule section
of [ADR 0016](0016-shared-assessments-and-feedback.md) and extends item 7 of
[ADR 0025](0025-radical-simplification-of-background-work.md).

## Context

A member looking at a Product table could not tell three chip treatments apart:
a saved value, a value Cubby saved on its own (grey fill, trailing sparkle) and a
pending suggestion (dashed border, leading sparkle). Nothing explained why a
suggestion had not been saved, and Cubby could not revise a value it had set
itself, because any earlier audited write to a field blocked automatic fill.
Nothing evaluated a field when a record was saved: the only automatic trigger
was opening a page.

The owner's direction: Cubby should do the work on its own; when something is
wrong, the member corrects it, and Cubby learns from the correction and keeps
re-evaluating its own values.

A blind grade of 60 below-bar guesses found the 0.70 to 0.85 band 85% right with
no wrong values, and the band below 0.70 25% right, mostly because fields were
asked where they do not apply (a grocery asked which plant it grows).

## Decision

1. **Cubby acts when it can take the action back with one write and no person
   has said otherwise.** It waits when an action merges or deletes a record,
   books money on a judgment, moves stock, or contradicts a person. When unsure it
   leaves things as they are without asking. Merges follow the identity proof and decision policy in [the reconciliation decision](0029-evidence-facts-and-reconcilers.md#identity-merge-and-delete).
   Statement attach, placement moves and new vocabulary stay manual. A Vendor
   is not new vocabulary: Cubby, the Pi and member sessions create a missing
   Vendor from purchase evidence after researching its identity, never reusing
   another Vendor on a shared website domain or spelling alone, and duplicates
   that slip through go to the duplicate-Vendor review. A clipped product page
   may likewise create the store's Vendor when a name in its markup matches the
   store's own domain, or reuse an exact-name Vendor that has no website, while
   still never reusing a Vendor on a shared website domain, another website, or
   spelling alone. Fields declare who decides a
   confident answer: `apply: "auto"` (Cubby saves it), `"review"` (a member
   applies it) or `"offer"` (it waits as the picker's guess).
2. **Authority comes from provenance.** An Answer supplies Cubby's value;
   the newest assignment Decision supplies a person's value or explicit None.
   Releasing an assignment hands the field back. Veto decisions independently
   rule out values. Why this value reads kernel provenance.
3. **Cubby never overwrites a person's value.** It fills open fields and
   revises its own unconfirmed values. A replacement must beat the runner-up by
   0.20 (with probabilities summing to 1 this is already true for any winner at
   0.60 or more; it states the rule), a value Cubby already replaced is never
   applied again, and fields other records inherit from (`fillOnly`) are filled
   but never revised. The bar stays at 85% until a graded sample shows the
   0.70 to 0.85 band at 90% or better.
4. **An edit is the correction.** A person's write over Cubby's value records the
   chosen assignment and independently vetoes the replaced value. Keep makes
   Cubby's value the member's. "Wrong,
   clear it" empties the field, rules the value out and lets Cubby try again.
   "Let Cubby decide" hands a person's value back. An import's replacement is
   evidence, not a grade.
5. **Field prompts learn from corrections.** A saved record's
   prompt carries up to eight values people set for the same field on records
   sharing a parent, corrections first. Cubby's own unreviewed values are never
   precedents. After a member's correction, Cubby rechecks at most 25 similar
   values it holds; each still has to clear the bar. This replaces ADR 0016's
   measured, member-switched Automatic rules and audit holdback, and the
   `AutomaticRule` table is dropped with no archive by the owner's instruction.
6. **Field work follows input mutations.** Authored writes, decisions and
   answers dirty the record's `fields` scope transactionally. The reconciler
   asks about open or Cubby-held fields and applies its owned columns. Declared
   prune reviews may propose removals from a person-held array and wait for
   that person's decision. Accepted records keep their values across model,
   prompt and policy revisions. A local input change or selected member Sweep
   uses current rules and reuses compatible retained Answers ([accepted history](0032-accepted-history-stands.md)).
   Page views schedule nothing.
   Edit forms ask live on their unsaved basis.
7. **Only questions that apply are asked.** An unclassified record is not asked a
   field its classification refuses by default, and `growsPlantId` is asked only
   under the `planting` category feature.
8. **One saved state on screen.** A value looks the same whoever set it. Guesses
   live in the field's picker as "Cubby's guess". A proposal below the
   policy's bar to act or request review, a line mapping or a missing fact is
   agent work or an Evidence wait, never a member question. Needs you holds
   only answerable Member holds. A member chooses between likely duplicates,
   settles a money conflict or resolves an identity ambiguity. A missing fact
   names its Evidence wait.
   Research gaps appear on their records. Changes by Cubby lists applied Suggestions and receipts. Use `decision-grading` to tune producers.

## Consequences

Members stop reviewing additions. They see Cubby's changes in one feed and
correct by editing. Rule and prompt revisions propose Drift before changing
stored history. No-return, independent vetoes and `fillOnly` bound automatic
changes. A member-started Sweep retains its Run and requester receipts.
