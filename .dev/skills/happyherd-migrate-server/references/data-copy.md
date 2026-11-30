# Copy, compare and merge tools

Load when choosing or building the tools that copy the data folder, prove the
copy whole, or merge a diverged copy. Each list below is a contract the tool
must meet, whatever its language or transport.

## Same engine, copied as files

A file-for-file copy of the data folder is valid only when both sides run the
same server build, and so the same embedded database version. If the versions
differ, build the target at the source's commit first and upgrade after the
move; never copy files between database versions.

## Copy

- Reads the source read-only and never writes in its data folder or volume.
- Writes into a new folder on the target, never into a folder a server uses.
- Works in fixed blocks (for example 1 MiB) with a SHA-256 for each block. A
  live pass sends only blocks whose hash changed since the last committed
  pass. A manifest of names, types and sizes travels with each pass, so
  deletions, truncations and empty folders follow.
- The receiver checks each block's hash before writing. The sender commits its
  state only after the receiver confirms, so a dropped stream never marks
  blocks as delivered.
- Transfers in parts sized under the platform's limits on request time and
  session length; each part retries alone. When the channel is an interactive
  shell, encode binary data as text and strip carriage returns, check each
  chunk's length, and compare the whole file's hash at both ends.
- Logs each part's time. The bulk pass's read time predicts the full re-read
  during the freeze.

When both hosts offer a shell and `rsync`, repeated
`rsync -a --inplace --no-whole-file --delete` passes give block-level deltas.
`rsync` skips files by size and modification time, so its result is not the
final compare.

## Freeze

- Pause only the process that holds the database, and check its command line
  before signaling it. In a container the server is often a child of a
  launcher at PID 1, and Linux ignores `SIGSTOP` sent to a namespace's PID 1
  from inside the namespace.
- A paused server holds its sockets but answers nothing, so clients time out
  and retry. Stopping the service without removing it is equivalent.
- The final freeze has no watchdog and no automatic resume. A pass that
  pauses only to measure may resume by itself; the final one ends with the
  source stopped.
- A platform restart can resume a paused process. Before the source is
  retired, check again that its server is still stopped.

## Compare

- Independent of the sender's state: read every byte of the frozen source and
  of the target, and compare names, types, sizes and every block hash.
- Print one summary line: files, folders, bytes, missing, extra, size
  differences, blocks compared, blocks differing.
- Write the data marker that the target's start wrapper checks after the
  compare, or leave it out of the compare.

## Merge

A merge is needed only when the target took real writes after its own copy was
taken (the fork) while the source also moved on. The tool:

- takes the final source copy as the base, which apply writes, and a clone of
  the target's diverged folder, which it only reads; the diverged folder
  itself stays byte-identical as the undo;
- refuses before any change when: the schemas or applied migrations differ;
  a table is unknown to the tool; the target's diverged copy holds rows
  dated between the fork and the target's first start, which it cannot have
  written, so the fork time is wrong (the source's writes after the fork are
  normal and pass); the pre-fork message and usage ID sets differ (count
  plus a hash over the IDs); a server holds either folder open; or the base
  is a served folder;
- inserts rows created on one side after key and foreign-key checks; takes
  the changed side for a row changed on one side only; keeps the base for
  presence-only columns such as `active` and `lastActiveAt`; and calls every
  other change on both sides a conflict;
- never renumbers message sequence numbers. Clients fetch each session's
  messages after the last sequence number they hold, so a renumbered message
  is skipped or shown twice. New messages on both sides of one session are a
  conflict. Account-level counters take the higher of the two sides, so every
  client sees them only move forward. New feed items may be appended after the
  higher feed sequence;
- reports deletes instead of applying them, skips transient tables (locks and
  caches), and copies an uploaded file only when its path is absent; a
  different file at the same path is a conflict;
- refuses to apply on any conflict and writes nothing. Keeping the base's side
  of each conflict is an explicit flag, an owner decision, and the report
  lists every losing row;
- applies in one database transaction with post-checks inside it: row counts
  equal the base's plus the inserted rows; imported rows equal their source
  byte for byte; each session's sequence is at least its highest message
  sequence; message sequences are unique; account counters are at least both
  sides';
- is followed by an independent verifier that opens the committed copy fresh
  and proves every base row present and unchanged, apart from the
  merge-owned columns and the rows the merge replaced;
- writes reports with IDs, counts and times only, never content, keys or
  tokens;
- has guards in apply and activate that refuse when the target's old server
  has started again since it was stopped for the clone, and it clears earlier
  runs' reports when a run starts; and
- is read back through a throwaway server on a loopback port with the real
  secret: the merged sessions' messages decrypt through the API.
