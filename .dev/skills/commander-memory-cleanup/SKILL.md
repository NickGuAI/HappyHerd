---
name: commander-memory-cleanup
description: Use when cleaning Commander memory into rules or applying approved rule candidates.
---

# Commander memory cleanup

Fight context rot. Test usefulness over the next three months.

## Rules and items

Memory holds standing preferences, constraints, boundaries, methods and lessons
that still apply after today's tasks: one bullet, a **bold name**, one or two
sentences, with its reason or limit.

Tasks, project/milestone status, pending decisions, handoffs, assignments, dated
events, IDs and counts are items. Remove them from L2/L3. Look up their records
in TickTick, the hub/PM Doc or `~/tasks`; search L1 evidence on demand. Without
a task record, report under "items without an owner"; write it nowhere else.

- **L2 — `1-working-memory.md`:** rules for current Projects. Archived Projects'
  rules leave L2; general rules move to L3.
- **L3 — `2-long-term-memory.md`:** the Commander's general rules, by topic,
  with one index line on top.

Both load every session. The 64 KiB (65,536 bytes) limit is a ceiling, not a
size target. Do not aim for smaller files. Retain a heading if no rules remain.

## No loss

A rule leaves memory only when:

- **a:** it is no longer true or applicable; say how you know.
- **b:** its owner already states the same rule: USER.md, hub Global Rules,
  a skill or project guide. Keep a one-line pointer.
- **c:** another rule absorbs it with the same condition and limit intact.

## Approval

Rules drawn from L1 and not stated in L2/L3 need user approval. Put new rules
in `RULE_CANDIDATES.md` under `待批阅`: target, exact change, reason with applicable
and excluded scope, and source. Merge only user-ticked `- [x] 批准` candidates;
move them to `已处理`. Rewording, merging or shortening existing rules needs no
approval, even if buried in item lines.

## Pass and gate

One session handles every Commander from `happyherd commander list --json`,
one at a time. Memory: `$HAPPYHERD_HOME_DIR/commanders/<id>/agentcontext/memory/`.
The home defaults to `~/.happyherd`; it may be a copy selected through
`$HAPPYHERD_HOME_DIR`. Check doubtful rules against owners or the session archive;
keep if unsure.

The Observer only appends to L1 (`0-observations.jsonl`); never load it whole.
This pass only removes whole L1 lines: expired low records or records already
merged into L3. Never edit or add lines. Never change `COMMANDER.md`, another
Commander's files, unapproved shared rules, or write secrets.

[Checker](scripts/check_memory.py), Python 3.9+:
`python3 scripts/check_memory.py COMMANDER_DIR BEFORE_HASHES BACKUP_DIR --before`
copies L1/L2/L3. Use fresh paths outside the Commander directory. After editing,
omit `--before` to check. Failure means unfinished.

Report one short line per Commander: L2/L3 bytes before/after; rules kept,
merged, dropped by a/b/c; items removed; "items without an owner" count;
candidates added; check result; backup folder. Then one line per ownerless item.
