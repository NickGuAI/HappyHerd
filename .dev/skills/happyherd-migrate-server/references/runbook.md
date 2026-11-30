# Runbook for one migration

Load when writing or reviewing the runbook for one move. The skill's
acceptance criteria, boundaries and rollback order apply to every step here.

## What the runbook must hold

- One ordered document. Each step has its gate, its commands, the check that
  must pass, the expected time and the undo at that step.
- Written after the last tool change. A SHA-256 list covers every script and
  configuration file it calls on every host, including the environment file;
  the first gate checks the list.
- The exit codes of each long-running tool and what each one means. For the
  freeze tool, at least: copy verified and source stopped; aborted and the
  source serves again; aborted and the resume is unconfirmed (it prints the
  resume command); source state unknown; refused before any change.
- The expected write pause: from the freeze to the switch plus one TTL, plus
  the full re-read time measured during the bulk pass.
- What no rehearsal covered.
- Times taken from the clock (`date -u`) in the command that writes them.

## Steps

| # | Step | Pause | Check that must pass | Undo at this step |
|---|---|---|---|---|
| 0 | Readiness: same build; secret hash equal; target marker and start wrapper; TTL low; certificate active on the new route; criterion 5 through the new route; tool hashes; rehearsal and review done | none | every item | fix it before go |
| 1 | Bulk pass into a new folder on the target, then live passes until small; the last one just before the freeze | none | 0 failed parts on every pass | delete the new folder; the source serves |
| 2 | DNS status: the record still names the source, at the low TTL | none | `dig` | none |
| 3 | Save each daemon host's `happyherd daemon list`; preflight dry run; freeze; last delta; full re-read compare; the source stays stopped | starts | 0 missing, 0 extra, 0 differ, and the source still stopped | resume the source; `/health` returns 200 |
| 4 | Merge, only if the target diverged: stop the target's old server; clone its folder; dry run; apply; independent verify | continues | 0 conflicts, or an owner-approved resolution; verify OK | restart the target's old server on its untouched folder; then step 3's undo |
| 5 | Start the target on the final copy; read through the API on loopback | continues | machines, sessions and messages read and decrypt | the rollback order (DNS has not moved, so its step 3 only resumes the source); revert the target to its previous folder only after the source serves |
| 6 | `PUBLIC_URL` and the injected `serverUrl` set to `https://<public-host>` | continues | service definition and web root (criterion 4) | revert them, then step 5's undo |
| 7 | Guarded DNS switch in one atomic change; then any daemon on a temporary address moves to `<public-host>` | ends one TTL later | criterion 6 | the rollback order, with the DNS undo in its step 3 |
| 8 | Acceptance | none | criterion 7 | as step 7; the target's writes since step 7 stay in its fenced folder for the owner's merge-or-discard decision |
| 9 | Retire the source: remove its deployment or disable its service; keep its data and secret | none | nothing answers from the source; its data is present | the rollback order, with a redeploy of the source on its kept data and the DNS undo in its step 3; time the redeploy in rehearsal |
| 10 | Nightly backup, restore test on another machine, second copy of the secret | none | criterion 9 | none |

Freeze the source by pausing or stopping the server process only, never by
deleting a deployment. A deleted deployment turns a seconds-long resume into
an untested rebuild.

## Gates while messages are down

When the people or agents running the move talk through the HappyHerd server
being moved, their messages stop at the freeze. Coordinate through files on a
host that both can reach:

- Before each gated step the operator waits for `go-<step>`. After the step's
  check it writes `done-<step>` atomically: the UTC time, a summary and the
  output's last lines.
- The coordinator reads `done-<step>`, checks it, and writes the next
  `go-<step>`, or writes `abort` naming the step to undo back to.
- Write every gate as `gate <step> || exit 1`, so an abort or a timeout stops
  the rest of the call. A gate that carries a value, such as a merge
  resolution flag, accepts only its listed values.
- Every gate has a time limit counted from the matching `done` file, and a
  written default:

| Gate | If it does not come |
|---|---|
| before the bulk pass | do not start; the source keeps serving; the move is postponed |
| before the freeze | do not freeze; the move is postponed |
| any gate after the freeze and before the switch | 15 minutes after the matching `done`: undo back to the source serving, then write `done-abort` |
| before retiring the source | wait; the target serves and the source stays stopped, which is safe |
| a `done` that never comes | 15 minutes after its `go`, the coordinator runs this table itself with the same tools |

A portable sketch, kept in the environment file that every call sources:

```sh
G=/path/to/gates   # shared folder for go-*, done-* and abort

# gate STEP [SINCE_FILE] [LIMIT_MIN]: 0 = go (prints the go file), 2 = abort, 3 = timed out
# usage: gate 4 "$G/done-3" || exit 1
gate() {
  step=$1 since=${2:-} limit=${3:-15}
  while :; do
    [ -e "$G/abort" ] && { echo "abort: $(cat "$G/abort")" >&2; return 2; }
    [ -e "$G/go-$step" ] && { cat "$G/go-$step"; return 0; }
    [ -n "$since" ] && [ -n "$(find "$since" -mmin +"$limit" 2>/dev/null)" ] && return 3
    sleep 5
  done
}

# some_command | report STEP "summary"   (use </dev/null when there is no output)
report() {
  tmp=$(mktemp "$G/.done.XXXXXX")
  { date -u +%Y-%m-%dT%H:%M:%SZ; echo "$2"; tail -n 20; } > "$tmp" && mv "$tmp" "$G/done-$1"
}
```

## Agent operators

- An agent shell has no terminal and keeps no functions or variables between
  calls. Start every call by sourcing the hashed environment file.
- Calls are time-limited. Run anything longer than a few minutes detached,
  with a log that ends in an exit line, and poll it in bounded calls:

  ```sh
  setsid nohup bash -c './long-step.sh --yes; echo "EXIT $?"' > "$LOG" 2>&1 < /dev/null &
  timeout 540 bash -c 'until grep -q "^EXIT " "$1"; do sleep 10; done' _ "$LOG"; tail -n 20 "$LOG"
  ```

- Let a gate wait alone in its own call, and start the step's work call with
  the same gate line, which then returns at once or stops on an abort. A wait
  cut off by the call limit is simply run again: the limits come from the
  files' times, not from the call.
- The go file is the confirmation, so tools take `--yes`; no step waits on an
  interactive prompt during the pause.
- No tool approval for the operator or the coordinator may route through the
  server being moved.
- Never kill the freeze tool after it has stopped the source. Read its log and
  use the resume command it names.

## Rehearse and review

- Rehearse every step that has never run, on a copy or a non-production
  instance: freeze and resume, merge apply and verify, activate and revert,
  the DNS change as a dry run, and the rollback order, fence included, with a
  daemon connected. Record each duration.
- Rehearse the guards too: each one must refuse for real at least once.
- An independent reviewer reads every script in full, checks each abort path
  against the script's exit codes, compares the hash list with the runbook,
  and checks claims about client behavior against the HappyHerd source at the
  deployed commit. Fix every blocker, then have the changed parts re-checked.

## Backup and the second copy of the secret

- Choose a consistent backup method for the storage the target uses, measure
  the pause it causes, and record it. For example:
  - embedded database and local files on a filesystem with copy-on-write
    clones or snapshots: pause the server for under a second, clone or
    snapshot the data folder, resume, and back up the clone;
  - embedded storage without that capability: stop the server for the
    measured copy time, or copy in block passes and end with a short freeze,
    as in the move;
  - external Postgres and object storage: the database's own consistent dump
    or point-in-time backup, and a copy or version set of the object store
    taken in the same window, so database rows and files match.
- Whatever the method: the backup leaves the target's machine, is verified (a
  full read of the archive and its entry count, or the database tool's own
  check), and gets its manifest written last; a backup without a manifest is
  not a backup. Prune to the kept count only after the new backup is
  verified. Write each run's result where the watch reads it.
- A freeze helper that checks the server's command line refuses after a
  runtime upgrade. Let the night fail loudly rather than copy an unfrozen
  folder, then update the expected command line.
- Restore test on another machine, whatever the backup method. Restore the
  server: download, check the hash against the manifest, restore into an empty
  folder or database, build the manifest's commit, and start on a loopback
  port with the second copy of the server secret. Then read with an existing
  authorized client: a client already signed in to the account, pointed at
  that port for one read-only call (for example `HAPPYHERD_SERVER_URL` with
  its own HappyHerd home), lists sessions and decrypts their messages. Check
  that the client's stored settings are unchanged afterwards, then remove
  everything the test made. The backup and the server secret hold no client
  key; without such a client, use the account's separately kept secret key.
  A control run with a wrong server secret must fail at the read, which proves
  that the copy matters.
- Restoring a backup under live clients is a rollback to an older copy:
  follow the rollback order.
