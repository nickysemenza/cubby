# ADR 0041: A question outlives the Run that asked it

Status: Accepted, not yet built. Builds on [ADR 0028](0028-cubby-acts-first.md).

Pi had two ways to reach a member. A live wait held its Run open for 30 minutes
and was limited to sign-ins and bot checks. A stored question lasted, but only
Cubby's own write checks could raise one, and answering it saved a single write
without resuming the work. Members often answer hours later, so a question now
belongs to the record it concerns and not to the Run that asked it.

## Decision

1. **One kind of question.** Pi and Cubby's write checks both raise a Member hold.
   The Run saves everything else it can prove and ends.
2. **An answer continues the work.** Saving the answer and queuing one follow-up
   Run for what it unblocked happen together. A repeated answer returns the
   first receipt. An answer to changed evidence is refused and asked afresh.
3. **A Site stop waits one minute.** A sign-in or bot check needs the member in
   that tab. If a member started the Run, it waits there for up to a minute. Then
   it saves what it can prove, asks the member to sign in and ends. One follow-up
   Run starts once that member is signed in at the store again. Cubby never
   retries a bot check by itself.
4. **Ask only when a wrong pick is costly** and authorized evidence can't settle
   it: money, whose purchase it is, or merging records. Otherwise Cubby picks,
   shows the choice as its own and offers undo.
5. **An unmatched item becomes a Product when its printed name is complete.** One
   existing Product that fits is linked instead. A cut-off or generic name stays
   unlinked as an Evidence wait.
6. **An answer covers one record.** The exception is which Product a store
   listing is, which later orders reuse until someone undoes it.
7. **Ask where the member is.** A Run they started asks in place. Runs Cubby
   started share one grouped notification a day, outside quiet hours.

An answer never extends site access, restarts a stopped Run or approves a
different change from the one shown.

## Considered options

- **Hold the Run open until answered.** Feels immediate with the member present.
  Most answers come too late, and a Run Cubby started has nobody waiting.
- **Leave every unmatched item unlinked.** Avoids invented Products. It leaves
  purchases incomplete that a member would complete the same way each time.
