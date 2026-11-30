# Standard operating procedure index

This index points to canonical sources. Read the document before invoking its
executable owner. Upstream merge proposals run outside GitHub CI through a
machine-local HappyHerd automation; ordinary component deployment does not
impose that source-state gate.

| Topic | Primary source | Executable owner |
|---|---|---|
| Development and PR conventions | `AGENTS.md`, `server/docs/CONTRIBUTING.md`, `server/docs/dev-environments.md` | `server/package.json` |
| HappyHerd branch-to-cleanup lifecycle | `.dev/playbooks/development-lifecycle.md` | `git`, `gh`, root required workflows |
| HappyHerd-owned security-feature approval | `.dev/playbooks/security-feature-approval.md` | GitHub issue and explicit maintainer approval recorded on the issue and PR |
| Verification | `.dev/VERIFY.md`, `.github/workflows/quality-gates.yml`, `.github/workflows/contract-suite.yml` | `scripts/contract-suite.sh` |
| Provider onboarding and protocol changes | `.dev/playbooks/provider-onboarding.md`, `.dev/COUPLINGS.md`, `.dev/VERIFY.md` | Focused provider fixtures; `pnpm --filter @happyherd/wire test`; affected `@happyherd/cli` and `happyherd-app` package checks; live provider smoke when available |
| Named credential pools and reactive rotation | `.dev/playbooks/credential-pools.md`, `server/packages/happyherd-cli/README.md`, `.dev/COUPLINGS.md`, `.dev/VERIFY.md` | Focused connect, quota, resume, rotation, event-persistence, reducer, rendering, and locale fixtures; affected `@happyherd/cli` and `happyherd-app` package checks |
| Credentials & Accounts management | `.dev/COUPLINGS.md`, `.dev/VERIFY.md` | `happyherd-cli` credential pool and authenticated machine RPC for machine-local provider accounts; `happyherd-server` `/v1/credentials` for account-wide saved credentials; `happyherd credentials list|run` as the terminal path for saved credentials; HappyHerd app Settings page |
| Owned patch discipline | `docs/patch-discipline.md`, `docs/owned-patches.tsv` | `scripts/verify-patch-discipline.sh`, `scripts/list-owned-patches.sh`, `scripts/test-owned-merge-provenance.sh` |
| Upstream lineage | `docs/lineage.md` | `scripts/verify-lineage.sh` |
| Upstream merge proposal | `docs/upstream-sync-rehearsal.md` | native `happyherd automation`, `scripts/rehearse-upstream-sync.sh`, `scripts/test-upstream-sync-provenance.sh` |
| First-run account, machine, and Codex task | `docs/first-run.md`, `docs/acceptance/issue-378/README.md` | Public-release/source distinction; normal Web terminal authorization; actual clean-user task and retained conversation, separate from fixtures |
| Onboarding a machine's integrations and task tracker | `docs/onboarding.md` | `happyherd setup`, `happyherd integration list`, `happyherd integration check`, `happyherd tracker show` |
| End-user native install and cleanup | `README.md`, `docs/public-launcher-release.md` | `install.sh`, `installers/{uninstall,cleanup-legacy}.sh`, `scripts/build-native-installer-asset.sh`, `scripts/prepare-native-installer-deployment.mjs`, `scripts/{test-native-installer-asset,test-public-launcher-release-contract}.sh`, `.github/workflows/native-installer-release.yml` |
| Native macOS DMG and iOS app | `docs/native-app-builds.md` | HappyHerd app Expo/EAS and Tauri configuration; `tauri:build:production`, Expo prebuild, Xcode archive/export, standard Apple signing and notarization |
| CLI command reference | `server/packages/happyherd-cli/README.md` | `happyherd --help` |
| CLI naming, migration and #307 ownership | `docs/cli-renaming.md` | `scripts/rename-cli.mjs`, `scripts/cli-rename-scope.json` |
| Non-CLI naming, retained identity and upstream reapplication | `docs/non-cli-renaming.md` | `scripts/rename-product.mjs`, `scripts/product-rename-scope.json`, full-repository two-rename regression |
| Preserve CLI naming after upstream sync | `docs/cli-upstream-sync.md` | scoped rename regression, lineage and provenance checks |
| Side-chat delegation, lifecycle, and recovery | `.dev/playbooks/side-chat-lifecycle.md`, `.dev/COUPLINGS.md`, `.dev/VERIFY.md` | `happyherd session side-chat` brief and lifecycle commands |
| Unified Workspace | `.dev/playbooks/file-workspaces.md`, `.dev/COUPLINGS.md`, `.dev/VERIFY.md` | `SessionView`, `DesktopFileWorkspace`, `MachineWorkspaceBrowser`, and the rendered browser fixtures |
| Troubleshooting and diagnostics | CLI README, `docs/runtime-isolation.md` | native `happyherd doctor`, `scripts/health-happyherd-agent.sh` |
| Component-native deployment | `docs/deployment.md`, `docs/runtime-isolation.md` | `scripts/build-server-image.sh`, `scripts/deploy-server.sh`, `scripts/install-host-cli.sh`, `scripts/install-linux-daemon-bootstrap.sh`, `scripts/install-agent-runtime.sh` |
| Combined post-update server/daemon restart and read-back | `.dev/playbooks/post-update-restart.md`, `docs/deployment.md`, `docs/runtime-isolation.md` | `.github/workflows/server-image.yml`, `scripts/deploy-server.sh`, `scripts/install-host-cli.sh`, `scripts/start-host-daemon.sh`, native `happyherd daemon` commands |
| Move a self-hosted server and its data to another host | `.dev/skills/happyherd-migrate-server/SKILL.md` and its `references/` | Operator-built copy, compare and merge tools meeting the skill's contracts; native `happyherd daemon` commands |
| `/automations` production profiling | `docs/automations-profiling.md` | Browser Performance API, private container metrics, retained server and daemon logs |
| Unattended automation provider onboarding | `.dev/playbooks/automation-unattended-smoke.md` | CLI automation/permission lifecycle tests, then one authenticated harmless provider smoke |
| AgentContext ownership | `docs/agentcontext-authority.md` | CLI Commander/context tests |
| Upstream server deployment reference | `server/docs/deployment.md` | package scripts under `server/packages/happyherd-server` |

`server/docs/CONTRIBUTING.md` describes upstream development mechanics. Root
HappyHerd guidance owns this distribution's lineage, branch, patch,
component-deployment, public-release, and verification policy.
