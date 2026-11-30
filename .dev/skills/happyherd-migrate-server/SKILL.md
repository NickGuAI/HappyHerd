---
name: happyherd-migrate-server
description: "Use when moving a self-hosted HappyHerd server and its data from one host to another (any source platform, target machine, or DNS and edge provider) with a short write pause, keeping the public address so clients reconnect by themselves. Not for an in-place upgrade or redeploy, a fresh install, or a backup alone."
---

# HappyHerd Server Migration

## Goal

Move one self-hosted HappyHerd server, with all its data and its master
secret, to a new host so that the public address stays the same, writes pause
for minutes, every client reconnects without a change on its side, and the old
host stays a quick undo until the new one is accepted.

## Terms

| Term | Meaning |
|---|---|
| source | the host that serves today |
| target | the host that will serve |
| `<public-host>` | the hostname every client uses, for example `happyherd.example.com` |
| data folder | the server's `DATA_DIR`; with the self-host bundle it holds the embedded database (`PGLITE_DIR`) and uploaded files |
| freeze | the source's server process is paused or stopped, so nothing writes |
| operator | the person or agent shell that runs the steps |
| coordinator | the person or agent that writes each go or abort decision; may be the operator |

## Acceptance criteria

Each criterion names the read-back that decides it. Record that output in the
migration report.

1. **Same build.** The target runs the source's server commit. On the copied
   data, `node dist/standalone.mjs migrate` reports no pending migration.
2. **Whole copy.** After the freeze, a full re-read of both sides gives 0
   missing, 0 extra and 0 differing files and blocks (the compare tool's
   summary line).
3. **Same secret.** The SHA-256 of the target's `HANDY_MASTER_SECRET` equals
   the source's, compared without printing either. One sign-in made before the
   move works on the target (an authenticated read succeeds).
4. **Public address.** `PUBLIC_URL` in the target's service definition is
   `https://<public-host>`, and
   `curl -s https://<public-host>/ | grep -o '__HAPPYHERD_CONFIG__ = {[^}]*}'`
   shows the same `serverUrl`.
5. **App check.** `curl -s -H 'Accept: text/plain' https://<public-host>/`
   returns `Welcome to HappyHerd Server!` through the new route.
6. **Switch.** `dig +short <public-host>` names the target's route,
   `curl -sv https://<public-host>/health` returns 200 with a valid
   certificate, and the source answers no request.
7. **Real traffic.** Every daemon online before the freeze is online again
   with no change on its host. On each daemon host, `happyherd daemon list`
   shows the same session IDs as its baseline saved before the freeze. The
   target's `websocket_connections_total` gauge (metrics port, default 9090)
   counts those machines and sessions. One message to a live session gets its
   reply, and one attachment opens. Each app and the web app shows no message
   from the pause still pending or marked failed; any that is gets retried and
   then appears once in its session.
8. **Undo kept.** The source is stopped, not removed: its data and secret are
   intact until the coordinator ends the watch. Deleting them is a separate
   owner decision.
9. **Recoverable.** Before the source's data goes, a nightly backup of the
   target is stored off the target. A restore test on another machine
   restores the server from only that backup and a second copy of the server
   secret; an existing authorized client then lists real sessions on it and
   decrypts their messages (the restore test's log). The backup and the server
   secret hold no client key: message content is encrypted with keys from each
   account's own credentials, so the read needs a client already signed in to
   that account or the account's separately kept secret key.

## Resources and boundaries

Read the owners of adjacent procedures instead of copying them:

- `docs/deployment.md` for component deployment, and
  `server/packages/happyherd-server-self-host/README.md` for the self-host
  bundle (`migrate`, then `serve`).
- `.dev/playbooks/post-update-restart.md` for daemon stop, upgrade, start and
  read-back.
- The [`happyherd`](../happyherd/SKILL.md) skill for CLI operation.
- [references/runbook.md](references/runbook.md): load when writing or
  reviewing the runbook for one move. It holds the step table with checks and
  undos, the gate files, agent-operator rules, rehearsal and review, and the
  backup.
- [references/data-copy.md](references/data-copy.md): load when choosing or
  building the copy, compare and merge tools.

This skill:

- does not delete, overwrite or write into the source's data, volume or
  secret. Stopping the source is the switch. Removing it waits for the owner;
- does not create a new master secret. A new secret signs every client out
  and makes saved credentials unreadable;
- does not print, log or commit the secret. It travels as a stream into an
  owner-only file and is compared by hash;
- does not copy into the folder the target serves. The final copy goes into a
  new folder, and the target's previous folder stays untouched as its undo;
- does not let two servers take writes for one account at the same time;
- does not change any client's server address while the hostname can be kept;
- does not run a step for the first time on the real night, or without an
  independent review of the runbook and its tools;
- does not improvise during the write pause. A failed step runs its undo; and
- does not put real hostnames, accounts, addresses or IDs into this public
  repository. Use placeholders.

## Working guidance

The order below is the contract. The runbook reference gives each step's check
and undo.

```text
 prepare ─► copy while serving ─► freeze + final sync ─► (merge) ─► activate ─► switch DNS ─► accept ─► retire source
 build,      bulk pass, then        source STOPPED;        only if     target on     one record,   machines,   stop and keep;
 secret,     live passes until      last delta; full       target      final copy;   TTL low,      sessions,   delete only
 address,    small: no downtime     re-read compare        diverged    API read      cert ready    messages    after the watch
 rehearsal, review                  ◄──────────── write pause: freeze → switch + one TTL ────────────►
```

### 1. Prepare, with no downtime

- Inventory the source read-only: build commit, applied migrations, data
  folder size and file count, how many bytes change in 2 and in 5 minutes, the
  process that holds the database, the environment variable names (not
  values), and the platform's limits on request time, session length and body
  size.
- Build the target from the same commit. Set `DATA_DIR`, `PGLITE_DIR`,
  `PUBLIC_URL=https://<public-host>`, `HAPPYHERD_INJECT_HTML_CONFIG` with the
  same `serverUrl`, and `HANDY_MASTER_SECRET` from a file only the service
  user reads. When an edge or tunnel connects locally, set `HOST=127.0.0.1`:
  the server's default `0.0.0.0` would also serve plain HTTP to the local
  network.
- Run the server under a supervisor that starts it at boot with nobody logged
  in and restarts it after a crash. Start it through a wrapper that refuses
  unless the data folder holds the expected marker file, never creates that
  folder, and hands over with `exec`, so stop signals reach the server.
  Without the marker check, a start before the data arrives lets `migrate`
  create an empty database and serve it.
- Copy the secret from the source's secret store into an owner-only file on
  the target (`umask 077`) as a pipe. Check it by length and hash only.
- Keep the hostname. At least one old TTL ahead, lower the TTL of
  `<public-host>`'s record to about 60 s. Make the target's route (edge proxy,
  tunnel, load balancer or direct) answer for `<public-host>`, and issue its
  certificate ahead (DNS-validated or edge-managed), so the switch changes one
  record and issues nothing.
- Test the target through the new route without moving traffic:
  `curl --resolve <public-host>:443:<route-ip> https://<public-host>/health`,
  criterion 5's banner check, a WebSocket upgrade (`101`) on `/v1/updates`,
  and an upload as large as your largest attachment. Edges often cap request
  bodies, for example at 100 MB.
- The apps recognize a server by requesting `/` as plain text and reading the
  banner. A build that serves the web app at `/` must still answer that
  request with the banner; criterion 5 proves it.
- Write the runbook, rehearse every step that has never run, and have someone
  who did not write the tools review them and the runbook against this skill.

### 2. Copy while the source serves

Run one bulk pass, then live passes that send only changed blocks, until a pass
is small; run the last one just before the freeze. Copy blocks, not files: the
embedded database rewrites parts of large segment files at every checkpoint,
so re-sending changed files would stretch the freeze to minutes. Tool
contract: [references/data-copy.md](references/data-copy.md).

### 3. Freeze and final sync

Save each daemon host's `happyherd daemon list` as its baseline. Freeze only the
process that holds the database, send the last delta, then compare every byte
of both sides. After a passing compare the source **stays stopped**; that is
the undo. Before a passing compare, an abort resumes the source and checks that
`/health` answers 200 again.

### 4. Merge, only when the target diverged

If the target took real writes after its own copy was taken, merge its new
rows into the final copy with a tool that refuses on any conflict and never
renumbers message sequences (data-copy reference). Without such a tool, either
keep the target from taking real writes before the switch, or drop its writes
on purpose and say so.

### 5. Activate and switch

- Start the target on the final copy (marker, ownership, start). Read it back
  through the API with a real client identity: machines listed, sessions and
  their messages decrypt.
- Confirm criterion 4 now. The server builds attachment and avatar URLs from
  `PUBLIC_URL`, and clients send their token only to URLs under their own
  server URL, so a wrong value breaks attachments without an error.
- Switch the one DNS record for `<public-host>` in one atomic change. The
  switch command refuses unless the target answers through the new route with
  a valid certificate, the target runs on the final copy, and the source does
  not answer `/health` with 200.
- Move any daemon that was set to a temporary address back to
  `https://<public-host>`.

### 6. Accept, then retire the source

- Reconnection and delivery are separate. Daemons, sessions and apps
  reconnect by themselves within about one TTL plus their retry backoff.
  Messages written during the pause are less certain:
  - a CLI session keeps each unsent message in its in-memory outbox and
    retries until the server accepts it, so it arrives once (the server
    deduplicates a retried message by its local ID), unless the session
    process exits first;
  - the apps' outbox is also in memory, so a message is lost if the app
    restarts or the web tab reloads; and
  - on a phone, a normal message sent with the app in the background is
    marked failed after about 30 seconds and waits for a manual retry.
- Run criterion 7. Only then retire the source: remove its deployment or
  disable its service, and keep its data and secret.
- Before anything of the source is deleted, meet criterion 9 and store the
  second copy of the secret outside Git, transcripts and AI-state backups.

## Rollback

After the switch, fix forward on the target by default; roll back only to
protect data. A HappyHerd daemon adopts the server's daemon-state version only
when it is higher. A daemon that ran on the newer server and then meets an
older copy loops on version mismatches and can hang in its own shutdown. Open
sockets also ignore DNS, and the apps and the web app write to the server
directly, without any daemon. So every rollback after a client connected to
the target runs in this order:

1. While the target still serves, stop the sessions that ran on it
   (`happyherd daemon stop-session <id>`), then each daemon
   (`happyherd daemon stop`).
2. Fence the target: stop its server, or make its route refuse every API
   request. Verify the fence before going on: a request on the target's local
   port and one through its route both fail. Leave its data folder untouched.
3. Undo the step: DNS back to the source's route, and resume or restart the
   source.
4. Wait until every daemon host resolves `<public-host>` to the source and the
   source answers `/health` with 200. Keep the target fenced until then; a
   target that serves again inside the TTL takes back the clients that
   reconnect to it.
5. Start each daemon fresh, so it registers again, then resume the stopped
   sessions. The apps and the web app reconnect by themselves; then check
   them for pending or failed messages, as in criterion 7.

Writes made on the target after the switch are not on the source. They stay in
the target's fenced data folder until the owner decides to merge them back
(phase 4's tool, with the roles reversed) or to discard them.

## Degraded cases

- **The hostname cannot be kept** (no control of its DNS): each client changes
  its server address once. For the CLI and daemon this is `serverUrl` and
  `webappUrl` in the HappyHerd home's `settings.json`, or
  `HAPPYHERD_SERVER_URL`. The apps change it in their server setting, and the
  web app opens at the new address and signs in once. The same secret keeps
  native sign-ins. Stop sessions and daemons first, as in the rollback order,
  and expect each client to be offline until it changes.
- **The source has no shell or file access** (some managed platforms): run
  the same image on the same volume in a temporary file-server mode with the
  HappyHerd server off. Pull in parts sized under the platform's request
  limit, each retried alone.
- **The data is in an external Postgres and object store** instead of the
  data folder: replace phases 2 and 3 with the database's own replication, or
  a dump and restore under the freeze, and copy or re-point the object store.
  Every other phase stays, and the backup behind criterion 9 must cover the
  database and the object store (runbook reference, § Backup and the second
  copy of the secret).
- **A tool fails or is missing during the pause:** stop at that step, run its
  undo, and give the coordinator the raw error.
- **The coordinator is unreachable during the pause:** the gate defaults in
  the runbook decide. No gate waits without a time limit.
- **The target cannot meet the source's uptime** (no UPS, a reboot that waits
  for a disk password, an embedded database that is not power-loss safe):
  record it as a risk. The off-machine nightly backup and its restore test are
  the mitigation.

## Known failure modes

Each one happened in a real move, as an incident or a review blocker.

| Failure | Prevention |
|---|---|
| A runbook written before the final tools would have wiped the folder that was both the merge source and the undo | One ordered runbook, rewritten after the last tool change; every tool checked against a SHA-256 list at the first gate |
| A freeze helper's bare `wait` also waited for its watchdog, so the source stopped for 60 s instead of 0.2 s | Wait on exact PIDs, time every freeze, and treat an overlong freeze as invalid |
| The compare trusted the sender's own state, and files skipped by mtime were never re-read | The final compare re-reads every byte on both sides |
| A binary stream through a platform's interactive shell gained bytes from the pty | Text encoding, a length check per chunk, and a whole-file hash at both ends |
| A dropped stream left the sender believing blocks were delivered | Short chunks with retry; sender state commits only after the receiver confirms |
| The abort path logged "the source serves again" without checking | Check the resume, retry it, and report "still stopped" with the resume command when it fails |
| The DNS switch could run while the target still served pre-switch data | Guard the switch on the target's data folder and on the source being down |
| Activation trusted report files that a rehearsal had left behind | Clear old reports at the start of each run, and tie activation to this run's merge |
| Nothing re-checked that the target's old server stayed stopped between clone and activation | A guard in apply and in activate that refuses when it runs again |
| A rollback that restarted the target inside the TTL would have sent clients to an abandoned folder | The rollback order |
| The apps rejected a server that also served the web app at `/` | Criterion 5 through the new route |
| An agent operator's shell kept no functions between calls and cut off long calls | One sourced environment file per call; long runs detached with a log and an `EXIT` line, then polled |

## Output specification

Return one migration report in this form, with every placeholder filled from
the run's own evidence:

```markdown
# Migration report: <public-host>

Status: accepted 2026-01-15 04:15 UTC. Source stopped and kept; the watch ends 2026-01-18.
Write pause: 8 min 40 s (04:02:30–04:11:10 UTC).

| Step | Result | Time (UTC) | Evidence |
|---|---|---|---|
| 1 Bulk and live passes | 12,480 files, 7.9 GiB, 0 failed parts; last live pass 210 blocks | 01:00–01:18 | logs/step1.log |
| 3 Freeze and compare | source stopped 04:02:30; full re-read 1 min 40 s; 0 missing, 0 extra, 0 differ | 04:02–04:05 | logs/step3.log |
| 4 Merge | dry run 0 conflicts; +4 sessions, +21 messages; verify OK | 04:06–04:08 | reports/merge.md |
| 5 Activate and API read | 3 machines; 3 sampled sessions decrypt | 04:09 | logs/step5.log |
| 6 Public address | PUBLIC_URL and serverUrl = https://<public-host> | 04:10 | logs/step6.log |
| 7 DNS switch | CNAME to <target-route>, TTL 60; /health 200, certificate valid | 04:11:10 | logs/step7.log |
| 8 Acceptance | 2 of 2 daemons online; 42 of 42 sessions, same IDs; reply received; attachment opens; 1 failed app message retried, appears once | 04:12–04:14 | logs/step8.txt |
| 9 Source retired | deployment removed; data kept (8.4 GB) | 04:15 | logs/step9.log |

Secret: unchanged (hashes equal, never printed); second copy at <owner-only path on another machine>.
Backup: nightly, 7 kept, off the target; restore test passed on <other machine> at 04:52.
Not rehearsed: <steps>.
Rollback: not used.
Owner decisions open: delete the source's data and secret after the watch.
```
