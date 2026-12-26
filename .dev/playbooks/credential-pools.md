# Named credential pools and session-preserving rotation

Use this playbook when changing Claude, Codex, or Grok named-account selection,
quota attribution, credential activation/writeback, or same-session rotation.
Keep provider-native conversation state separate from account credentials: an
account swap changes authentication, not the HappyHerd session or its native
conversation identity.

## Contract

```text
account selection
  → activate selected credential
  → publish stable account ID + credential version in session metadata
  → provider reports a hard quota limit
  → daemon accepts or ignores the exact notice
  → accepted notice marks/selects account and resumes the same HappyHerd session
  → provider resumes its retained native conversation/state home
  → one `continue` message is queued in the original session
```

Rotation is reactive. It sends one literal `continue` after a successful switch
to a different account. When all accounts were limited, the daemon saves the wait
and sends one `continue` when an account becomes usable, including after a reset
or daemon restart. Recovery to another account posts the switch event first. A
failed recovery is tried again after one minute; a pool with no accounts ends
the wait. A one-shot automation run survives a successful account switch with the same run
identity. Every successful one-shot resume, including refreshed credentials or
the same account, receives one guarded continuation unless an accepted user message or
stop supersedes it. Its resume bootstrap queues no original instruction; the
continuation closes its input queue to further messages. Claude must still drain
any batch deferred for a mode change, isolation, or credential refresh before
exiting; queue closure alone does not mean the continuation ran. The provider
records the outcome and exits. Rotation defers exit reconciliation until the handoff ends. With no usable
account or a failed resume, the one-shot provider is stopped without a saved
wait; its schedule owns the next run. A persistent session receiving heartbeats waits normally.
It does not replay prior messages, poll quota, or own heartbeat scheduling. Only the
separate [Codex cooldown refresh](#codex-cooldown-refresh) reads limits in the background. An accepted
limit notice means only that the daemon owns the incident; final switched,
exhausted, unchanged, or failed outcomes are separate evidence.

## Provider ownership matrix

| Provider | Credential source | Stable native identity | State home retained on resume | Rotation ownership |
|---|---|---|---|---|
| Claude | named OAuth token in the pool | `claudeSessionId` | provider-native session plus HappyHerd reconnect state | session metadata must carry display name, stable account ID, and credential version |
| Codex | registered auth read under the pool lock and supplied to the native ephemeral app-server store | `codexThreadId` | exact saved `CODEX_HOME` | native auth stays in memory; account ID/version guards reject stale processes |
| Grok | per-account stored `auth.json` copied to a credential ID/version-bound runtime file and passed as `GROK_AUTH_PATH` | `acpSessionId` | exact saved `GROK_HOME` | version-bound files prevent stale processes from writing back another account's auth |

Display names are labels, not ownership keys. Stable account ID plus credential
version owns quota attribution and auth-file writeback. Relogin increments the
version, so an older process cannot overwrite the replacement credential.
At the next message boundary, a Claude host picks up a newer credential for its
bound account and restarts its provider in the same conversation. A failed pool
read leaves the current message on the existing credential; the next message
checks again. The existing daemon re-registration carries the current metadata
and its version. Before re-registration, a newer version reported by the tracked
host for the same account updates the daemon's copy and is handled normally;
older versions and notices from another process remain stale.
Codex and Grok do not refresh a running host after login.

Managed Codex app-server authentication reads registered credentials from the native ephemeral store under the credential-pool lock without touching `CODEX_HOME/auth.json`, while managed Grok ACP authentication utilizes a credential ID and version-bound auth file in registered account storage with `GROK_AUTH_PATH` written to the child environment. Both preserve stable provider native state homes, whereas unmanaged providers retain ambient environment behavior, and stale processes are rejected by account ID and version guards. Codex and Grok activation and writeback are owned by `credentialPool/{codexAuth,grokAuth}.ts` following the removal of the obsolete runtime ownership module.

## Codex cooldown refresh

A limit notice writes `limitedUntil` once. Without a refresh it changes only when
that time passes, on relogin, or through a manual reset, so an account that Codex
restores early stays unusable and `ProviderAccountWaits` keeps sessions waiting.
`credentialPool/codexCooldownRefresh.ts` closes that gap inside the daemon.

```text
every minute: read the saved pool (no process, no network)
  → Codex account still cooled down, and its last read or update is old enough
  → renew an expired access token through the registered-credential owner
  → short-lived app-server, ephemeral auth: account/rateLimits/read (no thread, no quota)
       ├── ordinaryUsageAllowed true  → clear limitedUntil → waits.changed('codex')
       ├── false + exhausted window   → limitedUntil = latest reset of those windows → same wake
       └── null, missing, or an error → keep limitedUntil, wait twice as long
```

- `ordinaryUsageAllowed` alone decides recovery. Codex documents that clients must
  not infer it from percentages or reset times. Versions before 0.154 omit it, so
  their cooldowns are never cleared early.
- The write compares account ID, credential version, `limitedUntil`, and `updatedAt`
  with what was read. A relogin, a new limit, or a removal in between wins.
- One account is read at a time: 5 minutes apart, doubling to 1 hour after reads that
  settle nothing.
- `ordinaryUsageAllowed` does not cover every limit that marks an account, such as one
  model's own. After a clear, Codex must confirm a limit before the account is cleared
  again; otherwise a repeated limit keeps its saved time instead of waking sessions in
  a loop until it resets.
- API-key accounts have no such limits and start no process. Claude setup tokens
  lack the scope for an equivalent read; Grok has none.
- Codex does not repeat a read that failed with a 401, and its own refresh request
  comes from a parallel call that can lose the race with the disconnect. Renew an
  expired token before connecting, and on a 401 renew once and read again.
- Refresh tokens are single-use. Stopping waits for the running read and then for the
  pool queue, so a renewal started here or by the native callback is saved before exit.
- Provider error text can quote a response body with account details. Log the error
  kind and the account ID only.

## Source owners

- selection, persistence, and account environment: `server/packages/happyherd-cli/src/credentialPool/store.ts`
- Codex/Grok activation and writeback: `credentialPool/{codexAuth,grokAuth}.ts`
- hard-limit reporting: `credentialPool/providerLimitNotice.ts`
- daemon acceptance and rotation: `daemon/{controlServer,run}.ts`
- live Codex cooldown refresh: `credentialPool/codexCooldownRefresh.ts`
- Claude session metadata: `claude/runClaude.ts`
- common Codex/Grok metadata: `utils/createSessionMetadata.ts`
- terminal resume: `resume/handleResumeCommand.ts`
- Codex in-process reconnect: `codex/codexAppServerClient.ts`

## Diagnostics and verification

Prefer non-mutating evidence: inspect session metadata fields, credential-pool
summaries, provider state-home paths, daemon receipts, and test fixtures. Never
print `auth.json`, OAuth tokens, decrypted account secrets, or private session
content. Keep live provider smokes isolated and explicitly authorized.

Start with the focused matrix in `.dev/VERIFY.md`. Include stale/duplicate limit
notices, stable ID/version attribution, overlapping A/B auth activation and
writeback, Codex reconnect ownership, nondefault Grok home restoration, the
same provider-native conversation ID, one continuation per successful switch or
recovered all-limited incident, and none on failed resumes or unchanged persistent
sessions. For active one-shot runs, also prove one continuation on refreshed or
unchanged resumes, failure on a real continuation-delivery error, a user message
superseding the continuation without killing its provider, a failed superseding
send ending the run, and a user stop ending the run. Closed-run provenance must
not apply active one-shot failure handling. Exercise a resumed one-shot through
the actual queued session-message callback and provider queue consumer, including
a continuation whose saved settings change Claude's restored mode. Verify one
provider submission, no original instruction replay, exact outcome, and exit;
checking only queue contents or a mocked daemon send is insufficient. Then run
Claude relogin tests for the same account and conversation, an unaffected other
account, an in-flight turn, a failed pool read, updated daemon registration, and
new-version limits from the tracked host before re-registration. Verify that
one-shot automation runs do not wait and persistent heartbeat sessions still do.
Then run
the affected CLI/app checks and required exact-head CI. A separately initiated
turn may additionally prove resumability.

## Native verification boundary

The pool lock coordinates registered-credential reads and writes, while Codex
managed auth remains in the native app-server's ephemeral store and Grok native
refreshes use a version-bound file. Unmanaged provider processes retain their
ambient environment. Real multi-account refresh/reconnect behavior remains a
required isolated native acceptance check; filesystem and mocked-RPC tests alone
do not prove that boundary. Do not introduce a new credential framework or
relocate session history to conceal this limitation.
