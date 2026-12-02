# Cubby

Cubby is a two-person household's record of what it owns, buys, eats and
maintains. This glossary fixes the words used for the work Cubby does in the
background on the household's behalf.

## Background work

**Ask**:
One question Cubby needs answered, such as a field suggestion or a model turn,
identified by exactly what it asks.
_Avoid_: Job, request, call

**Producer**:
Whoever supplies an Ask's answer: the Worker, the Pi, an Apple device, or a
Member session.
_Avoid_: Executor, runner

**Pi**:
Cubby's in-app agent. It works imports and record gaps on household funding under the [delegated authority contract](docs/adr/0031-member-sessions-answer-record-gaps.md).
_Avoid_: Pi agent, Luna

**Member session**:
A Claude or Codex session a member runs on their own subscription that picks up
queued background work, researches it, and answers it at no cost to the household.
It uses the same catalog as the Pi.
_Avoid_: Local agent, local producer, burn-down session

**Stranded Ask**:
A queued Ask that no producer will ever answer because nothing waits on it any more.
_Avoid_: Orphan, leaked Ask

**Evidence wait**:
An Email or record that stays open until a fact nobody has yet arrives, and reopens on its own when it does.
_Avoid_: Hold, parked, deferred

**Member hold**:
An answerable choice about likely duplicates, a settlement conflict, an identity ambiguity, or new spending. A spending hold gives the price for its batch.
_Avoid_: Hold, held for review

## Decisions

**Needs you**:
The single list of decisions waiting on a member, answered one at a time in place; a record shows the part of it that concerns that record.
_Avoid_: Inbox, triage, review queue, Pending

**Standing fact**:
An alias or purchaser assertion stored on the record it identifies.

**Group answer**:
A choice in Needs you that saves one standing fact for all records with the
same retained identity key.
