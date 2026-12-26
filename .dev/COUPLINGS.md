# Couplings and state ownership

Use this map to find changes that cross package boundaries or alter who owns
durable truth. Package manifests and concrete call sites are authoritative.

## Workspace dependency graph

```text
@happyherd/wire
   ├──► happyherd-app
   ├──► happyherd-cli (package name: @happyherd/cli)
   ├──► happyherd-server
   ├──► happyherd-control-agent ◄── @happyherd/happyherd-agent
   └──► happyherd-server-self-host

happyherd-server-self-host ──builds──► happyherd-server + Prisma + happyherd-app web bundle
```

- `happyherd-wire` is the shared protocol leaf. A schema change can affect every
  application and runtime even if TypeScript finds only some consumers.
- `@happyherd/cli` lives at `packages/happyherd-cli` and exposes `happyherd` as its
  sole primary command. The root `install.sh` installs a prepared target-specific
  release asset containing the built CLI, `happyherd-server-self-host` with Web
  bundle, unpacked platform tools, and bundled Node runtime. It retains normal
  settings, server choice, auth/accounts, sessions, provider homes, and
  user-managed Skills.
- `@happyherd/happyherd-agent` composes `happyherd-control-agent/control` with Discord and
  the governed organization-service broker.
- `happyherd-server-self-host` directly consumes `happyherd-wire` and also has
  build-time coupling: its runtime dependency list must stay aligned with the
  source server and its build script must bundle the wire workspace package.

Evidence: `server/pnpm-workspace.yaml`, all `server/packages/*/package.json`
files, and `happyherd-server-self-host/scripts/build-runtime.cjs`.

## End-to-end execution paths

### Session delivery

Issue #296 adds two distinct acceptance boundaries: the app's first-send flow
waits for metadata and session/blob keys, then commits to the existing outbox;
HappyHerd Agent's advertised `messageReceipts` capability additionally controls
provider-acceptance presentation. A POST ACK joins local and server message IDs
but cannot advance the unread stream cursor. Receipt settlement updates the
existing bubble without repeating voice announcements. `spawnRequestId.ts`
retains created-session ownership until acceptance/adoption; it includes the
Commander in the destination signature. Strict Workspace batches keep their
separate server-acceptance contract.

Session avatar descriptors travel through `sessionAvatarRoutes.ts`, session
list/update payloads, `SessionAvatarHydrator` and `resolveSessionAvatar`.
The server stores opaque preview/blob bytes and monotonic removal revisions;
the app decrypts only with the owning session keys. Session artwork must not
overwrite project art or bot/Commander identity. The pinned migration is part
of server distribution, with runtime application remaining a deployment effect.

```text
provider adapter
  → happyherd-cli ApiSessionClient + encryption
  → happyherd-server Socket.IO handler + Prisma SessionMessage
  → server event router
  → happyherd-app apiSocket + sync storage updates
  → route/component
```

Changes to ordering, reconnect, delivery, completion, or visibility require
inspection at every layer. A transport-presence signal is not a substitute for
canonical persisted session/message state.

### Single-session reads

The server accepts `id` on `GET /v2/sessions` to return the caller's matching
session without paging. CLI and account-control exact reads send this filter
on each page. Older servers ignore the filter, so these clients keep paging and
matching IDs as before. Prefix resolution uses the full list after no exact
match; full-list callers do not send the filter.

### Loaded Commander context

`agentContext/commanderContext.ts` records file provenance while assembling the
launch bundle. A provider publishes `commanderContextFiles` only after consuming
that bundle successfully; current Claude and Codex launchers do so, while ACP
launchers do not. The child environment is transport, not proof of consumption.
Reconnect metadata writes reapply the new receipt on version retries, and
Commander reassignment clears the former receipt until resume loads new context.

Encrypted session metadata carries the receipt through the app schema to the
shared `CommanderContextRow` in `ChatList` and `EmptyMessages`. The populated
stream mounts it only at the actual oldest history edge, below its header inset.
No UI filesystem or registry lookup may infer loaded-file chips.

### Default Assistant

The server enforces a unique constraint on the existing `(accountId, tag)` to reserve one account entry. A stable prepared session ID and key are stored in the reconnect store before publishing, so retries or lost responses reuse the identity, and another machine reuses the existing entry without decrypting or relaunching it. The initial server list includes the reserved row outside the 150 most recent updates.

`ensure-assistant --fresh` is local to the owning machine: read the tag, stop the old provider, conditionally release the tag through `POST /v1/sessions/default-assistant/retire`, clear `isSuperSession` and archive through the daemon metadata path, persist the old session, then run normal ensure. Creation reads the current default Commander and prepares a new ID/key without provider resume identity. With no tagged row, normal ensure reads a saved candidate through the authoritative session lookup before adoption: a cleared marker is saved locally and discarded as a candidate, a marked or unpublished candidate retains its identity, and a failed lookup publishes nothing. This recovers failures before marker clearing and after an archive commits but its local copy remains stale. The retired row, messages, keys, side chats and schedules remain; the app pins the new marker without a UI change.

Evidence: `server/packages/happyherd-server/sources/app/api/routes/sessionRoutes.ts` and `server/packages/happyherd-cli/src/{api,daemon,agentContext}/defaultAssistant.ts`. Local `session ensure-assistant` and `session create --local` use `daemon/controlClient.ts` → `daemon/controlServer.ts`; `session send` and `session inspect` use `daemon/localSessionClient.ts` with the existing encrypted message API. Remote `--machine` retains the separate account-control owner.

### Machine RPC

```text
happyherd-app sync/ops
  → happyherd-server socket/rpcHandler relay
  → happyherd-cli ApiMachine + registered handler
  → daemon/provider/filesystem
  → callback over the same relay
```

RPC method strings and payloads are shared runtime contracts. Search both ends
and any server relay before modifying them.

### GrokBuild ACP sessions

```text
happyherd-app agent selection + live machine catalog
  → happyherd-cli daemon spawn/resume
  → `happyherd grok`
  → existing `agent/acp` runner
  → official GrokBuild CLI over ACP stdio
```

GrokBuild authentication remains owned by the installed provider CLI. Model,
reasoning-effort, and resume capabilities come from its live ACP responses.
Permission modes instead come from `grok --help` and are process launch
policies; they are not Grok's ACP plan/build operating mode. Resume stays on
the original machine. App attachment and fork surfaces must follow advertised
ACP capabilities rather than another provider fallback.

### dsh ACP sessions

```text
╔══════════════════════════╗    ╔═════════════════════════════════════╗
║ happyherd-cli refresh        ║───→║ dsh --profile acp                  ║
╚══════════════════════════╝    ╚═════════════════════════════════════╝
          │                                  │ session/new
          │                                  ▼
          │                        model + thought_level options
          │
          └───────────────────────→ dsh --profile acp --dump-config
                                             │ inert text; never run !!js
                                             ▼
                                   permission preset catalog
                                             │
                                             ▼
                              exact-machine selection + validation
                                             │
                                             ▼
                           spawnSettings.permission launch receipt
                                             │
                                             ▼
                              read-only active-composer status chip

retained ACP session ID + same machine/cwd + retained provider state
  ─────────────────────────→ existing SDK unstable_resumeSession
                                             │ session/resume
                                             ▼
                                  same HappyHerd session continues
```

dsh discovery uses one bounded, non-prompting `session/new` probe in an isolated
temporary `DSH_HOME` and working directory with zero MCP servers, plus inert
text parsing of `dsh --profile acp --dump-config`. Missing, malformed,
inconsistent, disabled, unselectable, or settings-overridden provider
configuration omits dsh and reports an actionable error. Full New Session on
Web Desktop and Web Mobile, and HomeDock on applicable native phone surfaces,
select from the target-machine catalog. The wrapper strips
`--permission-mode`, replaces ambient `DSH_PERMISSION_MODE` with the selected
value, and keeps provider argv exactly `dsh --profile acp`. The daemon receipt
in `spawnSettings.permission` is the active composer's read-only authority;
there is no runtime permission switch. Presets affect file mutation boundaries,
not reads, network, or process visibility, and existing ACP model, reasoning,
and one-shot callback behavior remains unchanged. DSH capability discovery
still uses ACP `session/new`. Retained DSH sessions resume on the same machine
and working directory with retained provider state through ACP
`session/resume` using the existing SDK `unstable_resumeSession`; DSH has
neither legacy `session/load` nor HappyHerd fork support.

### Provider defaults and session launch

```text
active non-retired HARNESS_ORDER
  → Agent Defaults schema + settings groups
  → explicit Agent Defaults capability-source selector
      (initially prefers the New Session draft machine)
  → selected daemon catalog or explicitly empty dimensions
       ├── GrokBuild agentCapabilities
       ├── dsh agentCapabilities
       └── Rig sessionCreation metadata
  → Full New Session + HomeDock draft + draft launcher
  → exact-daemon catalog re-read and selection validation
  → provider-native spawn payload
```

The active harness registry owns Defaults coverage; retired Gemini remains
parseable only for old synchronized settings. Agent Defaults visibly names and
lets the user change its exact capability-source daemon without mutating the
New Session draft. GrokBuild, dsh, and Rig own their model and per-model effort
values through that daemon; GrokBuild, dsh, and Rig also own permission values.
Unsupported dimensions stay explicitly
absent; an absent provider catalog renders a localized, actionable unavailable
state instead of a blank group or borrowed choice. The separate exact
launch-target daemon is re-read immediately before
spawn, so a saved value from another capability source is revalidated there.
An unknown provider never falls through to Claude. Any provider-registry change
must update or automatically flow through the defaults schema, settings groups,
draft reset boundary, all three launch surfaces, and the registry-parity proof.
Every actual provider change clears the draft's permission, model, and effort
fields before the destination provider's defaults are resolved; provider-local
values must never survive a Claude ↔ Codex (or any other) switch.

### Named credential pools and reactive rotation

Read [`playbooks/credential-pools.md`](playbooks/credential-pools.md) before changing account identity, auth-file ownership, or rotation semantics.

```text
happyherd connect <provider> --acct <nickname>
  → exact argument validation → provider authentication → credential-pool store
  → selected account exported to the provider process

typed rejected quota window or provider-marked Claude API-error fallback
  → provider limit notice → daemon rotation
  → mark limited and select the next account, or wait for the first reset
  → stop provider → resume the same HappyHerd session
       ├── clear legacy or mismatched quota before the new provider loop
       └── after successful resume, persist one encrypted switch event
             → app normalization → persisted-ID dedupe → localized MessageView row
```

Rotation is reactive and lazy, with no UI toggle. The only background limit read
is the daemon's zero-quota refresh of already cooled-down Codex accounts, which
updates `limitedUntil` and wakes `ProviderAccountWaits`. Cross-account failover
requires at least two named accounts for the same provider.
Quota snapshots are owned by `providerAccount`; partial windows
merge only within that account. A switch receipt carries provider, old account,
the resumed webhook's selected account, and a stable incident ID. The daemon
returns `scheduled` only when it accepts the exact notice; stale identity/version
notices return `ignored`, so reporters keep them retryable instead of deduplicating
them as delivered. No switch receipt is emitted for ignored notices, failed stop
or resume, or a wait that returns to the same account.

Codex and Grok keep native session state in their retained provider home while
activating a selected account into that home's `auth.json`. A secret-free
account-ID/version owner marker is published after atomic auth replacement.
Managed activation and writeback share the existing file-lock mechanism for the
runtime slot; writeback snapshots a matching owner’s source before persisting it
under the account registration lock. Codex connection/reconnect must not launch
through a runtime home currently claimed by another account. Grok resume restores
the original recorded `GROK_HOME` just as Codex restores its state home.

The Settings page always presents the three supported providers (Claude,
Codex, and Grok) and separately labels HappyHerd-managed accounts—which are
owned by the `happyherd-cli` credential pool and exposed through authenticated
machine RPC—from native provider CLI sign-ins. While the Claude `setup-token`
requires a PTY to emit and accept its browser authorization flow and both Codex
and Grok retain their device-auth child-process flows, login utilizes an
isolated staging home to support startup failure, cancellation, or expiry,
publishing only validated provider verification details and committing only
validated credentials. Local removal does not revoke provider access or stop
sessions. Account-wide saved credentials are owned by `happyherd-server`
`credentialRoutes` and the Prisma `SavedCredential` model; service, username,
and secret are encrypted, lists contain summaries only, and explicit reveal
returns one response marked `no-store`. Skills, Browser, and MCP labels are
descriptive and do not inject secrets. The explicit CLI consumer is the one-shot
`happyherd credentials` command in `src/commands/credentials.ts`: `list` reads
the summaries with the `happyherd auth login` token, and only `run` reveals the
referenced entries into one child command's environment. It introduces no
daemon, server, wire, or application behavior.

### Provider prompt, permission, and tool-event behavior

```text
provider capability source
  → daemon catalog → app selection → shared message metadata
  → CLI message admission → exact provider validation
  → launch arguments and/or runtime selector
  → provider permission callback
       ├── interactive mode          → one HappyHerd pending request
       ├── allow-without-prompt mode → provider-advertised allow response
       └── deny-without-prompt mode  → advertised reject or cancellation

provider raw event
  → provider mapper or ACP sessionUpdateHandlers
  → AgentMessage → AcpSessionManager → SessionEnvelope
  → app typesRaw → reducer → known-tool enrichment or generic ToolView
```

These are bidirectional provider contracts, not launch-only integrations.
Shared wire and app metadata intentionally accept provider-native permission
strings. Validation belongs at the exact provider/daemon boundary; a closed
shared enum can discard a valid future-provider message before its adapter sees
it. As of baseline `3eac2e3c`, the CLI copy in
`server/packages/happyherd-cli/src/api/types.ts` is narrower than the wire and app
schemas and must be reconciled by any implementation that adds a new native
permission code.

Permission discovery, delivery, and enforcement are separate. A launch flag
does not prove how HappyHerd handles a later ACP `requestPermission` callback, and
an ACP operating-mode selector must not overwrite a process launch policy.
A change that introduces or expands HappyHerd-owned permission enforcement remains
subject to the
[security-feature approval gate](playbooks/security-feature-approval.md).

ACP tool fields are also distinct: `toolCallId` correlates events, `title` is
human-readable display text, optional `kind` is a category, and `rawInput` is
structured input. Sparse updates may omit metadata already supplied at start,
so the adapter must retain the descriptor by call ID through completion or
failure. Known-tool registries may enrich presentation, but correctness cannot
depend on a provider-specific registry entry: a valid unfamiliar tool with a
title must not render as `unknown`.

### Native plan and question recovery

See [native-plan-question-interactions](playbooks/native-plan-question-interactions.md).
Codex's client owns the exact JSON-RPC response and process generation;
`codex/userInput.ts` joins a unique communication to one transcript tool and
persists answer/cancellation receipts in existing encrypted agent state. App
form selectors own the inline-versus-modal split. Claude instead retains
native answers in completed permission arguments. ACP has plan snapshots but
no newly introduced question protocol. Codex progress snapshots use TodoWrite;
streamed and restored plan bodies share turn/item tool identity. ACP load/resume
replay has an explicit adapter-owned presentation scope. Provider-supported
history and HappyHerd's retained transcript are distinct recovery authorities.

### Session heartbeat delivery

```text
Session Info or `/heartbeat`
  → `happyherd-heartbeat-control` machine RPC
  → automation store/service cadence and occurrence state
  → encrypted session message with one stable queue identity
  → isolated entry in the existing MessageQueue2 FIFO
  → exact Claude or Codex provider conversation
```

The automation plane owns heartbeat configuration, cadence, coalescing, and
history. The session message log and runtime queue remain the authorities for
content, ordering, acceptance, and provider-turn lifecycle; a heartbeat never
creates a second transport or a fresh session.

### Scheduled automation execution

```text
scheduled definition → automation store/service → existing cron scheduler
                                           ├─ Claude/Codex → daemon-owned provider session
                                           └─ exec → exact executable + argv → exit-code history
```

The store/service is the sole owner of scheduled definitions and history.
Provider rails delegate lifetime management to the provider process and daemon;
the exec rail directly spawns the exact executable and argv as the daemon OS
user with `shell: false`, records its terminal exit, and creates no agent session.

Three consecutive scheduled skips behind an active run latch a blocked episode
on that run. The list/history projections feed the Automations page; the daemon
publishes one `automation_blocked` Inbox item through the account-owned feed
endpoint with a machine/automation/run repeat key. Pending delivery survives
restart and terminal reconciliation. Stop and abandon still use the existing
exact-run recovery rules; the alert never closes a run.

### Governed agent

```text
Discord event
  → happyherd-agent authorization/bridge/store
  → happyherd-control-agent control session
  → HappyHerd server/daemon

governed tool request
  → loopback broker
  → bounded organization service
  → policy-filtered response
```

Keep the bridge state, HappyHerd runtime state, organization-service capability,
and secret material separate. The governed-agent runtime contract defines those
boundaries; it is not part of the local installer.

### Active-session voice dictation

The active-chat composer uses `useVoiceInputAvailability.available` and
`useVoiceDictation` to select ready enabled local ASR on the account's voice
machine or the existing configured `POST /v1/voice/transcriptions` route.
The returned text is appended to the uncontrolled `MultiTextInput`, remains
editable and unsent, and flows into the existing `useDraft` persistence mirror.
Recording, transcribing, cancel, error, and retry states are rendered by
`AgentInput`; the composer does not start the separate realtime voice system.

```text
composer mic → useVoiceDictation ─┬→ selected voice machine (encrypted RPC)
                                └→ configured cloud transcription
                                            │
                                            ▼
existing draft + transcript → editable MultiTextInput → useDraft persistence
```

`LocalVoiceSettings` lives in Features/Experiments. Account settings choose the
machine and opt-in switches; `useLocalVoiceStatus` reads daemon-owned model
readiness. `sync/localVoice.ts` and wire `localVoice.ts` share short operation,
upload and audio-read requests with CLI `voice/localVoiceService.ts`. The
existing relay remains single-ack: installation and inference run outside RPC
handlers, and audio is read by cursor. Cancellation, release and expiry own
temporary data; no Workspace feature or directory is required.

`MessageView` extracts a leading `voice_overview` before parsing the existing
safeguard reminder and rendering Markdown/options. `LocalVoicePlayback` starts
only on a user gesture, reads summary or filtered body, and stops obsolete
playback. `sync/prompt/voiceOverviewPrompt.ts` requests the overview only while the
account enables local TTS. Safeguard skill wording is mirrored in `.dev/skills`
and the CLI bundle. See [`docs/local-voice.md`](../docs/local-voice.md).

### File Workspace

```text
active Main Agent or active Side chat (session + machine + cwd)
                         │
                         ▼
              MachineWorkspaceBrowser ──► full-machine browse
                         │
                         ├─ file/directory reference ──► sync/workspaceContext
                         │                                  └─► exact chat
                         ├─ loopback URL + selected machine
                         │        └─► service worker ─► encrypted machine RPC
                         ├─ Delete → confirmation → sync/ops → daemon deleteFile
                         │        └─ success → listing + SessionView tabs/context
                         ▼
                 SessionView state (machine + path / URL)
                         │
                         ▼
             DesktopFileWorkspace ──► FileContentPanel + sync/ops
                   tabs / split       ├─► Preview / Edit / Delete
                   compact host       └─► live view + element feedback
```

One Human-facing **Workspace** initializes at the exact machine and cwd of the
active Main Agent or Side chat. `MachineWorkspaceBrowser`, exported from
`app/(app)/workspace/index.tsx`, provides full-machine navigation and adds
existing file or directory references to that exact chat through
`sync/workspaceContext.ts`.

`SessionView.tsx` retains one UI state keyed by machine ID plus absolute path
or canonical loopback URL. `DesktopFileWorkspace.tsx` owns deduplicated tabs, the wide
split, compact host, and feedback. `FileContentPanel` and `sync/ops.ts` own
Preview, Edit, supported Delete, and machine transport. A rendered Markdown
`requestedLine` deep link is a mandatory navigation behavior: it stays in the
commentable Preview and reveals the matching rendered review unit, including
the matching table row for a line inside a table.

For a live loopback tab, `sync/workspaceLive.ts` and the scoped behavior in
`public/workspace-live-sw.js` translate only that registered iframe's page and
subresource requests into `workspace-live-fetch` calls on the exact selected
daemon. Scripts, styles, and fetch/XHR state execute in the live frame. The
element picker supplies bounded HTML, computed CSS, bounds, and a cropped PNG
to the existing `workspaceFeedback` batch; local HTML file Preview remains on
the separate scriptless path.

Current-session file and directory reply links remain in this host. Parsed line
and column values remain attached to the tab reference and feedback message,
and drive that rendered-line reveal; they are not a raw-source scroll-or-
highlight hint. Only cross-session links or a context that cannot host the
current session Workspace may fall back to the standalone `/workspace` route and
`WorkspaceLinkViewer`. Read
[`playbooks/file-workspaces.md`](playbooks/file-workspaces.md) before changing
these owners.

SessionView owns chat-scoped retained Workspace state; each open file panel
retains its footer composer. File and link requests respect newer navigation.
Stable Markdown renderer identities carry current context while preserving
editors, and the fallback footer passes linked line and column positions.

Web chat loopback links are classified by `MarkdownView.web.tsx` before
ordinary external HTTP links. `resolveWorkspaceLocalhostLink` combines the
existing loopback normalizer with immutable rendering-host provenance. The
existing `WorkspaceLinkPressContext` carries a tagged localhost target or the
unchanged file route; `SessionView` sends both manual and chat URL entry through
its existing localhost-open action. A chat URL supplies its owner explicitly,
so queued state updates or prior picker selection cannot retarget it. Native
Markdown and the selected-daemon live transport are unchanged.

Agent-facing file-link syntax is owned as one paired instruction surface: the
live HappyHerd global `AGENTS.md` pointer and the baked-in
`deploy/happyherd-agent-runtime/happyherd-home/AGENTS.md` pointer must change
together, and both point to matching `CHAT_FILE_SURFACE.md` learning files.
Never update only the live or only the installation-template instruction.

## State owners

| State | Canonical owner | Important boundary |
|---|---|---|
| Server users, machines, sessions, messages, and related records | `happyherd-server/prisma/schema.prisma` through server storage modules | PostgreSQL/PGlite is durable; Redis is optional realtime coordination, not a replacement database |
| Server files | `happyherd-server/sources/storage/files.ts` and selected local/S3 adapter | Deployment profile chooses the backend; callers use the storage boundary |
| App live view state | `happyherd-app/sources/sync/storage.ts` | Derived client state must reconcile with server truth |
| App local persistence | `happyherd-app/sources/sync/persistence.ts` | MMKV/local cache is device state, not cross-client authority |
| App credentials | `happyherd-app/sources/auth/tokenStorage.ts` | SecureStore/native and browser storage implementations differ |
| Maintained CLI machine/session runtime | `happyherd-cli/src/configuration.ts` and `persistence.ts` | Defaults beneath `~/.happyherd`; do not mix with other package defaults |
| Google Drive context folder | CLI `persistence.ts` machine settings `contextFolder: { name, id?, account? }`; `commands/contextFolder.ts` | Name defaults to `MyContext`; `install.sh --context-folder` writes the name and runs `ensure` once. Successful `ensure`/`set --account` records the choice for later `gog` calls. Only the user's `gog` accesses Google; no token or cross-machine sync in HappyHerd |
| Integrations and task tracker | Account settings keys `taskTracker` and `taskPlaces` (`/v1/account/settings`, the app's encrypted settings, sealed with the account secret; read and written by CLI `commands/setup.ts` through the account-control link `agent.key`, versioned with retry); usage skills in the CLI package `skills/` | The app keeps keys it does not know when it saves, so no app or server change. Each tool keeps its own sign-in; HappyHerd starts it in a terminal, reads the tool's own check, and never prints or stores tool output. Setup copies the usage skills into the Claude Code, Codex and Antigravity skills folders |
| Automation definitions and history | `happyherd-cli/src/automations/{store,service}.ts` | Sole owner for scheduled and heartbeat definitions and runs; provider sessions own provider lifetime, while exec runs own their direct process exit record |
| Commander identity and AgentContext | Human-authored Markdown/JSONL beneath the HappyHerd home | Human knowledge remains reviewable files; runtime state does not own it |
| Governed Discord settlement and surface bindings | `happyherd-agent` `BridgeStore` | Dedicated bridge state; not server message authority |
| Provider process lifetime | Provider process, orchestrated by the daemon | Daemon registration does not make transport presence canonical completion state |

Default state roots are intentionally not uniform: maintained CLI state uses
`~/.happyherd`; retained `happyherd-control-agent` and app-logs defaults use `~/.happyherd`;
Codium uses a platform-dependent `happyherd`/`HappyHerd` directory. Never treat them as
interchangeable stores.

Native account-machine discovery and session creation cross one package edge:
`happyherd-cli` owns the public commands, while the side-effect-free
`happyherd-control-agent/control` and `happyherd-control-agent/auth` exports own account-machine
decryption, encrypted machine RPC, and the app-approved account-link flow.
`happyherd machine auth` stores its account-control key only at `agent.key` in the
configured HappyHerd home; normal native auth remains in `access.key`. Do not
copy or derive one from another. Because those package exports resolve through `happyherd-control-agent/dist`, the
existing injected-package publish lifecycle builds that surface for clean
workspace installs after its `happyherd-wire` dependency is available. Do not add a
second root-postinstall build: it races pnpm's injected `happyherd-wire` packaging.
The server image's filtered deps install also runs those injected-package
lifecycles. Its deps stage must copy the full `happyherd-control-agent` and `happyherd-wire`
package inputs before install—not only their manifests—so TypeScript sources
and configuration, tests, and bins exist and source changes invalidate the
cached install layer.
The server-image workflow path filter must include both package trees.
Deployments that deliberately install with `--ignore-scripts` must instead
build `happyherd-control-agent` explicitly before building `@happyherd/cli` and the local CLI runtime.
Native `happyherd session create` accepts only HappyHerd CLI daemon machines. Rig has a
separate idempotent, provider-qualified RPC contract and must fail closed here
unless that distinct contract is implemented end to end.
Account Project selection uses the same account-control client to decrypt the
existing Project catalog and call the server's session Project assignment route.
Project identity is top-level session data, separate from encrypted Commander
metadata and the filesystem path. Create validates the Project before launch;
post-launch assignment failures retain the session ID. Saved model/effort/permission
picks use versioned session metadata, and local queued messages forward those
picks through the existing provider message fields. Grok permission retains its
daemon-confirmed launch-policy transition.
Machine kind alone is not authorization to use the strict creation RPC. New
daemons advertise `machineSessionProtocolVersion`; the command refreshes the
target and requires the exact supported version before any side-effecting
spawn. Missing or unknown versions remain discoverable but report
`sessionCreateSupported: false`.
The target daemon revalidates requested modes from its own current catalog,
passes the resulting settings through a session-scoped environment handoff,
and returns success only after the child session metadata persists the same
settings. The requester reports that confirmation; it never reconstructs a
success receipt from its earlier request.
The retained `happyherd-control-agent` spawn APIs remain mixed-version compatible: they
accept a legacy success receipt without settings and wait for the tracked
session, including when existing callers pass model, effort, or permission
options. Only the explicit confirmed API requires the receipt and persisted
settings tuple; do not route legacy callers through that stricter method.
Concrete provider defaults that HappyHerd owns must be marked `isDefault` in the
daemon catalog and share the same constant as the runtime launch path. Leaving
an owned default unmarked turns an omitted request into a false receipt even
when the provider process starts successfully.

Coordinated child side chats extend that same exact-daemon boundary through two
deliberately different creation surfaces:

```text
Human: app New side chat action
  → one click, no fields
  → encrypted `happyherd-side-chat-create` machine RPC with parentSessionId only

Main Agent: `happyherd session side-chat create`
  → require outcome + scope + dependencies + write ownership + verification + handoff
  → authenticated loopback request to the running local daemon

Both → daemon-owned side-chat lifecycle
  → resolve exact parent from machine-local reconnect data
  → require parent machine ID == this daemon machine ID
  → daemon-owned provider continuation strategy
       ├── context=fresh: new provider conversation, brief only, no parent transcript
       └── context=inherit (default)
             ├── same-provider Claude/Codex: provider-native fork
             └── other children: fresh provider process
                   → latest 4 visible parent messages, at most 6,000 characters
                   → exclude tools, thinking, attachments, malformed records, old handoffs
  → daemon spawn on the same machine and path
       with native fork ID where available + parentSessionId + isSideChat
  → creation path
       ├── Human: skip deliver-brief → empty child → focus/open normal composer
       └── Main Agent: render bounded Worker Agent prompt with exact parent/child IDs
             → persist prompt through the child's encrypted queued-message path
                  ├── delivery success in the creation receipt
                  └── parentSessionId + sessionId + failed deliver-brief phase
  → hidden child metadata in synchronized session state
  → exact-parent child selector and `Side chats N` access control
       ├── wide Web/Mac click → collapsible right-panel host
       └── narrow/native click → full-screen host with the same selection

generic app fork/spawn + isSideChat
  → rejected by spawn-happy-session before provider launch
```

The app creates, discovers, renders, switches, resumes, and closes side chats.
Its parent-only dedicated create RPC and `happyherd session side-chat create`
both enter the daemon-owned lifecycle; only that lifecycle may set
`isSideChat`.

The same loopback endpoint owns the complete child lifecycle:

```text
durable encrypted reconnect records ──snapshot──► list / close --all
             │                                      │
             └── exact child read ──────────────────┘
                         │
       stop ──► live daemon PID only ──► confirm OS exit
                         │
                         ▼
                 confirm active=false
                         │
                         ▼
       close ──► encrypted lifecycleState=archived
                         │
                         ▼
                exact server read-back

       reopen ──► authenticated exact-session resume signal
                         ├── Claude / Codex / Grok: native provider resume
                         └── Gemini / DSH / Agy: fresh same-provider process
                                  └── replay one bounded encrypted context handoff
                                           └── same HappyHerd session + bounded live/active wait
```

Process authority is the current daemon's in-memory tracked-process map;
persisted `hostPid` is reconnect context and is never a kill target. Discovery
authority is the durable encrypted reconnect store, not `/daemon/list`, so
stopped and archived children survive daemon restart. Server reads used for
lifecycle receipts decrypt the exact remote metadata without overlaying stale
local fields. Close order is process confirmation, server deactivation,
encrypted archive metadata, then authoritative read-back; a confirmed live
stop failure cannot be hidden by archival metadata. `close --all` takes one
immutable, machine-scoped child snapshot and closes it sequentially, preserving
one receipt per child and exact partial failures.

The exact-session resume signal is distinct from read-back: it validates
account ownership before clearing the server's post-archive heartbeat
suppression. This lets the resumed provider's first heartbeat persist
`active=true` immediately without making ordinary status reads mutate state.
The local control client gives sequential `close --all` a longer bounded
receipt window than single-child actions so the four-child shutdown contract
cannot continue mutating after the caller has already timed out.

The parent session record owns the machine, working path, provider, and any
provider-native backend ID; for Codex it also owns the exact resolved state
home. Native fork helpers and every spawned child use the parent directory and
provider rather than daemon defaults. Side-chat creation also passes the parent
Commander and inherits its current permission, or its provider-matching launch
receipt when no current value exists. Grok and DSH inherit the launch receipt's
process policy instead of an ACP operating mode. An explicit child permission
selection takes precedence and is validated by the existing exact-machine
catalog. The app's ordinary Claude/Codex fork and duplicate flow in
`sources/sync/ops.ts` reads the latest local parent permission and Commander at
invocation time and carries both through `spawn-happy-session`.
If the parent record has a
preferred named provider account, both processes explicitly activate that
account. If `providerAccount` is absent, the parent is an unmanaged/native or
custom Codex home: the daemon preserves its `CODEX_HOME` and existing auth
byte-for-byte, does not select or activate the daemon's current credential-pool
account, and passes an explicit unmanaged mode to the child. Side-chat
creation is intentionally local-owner-only and does not load `agent.key`, list
account machines, or fall back to the QR-based account-control flow. The Human
app request carries only the parent HappyHerd session ID. The Main Agent loopback
request accepts that ID plus the complete structured brief and optional
`context: inherit|fresh`. The daemon returns the applied context in the create
receipt, alongside confirmed launch settings; the client does not infer it
from the request. The app sends no context choice and retains `inherit`.
The daemon
re-resolves every launch value from its own persisted record,
rejects a parent belonging to another machine, and coalesces concurrent
requests with the same creation input for the same exact parent while fork,
spawn, and any prompt delivery are in flight. A concurrent no-brief request and
briefed request, or two requests with different briefs, fail instead of
assigning different intent to one child. Different context choices also remain
distinct creation inputs. Provider-native fork operations, when inheriting, must
complete before child spawn, and the
new backend ID—not the parent's ID—is the resume target. `parentSessionId` and
`isSideChat` are persisted child lineage: top-level session selectors exclude
those children while the parent view discovers every non-archived exact child,
including children created by another app or CLI client. Side-chat presentation is
independent of the default-off file-diff-sidebar setting. Collapsing either
presentation changes only local view state; closing a child tab stops it and
always archives the server session so it stays absent after reload. The
encrypted archive acknowledgement uses Socket.IO's native timeout so a
buffered mutation cannot apply after a reported failure. After a lost
acknowledgement, the app refreshes and reads back the canonical lifecycle
marker before it reports success or restores a retryable tab.

The generic encrypted `spawn-happy-session` machine RPC rejects
`isSideChat=true` before calling the provider spawn boundary. Ordinary app
forks cannot mark a child as a side chat. The app's dedicated New side chat
action forwards only `parentSessionId` through `happyherd-side-chat-create`.
The Main Agent CLI remains the surface that validates and forwards all six
brief fields.

Explicit archive actions for a normal session use the shared app helper
`archiveSessionWithSideChats`: resolve the complete direct-child snapshot via
the owning machine's `happyherd-side-chat-close-all` RPC, require every child
close receipt to succeed, then kill the parent and use the server archive
fallback only when the parent process is unreachable. The Session quick-action
menu and Session Info route share this helper. The CLI `happyherd session
archive` repeats the same order through the account-control client
(`commands/sessionArchive.ts`) and requires the archived marker on read-back.
A failed child close keeps the parent visible and retryable. Bot archive
continues through its owning session RPC, and Rig metadata continues through
its externally owned lifecycle. This is
an explicit archive flow; the raw server `/archive` route remains deactivation
only, while the app's `sessionArchive` operation performs deactivation plus the
parent lifecycle marker. Neither operation cascades, because ordinary stop and
child-close flows use them without requesting a parent archive cascade.

Provider-native subagents remain inline provider activity in the owning
session protocol and tool panels. They are not side-chat session records and
never enter the exact-parent child selector. A HappyHerd side chat is instead a
durable conversation whose Orchestrating Agent owns lifecycle, verification,
handoff review, and integration. Side chats do not recursively create more
side chats by default.

## Cross-cutting contracts

### UI, localization, inventory, and changelog

Changing a route or UI-owning module couples source code to:

- all three canonical JSON catalogs (`en`, `cn`, and `de`);
- the generated UI surface inventory and UI tree;
- the critical locale/viewport/theme smoke matrix; and
- the Markdown and generated JSON changelog when behavior is user-visible.

Follow the generators and checks in [`VERIFY.md`](VERIFY.md); do not add an
allowlist entry to hide new hardcoded interface copy.

### Build and release

| Deliverable | Coupled inputs |
|---|---|
| Web app | `happyherd-app` source, catalogs, inventory, and production Expo export |
| Self-host server | `happyherd-server-self-host`, server, Prisma, and app web bundle |
| Host daemon | `happyherd-cli` and embedded/runtime dependencies |
| Governed bridge | `happyherd-control-agent`, `happyherd-agent`, deploy/runtime contracts |
| Local user installer | `install.sh`, `scripts/build-native-installer-asset.sh`, `scripts/prepare-native-installer-deployment.mjs`, `scripts/test-native-installer-asset.sh`, `.github/workflows/native-installer-release.yml`, `happyherd-cli`, `happyherd-server-self-host`, unpacked platform tools, and bundled Node runtime |

These are independent delivery lanes. The self-host server intentionally
contains the Web bundle, but changing the CLI/daemon, mobile client, governed
agent, or local installer does not rebuild or activate the others. Compatibility
is enforced at wire/API boundaries and by component tests, not by requiring one
Git SHA on every host.

When an operator explicitly refreshes both server/Web and native daemons in one
post-update operation, activation is ordered even though the artifacts remain
independent:

```text
applicable server image → restart server → health/image read-back
                                             ↓
                                  upgrade/restart daemon
                                             ↓
                         session + machine/website read-back
```

The server restart is first so the updated API and Web bundle are active before
the daemon reconnects and registers its runtime RPC/capability state. Existing
stored machine metadata remains separately owned. This combined-operation order
is not a global release bundle, shared-SHA gate, rollback controller, or a reason
to restart an unchanged component. Follow the
[post-update restart playbook](playbooks/post-update-restart.md) for the
evidence and failure boundaries.

### Owned patches and upstream history

Every ordinary owned commit after the baseline is a unique, conventional,
single-parent patch. It has one `docs/owned-patches.tsv` row unless all changed
paths are under `.dev/`. Upstream integration is a non-squashed subtree merge
limited to `server/` and must survive the real range-diff rehearsal. Do not use
ordinary merge commits to refresh a feature branch; rebase that branch onto
current `origin/main` instead.

## Named projects and the pinned assistant

CLI `project create --name` and `project rename ID --name` use the control
client's encrypted Project API. Rename preserves metadata and sends
`expectedMetadataVersion`; neither command changes session assignments.
`commands/project.ts` owns receipts and help.

`apiMachine.ts` answers `machine-capacity` through the existing machine RPC.
`daemon/run.ts` supplies the running session count; `hostResourceUsage.ts`
samples CPU, load and memory only when requested. `commands/machine.ts` asks
online native daemons in parallel when `machine list` runs, passing four seconds
each for connection and acknowledgement through the control client's optional
RPC timeouts. Other callers retain the 10-second connection and 30-second answer
defaults. The RPC closes the socket when done. Offline machines, older daemons and failed/unanswered requests
have `capacity: null`. Catalog reads elsewhere do not request capacity, and
no capacity is stored in daemon state or published on keep-alive.

Existing named Projects operate as encrypted account records synchronized through `apiProjects.ts`, `projects.ts`, `sync.ts`, and server-side `projectRoutes.ts`, linking UI navigation where `projects/index.tsx` opens `projects/[id].tsx` and `session/[id]/project.tsx` preserves assignment. `projectSessionList.ts` filters session-list row types by project ID while preserving pinned Super Sessions, bots, and archives, with missing-project state gated by a `storage.ts` `projectsLoaded` flag that signals authoritative catalog snapshot completion independently of session readiness. Layout and preferences are updated by reusing `SidebarNavigationButton` for three icon-only top-row destinations (Workspace/Projects/Automations) and a second-row (New Session and archive), alongside a three-choice Appearance setting and a personal-project list setting that groups by explicit personal project IDs across machines while preserving the persisted `project` workspace setting and `flat` mode.

Super Session status is persisted in `metadata.isSuperSession`; `superSession.ts` selects the oldest session by `createdAt` then ID to pin first across desktop/mobile list components. Creating a CLI session via `run.ts` and `createSessionMetadata.ts` with `--super-session` requires `--commander`, routing through agent control and `machineRpc` to propagate a session-scoped environment marker that is stripped from ambient children, reusing ordinary session identities without introducing a new bot lifecycle.
