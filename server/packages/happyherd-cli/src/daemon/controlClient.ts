/**
 * HTTP client helpers for daemon communication
 * Used by CLI commands to interact with running daemon
 */

import {
  DevicePairingCreateResponseSchema, DevicePairingCancelResponseSchema,
  type DevicePairingCreateResponse, type DevicePairingCancelResponse,
} from '@happyherd/wire';
import { stat } from 'node:fs/promises';
import { logger } from '@/ui/logger';
import type { DaemonReadinessObservation } from './startupReadiness';
import { readProcessIdentity } from './processStatus';
import { clearDaemonState, readDaemonState, InvalidDaemonStateError, type DaemonLocallyPersistedState, type DaemonInstance } from '@/persistence';
import { Metadata } from '@/api/types';
import { configuration } from '@/configuration';
import { daemonInstanceKey, maintainDaemonSessionRegistration } from './sessionRegistration';
import type {
  SideChatDelegationBrief,
  SideChatLaunchOptions,
  SideChatLifecycleInput,
  SideChatLifecycleReceipt,
  SideChatLifecycleRequest,
} from '@/commands/sideChat';
import { normalizeSideChatLifecycleRequest } from '@/commands/sideChat';
import type { ProviderLimitNotice } from '@/credentialPool/providerLimitNotice';
import type { DefaultAssistantReceipt } from './defaultAssistant';
import type {
  CredentialAccountMutationCheck,
  LocalSessionCreationRequest,
  LocalSessionCreationReceipt,
} from './controlServer';

import { readFile, unlink } from 'node:fs/promises';
import type { SpawnSessionOptions } from '@/modules/common/registerCommonHandlers';

export function postToControlServer(state: DaemonLocallyPersistedState, path: string, body: unknown, timeout: number) {
  // Explicit legacy status probe / graceful stop only. Never retry an authenticated request without auth.
  const legacy = state.controlToken === undefined && (path === '/stop' || path === '/status');
  if (!Number.isInteger(state.httpPort) || state.httpPort < 1 || state.httpPort > 65535 ||
      (!legacy && (typeof state.controlToken !== 'string' || !/^[a-f0-9]{64}$/.test(state.controlToken)))) {
    throw new Error('Missing authenticated daemon state');
  }
  return fetch(`http://127.0.0.1:${state.httpPort}${path}`, {
    method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json', ...(!legacy && { Authorization: `Bearer ${state.controlToken}` }) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(timeout),
  });
}

async function daemonPost(path: string, body?: any, timeoutOverride?: number): Promise<{ error?: string } | any> {
  const state = await readDaemonState();
  if (!state?.httpPort) {
    const errorMessage = 'No daemon running, no state file found';
    logger.debug(`[CONTROL CLIENT] ${errorMessage}`);
    return {
      error: errorMessage
    };
  }

  try {
    process.kill(state.pid, 0);
  } catch (error) {
    const errorMessage = 'Daemon is not running, file is stale';
    logger.debug(`[CONTROL CLIENT] ${errorMessage}`);
    return {
      error: errorMessage
    };
  }

  try {
    const timeout = timeoutOverride
      ?? (process.env.HAPPYHERD_DAEMON_HTTP_TIMEOUT ? parseInt(process.env.HAPPYHERD_DAEMON_HTTP_TIMEOUT) : 10_000);
    const response = await postToControlServer(state, path, body ?? {}, timeout);

    if (!response.ok) {
      let detail = '';
      try {
        const payload = await response.json() as { message?: unknown; error?: unknown };
        const message = typeof payload.message === 'string'
          ? payload.message
          : (typeof payload.error === 'string' ? payload.error : '');
        detail = message ? `: ${message}` : '';
      } catch {
        // A status code still gives the caller an actionable failure.
      }
      const errorMessage = `Request failed: ${path}, HTTP ${response.status}${detail}`;
      logger.debug(`[CONTROL CLIENT] ${errorMessage}`);
      return {
        error: errorMessage
      };
    }

    return await response.json();
  } catch (error) {
    const errorMessage = `Request failed: ${path}, ${error instanceof Error ? error.message : 'Unknown error'}`;
    logger.debug(`[CONTROL CLIENT] ${errorMessage}`);
    return {
      error: errorMessage
    }
  }
}

const SESSION_STARTED_RETRY_TIMEOUT_MS = 3000;
const SESSION_STARTED_RETRY_INTERVAL_MS = 100;
const sessionRegistrationWatchers = new Map<string, () => void>();
const sessionRegistrationSnapshots = new Map<string, () => { metadata: Metadata; metadataVersion: number } | null>();

/** Supply current host metadata to the existing daemon-restart registration. */
export function setDaemonSessionRegistrationSnapshot(
  sessionId: string, snapshot: () => { metadata: Metadata; metadataVersion: number } | null,
): void {
  sessionRegistrationSnapshots.set(sessionId, snapshot);
}

export async function notifyDaemonSessionStarted(
  sessionId: string,
  metadata: Metadata,
  encryption?: {
    encryptionKey: string;
    encryptionVariant: 'legacy' | 'dataKey';
    seq: number;
    metadataVersion: number;
    agentStateVersion: number;
  },
  nativeResumeId?: string,
  nativeResumeFailed?: boolean,
): Promise<{ error?: string } | any> {
  // Every session host reports its session here before it starts its provider.
  // The provider and its tools inherit the ID, so `session create --notify-parent`
  // run from inside this session knows which session is the parent.
  process.env.HAPPYHERD_SESSION_ID = sessionId;
  // Retry briefly — ensureDaemonRunning already waits for readiness, but we may
  // race a daemon that is mid-restart (version upgrade, crash recovery). Without
  // this, the session's encryption data never reaches the daemon and the mobile
  // app's resume-happy-session RPC fails with "not tracked by this daemon".
  const payload = { sessionId, metadata, encryption, nativeResumeId, nativeResumeFailed };
  const deadline = Date.now() + SESSION_STARTED_RETRY_TIMEOUT_MS;
  let result: { error?: string } | any;
  const installRegistrationWatcher = async (): Promise<void> => {
    const initialDaemonKey = result?.error ? null : daemonInstanceKey(await readDaemonState());
    sessionRegistrationWatchers.get(sessionId)?.();
    sessionRegistrationWatchers.set(sessionId, maintainDaemonSessionRegistration({
      initialDaemonKey,
      readState: readDaemonState,
      register: async () => {
        const current = sessionRegistrationSnapshots.get(sessionId)?.();
        const registration = current ? {
          ...payload,
          metadata: current.metadata,
          ...(payload.encryption ? { encryption: { ...payload.encryption, metadataVersion: current.metadataVersion } } : {}),
        } : payload;
        return !(await daemonPost('/session-started', registration))?.error;
      },
    }));
  };

  while (true) {
    result = await daemonPost('/session-started', payload);
    if (!result?.error) {
      if (!nativeResumeFailed) await installRegistrationWatcher();
      return result;
    }
    if (Date.now() >= deadline) {
      if (!nativeResumeFailed) await installRegistrationWatcher();
      return result;
    }
    await new Promise(resolve => setTimeout(resolve, SESSION_STARTED_RETRY_INTERVAL_MS));
  }
}

export interface DaemonSessionSummary {
  startedBy: string;
  happySessionId: string;
  pid: number;
}

export async function listDaemonSessions(): Promise<DaemonSessionSummary[]> {
  const result = await daemonPost('/list');
  return Array.isArray(result.children) ? result.children as DaemonSessionSummary[] : [];
}

export async function stopDaemonSession(sessionId: string): Promise<boolean> {
  const result = await daemonPost('/stop-session', { sessionId });
  return result.success || false;
}

export async function notifyDaemonProviderLimited(
  notice: ProviderLimitNotice,
): Promise<{ status?: 'scheduled' | 'ignored'; error?: string }> {
  return daemonPost('/provider-limited', notice);
}

export async function assertDaemonCredentialAccountMutationAllowed(
  target: CredentialAccountMutationCheck,
): Promise<void> {
  const result = await daemonPost('/credential-account-mutation-check', target);
  if (result?.error) throw new Error(result.error);
  if (result?.status !== 'allowed') {
    throw new Error('Daemon returned an invalid credential account mutation receipt.');
  }
}

export async function spawnDaemonSession(directory: string, sessionId?: string, options?: Pick<SpawnSessionOptions, 'agent' | 'environmentVariables'>): Promise<any> {
  const result = await daemonPost('/spawn-session', { directory, sessionId, ...options });
  return result;
}

export async function createDaemonDevicePairing(): Promise<DevicePairingCreateResponse> {
  const result = await daemonPost('/device-pairing/create');
  if (result?.error) throw new Error(result.error);
  return DevicePairingCreateResponseSchema.parse(result);
}

export async function cancelDaemonDevicePairing(): Promise<DevicePairingCancelResponse> {
  const result = await daemonPost('/device-pairing/cancel');
  if (result?.error) throw new Error(result.error);
  return DevicePairingCancelResponseSchema.parse(result);
}

export async function ensureDaemonAssistant(fresh = false): Promise<DefaultAssistantReceipt> {
  const result = await daemonPost('/ensure-assistant', fresh ? { fresh: true } : {}, 120_000);
  if (result?.error) throw new Error(result.error);
  if (result?.schemaVersion !== 1 || result?.type !== 'default-assistant') {
    throw new Error('Daemon returned an invalid default Assistant receipt');
  }
  return result as DefaultAssistantReceipt;
}

export async function spawnLocalDaemonSession(options: LocalSessionCreationRequest): Promise<LocalSessionCreationReceipt> {
  const result = await daemonPost('/create-session', options, 120_000);
  if (result?.error) throw new Error(result.error);
  if (result?.success !== true || !result.sessionId || !result.settings || !result.machine) {
    throw new Error('Daemon did not return a confirmed local session; upgrade the daemon and inspect existing sessions before retrying.');
  }
  return result as LocalSessionCreationReceipt;
}

const SIDE_CHAT_REQUEST_TIMEOUT_MS = 60_000;
const SIDE_CHAT_CREATE_TIMEOUT_MS = 4 * 60_000;
const SIDE_CHAT_CLOSE_ALL_TIMEOUT_MS = 5 * 60_000;

export function sideChatRequestTimeoutMs(action: SideChatLifecycleRequest['action']): number {
  // Create can include two bounded 30s Codex fork RPCs, a 15s spawn/webhook
  // wait, 60s encrypted brief persistence, and a 60s authoritative read-back.
  // Four minutes exceed that complete supported sequential ceiling.
  if (action === 'create') return SIDE_CHAT_CREATE_TIMEOUT_MS;
  // close-all is sequential by contract. Five bounded minutes cover the
  // supported four-child incident's complete 4 × 15s provider-exit SLA plus
  // deactivation, encrypted archive, and authoritative read-back overhead.
  return action === 'close-all' ? SIDE_CHAT_CLOSE_ALL_TIMEOUT_MS : SIDE_CHAT_REQUEST_TIMEOUT_MS;
}

export async function manageDaemonSideChat(
  input: SideChatLifecycleInput,
): Promise<SideChatLifecycleReceipt> {
  const request = normalizeSideChatLifecycleRequest(input);
  // A launch-bearing create must use a capability-specific route. A daemon
  // from before launch selection support does not own this route, so it fails
  // instead of stripping the unknown launch field and spawning with defaults.
  const path = request.action === 'create' && request.launch
    ? '/side-chat-create-with-settings'
    : '/side-chat';
  const result = await daemonPost(
    path,
    request,
    sideChatRequestTimeoutMs(request.action),
  );
  if (result?.error) {
    throw new Error(result.error);
  }
  if ((result?.schemaVersion !== 1 && result?.schemaVersion !== 2) || typeof result?.type !== 'string') {
    throw new Error('Daemon returned an invalid side-chat lifecycle receipt');
  }
  if (request.action === 'create' && result.type === 'side-chat') {
    const phases = Array.isArray(result.phases) ? result.phases : [];
    const deliveryPhase = phases.find((candidate: unknown) => (
      candidate != null
      && typeof candidate === 'object'
      && (candidate as { phase?: unknown }).phase === 'deliver-brief'
    ));
    if (!deliveryPhase) {
      return {
        ...result,
        success: false,
        parentSessionId: typeof result.parentSessionId === 'string'
          ? result.parentSessionId
          : request.parentSessionId,
        sessionId: typeof result.sessionId === 'string' ? result.sessionId : null,
        child: result.child ?? null,
        phases: [
          ...phases,
          {
            phase: 'deliver-brief',
            status: 'failed',
            message: 'The running daemon did not acknowledge bounded brief delivery; restart it and inspect this child before retrying.',
          },
        ],
      } as SideChatLifecycleReceipt;
    }
  }
  return result as SideChatLifecycleReceipt;
}

export async function createDaemonSideChat(
  parentSessionId: string,
  brief: SideChatDelegationBrief,
  launch?: SideChatLaunchOptions,
): Promise<{ sessionId: string }> {
  const receipt = await manageDaemonSideChat({
    action: 'create',
    parentSessionId,
    brief,
    ...(launch ? { launch } : {}),
  });
  if (receipt.type !== 'side-chat' || !receipt.success || !receipt.sessionId) {
    throw new Error('Daemon failed to create a side chat');
  }
  return { sessionId: receipt.sessionId };
}

export async function daemonAutomationAction(
  action: 'list' | 'create' | 'update' | 'pause' | 'resume' | 'delete' | 'run-now' | 'history' | 'stop-run' | 'abandon-run',
  options: { id?: string; runId?: string; input?: unknown } = {},
): Promise<any> {
  const result = await daemonPost('/automations', { action, ...options }, action === 'run-now' ? 25_000 : undefined);
  if (result?.error) throw new Error(result.error);
  return result;
}

export async function stopDaemonHttp(): Promise<void> {
  const result = await daemonPost('/stop');
  if (result.status !== 'stopping') throw new Error('Daemon did not accept the stop request');
}

/**
 * The version check is still quite naive.
 * For instance we are not handling the case where we upgraded happyherd,
 * the daemon is still running, and it recieves a new message to spawn a new session.
 * This is a tough case - we need to somehow figure out to restart ourselves,
 * yet still handle the original request.
 *
 * Options:
 * 1. Periodically check during the health checks whether our version is the same as CLIs version. If not - restart.
 * 2. Wait for a command from the machine session, or any other signal to
 * check for version & restart.
 *   a. Handle the request first
 *   b. Let the request fail, restart and rely on the client retrying the request
 *
 * I like option 1 a little better.
 * Maybe we can ... wait for it ... have another daemon to make sure
 * our daemon is always alive and running the latest version.
 *
 * That seems like an overkill and yet another process to manage - lets not do this :D
 *
 * TODO: This function should return a state object with
 * clear state - if it is running / or errored out or something else.
 * Not just a boolean.
 *
 * We can destructure the response on the caller for richer output.
 * For instance when running `happyherd daemon status` we can show more information.
 */
async function lockPid(): Promise<number | null> {
  try { return Number((await readFile(configuration.daemonLockFile, 'utf8')).trim()); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error('Cannot verify daemon lock');
  }
}

async function discardStaleState(state: DaemonLocallyPersistedState) {
  // The probe awaited network IO. Do not discard a replacement daemon's state or lock.
  const current = await readDaemonState();
  if (!current || current.pid !== state.pid || current.httpPort !== state.httpPort || current.startTime !== state.startTime ||
      current.controlToken !== state.controlToken || current.instanceId !== state.instanceId) return;
  const path = state.controlToken ? configuration.daemonStateFile : configuration.legacyDaemonStateFile;
  await unlink(path).catch(ignoreMissing);
  if (await lockPid() === state.pid) await unlink(configuration.daemonLockFile).catch(ignoreMissing);
}

function ignoreMissing(error: NodeJS.ErrnoException) { if (error.code !== 'ENOENT') throw error; }

export async function checkIfDaemonRunningAndCleanupStaleState(observer?: (observation: DaemonReadinessObservation) => void): Promise<boolean> {
  const finish = (ready: boolean, reason: DaemonReadinessObservation['reason']) => {
    try { observer?.({ ready, reason }); } catch { /* Observation cannot affect readiness. */ }
    return ready;
  };
  let state: DaemonLocallyPersistedState | null;
  try { state = await readDaemonState(); } catch (error) {
    if (!(error instanceof InvalidDaemonStateError)) throw error;
    const owner = await lockPid();
    if (owner !== null && Number.isSafeInteger(owner) && owner > 0 && isProcessAlive(owner)) throw error;
    // Remove legacy first so recovering a corrupt authenticated file never exposes a tokenless fallback.
    await unlink(configuration.legacyDaemonStateFile).catch(ignoreMissing);
    await unlink(configuration.daemonStateFile).catch(ignoreMissing);
    return finish(false, 'state-unavailable');
  }
  if (!state) return finish(false, 'state-unavailable');
  if (!isProcessAlive(state.pid)) {
    await discardStaleState(state);
    return finish(false, 'process-check-failed');
  }
  try {
    const response = await postToControlServer(state, state.controlToken ? '/list' : '/status', {}, 5000);
    if (response.ok) {
      const body = await response.json();
      if (body && typeof body === 'object' && (state.controlToken
        ? 'children' in body && Array.isArray(body.children)
        : 'connected' in body && typeof body.connected === 'boolean')) {
        return finish(!!state.controlToken, state.controlToken ? 'http-ok' : 'http-request-failed');
      }
    }
  } catch {
    // Failed or malformed control is not evidence that the recorded owner is gone.
  }
  // Preserve the owner on every unsuccessful probe, not only timeouts. This is
  // liveness evidence, never permission to control it: every later request must
  // still authenticate and receive its own successful response.
  const identity = await identifyRecordedDaemon(state);
  if (identity === 'daemon' || identity === 'unverified') {
    // A tokenless owner is alive but cannot serve protected control requests.
    // Keep its ownership until the existing acknowledged-stop/exit handoff.
    if (!state.controlToken) return finish(false, 'http-request-failed');
    return finish(true, identity === 'daemon' ? 'accepted-after-http-request-failed' : 'accepted-without-process-identity');
  }
  await discardStaleState(state);
  return finish(false, 'http-request-failed');
}

/**
 * What the operating system shows about the recorded daemon PID: the daemon
 * that wrote the state file, another process or none, or `unverified` when
 * `ps` cannot answer.
 */
async function identifyRecordedDaemon(state: DaemonLocallyPersistedState): Promise<'daemon' | 'other' | 'unverified'> {
  const identity = await readProcessIdentity(state.pid);
  if (identity.status === 'unavailable') return 'unverified';
  // No process has this ID: it exited, or on Linux it names a thread of
  // another process, which `kill(pid, 0)` cannot tell apart.
  if (identity.status === 'absent') return 'other';
  // Every daemon runs as `daemon start-sync` (see configuration.isDaemonProcess).
  if (!/(?:^|\s)daemon\s+start-sync(?:\s|$)/.test(identity.commandLine)) return 'other';
  // The daemon writes its state file after it starts, and again at every
  // heartbeat, so a process that started after the last write is a later one.
  let stateWrittenAtMs: number;
  try {
    const path = state.controlToken ? configuration.daemonStateFile : configuration.legacyDaemonStateFile;
    stateWrittenAtMs = (await stat(path)).mtimeMs;
  } catch {
    return 'unverified';
  }
  return identity.earliestStartMs > stateWrittenAtMs ? 'other' : 'daemon';
}

/**
 * Check if the running daemon version matches the current CLI version.
 * This should work from both the daemon itself & a new CLI process.
 * Works via the daemon.state.json file.
 *
 * @returns true if versions match, false if versions differ or no daemon running
 */
export async function isDaemonRunningCurrentlyInstalledHappyHerdVersion(): Promise<boolean> {
  logger.debug('[DAEMON CONTROL] Checking if daemon is running same version');
  const runningDaemon = await checkIfDaemonRunningAndCleanupStaleState();
  if (!runningDaemon) {
    logger.debug('[DAEMON CONTROL] No daemon running, returning false');
    return false;
  }

  const state = await readDaemonState();
  if (!state) {
    logger.debug('[DAEMON CONTROL] No daemon state found, returning false');
    return false;
  }

  // Compare the running daemon's recorded version against THIS CLI invocation's
  // bundled version. Both are read from the same source of truth: the `version`
  // field baked into `dist/` at build time via `import packageJson from '../package.json'`.
  //
  // Previously we read `package.json` fresh from disk on every check, but that
  // produced infinite restart loops (#1107) when `package.json.version` diverged
  // from the bundled version — e.g. when `happy-coder@0.13.1` was published as
  // a deprecation stub that bumped the manifest without rebuilding `dist/`.
  // The daemon would write its bundled version (0.13.0), read 0.13.1 from disk,
  // detect a mismatch, self-restart, and the new daemon would repeat the cycle.
  //
  // Using `configuration.currentCliVersion` instead guarantees the writer and
  // reader agree whenever they're executing the same `dist/` bundle, and still
  // correctly detects real npm upgrades (the new bundle has a new baked version).
  const currentCliVersion = configuration.currentCliVersion;
  logger.debug(`[DAEMON CONTROL] Current CLI version: ${currentCliVersion}, Daemon started with version: ${state.startedWithCliVersion}`);
  return currentCliVersion === state.startedWithCliVersion;
}

export async function cleanupDaemonState(owner?: DaemonInstance): Promise<void> {
  try {
    await clearDaemonState(owner);
    logger.debug('[DAEMON RUN] Daemon state file removed');
  } catch (error) {
    logger.debug('[DAEMON RUN] Error cleaning up daemon metadata', error);
  }
}

function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return true;
    throw new Error(`Cannot verify daemon PID ${pid}`);
  }
}

export async function stopDaemon(): Promise<void> {
  const state = await readDaemonState();
  if (!state) {
    // A daemon can hold the lock before publishing its listener or during shutdown.
    let lock: string;
    try { lock = await readFile(configuration.daemonLockFile, 'utf8'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new Error('Cannot verify daemon lock');
    }
    const pid = Number(lock.trim());
    if (Number.isSafeInteger(pid) && pid > 0 && !isProcessAlive(pid)) return;
    throw new Error('Daemon lock exists without control state; retry when daemon startup or shutdown completes');
  }
  if (!isProcessAlive(state.pid)) return;
  // Use one state snapshot for both the request and exit confirmation. Never signal a possibly reused PID.
  try {
    const response = await postToControlServer(state, '/stop', {}, 10_000);
    const ack = response.ok ? await response.json() : null;
    if (!ack || typeof ack !== 'object' || !('status' in ack) || ack.status !== 'stopping') throw new Error();
  } catch {
    throw new Error('Could not confirm the daemon accepted the stop request. Check daemon status and retry.');
  }
  const deadline = Date.now() + 5000;
  while (isProcessAlive(state.pid)) {
    if (Date.now() >= deadline) throw new Error('Daemon acknowledged stop but its exit could not be confirmed');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}
