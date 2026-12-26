# December 26 — Codex accounts come back as soon as they can

- A Codex account marked limited is now checked with Codex every few minutes while the daemon runs. When Codex allows usage again before the saved time, the account is released and waiting sessions continue on their own; when Codex reports a new reset time, the saved time is updated. You no longer need **Reset cooldown** for this.
- The check reads the account's rate limits only. It sends no prompt and uses no quota, and nothing runs while no Codex account is limited. It needs Codex 0.154 or newer and an account signed in with ChatGPT; API-key, Claude, and Grok accounts keep the reset time reported with the limit.

# December 21 — Keep running sessions through the daemon update

- Sessions that were running before you update to a daemon with control tokens stay connected. After the new daemon starts they register with it again within a few seconds and appear in `happyherd daemon list`; you no longer need to finish them before updating.
- A message sent to a session whose provider is still running, but that has not registered with the daemon yet, no longer starts a second copy of that provider. The message stays queued and the command reports that the session may still be running.

# December 21 — Workers tell their parent when a turn ends

- `happyherd session create --local --notify-parent`, run from inside a HappyHerd session, makes that session the new session's parent. After each turn of the new session, the parent gets a short message naming it and the `happyherd session inspect` command to read it, so the worker no longer sends one itself. Both sessions must be on the same machine; sessions created without the option send nothing.
- `happyherd tracker show --project` now fails with a clear error for a Project the account does not have, instead of reporting it as not chosen.

# December 21 — Keep daemon ownership after failed control requests

- A daemon keeps its state and session ownership when a control request is rejected, malformed, or cannot connect while its recorded process is still running or cannot be identified. Starting a session no longer launches a second daemon in these cases.
- Failed control requests remain unsuccessful. Stopping the daemon still requires confirmation, without force-killing its process.
- Older daemons without a control token are no longer reported as ready after a failed status probe, even when their version matches. Their state and lock remain until a confirmed graceful handoff; a replacement starts only after the old daemon acknowledges stop and exits.

# December 20 — Provider and local daemon updates

- Antigravity now defaults to Gemini 4 Hydrogen with xhigh effort, discovers your available models, and lets you switch models in the terminal. Accounts without Hydrogen use Gemini 3.8 Flash.
- Claude sessions report the model actually running, including changes made in the terminal.
- Signing in now starts the local daemon so your computer can appear in the app. If startup fails, your successful login is kept and the CLI explains how to retry.
- HappyHerd Agent offers Auto and Full access. Saved Read only and Workspace write selections now use Auto; internal inspection tasks retain their own restrictions.
- Local daemon requests now require a private control token, and state files use private permissions. Update CLI processes together: older and newer CLI versions sharing a home cannot reliably control one another. Stopping a daemon requires confirmation before credentials are cleared.

# December 19 — No usage tracking

- HappyHerd no longer tracks how you use it. The app and the web app no longer include the PostHog analytics client, so they send no usage events, screen names or feature-flag requests to PostHog or any other analytics service, whatever key a build sets.
- The Analytics switch in **Settings > Account** is gone, because there is nothing left to switch off. A choice you saved there stays in your synced settings, so older app versions on your other devices keep honoring it.
- Uploads that features need stay: your encrypted sessions and their metadata, and the token counts behind the Usage page, go to the HappyHerd server you connect to; push notifications go through Expo; voice goes to ElevenLabs only when you start it. `server/PRIVACY.md` lists each one.

# December 19 — Run queued continuations after account switches

- Scheduled Claude runs now consume their queued continuation when its settings require a new provider query after an account switch. The run keeps its identity, records the resumed provider's outcome, and exits when the work ends.

# December 11 — Keep scheduled runs through account switches

- Scheduled Claude and Codex runs continue in the same conversation after an account switch, without repeating their task. History records the resumed provider’s outcome. If no account is available or resume fails, the stopped run is marked failed.

# November 29 — Connect the apps to a server that also serves the web app

- The iPhone and Mac apps now accept a self-hosted server that also serves the web app, instead of reporting that it is not a valid HappyHerd server. Opening the server's address in a browser still shows the web app. Only the server needs updating; existing app builds work.

# November 27 — Close out temporary work

- Newly created BigBoss definitions ask the existing report job to check temporary work directories on reachable machines, route leftovers to their owner, and read the report back from its destination before counting it as delivered. Existing Assistant definitions and scheduled jobs are preserved when upgrading the CLI.

# November 27 — Keep the embedded database's write-ahead log bounded

- Self-hosted servers using the embedded database now checkpoint every five minutes, so the database can reuse its write-ahead log space during long runs. Checkpoints may briefly pause the server; external PostgreSQL servers keep their own maintenance schedule.

# November 22 — Connect your tools with one command

- Run `happyherd setup` to connect Google Workspace (`gog`), GitHub (`gh`) and TickTick (`ticktick`) on a machine. It installs a missing tool with Homebrew or npm, offers to start the tool's own sign-in in your browser, and checks it. Google Workspace counts as ready only when your sign-in grants Gmail, Calendar, Drive, Docs, Sheets, Slides and Contacts. `happyherd setup NAME` sets up one of them, and tools that are ready are skipped.
- Setup then asks which task tracker to use, TickTick or GitHub, and where each of your Projects keeps its tasks: a TickTick list or a GitHub repository. Both are saved with your account, so every machine uses the same ones; run it again to change them. This needs the account-control link from `happyherd machine auth login`.
- Setup also adds each tool's usage skill for Claude Code, and for Codex and Antigravity when they are installed, so your agents know how to use the tools. A skills folder it cannot write is reported, and setup goes on.
- `happyherd integration list` shows each tool as ready, not signed in or not installed, and `happyherd tracker show` shows the task tracker and each Project's place. An agent can run these commands, and setup with `--json`: setup then asks nothing and lists the steps for you to take. HappyHerd stores no token; each tool keeps its own sign-in.

# November 21 — A busy daemon keeps running

- A daemon that is too busy to answer within five seconds, for example while sessions reconnect after a restart, is now reported as running by `happyherd daemon status`, `happyherd doctor` and `happyherd auth status`.
- Session launches, `happyherd automation` commands and `happyherd daemon start` no longer start a second daemon beside a busy one. A daemon that has exited, or whose process ID now belongs to another program, is still replaced.
- `happyherd daemon stop` and daemon upgrades force-stop the recorded process only when they identify it as the daemon, so another program that has since been given its process ID is never stopped.

# November 21 — Direct Command automations continue after a daemon restart

- A Direct Command automation whose command was running when the daemon restarted now runs again at its next scheduled time, instead of skipping every later run. The interrupted run is marked failed with a note that the daemon restarted.

# November 21 — Archive a session from the CLI

- Archive one session with `happyherd session archive SESSION_ID`, the same as Archive in the app: its side chats close first, a running session is stopped by its own session host, and a stopped session is marked archived. The conversation stays, and `happyherd resume` continues it later. The command requires the account-control link.

# November 19 — Continue after an account recovers

- Sessions waiting for an account to become available continue automatically, including after a cooldown reset or daemon restart.
- Claude sessions use the updated credential on the next message after you log in again.

# November 19 — Complete Claude sign-in tokens

- Signing in to a Claude account in Credentials & Accounts now saves the complete token when Claude updates its terminal screen.

# November 19 — Faster daemon restarts

- Sessions reconnect promptly after a daemon restart, even with a large saved session history. Repeated registrations no longer rewrite unchanged reconnect data.

# November 19 — Read voice overviews in chat

- Voice overviews now appear above the reply body, including replies with only an overview. Playback stays the same.

# November 18 — Start the Assistant over

- Run `happyherd session ensure-assistant --fresh --json` on the Assistant's machine to start an empty conversation with the current default Commander. The new session is pinned; the old thread stays readable in the archive. The receipt includes both session IDs. Side chats and schedules stay with the old thread.

# November 18 — Keep Commander names current

- Renaming a Commander now updates its sessions on that machine when the daemon starts again, including the pinned assistant row and `happyherd session inspect`. Session titles stay unchanged.

# November 18 — Link a device from the web app

- In Settings → Account, choose Link New Device and paste the link from `happyherd machine auth login`. You can now link a device from a desktop or mobile browser. Native apps still open the QR scanner.

# November 18 — Reset account cooldown

- Reset a provider account’s saved HappyHerd cooldown after restoring quota with the provider. This does not reset quota at the provider.

# November 18 — Choose a Google Drive context folder

- Installation finds or creates a MyContext folder through your signed-in `gog`. Choose another name with `--context-folder NAME`. If Google access is unavailable, installation still completes and shows the command to run later.
- Use `happyherd context-folder show`, `ensure`, or `set --id ID` to view, find, or select this machine's folder. With several Google sign-ins, choose `--account EMAIL` on `ensure` or `set`; the saved account is shown and reused. HappyHerd stores the folder name, ID and selected account, without a Google token or any document changes.

# November 18 — Projects and machine capacity from the CLI

- Create and rename Projects from the CLI with `project create --name` and `project rename ID --name`. Names sync with the app, and renaming keeps existing session assignments. Both commands require the account-control link.
- `machine list` now shows CPU use, load averages, memory use, running sessions and the sample time for online native daemons. Readings are taken when the command runs. Offline machines, older daemons and machines that do not answer show no capacity; capacity requests finish within eight seconds.

# November 18 — Meet OldBlue

- New installs start with OldBlue, a BigBoss assistant that routes work to project managers. Choose its name with `--assistant-name NAME` during installation. Names cannot contain double quotes, backslashes, or control characters. Existing Commanders keep their names and definitions.
- The pinned assistant row shows its Commander name, with a readable label when no name is available.

# November 18 — Start a side chat with only its brief

- Use `happyherd session side-chat create --context fresh` to start a new provider conversation without the parent's transcript, while keeping the parent link and normal side-chat lifecycle. The default `inherit` keeps existing behavior, and the create receipt reports the context used.

# November 17 — Keep long-running Claude sessions working

- Claude sessions can relaunch after the operating system removes their temporary hook settings. HappyHerd recreates the settings for the same session before each launch and removes them at shutdown.

# November 15 — Automatic log cleanup

- HappyHerd deletes its own log files that have not been written to for more than 7 days, so its logs folder no longer grows without limit. Logs written in the last 7 days are kept, including those of sessions that run for weeks.

# November 13 — Continue after an automatic account switch

- After a quota-triggered credential switch succeeds, the original session receives one `continue` message so it can resume its task.

# November 11 — Claude Fable 5.2

- Select Claude Fable 5.2 on a machine with a supported Claude Code installation. The model supports a 1M context and requires Claude Code 2.1.321 or newer.

# October 29 — Archive sessions with their side chats

- Archiving a regular session closes its direct side chats first and requires its machine to be online. If any child cannot be closed, the parent stays visible so you can retry.
- Session Info now reports an unsuccessful archive fallback instead of navigating away as if archiving succeeded.

# October 26 — Accurate hosted voice allowances

- Hosted voice reads paginated history for the last 30 days, so reaching 100 calls no longer blocks otherwise available voice time. The free allowance remains 20 minutes and subscribed use remains capped at five hours.
- Free voice works without subscription-service configuration. If usage cannot be verified, starting a hosted voice conversation returns an error instead of assuming unused allowance.
- Voice settings show conversation totals without an artificial count limit, and the custom-agent guide lists the current message and permission tool parameters.

# October 22 — Manage session Projects and settings from the CLI

- List existing account Projects, select one when creating a session, and reassign or clear it while preserving the conversation and Commander.
- Change a session's model, effort, and permission from the CLI. Messages sent to another session on the same machine use that session's saved choices.

# October 17 — More accurate usage totals

- Resuming a Claude Code conversation counts only new tokens and estimated cost, including after reconnecting the session.
- Daily usage charts group activity by your local calendar day, including daylight-saving changes.

# October 15 — Claude child completion notifications

- Claude child cards retain completed, failed, or cancelled outcomes from prefixed provider notifications in remote sessions. Background launch receipts and parent completion still leave active children running.

# October 15 — Daemon startup diagnostics

- Failed daemon startup now includes a bounded readiness summary for troubleshooting. This diagnostic does not automatically fix or retry startup.

# October 15 — Report failed Claude turns accurately

- Claude provider error results no longer produce a successful completion notification or report failed compaction as completed. A later message can continue the same conversation; failed work is not automatically replayed.

# October 15 — Explain unavailable Antigravity context

- The experimental Context window explains why an Antigravity session’s current context cannot yet be recovered and offers Retry on its original machine, without starting the provider or showing another conversation’s history.

# October 14 — Use local voice in every composer

- New Chat, regular chats, and Workspace feedback use the same selected speech recognition service. Ready local dictation stays on the chosen voice machine and adds editable text without sending it.

# October 13 — Smoother mobile controls and session delivery

- Model, effort, and permission choices open in a scrollable sheet that can be dismissed without changing HappyHerd’s available options.
- iOS chat input grows for longer messages and keeps the insertion point usable while editing.
- Canceled native alerts settle their requests, and offline reconnect restores registered message handlers before queued work resumes.
- Pending messages keep a stable status line while delivery is in progress.

# October 11 — Private local voice

- Settings › Features lets you choose a HappyHerd machine for opt-in local speech-to-text and text-to-speech. Each engine can be enabled separately, installed from the daemon and retried if setup fails.
- When local text-to-speech is ready, assistant replies offer controls to read the spoken overview or the reply aloud. Playback is user-started and stays on the selected machine; dictation adds text to the composer without sending it.

# October 10 — Discover models from your installed Claude Code

- After upgrading Claude Code, HappyHerd refreshes the machine’s Claude model list and each model’s effort choices automatically. New and resumed Claude sessions use the same installed runtime. Saved model selections keep their exact identity; unavailable choices are not silently replaced.

# October 8 — Native layouts, shortcuts and Workspace comments

- iPad and the iPad app on Mac offer Streamline and Advanced using your saved default. Wide windows show Settings sections and chat panels beside the page; narrow windows keep native full-screen panels. Workspace tabs and drafts survive resizing.
- Native hardware keyboards can open the command palette, toggle the sidebar, dismiss overlays and operate composer and permission choices. Native panels can be resized, and sidebar, selection and disclosure transitions respect reduced motion.
- Native Workspace previews support line and Canvas node comments using the existing feedback batch. Pointer hints and tablet session-row actions are available. Interactive localhost preview and element screenshot comments remain Web-only pending native transport approval and implementation.

# October 8 — Launch native builds on iOS 27

- iOS source builds now generate the scene lifecycle required to open on iOS 27, preserving app links and foreground/background handling. Native build compatibility fixes are reapplied during project generation and CocoaPods installation; these builds require iOS 16 or later.

# October 8 — Identify release downloads and bundled versions

- New CLI/server release archives retain their source revision and bundled versions, and release notes identify the actual downloads. The download table separates the current stable release from newer source and unavailable native app channels.

# October 8 — Follow one first-run guide

- The README now links a step-by-step guide from server choice and account backup to terminal authorization, a first Codex task, and reopening the same conversation, with recovery steps and separate public-release verification status.

# October 7 — Choose a provider for delegated side chats

- The terminal side-chat create command accepts `--provider` to start a child with another provider available on the parent’s machine. Cross-provider children use their own model and permission settings and receive the delegation brief with bounded recent parent context. Omitting the option keeps same-provider creation and native Claude/Codex forks.

# October 7 — Clearer product and download guidance

- The repository guides now distinguish HappyHerd from upstream Happy, explain the public CLI/server/Web downloads, and separate newer source features and native build instructions from released apps.

# October 6 — Opus 5.5 in native installs

- Native installers now bundle a Claude Code version that supports Opus 5.5, so selecting the model no longer fails because the bundled runtime is too old.

# October 6 — Keep the Assistant connected after resume

- The Assistant and other Super Sessions keep their connection status after resuming from the app or terminal, including account switches. A connected session no longer appears offline because its Super Session designation was lost.

# October 4 — Tidier Connections and aligned section headings

- Settings › Connections lists each machine as a single row. Open a machine from its row, or choose it in New Chat. The note about offline machines now matches the page's other help text, and Show offline machines lines up with the other rows.
- Section headings and their descriptions now start at the left edge of their cards on Web and Android.

# October 3 — Prevent repeated prompts after resume

- Resuming a Claude or Codex chat no longer resubmits instructions already sent to the provider. Messages still waiting to be sent keep their order.
- Codex goal commands handled locally and unsupported image-only requests no longer reappear in the queue after resume.

# October 3 — Keep Claude reconnects from replaying old prompts

- When Claude switches accounts after reaching a usage limit, earlier conversation messages are no longer sent to Claude again. Queued work that had not yet been delivered remains available after reconnect.

# October 2 — Set up your first machine from Connections

- With no machines connected, Add a machine now opens the shared first-run instructions on Web Desktop and Mobile, with account/server checks and guidance for retrying authorization and starting the daemon. Connected machines offer New Chat directly. Existing-device code selection and native QR/manual entry remain available.
- Missing terminal authorization requests now report a connection failure, and repeated manual submissions share one in-flight attempt.

# October 2 — Native HappyHerd context window

- The experimental Context window can read recorded HappyHerd provider context from its original machine when that native provider supports the context-window request. It shows full retained, compacted and injected records, while explaining that runtime-assembled instructions and tools are not a complete recorded model request.
- Older providers and unavailable native state remain retryable. The experiment stays off by default and does not change the conversation or run the provider.

# October 2 — Reconnect Super Sessions

- Super Sessions show disconnected transport and known connection causes even while the provider process is alive. Reconnect to current server restores that process in the same conversation; queued messages replay automatically without resubmission.

# October 2 — Shared guidance from the first Commander session

- Fresh installs include a portable HappyHerd operations guide. Commander startup and resume directions point to shared guidance while keeping private memory in its existing location.
- Existing global instructions, shared guides and Commander state are preserved. Run `happyherd commander guide --json` to add missing guides and find the files to review when updating older instructions.

# October 2 — Retry account creation

- If account creation fails, the welcome screen explains that it did not finish and offers Retry. Repeated presses while creation is pending no longer start additional requests.

# October 2 — Connect your first computer

- First-run setup now uses the public macOS/Linux installer and shows the current app server, terminal authorization, and daemon startup steps. Web users can enter the terminal URL directly; native phones retain camera and manual URL pairing.

# October 1 — Stable release installation

- The one-line installer now supports the current stable release and newer HappyHerd archive layouts. Incomplete or mixed archives are rejected before replacing an existing installation, while server settings and session state are preserved.

# October 1 — Codex conversation reliability

- Codex side chats and forks now preserve Unicode line and paragraph separators in conversation history instead of timing out. Live tool messages containing those characters are no longer dropped.

# October 1 — Session reliability and shared drafts

- HappyHerd agent composer drafts and selections now sync across devices, with edits preserved when messages are sent or another device reconnects.
- Chat history keeps loading through long turns and folded work groups. Web scrolling, session switching, and paste or drop handling remain scoped to the active conversation.
- Claude remote sessions honor explicit plugin directories and explain expired provider login with repair steps for the account that owns the session.
- macOS reconnects wait for a full wake, and sessions keep watching for late or recreated transcripts.
- Added native clipboard image attachment choices and improved Android prompt keyboard handling. The current HappyHerd layout, model choices, and existing session identities are retained.
- The first-run checklist remembers completed install and run steps on mobile. Get help is available from first-run and account recovery screens, alongside existing offline troubleshooting.

# September 29 — Mark Inbox updates as read

- Use Done on the Inbox title row to mark all current updates as read, or open an update to read just that item. Unread dots clear and read state is saved to your account across devices; later updates stay unread. Pending friend requests and app-update notifications remain available.

# September 29 — Commander context in the session stream

- Sessions started with a Commander now show its avatar and name at the top of the stream, with a link to Commanders and a chip for each context file successfully loaded for the session. Missing or unread files are not listed.

# September 29 — Experimental context window

- Enable Context window in Settings → Features → Experimental, then open it from a session’s menu on desktop or mobile to read the full recorded Claude Code or Codex context since its latest compaction, including retained, hidden and injected entries. Codex base instructions are shown when recorded; unavailable provider content is explicitly marked.
- The view reads the trace from the session’s machine over the existing encrypted connection. Unsupported providers, offline machines and missing transcripts offer retry.

# September 29 — Blocked automation alerts

- Automations now show “Blocked” after three scheduled runs are skipped behind an active run, identify that run, and offer Stop or Abandon using the existing run rules.
- Inbox sends one update for each blocked automation episode instead of repeating the alert on every skip. Runs are never closed automatically.

# September 29 — Usage and Workspace styling

- Updated Usage with the new page title, cards, period controls, and amber charts.
- Updated the Workspace feedback composer with a rounded input card and send button, and live-page element outlines now follow the light or dark theme’s accent.

# September 29 — Accurate Claude subagent status

- Claude subagents keep showing Running while background work continues after a launch returns or the parent finishes. Their own completion, failure, or cancellation updates the same card, with child activity retained on replay.

# September 29 — Claude model display names

- Claude model chips, pickers, and New Chat forms now use the names advertised by the selected machine, such as Opus 5.5 and Sonnet 5. Models without an advertised name show their exact ID.

# September 29 — New Chat and a clearer session header

- Renamed "Start New Session" and "New session" to "New Chat" wherever you start one: the sidebar, the command palette, keyboard hints, the landing and empty screens, the Commanders page, the machine page and the Connections pairing card.
- Updated Streamline to show only the "New Chat" title and one "Agent" chip. Model, effort, permission and worktree come from your Streamline defaults; change them for one chat in Advanced, or for every chat in "Streamline settings", which stays linked under the composer.
- Updated Streamline on phones so the working folder is one dropdown listing your recent folders and "Choose folder".
- Updated the session header so its pause button archives the session, the same as ⋯ → Archive, and "Workspace" opens from its own button with a machine icon.

# September 27 — Redesigned interface and Streamline session start

- Added a top bar on web desktop with a button that collapses or expands the left panel (also ⌥⌘B on a Mac, Ctrl+Alt+B elsewhere) and a command search that opens the command palette. It also holds "Focus mode", an Inbox bell with a menu of recent updates, and the current machine with a menu to switch machines. The header's Back button is gone; go back with your browser, a mouse back button, or Escape.
- Updated the session list with rounded rows showing the agent and a status line like "permission required" or "waiting for your answer". The selection glides between rows, and clicking the ⋯ button or long-pressing on touch screens opens the same actions as right-clicking.
- Updated the session screen to display tool calls as compact rows with live timers and line counts that expand in place, pending permissions as numbered choices answered by number keys, and a finished turn's tool rows folded into one "Worked …" row that can be reopened. The composer displays the agent, model, effort, and permission mode as chips that open their pickers, plus a context meter, while the header adds "Workspace", "Side chats" with a count, and a ⋯ session menu.
- Updated side panels so that "Changes" and "Side chats" are tabs in a resizable right panel, while "Workspace" opens beside the chat with a draggable divider. In windows narrower than 1,100 px, these panels slide over the chat instead of squeezing it.
- Updated "Start New Session" on the web to open in "Streamline" for choosing a Commander, a working folder on one of your machines with a badge for GitHub repositories, and a project. The agent's model, effort, and permission mode load as editable chips from Streamline defaults (for example, Claude starts on Opus 5.5 with xhigh effort and accept edits), with GitHub repositories starting in a new git worktree, while "Advanced" keeps the full form.
- Added a "Streamline" page in Settings to configure the default mode for "Start New Session", the default agent, and each agent's model, effort, and permission defaults (limited to what that agent offers). Users can also choose whether GitHub repositories start in a new git worktree, which is on by default.
- Updated other pages across the app, bringing the new design to "Projects", "Inbox", session details, the machine page, "What's New", "Focus mode", and the command palette. Starting Focus mode sweeps amber tiles across the window from the top-left, then clears them onto your countdown; the sweep is skipped when reduced motion is on. "Automations" is now a list of expandable rows, and a new "Commanders" page lists your Commanders.
- Added editing for Commander memory: open a memory file on the "Commanders" page, choose "Edit", and save. A save is refused if the file changed since you opened it, and closing with unsaved edits asks first.
- Updated Settings to one set of sections, shown beside the page on wide screens and as a list on phones. Your profile and account connections are in "Account", machines and terminal sign-in are in "Connections", and support, links and the version are on a new "About" page.
- Updated HappyHerd on phones, on the web and in the iPhone and Android apps, to use the desktop layout. On the web, windows narrower than 700 px get the phone layout, and wider ones, such as a 1024 × 768 window or an iPad in portrait, get the desktop layout. The top bar sits over every screen, and the left panel is the session list; everywhere else it slides in as a drawer. A session keeps the desktop header. On the web it also keeps the composer chips, and "Side chats", "Changes" and "Workspace" slide in from the right as one sheet. Menus stay anchored to their buttons on the web and open as sheets in the apps, and dialogs rest on the bottom edge. "Start New Session" opens in Streamline in the phone apps as on the web, laid out for the phone, and Settings opens with a list of its sections. Menus and sheets animate in and out, following the system's reduced-motion setting.

# September 25 — Saved credentials in the CLI

- Added `happyherd credentials list`, with optional `--json` output, to show your saved credentials without exposing secret values.
- Added `happyherd credentials run` to pass selected saved credentials to a command as environment variables; values are never printed, and nothing is injected automatically.

# September 24 — Claude Opus 5.5 support

- Added support for Claude Opus 5.5 featuring adaptive thinking with selectable effort levels (low, medium, high, xhigh, max), defaulting to medium.

# September 24 — Automation status colors

- Updated HappyHerd automation active workflow indicators to a clear green theme, and set inactive or paused statuses to neutral/muted colors across light and dark modes.

# September 23 — Focus controls and session projects

- Updated Focus Mode buttons, selection menus, and text to match HappyHerd.
- Added a project selector when starting a session, which defaults to the active focused project.

# September 22 — HappyHerd Focus Mode

- Users can now start Focus Mode with 15, 30, 45, or 60 minutes and a project to instantly filter the sidebar, complete with a persistent countdown that synchronizes across devices on the same account.

# September 22 — Codex quota reminders

- Added navigation from quota messages to credentials forms for Codex accounts and OpenAI API keys.
- The key form explains that saved OpenAI API keys are not yet connected to Codex. Credentials navigation preserves the originating session and machine.

# September 22 — Workspace file downloads

- Users can now download individual workspace files with original filenames and exact bytes directly from the desktop and mobile web interfaces.

# September 21 — Safeguard prompt checks

- Adds a brief prompt assessment at the top of AI replies to suggest necessary revisions or indicate no obvious issues before requesting Human approval.

# September 20 — HappyHerd app and server naming

- App, desktop, server and shared components now consistently use HappyHerd naming, including development and self-host build paths.
- Existing accounts, session history, encryption keys and device storage retain their identities. Historical configuration and pairing links remain usable, and both current and historical title-change tools display session title events.

# September 20 — HappyHerd CLI naming

- The CLI and its MCP helper now consistently use `happyherd` and `happyherd-mcp`, with updated help, configuration examples and development paths.
- Existing home directories, machine identities, credentials and session history remain usable. New `HAPPYHERD_*` settings take precedence over compatible older environment inputs; no user data is copied or renamed.
- Pairing QR codes and manual links remain compatible with existing app versions.

# September 20 — Native plans and recoverable answers

- Codex questions now offer one inline form for choices and written answers, with cancellation and protection against answering an interrupted or replaced request.
- Native Codex plans stay visible while streaming and when restoring provider history. Codex and ACP plan snapshots replace the current list, including explicit empty clears; ACP history replay retains plans when the provider supplies them.
- Claude question answers now remain visible after reconnecting or reloading. Unsupported question payloads retain their generic content and supported cancellation controls.

# September 20 — Managed account login refresh

- Successful provider logins now refresh managed account rows immediately and close the add-account form, including when submitting a verification code completes the login.
- Logging in again refreshes the account's credential version so subsequent account changes work without reloading Settings.

# September 20 — Grok terminal account login

- Connecting a named Grok account from the terminal now preserves existing credentials when `GROK_AUTH_PATH` is set and registers and selects the newly signed-in account under its requested nickname.

# September 20 — Grok account login

- Managed Grok login now accepts the native scoped OAuth credential format and preserves its refresh metadata, while retaining support for legacy login credentials.

# September 20 — Resume with the saved provider account

- Manual or scheduled command and agent automations can run again once a previous run completes or fails, including quota or preparation failures. Active runs still prevent overlapping runs.
- Resuming a session keeps its saved managed account even after the default account changes or the saved account is renamed. Quota-limited accounts can still rotate to an available account.
- Codex sessions using native authentication, including unmanaged side chats, keep that authentication on terminal and daemon resume even when a managed account pool is configured or fully limited.

# September 20 — Claude model-specific usage limits

- Sonnet sessions no longer rotate accounts just because Opus usage is exhausted. All model usage windows remain visible, and actual Claude quota rejections still trigger quota handling.

# September 20 — Claude quota recovery

- Claude conversations using native sign-in now accept a new message after a quota reset instead of waiting indefinitely for an account switch. The failed turn remains visible and is not automatically retried.

# September 20 — Session delivery and upstream reliability

- New sessions retain their first message and photos while encryption finishes syncing. Retry uses the already-created session, and late replies cannot clear a newer draft or send it to a different destination.
- Happy Agent sessions that advertise message receipts show pending and rejected sends accurately. Shared-session messages identify other participants and align separately from your own messages.
- Encrypted session pictures sync independently of project artwork, while sessions without a picture retain their bot, Commander, and provider identities.
- iPhone photos are resized to a maximum 3072-pixel edge and checked after JPEG conversion, including encrypted upload overhead.
- Parallel resume requests share one process owner, closed sessions stop reconnecting, and Codex continuation output keeps its turn identity.
- CLI logout clears only CLI credentials and machine identity, preserving shared-home data and session history. CLI pairing and releases remain independent.
- Computers without a runnable agent offer setup help while keeping unavailable agent choices visible.

# September 20 — HappyHerd header title

- The signed-out landing and home header now show HappyHerd instead of Happy.

# September 20 — Codex context meter

- The context meter now stays tied to the main Codex session while subagents are working.

# September 19 — Device codes for existing account machines

- Open Settings → Connections to identify a running target daemon with an eight-digit device code, confirm its identity, and use the existing machine for sessions and files.
- Codes require the same account and server and do not change machine ownership, credentials, encryption, or existing sessions. Generate a code with `happyherd machine pair` on an updated, already running daemon.
- Connection status reflects daemon verification, with recovery for unavailable targets and invalid, expired, cancelled, or used codes.

# September 19 — Native app distribution and Commander creation

- Native iOS users can choose Create Commander in New Session and start the same guided onboarding while retaining their selected machine, provider, and session settings.
- Commander creation appears after the available Commanders on all platforms, with accessible labels and hints and room for larger text.
- iOS builds exclude development tests, and native releases use this distribution's app identities instead of upstream Happy's signing, submission, or update accounts. Push notifications and over-the-air updates require a separately configured Expo project.

# September 19 — Terminal pairing layout

- Pasted terminal authentication URLs stay within their input card, keeping the confirmation control visible while retaining readable 16px text.

# September 19 — Native build reliability

- Native app builds no longer treat development tests as screens, avoiding failures caused by test-only Node.js dependencies.

# September 19 — KILV interface

- Light and dark themes now use warm paper, lifted slate panels, amber actions, and consistent borders across navigation, settings, sessions, and Workspace.
- Space Grotesk and JetBrains Mono make interface text, code, paths, and status easier to distinguish.
- The welcome screen uses KILV artwork, while chat replies and choices share a warm dark surface. Mobile input text stays at least 16px, and existing session, account, and automation behavior is preserved.

# September 17 — Mobile browser layout

- Active-session controls now stay above expanding mobile browser toolbars instead of being hidden behind them.

# September 17 — System scroll direction

- Web chat scrolling now follows your system's mouse and trackpad scroll direction while keeping the latest messages anchored at the bottom.
- Horizontal and Shift-wheel gestures no longer get redirected into vertical chat scrolling.

# September 17 — Forked session settings

- Forking or duplicating a Claude or Codex session now retains the parent session's permission mode and Commander in its original directory.
- New side chats inherit their parent's Commander and provider permission policy; an explicitly selected child permission mode still takes precedence. Side-chat inheritance requires an updated daemon.

# HappyHerd Release - September 19, 2026

- Named-account transitions keep each account's credentials isolated while preserving native provider sessions, homes, and conversation history.
- Interrupted queued work remains in its existing session queue and continues through its normal path after an account switch, without duplicating prior prompts or introducing synthetic replay.

# September 17 — Preserve interrupted Claude requests

- Claude quota rejections no longer mark an interrupted queued request complete or claim the next request while the daemon switches accounts.
- The existing session and request queue are retained; this change adds no continuation prompts or new account-selection behavior.

# September 17 — Reliable Claude login code submission

- Submitting a Claude authorization code no longer reopens the code-entry form merely because the terminal redraws its original sign-in link.
- Code entry and Enter are delivered separately to the native terminal. A broken input stream ends the attempt with a clear failure so Retry can begin a fresh sign-in.

# September 17 — Plan snapshots and answerable question forms

- Supported ACP plan snapshots reach the conversation, and compact tool display no longer hides their content.
- Question forms support written answers and retain the original approval controls when a native payload cannot be rendered. Codex native question transport and complete restored-plan coverage remain separate unfinished work.

# September 17 — Consistent upstream integration

- Keep provider tool titles intact during late updates and retain HappyHerd’s separate error details, folder-first chat headers, and single Workspace navigation.
- Restore localized diff controls and their checked state, off-thread syntax generation, and compatible model defaults without replacing saved model choices.

# September 13 — Automation launch recovery

- Scheduled automations now record launches rejected before a provider process starts as failed, allowing the next scheduled tick to run instead of remaining stuck as active.
- Uncertain provider starts remain active until reconciled, preserving protection against duplicate execution.

# September 13 — Upstream integration and responsive changes

- Happy Agent changes use the branch comparison with origin/main inside the existing Workspace, with lazy file loading, image comparisons, whitespace controls, and bounded diff work.
- Native chat presses prepare messages without taking focus; watched tool groups stay expanded until the conversation is left or the app is backgrounded.
- Diff and terminal syntax preparation runs off the rendering thread, with shared file presentation and stable detail headers.
- Happy Agent model choices put Astra first; explicit saved choices are retained. Offline launch guidance distinguishes Happy Agent from HappyHerd CLI, and daemon health checks allow five seconds.
- Codium remains available. The experimental expo-tailcat module is included as a standalone package; this update does not enable tunnels, publish a package, or activate a native release pipeline.

# September 13 — Credentials & Accounts Management

- Open **Settings > Credentials & Accounts** to list, add or log in again, rename, select defaults, and remove machine-local named Claude, Codex, and Grok accounts. Removing an account locally does not revoke access with the provider or stop active sessions.
- Manage saved credentials that are encrypted on the HappyHerd server, masked by default, and explicitly revealable. Add, edit, or delete credentials with labels for Skills, Browser, and MCP to document their intended use without automatic secret injection.
- Claude, Codex, and Grok remain visible on the Credentials & Accounts page even when a selected machine has no HappyHerd-managed named accounts, and Claude browser authorization now displays the provider link and accepts the returned one-time code, keeping the distinction from native provider CLI sign-ins honest.

# September 12 — Workspace file and folder deletion

- Delete individual files and folders including contents from standalone or in-chat Workspace with explicit confirmation
- Folder deletion available on machines running updated HappyHerd daemon

# September 12 — Stable chat images

- Unchanged chat images now remain visible when chat updates arrive, preventing repeated loading indicators and layout jumps.
- Initial loading, source changes, and error retry actions remain supported.

# September 12 — Mobile PDF page fitting

- Opening a PDF on mobile Web now fits the entire page within the reader area at the correct aspect ratio.
- Added zoom, pinch, pan, page navigation, download, and fit reset controls.

# September 10 — Persistent HappyHerd Assistant

- Automatically creates a persistent HappyHerd Assistant once the authenticated machine and supported provider are ready, allowing one account entry to be reused across restarts or another machine, which stays pinned on the web desktop or mobile beyond the recent list window.
- Local session creation, task delivery, and response inspection use the existing daemon login without an additional account-control link.

# September 10 — Sidebar Layout & Session Grouping Updates

- Local machine pairing works after binary installation.
- Fixed packaged self-host server startup on Amazon Linux 2023.
- Added project session lists and project grouping, with compact sidebar navigation.

# September 10 — Workspace Layout Restoration

- Fixed a layout bug where the device selectors and path bars stretched vertically when displaying a missing directory, restoring the intended compact design.

# September 9 — Bot Sync and Session Management

- Streamlined the Session Info panel to put Quick Actions first, with Changes opening the existing Workspace, and removed the duplicate large avatar, name, and status block.
- Grouped mode displays Bots before Projects and includes distinct bot names, avatars, and owning machine details, while default flat mode preserves activity order.
- Bot sessions use Archive on the connected owning machine and keep their conversation history. Delete is unavailable in the app, and failed archive requests remain visible for retry.

# September 9 — Projects, Session UI, and Prepared Installer Bundles

- Wider Web Desktop New Session panel uses 16px rows and inputs and has a Show hidden toggle, Web Mobile touch gestures reach final folder and recent paths, and HTML/PDF previews fill the Workspace pane while Markdown, editor, and diff views retain reading width.
- The Web Desktop session side panel has a draggable divider starting at 360px (up to 75% width) which preserves its width within the mounted view when reopened or changing tabs.
- Create and rename independent account-owned Projects to organize and assign sessions across devices, using existing encrypted metadata while maintaining machine or path grouping for unassigned sessions.
- Pin a configured Super Session to the top of session lists to reopen the same assistant session, supported by CLI option `--super-session` which requires a commander and machine path.
- Prepare installer bundles for macOS and Linux requiring curl/tar to download assets, which need no local Node or source build and preserve server choice and state through upgrades.

# September 8 — Side-chat permissions

- Added `--permission` alongside `--model` and `--effort` in `happyherd session side-chat create` and its parent-id shorthand. The owning daemon validates the permission against the parent's machine catalog before forking or starting, and creation receipts report the confirmed provider, model, effort, and permission.

# September 7 — Open hosted pages directly from chat

- Click an agent's localhost page link to open it directly in the existing Workspace, beside your chat on desktop or full-screen on mobile Web. Copying and pasting into the URL field is no longer necessary.
- Links use the originating Main Agent or Side chat's machine, not your browser's localhost or a previously selected machine. Ordinary website links and native behavior are unchanged.

# September 6 — Enhanced Diff Views & Model Grouping

- **Enhanced Diff Viewer**: Files now start collapsed, highlighting code syntax and loading huge differences in smooth, manageable segments.
- **Whitespace and Image Options**: Toggle whitespace ignore (initially off), expand hidden context with a click, and compare raster image changes side-by-side.
- **Comment & Activity Improvements**: Inline preview comments are fully preserved, and the flattened activity list expands upward with support for hiding, attachments, and subagents.
- **Organized Model Selection**: Models are grouped by provider, unavailable saved selections are disabled dynamically, and legacy configuration choices remain supported.
- Agy now defaults to Gemini 3.8 Flash with medium effort and offers four logical models. Optional Claude Fable 5.1 supports a 1M context and low-to-max effort; Opus 5 remains the Claude default.
- **Robust Connection Updates**: See clearer model provider errors and the current reported CLI version after reconnecting to your machine.

# September 5 — Optimize font sizes and layout alignment on mobile web views

- Updated web editor and source preview fonts to exactly 16px and optimized gutter alignment for tighter mobile layouts.

# September 5 — Workspace comment reliability

- Comment drafts and input focus now survive ordinary Workspace updates.
- Editing a comment while sending preserves the unsent revision. Failed feedback sends retain text and images for retry.
- Each chat retains its own Workspace comments, and open files keep feedback drafts and images when you switch tabs or browse folders. Delayed links respect newer navigation.
- Files opened from cross-chat links retain reviews through temporary refresh failures, and feedback preserves the linked line and column.

# September 5 — Preview and commenting enhancements

- Markdown and source previews on Web Desktop and Web Mobile now use consistent comment styling and spacing, with preserved inline threads and improved draft retention.
- Deep links now scroll directly to highlighted source lines, and comment buttons follow hovered lines even while another comment is open.
- Code-block comment buttons now remain clickable when code blocks scroll horizontally.

# September 5 — Markdown review gutters and DSH mobile attachments

- Commentable rendered Markdown on Web Desktop and Web Mobile now displays a source-code-style gutter with the source line number followed by the comment `+` and rendered block, replacing the old yellow inline badge while preserving anchored Seam threads and batch sending.
- Active DSH sessions on Web Mobile now expose one top-level **Attachments** row that opens the existing **Photos** and **Device files** choices; DSH Web Desktop, other providers, native surfaces, New Session, and HomeDock retain their existing attachment controls, while DSH uploads keep their exact selected-machine host paths.

# September 4 — HappyHerd Web Workspace Comments Update

- Code and rendered Markdown comments now open at selected lines as visually anchored Seam threads, while Canvas-node and selected-machine localhost comments remain docked.
- Pinned comments can be edited or removed, and a bottom review bar sends them as a single structured batch that is preserved on send failure, with light and dark theme support for Web Desktop and 390px Web Mobile (native surfaces unchanged).

# September 4 — DSH session resume

- HappyHerd now resumes retained DSH sessions on the same machine and working directory through ACP `session/resume`, while legacy ACP load-only providers still use `session/load`.

# September 4 — Quota exhaustion rotation and service fallback

- Automatic switching still occurs when a usable alternate exists; otherwise a provider-named service row persists in the active conversation.

# September 3 — Side chats across every supported provider

- Create same-provider side chats from Claude, Codex, Gemini, Grok, DSH, and Agy sessions. Claude and Codex retain native forks; delegated CLI creation gives the other providers a bounded visible-context handoff, while close and reopen preserve the same Happy side chat without claiming provider-native continuation where it is unavailable.

# September 3 — Explicit side-chat model and effort

- `happyherd session side-chat create` now accepts optional `--model` and `--effort` selections, validates them on the owning daemon before spawning, and fails unsupported combinations instead of silently substituting another setting.

# September 3 — Side-chat resource receipts

- Side-chat creation receipts now include a one-time snapshot of the owning machine's CPU, load averages, RAM, and swap at creation, so orchestrators can gate new work against current host pressure without adding a background monitor.

# September 3 — dsh workspace attachments

- Attach Photos and Device files to dsh from Full New Session, native HomeDock, or an active Session; the next initial, follow-up, or queued message now includes their exact host paths for dsh file tools.
- Files use the existing selected-machine workspace uploader, including its 20 MiB size limit, item limit, progress, cancel, retry, and failure behavior. They are not sent as inline binary prompts, and attachment behavior for Claude, Codex, Grok, and Rig is unchanged.

# September 3 — dsh launch permission presets

- Choose the installed dsh provider's read-only, workspace-write, or danger-full-access preset before launch from New Session or HomeDock; Agent Defaults mirrors the exact selected-machine catalog.
- The active composer shows the daemon-confirmed launch preset as read-only status, so a running dsh session never implies an unsupported live permission switch.

# September 3 — Sidebar collapse icon

- On Web Desktop, the sidebar boundary toggle now shows a standard sidebar-collapse icon when open and its mirrored expand icon when collapsed, while its clicking behavior, accessibility labels, position, rounded bordered control geometry, hover/pressed styling, and all other header/sidebar controls remain unchanged.

# September 3 — Sidebar back control

- On Web Desktop, the persistent sidebar header keeps the existing Zen toggle followed by one localized Back text control, while its forward navigation control is removed. The Back control still closes file diff and file view overlays before returning through route history, with the separate sidebar collapse and expand boundary toggle remaining unchanged.

# September 3 — Truthful multi-provider usage totals

- Settings → Usage now tracks provider-native usage as idempotent provider events instead of overwriting Claude session snapshots; totals and charts count canonical usage once, and the provider breakdown reconciles the usage each provider actually reports.
- Cost uses only provider-reported USD or provider per-model estimates. Missing provider token or cost fields and pre-upgrade legacy snapshots are labeled partial or unavailable instead of silently appearing complete.

# September 3 — Localhost page review in Workspace

- Preview and comment directly on web pages running on the selected chat machine's localhost, 127.0.0.1, or [::1]; each element comment includes its HTML/CSS and a cropped screenshot sent to the active chat.

# September 3 — Unified file viewer modes, commentable Markdown previews, and human message alignment

- The file viewer now exposes one contextual **Preview** and, only for editable files, one **Edit**, with **Delete** only where already supported; the separate Source and HTML Interactive modes are removed. HTML always opens in one safe scriptless Preview.
- A line-linked Markdown link (for example the `corrections.md` line-15 reproduction) now stays in the rendered, commentable **Preview** and reveals the matching rendered review unit — including the exact table row — instead of switching to a raw source surface. Raw text/code keeps its read-only line-commentable Preview.
- Human message text within a right-aligned, vertically centered bubble is left-aligned again (was centered) and wraps naturally for short, multiline, Latin, and CJK content, keeping long-press copy.
- On phone Web, touched file-viewer and Human-message surfaces — including the Markdown preview override and small labels — compute to at least 16px while the input anti-zoom guard remains intact.
- Updated the Privacy Policy link in **Settings > About** to point to https://flern.co/privacy.
- Updated the Terms of Service row in **Settings > About** to open https://flern.co/terms instead of the upstream GitHub TERMS.md URL.
- Updated the Web version's **Settings > Support us** row to open the Buy Me a Coffee page with its original visual appearance and placement preserved, while native builds retain their existing voluntary-support paywall behavior.
- Removed the HappyHerd descriptive footer paragraph in English, Chinese, and German from **Settings > About**, keeping every existing row and layout unchanged.
- Updated the Settings > About screen to display the correct HappyHerd package version (1.2.2) alongside the build runtime.
- Updated the GitHub row in **Settings > About** to display `NickGuAI/HappyHerd` and link directly to `https://github.com/NickGuAI/HappyHerd` in default builds.
- In commentable rendered Markdown previews on Web Desktop and 390×844 Web Mobile, the 20×20 line-comment `+` now stays fully inside the Workspace gutter and matches the existing Pierre source-code comment button, while retaining hover/focus visibility on desktop and persistent visibility on touch.

# September 2 — Project picker, chat presentation, and mobile layout enhancements

- On the New Session screen, tapping a recently visited project or path selects its exact canonical path, visually distinguishes named projects by their path, closes the picker, and launches there immediately.
- Human message text is now centered, and wide Markdown tables preserve readable columns and horizontal touch or trackpad scrolling while vertical chat scrolling and exact-line comments remain fully functional.
- On phone Web, all visible Chat and New Session text and text-entry controls—including dynamically shown modal content—now compute to at least 16 CSS pixels in both portrait and landscape orientations to prevent automatic iPhone focus zoom, without shrinking larger headings.

# September 2 — Restored Markdown presentation and line comments

- Chat suggestion chips on desktop and mobile again use their established design without list bullets, indentation, or browser-default button styling; one tap or click sends exactly one option.
- Shared Markdown is readable again in dark mode across text, links, quotes, code, syntax highlighting, tables, and chips, while the existing light appearance is unchanged.
- In line-numbered Markdown and code previews, any visible line—including blank and long lines—can be tapped or clicked to pin an exact-line comment; comments still send together to the current chat without editing the file or blocking horizontal scrolling.

# September 2 — Web load reliability and transfer optimization

- Fixed an issue where reloading the web application could result in a blank screen, ensuring that the interface and retained sessions now load reliably.
- Reduced the initial transfer size of core application bundles by at least 70 percent through compression negotiation on self-hosted JavaScript assets.

# September 2 — HappyHerd file viewer enhancements

- Relative links in Markdown file previews now open from the viewed file's directory without changing the originating session or machine.
- Web file previews can pin line and canvas-node comments, then send all pinned feedback to the active chat in one message.
- Web can open JSON Canvas 1.0 files as read-only interactive canvases with pan, zoom, selection, file links, and labeled edges.

# September 2 — dsh sessions

- Start first-class dsh ACP sessions from Web Desktop or Web Mobile with the installed CLI's live model and reasoning-effort choices, existing one-shot Human tool approvals, exact validation before the first prompt, and an actionable error when capability discovery fails.

# September 1 — Reliable Codex Side Chats

- Codex side chats created from an existing Codex session now launch successfully when the parent uses a non-default or rotated credential home or account, opening an empty child conversation for one-click creation on the same machine and working directory.

# September 1 — Hidden navigation toggle no longer obstructs the visible session path

- On Web Desktop, when navigation is hidden through collapse or Zen mode, the boundary toggle no longer covers or intercepts the visible session path/name; its idle background remains transparent, while hover, pressed, expand, collapse, and Zen behaviors remain.

# September 1 — Interactive HTML preview

- Run inline JavaScript within HTML review artifacts directly inside the workspace iframe using a new explicit HTML mode, while keeping remote subresources, form submissions, nested frames, same-origin access, and popup or top navigation completely disabled.

# September 1 — One Workspace for every chat

- Open Workspace from a Main Agent or active Side chat at that exact chat's connected machine and current directory, then browse the full machine on Web Desktop or Web Mobile.
- Add existing files and folders directly to that chat's next message without uploading, copying, moving, or switching sessions; reply file links outside the current directory remain available in the same Workspace.

# September 1 — User Safeguard

- Added an account-synced, default-off User Safeguard that applies happyherd-user-safeguard only to HappyHerd app-sent Human turns; direct terminal turns, scheduled jobs, memory maintenance, and heartbeats bypass it.

# September 1 — File link workspace integration

- Absolute file links in agent chat responses now open directly in the existing workspace even if outside its working directory, allowing desktop and mobile web users to preview, edit, save, and submit feedback without altering the active workspace; Delete remains available on its existing supported desktop surface.

# September 1 — Grok images render inline

- Grok-generated PNG and JPEG images now render inline in new replies and existing affected session history, while ordinary workspace images continue to use the connected machine.

# September 1 — Unified Web composer actions

- Web Desktop and Web Mobile Main Agent and Side chats now share the plus composer menu while microphone and Send remain direct controls.
- The menu now has one Attachments action and no Device files action, while Machine Workspace keeps arbitrary-file upload and narrow file feedback wraps without covering Send.

# August 31 — One HappyHerd CLI command

- The public CLI now installs from `@happyherd/cli` and uses `happyherd` as its only primary command. Upgrades remove only the exact previously managed `happy` launcher and preserve unrelated commands.

# August 31 — Scheduled Executables

- Users can schedule a fixed executable with exact arguments in HappyHerd, inspect success/failure history, and no agent session is created.

# August 31 — Cross-Agent Session Handover

- Claude sessions can continue into a fresh linked Codex session (and Codex into Claude) on the exact same machine, workspace path/worktree, and Commander, leaving the original session available.
- Source and target sessions are connected via navigation links, with a bounded set of recent visible conversation text delivered through the normal message path.

# August 31 — Session Commander assignment from the CLI

- Support session creation with `create --commander` (validated on the target daemon), plus reassignment or detachment via `set-commander` (resolving IDs on the owning machine's canonical registry or using `none` to detach). Reassignment or detachment takes effect on next resume without altering live context.

# August 31 — Machine Workspace routing and consolidated mobile actions

- Machine Workspace opened from an active Main Agent or Side chat now starts on the exact session machine and current working directory even in non-Git folders, though explicit deep links still take precedence and normal browsing remains available.
- On Web Mobile, session workspace, permission, model, and effort settings, stop, queue, and attachment actions are consolidated into a single bottom-left plus menu, while the microphone and Send remain direct controls and Send remains send-only.

# August 31 — Inline workspace images recover and retry

- Inline workspace images now automatically retry on temporary read failures, with an option to manually retry in-place if a failure persists.

# August 31 — Credential pool follow-ups

- When automatic rotation resumes a replacement account, the quota panel clears the previous account's data and then shows only updates from the selected account.
- After the replacement account successfully resumes the same conversation, chat shows one localized system notice naming the provider and the account switch.
- `happyherd connect` now rejects malformed account options before authentication and keeps Claude's browser sign-in instructions from repeating while it waits.

# August 31 — Workspace access and resizing stay consistent

- Changes, Chat Workspace, and Machine Workspace are now visibly accessible from sessions on Web Desktop and Web Mobile, and machine files open in the current chat's existing tabs.
- Embedded Machine Workspace fills its chat workspace host, while the desktop divider can expand the workspace to 75% without replacing the mounted chat or unsaved file state.

# August 31 — Unified Chat and Machine Workspaces

- Renamed the session file picker to Chat Workspace and added Machine Workspace so connected-machine files open in the same tabbed workspace.
- File links from the current session, including line and column locations, remain in that workspace; feedback now sends the active file position to the Main Agent.
- Removed the composer workspace shortcut to keep file access in the workspace controls.

# August 31 — Resizable linked file workspace

- Files opened from a Main Agent conversation now use the same deduplicated tabs, file picker, and visibly draggable workspace as All Files instead of a second linked-file panel and feedback composer; narrow Web layouts use the same compact full-screen file workspace.
- File viewing modes are now labeled Preview and Edit on desktop and mobile, with Delete remaining a separate action.

# August 30 — Enhanced file workspaces

- Desktop file workspaces now feature a boundary sidebar toggle, a pointer-draggable divider, and focused Source, Edit, and Delete controls.

# August 30 — Side chats open reliably

- Clicking the Side chats count now opens the selected parent session's newest Side chat on Web Desktop, even when another session remains loaded in the background.
- Switching Side chats and collapsing the panel now behave consistently across Web Desktop and Web Mobile without creating an extra chat.

# August 30 — Provider permissions stay consistent

- Claude `bypassPermissions` no longer prompts for executable tool approvals, including `ExitPlanMode`, while `AskUserQuestion` remains interactive input. `dontAsk` is available only when the exact machine advertises it and denies escalation without prompting; selecting explicit `default` exits bypass mode.
- Codex permission, model, and effort choices survive app or terminal resume after exact-machine validation. Permission-changing followups submitted during active turns queue, `read-only` and `safe-yolo` deny late callbacks without approval UI, and `yolo` allows them without prompting.
- GrokBuild, Antigravity, and retired Gemini permission displays remain aligned after an abort, and retired Gemini `yolo` no longer presents approval UI.

# August 30 — Web Mobile session back navigation

- On Web Mobile, tapping back from an active session now reliably returns directly to the session list in a single tap—even when deep-linked or navigating multiple pages—while preserving native mobile back behavior and standard desktop browser history.

# August 30 — Side-by-side file workspace and tabbed navigation

- Opening files from All Files on wide Web Desktop and Mac displays files in a right workspace beside the visible Main Agent chat and composer with a bounded, draggable divider, while Web Mobile retains full-width file behavior.
- Open unique file paths into filename tabs with close buttons and a plus button to reopen the file picker, preserving existing preview, edit, save, and unsaved-changes confirmation flows.
- Viewing Changes or All Files temporarily replaces the file pane without unmounting open tabs or losing unsaved edits; closing Changes restores the active file, and choosing a file from All Files collapses the temporary navigation and focuses the selected tab.
- Collapse and expand the permanent left navigation using a dedicated chevron that operates independently of browser navigation controls and Zen mode.

# August 30 — Dedicated dictation beside Send

- Active chat composers on desktop and mobile now include a dedicated speech-to-text dictation microphone beside Send, while Send remains an arrow dedicated strictly to sending during idle, recording, transcribing, and retry states.
- The microphone controls recording, finishing, transcription progress, retries, and cancellation, appending successful OpenAI transcriptions directly into the editable draft without starting realtime voice chat.
- Enabled the dedicated microphone automatically across Main Agent and Side chat composers on Web Desktop and Web Mobile whenever an account or deployment OpenAI transcription key is configured.

# August 30 — Edit workspace files

- Edit workspace text and Markdown files directly in the linked file viewer on Web Desktop and Web Mobile, with Source, Preview when supported, and Edit modes, clear save states, and saves to the selected machine path. Unsaved edits stay in place through transient refresh failures and require confirmation before leaving the file.

# August 30 — Streamlined Automations Experience

- Browse automations faster with a compact list powered by dynamic project-tag filters and search instead of repeating card sections.
- Inspect automations in a desktop side panel or mobile full-width view with preserved search filters, collapsible Markdown instructions, compact rows showing localized, human-readable cadence and next-run information, and details featuring localized automation kinds, run states, run history, and controls.

# August 29 — Side chats open consistently

- The `Side chats` control opens the exact parent session's conversations in the desktop right panel and the narrow or mobile full-screen view, with the same selected conversation on either surface.
- Humans can again create and open an empty side chat in one click, then type normally in its composer.
- Main Agents continue to create side chats with the structured six-field `happyherd session side-chat create` CLI flow.

# August 29 — Chat microphone dictation drafts

- Updated the active chat composer microphone to perform OpenAI speech-to-text dictation using the configured OpenAI key instead of launching a separate realtime voice conversation, appending transcripts directly to existing message drafts for editing before sending while preserving recording controls, progress feedback, error handling, and retry support.

# August 29 — Named provider accounts and automatic failover

- Connect and manage multiple local accounts for Claude, Codex, and GrokBuild using `happyherd connect <claude|codex|grok> --acct <nickname>` and the `happyherd accounts` command suite.
- HappyHerd switches to the next available provider account upon reaching rate limits or hard quotas without losing transcript history or runtime context, using reactive and lazy selection without background quota polling.
- When all accounts are limited, execution pauses and resumes automatically after the earliest account reset window elapses.

# August 29 — Side chats carry bounded delegation briefs

- Main Agent creation runs through `happyherd session side-chat create`, with required outcome, scope, dependencies, write ownership, verification, and handoff fields. On successful creation, the brief is the child's first encrypted queued message; a delivery failure retains the child ID and exact failed phase.
- Human one-click app creation and six-field Main Agent CLI creation both enter the dedicated daemon lifecycle; only the Main Agent path delivers a brief, and generic `spawn-happy-session` still rejects `isSideChat` before provider launch.
- The CLI and daemon loopback API accept `inspect` for `status`, `pause` for `stop`, and `resume` for `reopen`, while receipts retain canonical action names and provider-native subagents remain the default inline fan-out.

# August 29 — Attachment selection

- Attachment choices now appear in styled in-app surfaces (anchored popovers on desktop and web, safe-area bottom sheets on mobile) rather than system alert dialogs, while leaving system photo and file pickers unchanged.

# August 29 — Projects, conversation controls, and voice polish

HappyHerd brings in the approved upstream project and conversation improvements without changing its provider defaults or self-hosted service boundary.

- Home can switch between the existing flat inbox and Group by Project, with encrypted project details, project avatars, live Git changes, and archive gestures.
- Provider-native permission choices, remembered grants, configured Claude models, Opus 5, and Happy Agent workspaces now flow through their owning runtimes while HappyHerd keeps its existing launch defaults.
- Switch Grok permission modes during active sessions without losing your conversation history, path, or queued messages.
- The composer retains one attachment menu, queued follow-ups, Workspace context, and response images while adding steadier scroll anchoring, compact Git and usage details, and clearer tool-group expansion.
- Voice calls show a live duration and end when the call pill is tapped; the Features switch remains authoritative, calls stay on the configured HappyHerd server, and no upgrade prompt is shown.
- Settings, empty states, recovery actions, subprocess behavior, and local source installs include the approved upstream fixes while the Features page and configurable session status bar remain available.
- Sending a prompt from an archived session now resumes the original conversation on its original machine and working directory, preserving existing history and delivering your message as the next turn.

# August 28 — Side chats have a complete CLI lifecycle

- The native CLI can now list, inspect, stop, close, reopen, or close every exact child side chat, with stable human and JSON receipts that identify partial failures.
- Stopped and archived children remain discoverable after daemon restarts; close waits for provider shutdown and server state before encrypted archival, while reopen preserves the same conversation and parent lineage.

# August 28 — GrokBuild permissions and tool details stay accurate

- GrokBuild's selected launch policy now governs later permission callbacks: bypass and deny-without-prompt modes no longer create approval cards, while interactive modes ask once.
- GrokBuild and other ACP tool calls retain the provider's title, category, input, result, error, and call identity, so unfamiliar tools render meaningfully without provider-specific display entries.

# August 28 — Commander pictures load only when enabled

- Commander profile pictures are off by default again. Session lists keep Commander initials and status rings without remote avatar requests until the feature is enabled; enabling it restores the existing pictures and management controls.

# August 28 — Agent images and one attachment menu

- PNG and JPEG images returned by Claude and Codex now stay encrypted with the session, render inline after reconnecting, and open at full size.
- New and active chats now use one attachment button for Photos and Device files while keeping workspace browsing separate.

# August 28 — Child-agent outcomes stay accurate

- Claude and Codex child-agent cards now trust provider-confirmed completion, failure, cancellation, and interruption even when a child returns no final text or reports after the root turn ends.
- When no child terminal evidence arrives, the activity timer ends as unknown instead of being mislabeled as interrupted; late and replayed provider outcomes correct the same child card without duplicates.

# August 28 — Scheduled automations run without approval stalls

- Scheduled Claude and Codex automations now launch with an explicit provider-native unattended policy instead of inheriting a changing interactive default.
- Unexpected interactive permission requests fail the exact automation run without leaving an unanswerable approval, so later schedules can continue.
- Operators can stop an exact daemon-tracked run or explicitly abandon a confirmed legacy orphan while preserving its history.

# August 27 — One-command local HappyHerd install

- macOS and Linux users can install from source with one copy/paste command into their own home directory; no issuer, release manifest, checksum, privileged broker, credential vault, helper identity, or environment export is required.
- First-run server selection defaults to the existing local Happy server at `http://127.0.0.1:3005`, persists an explicitly selected remote URL in normal Happy settings, and starts the ordinary detached daemon.
- `happyherd` is now an exact alias for Happy. Existing Happy authentication, encrypted sessions, provider login, server state, and the separate governed-agent product remain unchanged.
- Uninstall removes only managed program files. A separate legacy cleanup removes retired #98 broker/vault/helper artifacts while preserving `~/.happyherd`, provider homes, sessions, and user-managed Skills.

# August 26 — Child side chats from the command line

- Commanders and agents can create a Claude or Codex side chat beneath an existing session while keeping the parent conversation unchanged.
- Side-chat creation now reuses the parent machine's already-authenticated local daemon; it no longer asks for a second account-control link or QR approval.
- Child conversations stay out of top-level lists and remain discoverable beneath their parent in the collapsible side-chat view on wide, narrow, and mobile screens; unsupported providers and unavailable source metadata fail explicitly.

# August 26 — Start sessions on a selected machine

- The native `happy` CLI can link account-wide machine control through the Happy app, list linked-account machines, and create a tracked session on an exact machine ID or unambiguous hostname.
- Machine control uses only its dedicated `agent.key`; native-session credentials cannot silently authorize machine commands.
- Remote session creation requires a target-machine absolute path, keeps directory creation opt-in, and validates provider, model, effort, and permission choices again on the target daemon immediately before launch; providers without a mode catalog can still launch with their defaults.
- New daemons advertise target-confirmed session protocol support; the CLI rejects older targets before sending a spawn request, while retained legacy callers remain compatible with their original settings-free receipts.
- Success receipts report the target-confirmed effective settings after the new session persists them, rather than echoing the caller's requested overrides.
- Session creation is explicitly limited to native Happy CLI daemon machines; stable machine-list receipts identify Rig and other unsupported machine kinds instead of sending them an incompatible RPC.
- `happyherd` exposes the maintained commands through its unchanged native-command passthrough, including stable JSON receipts for automation.

# August 26 — Agent Defaults cover every supported provider

- Agent Defaults now includes Claude Code, Codex, GrokBuild, Antigravity, and Happy, with each provider's preferences stored and cleared independently.
- Agent Defaults now names and lets you change the exact machine supplying GrokBuild and Happy controls; unavailable providers show a clear machine-selection action instead of a blank card or borrowed choices.
- New Session and Home clear provider-specific modes when switching providers, revalidate machine-owned defaults immediately before launch, and pass valid Happy defaults through its provider-native session request.

# August 26 — Workspace images render in agent responses

- Workspace-relative Markdown images in main-agent and subagent responses now render inline from the originating session's machine and remain openable in Workspace.
- Missing provenance, unavailable or oversized files, traversal outside the originating workspace, unsafe schemes, and content that does not match its image type stay inert or show the existing image failure state.

# August 26 — Voice settings use your OpenAI key

- Voice settings no longer offers a voice upgrade; supported dictation transcription uses the configured OpenAI API key.

# August 26 — Commander lists stay usable on narrow screens

- Start New Session now keeps long Commander lists inside a bounded, scrollable picker on narrow Web screens, so search and selection stay usable and every Commander remains reachable.

# August 26 — Retired agent integration removed

- The retired agent integration has been removed from agent selection, settings, machine availability, session controls, and app assets.

# August 26 — Commander pictures appear after upload

- Commander pictures up to 10 MiB now fit through the live machine connection after upload, so the session list shows the saved picture instead of falling back to initials.

# August 26 — GrokBuild launch permissions

- New GrokBuild sessions list all permission modes advertised by the installed CLI: `default`, `acceptEdits`, `auto`, `dontAsk`, `bypassPermissions`, and `plan`.
- Happy forwards the selected mode to GrokBuild's process launch without mixing it with ACP per-tool permissions, plan/build operating mode, or sandbox controls.
- Active GrokBuild sessions no longer suggest that their launch permission can be switched mid-session.

# August 25 — GrokBuild, session heartbeats, and completion-owned automations

- Automations no longer impose a run deadline: the provider owns completion, while historical timed-out runs remain visible as failed history.
- Private, bounded `/automations` profiling separates route, RPC, daemon, and render time without recording user content or claiming a performance fix before production evidence exists.
- `happyherd` forwards native Happy commands while its governed commands keep precedence.
- GrokBuild sessions use the existing ACP runtime, with models, reasoning effort, permissions, and original-machine resume driven by the connected provider.
- One exact-session heartbeat can return a recurring instruction to the same resumable Claude or Codex conversation through the existing queued-message path.

# August 25 — Machine status stays steady and Archive responds immediately

- A page-load machine snapshot can no longer overwrite newer live presence, so sessions do not blink offline before the daemon's next heartbeat.
- Archive on Session Info shows progress immediately and blocks repeat taps while the existing archive request finishes.

# August 25 — Existing sessions keep their context after updates

- Recent and older sessions retain their reconnect records across daemon restarts and CLI updates instead of expiring after 14 days.
- Codex resumes the original thread from the provider state home that created it, even when the replacement daemon starts with a different home.
- An already-pruned local record can be rebuilt from its original local legacy key while preserving the same Happy session and machine.

# August 25.5 — Quick fixes

- **Better backwards compatibility** — older CLIs work better, but for the best experience we recommend running `npm i -g happy` on your machines.

# August 25 — Your list, your way

Thank you [@qqshDA](https://github.com/qqshDA) and [@theflysurfer](https://github.com/theflysurfer) for speaking up for layout choice—we are listening.

- **Your layout** — choose Flat List or Group by Project from the sessions screen; the choice syncs across devices.
- **Project view, rebuilt** — project avatars, live branch changes, and status dots make grouped sessions easier to scan.
- **Avatar styles are back** — Brutalist, Pixelated, Gradient, and Black & White.
- **"Don't ask again" sticks** — permission grants are remembered.
- **On a Mac?** Native desktop app: [Happy Desktop](https://github.com/slopus/happy-desktop).

# August 24 — HappyHerd decision inbox

Home now keeps every conversation in one machine-exact decision inbox, with the Commander avatar itself carrying session state.

- **One decision inbox** — sessions are ordered by real activity across projects, with search, worktree, exact daemon, activity time, Git changes, drafts, unread work, and action requests visible in one flat list; Archive remains separate.
- **Commander status avatars** — the Commander picture (or provider identity and initials fallback) is wrapped by one accessible status ring for action required, unread, thinking, waiting, disconnected, or idle state.
- **Exact daemon ownership** — model, permission, effort, path, and launch choices stay bound to the selected daemon registration; stale choices remain visible only for recovery and never route to another daemon.
- **Provider-native controls** — Codex keeps Yolo as HappyHerd's default while supporting Auto, current 5.6 models, model-advertised effort levels, and provider-specific Default forwarding.
- **Upstream improvements** — question cards, copy actions, composer controls, reconnect refresh, first-message recovery, Markdown fixes, and current deployment documentation arrive without weakening Workspace Links or queued-message ownership.

# August 24 — Back to basics

Your sessions in one flat, colorful list — plus polish everywhere.

- **One list** — every session in a single colorful column, active ones on top, project and worktree on each row. Archive is a tap away.
- **Android** — model, effort, and permission pickers are readable again.
- **Composer** — pick your agent and permission mode right where you type. Modes are one clear word, Auto first.
- **Copy** — tap the icon next to an agent reply to copy it; long-press your own message.
- **Gemini 3.6 Flash** — new in the Antigravity model picker.
- Thank you to the community who merged fixes and improvements for this update: [@chphch](https://github.com/chphch), [@abhisheksoni27](https://github.com/abhisheksoni27), [@charliezong18](https://github.com/charliezong18)

# August 23 — Conversation links open the live machine Workspace

Explicit Markdown links to files and folders now open their live path on the machine that owns the conversation.

- Relative links resolve from the conversation's working directory, while absolute paths and line or column hints stay attached to the originating machine and session.
- Wide desktop layouts keep the conversation beside the Viewer; smaller layouts open the same machine-bound view full screen, with clear offline, missing-path, permission, and read-error states.
- Text, dictated transcripts, and image feedback from the Viewer return to the originating conversation as one ordered message without exposing file contents in the transcript.

# August 22 — Machine Workspace edits text files regardless of their names

Machine Workspace now opens and edits every regular UTF-8 text file the connected daemon user can access, including dotfiles and files whose extensions previously looked binary.

- `.xxenv`, `.mcp.json`, extensionless configuration files, and UTF-8 text with arbitrary extensions follow the same read, edit, and save flow.
- Native iOS and Android use a multiline editor instead of remaining on a loading indicator, while Web retains its code-aware editor.
- Saves compare the file's exact bytes and preserve a UTF-8 byte-order mark; actual binary content, oversized files, and paths denied by the host operating system remain protected.

# August 22 — Commander profile pictures are configurable per machine

Commander profile pictures are now an opt-in experimental feature with safe configuration on each HappyHerd machine.

- Enable Commander Profile Pictures in Settings → Features, then choose a PNG, JPEG, or WebP image up to 2 MiB for a listed Commander—no machine IDs or file paths need to be typed.
- Replacements are uploaded in bounded chunks and published atomically only when the existing `avatar.png` is still the version that was selected, including repair of an invalid existing image.
- Enabled conversation lists show the machine-scoped picture and reuse the existing activity pulse while work is running; disabling the feature restores the original unread, draft, and activity indicators.
- Machines that need a newer replacement protocol show an upgrade message without changing the current image.

# August 22 — Machine switching now lives inside each automation project

The Automations page now follows the Project → Machine → Automation hierarchy without duplicating machine controls.

- Each project contains its own machine selector and shows automation cards only for that project's selected machine.
- Project selections remain independent, so switching machines in one project does not change another project.
- Creating an automation exposes its target machine in the form, while editing stays pinned to the machine that owns the automation.

# August 22 — Independent component deployment

HappyHerd operators can now update the component that changed without rebuilding or synchronizing the whole product.

- The self-host server and bundled Web UI publish ordinary GHCR tags and deploy with one command plus a `/health` check.
- The Happy CLI and host daemon install independently and retain Happy's native detached daemon lifecycle; server restarts do not own or interrupt Claude Code or Codex provider processes.
- Mobile, governed-agent, and public-launcher releases remain independent lanes and run only when their own source changes.
- Cross-host SHA locks, digest-only activation, generated release trees and receipts, deterministic all-component archives, and automatic rollback have been removed; an operator can redeploy any older server tag manually.

# August 22 — Automations refresh only when their configuration can change

The Automations page now stays stable between meaningful machine or configuration changes.

- Routine machine heartbeats keep online status current without repeatedly reloading every connected machine's automation and Commander configuration.
- Automations reload when the page regains focus, a machine joins or leaves, daemon capabilities change, or an automation action completes.
- An always-visible guide explains how to expand an automation, edit its project tags one per line, and place one automation in multiple project groups.

# August 21 — Files and folders as message context

Machine Workspace now provides a complete create, upload, and context flow for both new and current conversations.

- Create one safe child folder in the directory you are browsing, then navigate into it immediately.
- Upload selection failures are reported, attachment limits are enforced before writing, in-flight batches stay pinned to their original machine and directory, and names containing spaces, `+`, `%`, `#`, or Unicode remain exact.
- Select files or folders as context from Workspace or New Session; active Chat keeps their file/folder identity visible in the composer.
- Text files are embedded within bounded untrusted-data markers, binary files remain exact host-path references, and folders contribute a deterministic bounded one-level listing.

# August 21 — Queued messages stay visibly queued

Queue Msg follow-ups now appear in an ordered queue above the composer instead of looking like messages that already entered the conversation.

- Waiting text and attachments stay together in a read-only queue panel and move into the conversation only when the owning runtime starts that work.
- Batched follow-ups preserve their individual order and identity across Claude Code, Codex, reconnects, and message catch-up.
- Failed local sends cannot leave ghost queue counts, while sessions on older runtimes retain their established transcript behavior.

# August 21 — Automations grouped by project and machine

Automations now appear in a Project → Machine → Automation hierarchy across every online HappyHerd host.

- Add one or more project tags while creating or editing an automation; multi-tag automations appear in each matching project and definitions without tags stay under Untagged.
- One failed or offline machine no longer hides automations loaded from the other connected machines, and every action still targets the machine that owns that automation.
- Older daemons continue to load their existing definitions safely as Untagged and show an upgrade prompt before tags can be edited.
- The shared Automations route provides the same organization and tag controls on Web, mobile, and native iOS.

# August 21 — Commander identity in every conversation

Compact conversation lists now show the selected Commander's profile image next to the conversation title.

- Commander images are loaded from the owning machine and cached by machine plus Commander, so identities cannot cross between hosts.
- Missing, invalid, oversized, or unavailable profile images fall back to the same deterministic generated avatar instead of hiding the conversation.
- Conversations without a Commander retain their existing unread, draft, and activity indicators.

# August 21 — Codex sessions recover from stale turns

Follow-up messages no longer get trapped behind a Codex turn that already ended at the provider.

- HappyHerd retires stale local turn state only when Codex definitively reports that there is no active turn to steer.
- The untouched follow-up, including its permissions, model settings, instructions, effort, and attachments, is queued exactly once as the next turn.
- Ambiguous timeouts and transport errors are never replayed, and late lifecycle events cannot close a newer turn.

# August 21 — One standalone AgentContext authority

HappyHerd session instructions now come from one canonical home without predecessor migration or compatibility state.

- `HAPPY_HOME_DIR` is the sole HappyHerd instruction authority; one-time migration tooling and its frozen manifest are gone.
- Commander identity requires the supported frontmatter contract instead of retired header parsing.
- Intentional runtime-isolation checks still reject unsafe personal state paths.

# August 17 — Install, connect, and verify HappyHerd locally

HappyHerd now ships a generic end-user launcher and traceable installers for macOS, Windows, and Linux.

- `happyherd doctor` verifies the installed runtime, supported platform, Node.js, and operating-system secret-store adapter.
- `happyherd connect <issuer>` discovers an organization through a standard well-known document and completes a ten-minute, one-time browser approval with PKCE and device proof.
- Long-lived organization credentials stay in Keychain, Credential Manager, or Secret Service; there is no plaintext fallback and credentials never enter agent prompts or URLs.
- `happyherd install-skills` verifies the ZIP, raw manifest, declared file inventory, minimum version, and canonical content digest before atomically publishing a generic bundle.
- Verified Skills appear in both local Claude and Codex discovery roots through owned receipts; HappyHerd refuses collisions with user-managed Skills and blocks launch if a managed copy becomes stale.
- `happyherd run-tool` re-verifies a manifest-declared script and supplies the issuer credential only to that child as `HAPPYHERD_ACCESS_TOKEN`, never to the agent session, arguments, registry, or receipts.
- `happyherd launch claude` and `happyherd launch codex` use the bundled maintained Happy runtime.
- Bundled Node.js and Python runtimes keep installation independent of host-language runtimes, while pinned offline installation accepts only an explicit local manifest and matching platform asset.
- Isolated Windows tools run on a protected per-launch desktop inside the broker's service-specific noninteractive window station; temporary station access is removed after the contained process exits, and tools never receive access to the interactive desktop.
- macOS installation and removal verify hidden service identities through structured Directory Service records, including paths and ownership markers that contain spaces.
- Native uninstallers wait for the restarted broker to pass signed installation health checks before purging OS-store credentials.
- Per-owner broker capabilities, isolated tool identities, bounded output, operation locks, provider-tree integrity checks, and detached-child containment keep organization access outside agent prompts and unrelated user sessions.
- `happyherd upgrade` checks a source-traceable release manifest and reports the verified platform installer without replacing a running session.
- Tagged `happyherd-v*` releases publish five native-platform assets, two installers, `SHA256SUMS`, and a manifest tied to the exact Git source SHA; SemVer prereleases are explicitly marked as prereleases instead of stable/latest releases.

# August 16 — Governed agents without organization lock-in

HappyHerd now provides a manifest-driven Discord agent runtime that any organization can configure without adding its identity or provider routes to generic core code.

- Claude, Codex, Automation, and governed-agent sessions now default to maximum available reasoning effort across the app, CLI, and deployment profiles.
- Ordinary and governed Codex sessions can delegate proactively; governed child agents inherit the exact same read-only sandbox and manifest-only tool boundary.
- Commander sessions automatically receive the selected `COMMANDER.md`, bounded L2 working memory, bounded L3 long-term memory, and nearest project guidance; L1 evidence remains on demand.
- `/goal OBJECTIVE` now sets the Codex goal and immediately starts one normal turn for that objective, while `/goal clear` remains state-only.
- Automation sessions are one-shot: they close only after authoritative provider and goal completion, preserve exact run provenance across daemon handoff, and automatically recycle after verified completion, failure, or timeout without touching ordinary sessions.
- Daemon upgrades now preserve independent provider processes, rebuild only transient live registration, accept provider re-registration, and verify the exact release SHA before readiness.
- `happy --version` is a pure query with immutable release identity, and unit tests no longer inherit Commander, reconnect, automation, or session state from the invoking shell.
- Each deployment declares its own named tools, operation paths, scopes, shared-read policy, and write behavior in a validated manifest.
- Every Discord surface maps to an encrypted HappyHerd Codex session carrying only an actor-bound capability and the declared tool descriptions.
- Personal reads and confirmed writes stay in DM; guild conversations remain mention-gated and read-only.
- Shell, filesystem mutation, arbitrary web access, undeclared connectors, and missing or expired authorization fail closed.
- Dedicated bridge and agent service accounts keep Discord, service, HappyHerd, and Codex credentials separate from operator runtimes.
- A first-time member can now send an exact one-time `link CODE` command in the bot DM; the runtime verifies it through the organization service without creating an agent session or retaining the code.
- Organization authorization signatures now bind the configured agent ID together with the timestamp, replay nonce, and exact request-body hash.
- Public-boundary verification now rejects embedded personal paths, private infrastructure, secret material, and organization-specific logic outside named examples.

# August 15 — Focused automations and memory observation

Automations stay in their own workflow, while historical observation remains bounded and reviewable.

- Unmanaged files outside HappyHerd's automation namespace no longer produce a legacy-system warning.
- Automation listing remains confined to native manifests without scanning or claiming unrelated definitions.
- Automation-created sessions stay out of Home and Web Recent even when only part of their provenance is available; open successful runs from Automation History instead.
- A bounded Observer can review up to 14 local days of Claude and Codex conversations and append L1 evidence to each owning Commander without distilling higher memory tiers.

# August 13 — Guided Commander onboarding

Create a Commander through a normal, visible HappyHerd session instead of assembling its files by hand.

- The Command Palette and the touch-accessible Commander picker on Web start the same localized onboarding session on the selected machine.
- The main agent interviews one question at a time, shows a confirmation summary, and authors the exact identity, memory, and learning content.
- A host-local `happy commander create --manifest <file>` command validates containment and identity, rejects collisions, and atomically publishes the canonical Commander tree.
- The filesystem remains the only Commander registry, so the new identity appears in New Session without a daemon restart or central CRUD service.

# August 13 — Upload into real workspaces

Files can now move from the phone or browser directly into a connected machine workspace.

- Machine Workspace uploads multiple files into the directory you are currently browsing without overwriting existing files.
- New Session can upload and attach workspace files before the agent starts; current sessions reuse the same Workspace attachment flow.
- Every batch reports per-file progress, can be cancelled after the current atomic host write, and retries only the unfinished files without reopening the picker.
- Text files can be included directly as message context, while images, PDFs, and other binary files stay at their exact host path for Claude Code or Codex to inspect with native file tools.
- Upload publication is atomic, byte-exact, size-bounded, and shared by every interface instead of introducing another file store.

# August 13 — Live conversation catch-up

Returning to a conversation now catches up without a manual browser refresh.

- Visible sessions reconcile immediately when the browser regains network access.
- Readers who are reviewing older messages keep their scroll position and see a new-message count instead of being pulled away.
- “Jump to latest” returns to the live edge in one action on mobile and desktop.

# August 11 — Full access follows through

Codex full-access sessions can now complete policy-gated commands without stopping for an approval they cannot display.

- Explicit `full access` / `yolo` sessions keep Codex's approval request channel open.
- HappyHerd automatically accepts those requests through its existing host approval bridge, so external actions authorized by full access can run.
- Read-only, workspace-sandboxed, and ask-first modes keep their existing permission boundaries.

# August 10 — Consistent sidebar actions

Machine Workspace and Automations now use the same compact sidebar control as New Session.

- Primary sidebar destinations share one width, height, spacing, typography, and pressed state.
- Navigation controls no longer stretch vertically when the session list is short or empty.

# August 10 — Lean runtime state

HappyHerd's persistent home now contains durable user state instead of disposable provider transport files.

- `agentcontext/` and `commanders/` remain the canonical AgentContext stores.
- Generated Commander prompt bundles use the operating system's temporary directory and are removed after delivery.
- Claude hook settings also use isolated operating-system temporary directories with automatic cleanup.
- Codex's image cache remains available for local-image inputs and thread-history previews.

# August 10 — Compact automation cards

Automation lists stay scannable while full controls remain one tap away.

- Automation cards now default to a compact name-and-status summary.
- Open any card to inspect its schedule, type, instruction, provider, workspace, actions, and run history.
- Each card expands independently with accessible controls across mobile, desktop, light, and dark themes.

# August 10 — Flexible machine setup

Machines can come online with the providers they actually have, while Commander instructions stay synchronized automatically.

- The host daemon no longer requires both Claude Code and Codex to be installed before a machine can connect.
- Missing providers stay unavailable for new sessions instead of blocking the whole machine.
- Commander sessions repair a stale or misdirected `CLAUDE.md` mirror from the canonical `AGENTS.md` automatically.
- Encryption, machine identity, path containment, and context-bundle integrity checks are unchanged.

# August 9 — HappyHerd dogfood foundation

HappyHerd's owned product features are now recorded alongside the Happy updates we inherit.

- Create or restore a self-hosted account with one visible, reusable account key.
- Browse host-machine workspaces, preview images, PDFs, HTML, and Markdown, edit supported files, and attach workspace files to a session.
- Use Claude Code and Codex subscriptions with canonical model choices, remembered effort, native steering, explicit queued messages, and provider-native resume.
- Choose a Commander identity when starting a session; canonical `AGENTS.md` instructions and visible heartbeat or scheduled automations follow that identity.
- Start sessions with text, images, or gated OpenAI voice dictation from the same composer capabilities used in chat.
- Returning tabs and reconnected clients reconcile new conversation messages automatically; subagent activity is grouped and collapsed by default.
- English, Simplified Chinese, and German UI catalogs are checked against a generated route, panel, modal, state, and accessibility inventory.
- HappyHerd support links, reproducible releases, rollback contracts, and detached host-daemon lifecycle are maintained independently from upstream Happy.

# August 9 — Rich agent replies

Agent and subagent replies now render safe Markdown and responsive images.

- Main-agent and subagent replies share the same Markdown renderer.
- Headings, lists, block quotes, code, tables, links, task lists, and strikethrough render in chat.
- HTTP(S) images render responsively with alt text, lazy loading, failure feedback, and full-size preview.
- Unsafe image schemes fail closed; existing attachment and file-viewer behavior is unchanged.

# August 7 — Gemini 3.6 Flash, Rig sessions

A new Gemini model, Rig as a first-class agent, and web scrolling fixes.

- Gemini 3.6 Flash in the Antigravity model picker — High, Medium, and Low effort.
- Start and manage native Rig sessions from Happy — connected Rig machines offer their models, permission modes, and effort levels right in the composer.
- New sessions no longer launch with a stale agent after switching machines.
- On web, wide tables and code blocks in chat scroll sideways with the trackpad.
- Community Credits: [@abhisheksoni27](https://github.com/abhisheksoni27), [@charliezong18](https://github.com/charliezong18)

# August 3 — Composer and tool calls

Shorter tool output and a composer that behaves again.

- Tool calls show as one-line rows you can open for details - turn it off with Compact Tool Calls in Settings → Appearance.
- The mic is back in the send button - voice when the composer is empty, send once you've typed, stop while the agent works.
- Model and effort sit together next to the send button, and no longer get cut off when you switch.
- Model, effort, and permission pickers are legible again on iOS 26.
- The send button is visible again on the light theme.
- Composer pickers stay tappable while the keyboard is open.

# July 28 - Liquid glass, Opus 5

A full mobile refresh and a new top model.

- Liquid-glass mobile UI - glass surfaces across navigation, headers, modals, and session lists.
- Opus 5 in the Claude model picker.
- Side chats - fork a parallel conversation right next to your session.
- Redesigned new-session screen - prompt, attachments, voice, model, effort, and permissions in one place. Drafts are preserved.
- Pick your own sidebar panels, with keyboard shortcuts.
- Session launch and resume are more reliable.

# July 11 - GPT-5.6, Antigravity, bugfixes

New models, a new agent, and live subagent rendering.

- GPT-5.6 Sol, Terra, and Luna in the Codex model picker.
- New agent: Antigravity (agy) - Google's CLI (update the CLI first: `npm i -g happy`).
- Claude and Codex subagents render live in chat.
- Codex yolo actually stops asking for permissions.
- New status bar - branch, model, effort, context. Tap to switch model or effort.
- Your first machine appears immediately during onboarding.
- Resuming phone-created sessions works reliably.
- Message bubble colors in Settings → Appearance.
- Model/permission/effort picks reset once - they now sync across devices.

# July 2 - Fable in Claude Code

Fable is available from the Claude Code model picker.

# June 22 - Goals and cleaner commands

Agent goals and slash commands are easier to follow, with steadier remote sessions.

- Active goals appear above the composer for supported Claude and Codex sessions.
- `/goal` and skill commands render cleanly in chat instead of showing raw command internals.
- Codex skills now appear in the slash-command menu.
- Remote sessions handle first messages and resumed transcripts more reliably.

# May 15 - Cleaner, steadier chat

Less clutter in the conversation, fewer stuck states, smoother scrolling.

- Slash commands render as a clean chip - no more raw command markup or duplicated text.
- Skill runs no longer dump a wall of raw instructions into the chat.
- Chats pick up their real title instead of staying stuck on "New chat".
- The view stays put while the agent streams - no more scroll jumps when you've scrolled up to read.
- "Permission required" prompts clear properly after a session is interrupted.
- Resumed sessions no longer replay your whole history as duplicate messages.
- Slash-command and file autocomplete shows more results and keeps the highlighted item in view.

# May 13 - Faster long chats

Long sessions open instantly. Messages load latest-first with older history streaming in on scroll.

- Parallel decryption - no more freezing on sessions with thousands of messages.
- Backward pagination - scroll up to load history on demand.

# May 7 - Session retention, new sidebar, code editor, session branching

Desktop got a full refresh with a file browser, built-in editor, and zen mode. Sessions can now be branched or rewound.

**Session retention: 2 months.** Older sessions are cleaned up automatically to keep storage costs manageable.

## Features and fixes

- Thinking effort selection bug fixed.
- Smarter push notifications - suppressed when you're already in the app.
- Unread dots persist on sessions until you open them.
- Redesigned sidebar with file browser, code editor, and zen mode.
- Fixed stale sessions refusing to load, blank screen on launch, dual cursors in remote mode, `claude --resume` not finding Happy sessions.

## Experimental

Enable in Settings → Features:

- File diffs sidebar - see git changes next to chat on desktop.
- Session fork & rewind - branch off any session or roll back to any message.

# April 26 - Voice fixes, diffs, scroll

Voice actually works reliably now, plus better content rendering.

- Voice calls no longer break on second session.
- Tables and code blocks scroll horizontally.
- New diff viewer with syntax highlighting and unified/split toggle.
- Model and effort choices persist on mobile.
- Permission prompts no longer get lost.
- Settings stop randomly resetting during sync.
- Scroll-to-bottom button in chat.
- Delete machines from settings.

# April 8 - Gemini models, voice onboarding, CLI fixes

New models, smoother onboarding, fewer CLI hangs.

- Latest Gemini models in the picker.
- Better voice onboarding - clearer first-run prompts.
- CLI plan approval buttons actually show up now.
- CLI background tasks and Codex turns no longer hang.

# March 19 - New session screen, git worktrees, more agents

Completely new way to start sessions, plus worktree support and more agents.

- New session composer - pick machine, worktree, draft persists.
- Git worktree management from the app. Auto-cleanup on delete.
- Auto plan mode when your agent enters planning.
- Session quick actions, resume, delete from info screen.
- "Bypass" renamed to "yolo".

# December 22 - Agent updates, voice changes, tables

Agent config changes and voice pricing heads-up.

- Gemini support coming via ACP.
- Model config removed from app - use CLI defaults.
- Voice going subscription after 3 free trials.
- Markdown tables render properly now.

# September 12 - Codex, daemon mode, one-tap launch

Sessions start instantly now. No more manual CLI startup.

- Codex support for code completion and generation.
- Daemon mode - sessions start instantly without manual CLI startup.
- One-tap launch from mobile.
- Connect Anthropic and GPT accounts.

# August 29 - GitHub integration

Your GitHub identity in Happy.

- Connect your GitHub account via OAuth.
- Avatar, name, and bio sync to the app.
- Encrypted token storage.

# June 26 - QR login, dark mode, voice

Link devices instantly, look good doing it.

- QR code auth for instant device linking.
- Dark theme with system preference detection.
- Faster voice responses.
- Modified file indicators in session list.
- 15+ languages for voice.

# May 12 - Hello world

First release. Everything is new.

- E2E encrypted sessions.
- Voice assistant.
- File manager with syntax highlighting.
- Real-time sync across devices.
