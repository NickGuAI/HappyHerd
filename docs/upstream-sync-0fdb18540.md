# Approved upstream integration through 0fdb18540

The owner authorized this pinned integration on December 20, 2026. Review and
PR integration remain with Athena; this branch does not publish, deploy,
install a release, restart services or alter the proposal automation.

## History

- Distribution baseline: `6d688a2b2d95bbe236fec2fef801611a0c87ebc0`.
- Previous upstream: `9b13e34ae00571b6c904c807e3c81b57787d53eb`.
- Approved upstream: `0fdb18540d4060751d4c199ed05e8e8015595c33`.
- Structural merge: `65c8ef9a8`, with baseline and approved upstream as its two parents.
- Subject: `Merge commit '0fdb18540d4060751d4c199ed05e8e8015595c33'`.

The merge retains the baseline tree, preserving the existing distribution and
all upstream history. Its separate owned patch adapts the accepted changes.
Raw subtree conflict evidence and the mapped three-way reconciliation are
retained in the implementation handoff. The live-tip rehearsal was not run:
its script fetches the moving upstream main, outside this pinned request.
An independent disposable replay using only the recorded local base and pinned
target stopped at the raw merge with exit 1 and 3,318 unmerged paths. No conflicts
were edited in that replay; the private pinned-rehearsal report retains its
inputs, index, output and cleanup evidence.

The daemon/RPC adaptation and owner-preservation repair are tracked in
[#530](https://github.com/NickGuAI/HappyHerd/issues/530). Nick explicitly approved
that scope and repair on December 21. Athena owns the public approval record,
independent review and PR integration.

## Accepted changes

- Remove upstream subtree automation workflows while retaining the manual CLI
  release and the distribution's root Quality, Contract and delivery workflows.
  The public-command contract uses the retained root CLI build and version smoke.
- Update the Claude Agent SDK, ACP SDK and terminal dependency within the
  existing `@happyherd/cli` package and `happyherd` command. Adapt stabilized ACP
  resume and expanded configuration types to existing provider integrations.
- Publish configured and actual Claude model metadata, retaining existing
  consecutive-switch, attachment, credential-pool and resume behavior.
- Default Antigravity to Gemini 4 Hydrogen and xhigh, expose current model
  discovery and terminal switching, and retain the upstream Flash fallback.
- Authenticate every local daemon route, including HappyHerd extensions, with
  the daemon's private token. Retain instance ownership, use private state
  permissions, reject failed RPC decryption, and confirm graceful stops. A
  failed or invalid control probe retains the existing OS ownership fallback:
  matching live and unverified owners keep their state and lock, preventing a
  duplicate daemon. Ownership evidence does not make a control request succeed;
  every operation still authenticates and checks its own response. Only positive
  stale-owner evidence permits cleanup, after rechecking the recorded owner.
  Stop requires acknowledgement and process exit, without force-killing a PID.
  Tokenless owners remain not ready even at the same CLI version, including the
  baseline 1.2.5 daemon with no `/status` route. Failed probes preserve their
  state and lock while startup follows the existing confirmed-stop handoff.
- Start the daemon after successful login without turning startup failure into
  authentication failure. Keep login/logout state ownership boundaries.
- Retire the two Happy Agent user permission choices in favor of Auto and Full
  access. Internal read-only inspection contexts retain their existing policy.
- Keep noninteractive version probes out of session setup, and probe tmux only
  for explicitly requested non-automation sessions.
- Add TypeScript API/metrics bind environment settings and retained test
  isolation, including an owned three-replica PostgreSQL/Redis harness. Its
  TypeScript-only fixtures are adapted from upstream compatibility scripts;
  the Rust server itself remains excluded.

## Preserved distribution

Expo/Web/Tauri, the TypeScript server, database history, the current CLI path,
en/cn/de catalogs and independent delivery workflows remain authoritative.
Swift/Kotlin clients, Happy Cloud, native Gen UI, Spaces, calls, push servers,
optical login, telemetry and the Rust production server remain excluded.
No credentials or machine runtime state are included in this branch.

## Verification boundary

The private implementation handoff records exact commands, results and any
remaining gaps at the delivered revision. Independent review, protected PR
checks and post-main Quality/Contract workflows are Athena's delivery steps.
This Mac has no local proposal automation definition; that is a bounded
observation and does not revoke the owner's merge authorization.
