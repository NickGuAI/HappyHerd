---
name: commander-memory-cleanup
description: Use when an agent session needs to clean every Commander's L2 and L3 memory.
---

# Commander memory cleanup

One agent session → one Commander at a time → checked L2 and L3.

## What belongs in memory

Memory holds knowledge a future session cannot look up: the user's decisions,
reasons, constraints, and lessons that change future judgment. Keep each fact
with one owner. Live state, such as task IDs, Doc rows, session IDs, PR states,
and done items, stays with its task, Doc, issue, or other owner. Memory links
to that source instead of copying its state.

- **L2 — `1-working-memory.md`:** one line per live item, about 20 words,
  with a link to the task, Doc, or issue that owns it. A done item leaves L2;
  its evidence stays in L1.
- **L3 — `2-long-term-memory.md`:** one named rule per bullet, grouped by
  topic, with one index line at the top. Keep dated incident stories in L1.
  Preserve the reason when it changes how a rule should be used.

Keep each file under 64 KB (65,536 bytes). The context bundle cuts each file
at that limit; smaller files load whole and leave more room for the task.
When nothing remains, keep a short heading that says so.

## Boundaries and evidence

Change only the current Commander's `1-working-memory.md` and
`2-long-term-memory.md`. Never change L1 (`0-observations.jsonl`),
`COMMANDER.md`, another Commander's files during this pass, or shared files.
Never write a secret value, including in the report.

When unsure whether something is still true, check its owner or the session
archive. Keep it if still unsure. Keep source links that let a future session
recover the evidence. Choose the cleanup method yourself; unchanged memory is
valid when it already meets these goals.

## Run and finish

Use `happyherd commander list --json` to find every Commander. Work on one at
a time in the same agent session. Memory lives under
`$HAPPYHERD_HOME_DIR/commanders/<id>/agentcontext/memory/`;
`HAPPYHERD_HOME_DIR` defaults to `~/.happyherd`.

Use [the check script](scripts/check_memory.py) with Python 3.9 or later.
`python3 scripts/check_memory.py COMMANDER_DIR --before` prints the before-hashes;
save them outside the Commander directory before editing. After each Commander,
`python3 scripts/check_memory.py COMMANDER_DIR BEFORE_HASHES` checks file sizes,
protected hashes, and secrets using the installed `systemops-preserve-ai-state`
patterns. A failed check means that Commander is unfinished.

Done means every Commander was handled within these boundaries. Report one line
per Commander: L2 and L3 bytes before and after, and the check result.
