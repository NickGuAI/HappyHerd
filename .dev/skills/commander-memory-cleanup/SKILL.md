---
name: commander-memory-cleanup
description: Use when running weekly Commander memory cleanup or applying user-approved rule candidates.
---

# Commander memory cleanup

Observe → distill → propose → user approval → merge.

## Goal

Fight context rot. Keep only knowledge likely to be reused in the next three
months. Record less rather than pad. Live state stays with its owner; memory
links to it.

## Memory tiers

Use the high, medium, and low marks the Observer writes to L1.

- **L1 — `0-observations.jsonl`:** append-only evidence, searched when needed;
  never load it whole. Weekly garbage collection is the exception below.
- **L2 — `1-working-memory.md`:** medium only: live project state. Loaded every
  session. One line per item, about 20 words, linking to its task, Doc, or issue.
  Done items leave.
- **L3 — `2-long-term-memory.md`:** high only: durable rules, hard constraints,
  and major decisions with their reason. Loaded every session. One named rule
  per bullet, grouped by topic, with one index line on top. Dated incident
  stories stay in L1.

Low goes nowhere but L1. Keep each of L2 and L3 under 64 KB (65,536 bytes),
where the context bundle cuts files. Smaller is better. If empty of useful
content, retain a heading saying so.

## Weekly pass

One agent session handles every Commander from `happyherd commander list --json`,
one at a time. Memory is under
`$HAPPYHERD_HOME_DIR/commanders/<id>/agentcontext/memory/`;
`HAPPYHERD_HOME_DIR` defaults to `~/.happyherd`.

Rewrite L2/L3 to their tiers: drop, merge, shorten, and move stories down.
Preserve existing rule meaning. Remove only expired low records and records
already merged into L3 from L1. Check doubtful items against their owner or
the session archive; keep them if still unsure.

## Promotion and approval

A new rule enters L3 or a shared rule file only after the user approves it.
The bar is general, seen more than once, and clearly scoped. A one-off problem
is not promoted.

Write each candidate to `RULE_CANDIDATES.md` under `待批阅`: target file, exact
change, reason including where it applies and does not, and source. Do not
duplicate pending candidates. On a later pass, merge only candidates the user
ticked `- [x] 批准`, then move them to `已处理`.

## Roles and checks

The Observer only appends to L1. This pass may write L1, L2, L3, and candidates
for the current Commander, plus explicitly approved shared rule targets.
Never touch `COMMANDER.md` or another Commander's files during this pass.
Never write a secret value.

[The checker](scripts/check_memory.py) is the before/after gate. With Python 3.9+,
`python3 scripts/check_memory.py COMMANDER_DIR BEFORE_HASHES --before` saves
hashes and `BEFORE_HASHES.l1` outside the Commander directory before editing. Then run
`python3 scripts/check_memory.py COMMANDER_DIR BEFORE_HASHES`. A failed check is unfinished.

Report one short line per Commander: L2/L3 bytes before/after, L1 records
removed, candidates added, and check result.
