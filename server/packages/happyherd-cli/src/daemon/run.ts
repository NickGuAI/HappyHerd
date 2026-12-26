import fs from 'fs/promises';
import os from 'os';
import { hasPersistedProcessConflict, machineBootTimeMs } from './sessionLiveness';
import * as tmp from 'tmp';
import { randomUUID } from 'node:crypto';
import {
  GrokPermissionModeTransitionReceiptSchema,
  HappyHerdMachineSessionSettingsSchema,
  HappyHerdAutomationProviderOutcomeSchema,
  type GrokPermissionModeTransitionReceipt,
  type GrokPermissionModeTransitionRequest,
  type HappyHerdAutomationProviderOutcome,
  type HappyHerdAutomationRun,
} from '@happyherd/wire';

import { ApiClient } from '@/api/api';
import { DefaultAssistantApi } from '@/api/defaultAssistant';
import { DefaultAssistantBootstrap, hasAssistantProviderIdentity, type DefaultAssistantReceipt } from './defaultAssistant';
import { ensureDefaultAssistantCommander } from '@/agentContext/defaultAssistant';
import { TrackedSession, SessionEncryptionData } from './types';
import { MachineMetadata, DaemonState, Metadata, type Session } from '@/api/types';
import { HAPPYHERD_MACHINE_SESSION_PROTOCOL_VERSION } from '@happyherd/wire';
import { SpawnSessionOptions, SpawnSessionResult } from '@/modules/common/registerCommonHandlers';
import { logger } from '@/ui/logger';
import { removeExpiredLogFiles } from '@/ui/logRetention';
import { authAndSetupMachineIfNeeded } from '@/ui/auth';
import { configuration } from '@/configuration';
import { startCaffeinate, stopCaffeinate } from '@/utils/caffeinate';
import { getEnvironmentInfo } from '@/ui/doctor';
import { spawnHappyHerdCLI } from '@/utils/spawnHappyHerdCLI';
import { writeDaemonState, writeLegacyDaemonState, clearLegacyDaemonState, DaemonLocallyPersistedState, readDaemonState, acquireDaemonLock, releaseDaemonLock, readPersistedSessions, persistSession, persistSessionRegistration } from '@/persistence';
import type { PersistedSession } from '@/persistence';

import { cleanupDaemonState, isDaemonRunningCurrentlyInstalledHappyHerdVersion, listDaemonSessions, stopDaemon } from './controlClient';
import { startDaemonControlServer } from './controlServer';
import { DevicePairingService } from './devicePairing';
import { createLegacySessionRegistrationAdmission } from './legacySessionRegistration';
import type { LocalSessionCreationRequest, LocalSessionCreationReceipt } from './controlServer';
import type { LocalSessionSendRequest, LocalSessionSendReceipt, LocalSessionInspectRequest, LocalSessionInspectReceipt } from './localSessionClient';
import { statSync } from 'fs';
import { join } from 'path';
import { projectPath } from '@/projectPath';
import { getTmuxUtilities, isTmuxAvailable, parseTmuxSessionIdentifier, formatTmuxSessionIdentifier } from '@/utils/tmux';
import { expandEnvironmentVariables } from '@/utils/expandEnvVars';
import { detectCLIAvailability } from '@/utils/detectCLI';
import { buildBaselineAgentCapabilities } from '@/capabilities/agentCapabilities';
import {
  persistedProviderPermissionMode,
  resolveEffectiveSessionSettings,
} from '@/capabilities/sessionLaunchSettings';
import { buildResumeLaunch, isUnmanagedCodexSession } from '@/resume/handleResumeCommand';
import { resolveCodexHomeForResume } from '@/resume/codexHome';
import { detectResumeSupport } from '@/resume/localHappyHerdAgentAuth';
import { backfillReconnectableSessionForMachine, resolveLocalReconnectableSession } from '@/resume/localResumeStore';
import { encodeBase64, decodeBase64, decrypt } from '@/api/encryption';
import {
  buildSessionChildEnvironment,
  happyHerdAgentSessionRuntimeEnvironment,
  sanitizeSessionEnvironment,
  wrapTmuxCommandWithSessionEnvironmentSanitizer,
} from './sessionEnvironment';
import { contextEnvironment, listCommanders, prepareCommanderContext } from '@/agentContext/commanderContext';
import { HappyHerdAutomationService } from '@/automations/service';
import { automationBootstrapEnvironment, prepareAutomationBootstrap } from '@/automations/sessionBootstrap';
import { appendDaemonSpawnModeArgs } from './spawnModeArgs';
import { SessionProcessLifecycle } from './sessionProcessLifecycle';
import { hasProviderProcessExited } from './processStatus';
import { startHappyHerdTerminalDaemon } from './happyherdTerminalBoot';
import { loadSessionRecords } from '@/api/sessionLookup';
import { CodexCooldownRefresher } from '@/credentialPool/codexCooldownRefresh';
import { CredentialAccountManager } from '@/credentialPool/manager';
import {
  machineSessionSettingsEnvironment,
  persistedMachineSessionSettingsMatch,
} from './sessionLaunchSettings';
import type { HappyHerdMachineSessionSettings } from '@happyherd/wire';
import {
  createChildSideChat,
  formatSideChatDelegationPrompt,
  resolveSideChatProvider,
  sameSideChatDelegationBrief,
  sameSideChatLaunchOptions,
} from '@/commands/sideChat';
import {
  buildBoundedVisibleSideChatContext,
  findRetryableFreshSideChatHandoff,
  formatFreshSideChatResumePrompt,
} from '@/commands/sideChatContext';
import type {
  SideChatContext,
  SideChatDelegationBrief,
  SideChatLaunchOptions,
  SideChatLifecycleReceipt,
  SideChatLifecycleRequest,
  SideChatStatusReceipt,
} from '@/commands/sideChat';
import {
  DaemonSideChatLifecycle,
  type SideChatOperationResult,
} from './sideChatLifecycle';
import { sampleHostResourceUsage } from './hostResourceUsage';
import { SessionTransportRecovery } from './sessionTransport';
import { resolveCredentialAccountEnvironment, selectCredentialAccount } from '@/credentialPool/store';
import { ProviderAccountWaits, type ProviderAccountWait } from './providerAccountWaits';
import type { CredentialProvider } from '@/credentialPool/types';
import type { ProviderLimitNotice } from '@/credentialPool/providerLimitNotice';
import {
  rotateProviderSessionAfterLimit,
  type ManagedProviderLimitNotice,
} from '@/credentialPool/rotation';
import { queueMessageIdsForResume } from '@/utils/MessageQueue2';

type AutomationTrackedSession = TrackedSession & {
  automationId?: string;
  automationRunId?: string;
};

function trackedSessionWithAutomationProvenance(
  session: TrackedSession,
  metadata: Metadata | undefined = session.happyherdSessionMetadataFromLocalWebhook,
): AutomationTrackedSession {
  const tracked = session as AutomationTrackedSession;
  return {
    ...tracked,
    ...(tracked.automationId ? { automationId: tracked.automationId } : metadata?.automationId ? { automationId: metadata.automationId } : {}),
    ...(tracked.automationRunId ? { automationRunId: tracked.automationRunId } : metadata?.automationRunId ? { automationRunId: metadata.automationRunId } : {}),
  };
}

export function automationSessionMatchesRun(
  run: HappyHerdAutomationRun,
  session: AutomationTrackedSession,
  metadata: Metadata | undefined = session.happyherdSessionMetadataFromLocalWebhook,
): boolean {
  return run.status === 'started'
    && run.sessionId !== null
    && run.sessionId === session.happySessionId
    && session.automationId === run.automationId
    && session.automationRunId === run.id
    && metadata?.startedFromDaemon === true
    && metadata.hostPid === session.pid
    && metadata.automationId === run.automationId
    && metadata.automationRunId === run.id;
}

export function automationWebhookMatchesTrackedSession(
  session: AutomationTrackedSession,
  metadata: Metadata,
): boolean {
  return metadata.startedFromDaemon === true
    && metadata.hostPid === session.pid
    && typeof session.automationId === 'string'
    && typeof session.automationRunId === 'string'
    && metadata.automationId === session.automationId
    && metadata.automationRunId === session.automationRunId;
}

export function exactAutomationProviderOutcome(
  run: HappyHerdAutomationRun,
  session: AutomationTrackedSession,
  metadata: Metadata | undefined,
): HappyHerdAutomationProviderOutcome | null {
  if (!automationSessionMatchesRun(run, session, metadata)) return null;
  const parsed = HappyHerdAutomationProviderOutcomeSchema.safeParse(metadata?.automationProviderOutcome);
  if (!parsed.success) return null;
  return parsed.data.automationId === run.automationId && parsed.data.runId === run.id
    ? parsed.data
    : null;
}

export function resolveExitedAutomationProviderOutcome(
  run: HappyHerdAutomationRun,
  session: AutomationTrackedSession,
  metadata: Metadata,
): Pick<HappyHerdAutomationProviderOutcome, 'status' | 'message'> {
  const outcome = exactAutomationProviderOutcome(run, session, metadata);
  return outcome ?? {
    status: 'failed',
    message: 'Provider exited before recording an exact one-shot outcome.',
  };
}

/** Shell-escape a string for safe interpolation into tmux commands. */
function shellescape(s: string): string {
    return "'" + s.replace(/'/g, "'\\''") + "'";
}

export type DaemonAgentCommand = 'claude' | 'codex' | 'gemini' | 'grok' | 'dsh' | 'agy';

/** Resolve only explicitly supported daemon providers; unknown values never fall through to Claude. */
export function resolveDaemonAgentCommand(agent: SpawnSessionOptions['agent']): DaemonAgentCommand | null {
  if (agent === undefined) return 'claude';
  return agent === 'claude'
    || agent === 'codex'
    || agent === 'gemini'
    || agent === 'grok'
    || agent === 'dsh'
    || agent === 'agy'
    ? agent
    : null;
}

export function resolveDaemonResumeAgent(metadata: Metadata): 'claude' | 'codex' | 'grok' | 'dsh' | null {
  if (metadata.flavor === 'grok' || metadata.flavor === 'dsh') return metadata.flavor;
  if (metadata.flavor === 'codex' || metadata.codexThreadId) return 'codex';
  if (metadata.flavor === 'claude' || metadata.claudeSessionId) return 'claude';
  return null;
}

export type FreshSideChatResumeProvider = 'gemini' | 'dsh' | 'agy';

export function resolveSideChatResumeProvider(metadata: Metadata): DaemonAgentCommand | null {
  const native = resolveDaemonResumeAgent(metadata);
  if (native) return native;
  return metadata.isSideChat === true
    && (metadata.flavor === 'gemini' || metadata.flavor === 'dsh' || metadata.flavor === 'agy')
    ? metadata.flavor
    : null;
}

function credentialProviderForAgent(agent: SpawnSessionOptions['agent']): CredentialProvider | null {
  if (agent === undefined || agent === 'claude') return 'claude';
  if (agent === 'codex' || agent === 'grok') return agent;
  return null;
}

// Sessions from a CLI without control tokens poll for a new daemon every 5 s.
const LEGACY_SESSION_REGISTRATION_WINDOW_MS = 60_000;

// Prepare initial metadata
// Suffix host with `-dev` for the HAPPYHERD_VARIANT=dev variant so the dev daemon
// is visually distinct from the stable one in the machine list (they otherwise
// share the same hostname and look identical).
const hostSuffix = process.env.HAPPYHERD_VARIANT === 'dev' ? '-dev' : '';
const initialCLIAvailability = detectCLIAvailability();
export const initialMachineMetadata: MachineMetadata = {
  host: os.hostname() + hostSuffix,
  platform: os.platform(),
  happyCliVersion: configuration.currentCliVersion,
  machineSessionProtocolVersion: HAPPYHERD_MACHINE_SESSION_PROTOCOL_VERSION,
  homeDir: os.homedir(),
  happyHomeDir: configuration.happyHomeDir,
  happyLibDir: projectPath(),
  cliAvailability: initialCLIAvailability,
  resumeSupport: { ...detectResumeSupport(), rpcAvailable: true },
  agentCapabilities: buildBaselineAgentCapabilities(initialCLIAvailability),
  supportsFileDelete: true,
  supportsDirectoryDelete: true,
  credentialManagementProtocolVersion: 1,
  devicePairingProtocolVersion: 1,
};

export async function startDaemon(): Promise<void> {
  // The daemon may have been launched from a session process. Keep its normal
  // environment, but never let session lineage or reconnect state reach a
  // later, unrelated child session.
  const ambientEnvironment = sanitizeSessionEnvironment(process.env);

  // We don't have cleanup function at the time of server construction
  // Control flow is:
  // 1. Create promise that will resolve when shutdown is requested
  // 2. Setup signal handlers to resolve this promise with the source of the shutdown
  // 3. Once our setup is complete - if all goes well - we await this promise
  // 4. When it resolves we can cleanup and exit
  //
  // In case the setup malfunctions - our signal handlers will not properly
  // shut down. We will force exit the process with code 1.
  let credentialAccounts: CredentialAccountManager | undefined;
  let requestShutdown: (source: 'happyherd-app' | 'happy-cli' | 'os-signal' | 'exception', errorMessage?: string) => void;
  let resolvesWhenShutdownRequested = new Promise<({ source: 'happyherd-app' | 'happy-cli' | 'os-signal' | 'exception', errorMessage?: string })>((resolve) => {
    requestShutdown = (source, errorMessage) => {
      logger.debug(`[DAEMON RUN] Requesting shutdown (source: ${source}, errorMessage: ${errorMessage})`);

      // Fallback - in case startup malfunctions - we will force exit the process with code 1
      setTimeout(async () => {
        logger.debug('[DAEMON RUN] Startup malfunctioned, forcing exit with code 1');

        // Give time for logs to be flushed
        await new Promise(resolve => setTimeout(resolve, 100))

        process.exit(1);
      }, 10_000);

      // Start graceful shutdown
      resolve({ source, errorMessage });
    };
  });

  // Setup signal handlers
  process.on('SIGINT', () => {
    logger.debug('[DAEMON RUN] Received SIGINT');
    requestShutdown('os-signal');
  });

  process.on('SIGTERM', () => {
    logger.debug('[DAEMON RUN] Received SIGTERM');
    requestShutdown('os-signal');
  });

  process.on('uncaughtException', (error) => {
    logger.debug('[DAEMON RUN] FATAL: Uncaught exception', error);
    logger.debug(`[DAEMON RUN] Stack trace: ${error.stack}`);
    requestShutdown('exception', error.message);
  });

  process.on('unhandledRejection', (reason, promise) => {
    logger.debug('[DAEMON RUN] FATAL: Unhandled promise rejection', reason);
    logger.debug(`[DAEMON RUN] Rejected promise:`, promise);
    const error = reason instanceof Error ? reason : new Error(`Unhandled promise rejection: ${reason}`);
    logger.debug(`[DAEMON RUN] Stack trace: ${error.stack}`);
    requestShutdown('exception', error.message);
  });

  process.on('exit', (code) => {
    logger.debug(`[DAEMON RUN] Process exiting with code: ${code}`);
  });

  process.on('beforeExit', (code) => {
    logger.debug(`[DAEMON RUN] Process about to exit with code: ${code}`);
  });

  logger.debug('[DAEMON RUN] Starting daemon process...');
  logger.debugLargeJson('[DAEMON RUN] Environment', getEnvironmentInfo());

  // Check if already running
  // Check if running daemon version matches current CLI version
  const runningDaemonVersionMatches = await isDaemonRunningCurrentlyInstalledHappyHerdVersion();
  const handoffSessions = runningDaemonVersionMatches ? [] : await listDaemonSessions();
  if (!runningDaemonVersionMatches) {
    // Keep version handoff inside the detached daemon lifecycle. A host service
    // manager must not own this process tree because stopping that service can
    // terminate the Claude/Codex provider sessions the daemon only tracks.
    logger.debug('[DAEMON RUN] Daemon version mismatch detected, restarting daemon with current CLI version');
    await stopDaemon();
  } else {
    logger.debug('[DAEMON RUN] Daemon version matches, keeping existing daemon');
    console.log('Daemon already running with matching version');
    process.exit(0);
  }

  // Acquire exclusive lock (proves daemon is running)
  const daemonLockHandle = await acquireDaemonLock(5, 200);
  if (!daemonLockHandle) {
    logger.warn('[DAEMON RUN] Failed to acquire daemon lock; daemon startup did not complete');
    process.exit(1);
  }

  // At this point we should be safe to startup the daemon:
  // 1. Not have a stale daemon state
  // 2. Should not have another daemon process running

  try {
    // HappyHerd Agent is a machine-level service shared by the mobile app and
    // HappyHerd Terminal. Start it concurrently and keep this daemon boot path
    // independent from its install/download/network state.
    startHappyHerdTerminalDaemon();

    // Start caffeinate
    const caffeinateStarted = startCaffeinate();
    if (caffeinateStarted) {
      logger.debug('[DAEMON RUN] Sleep prevention enabled');
    }

    // Ensure auth and machine registration BEFORE anything else
    const { credentials, machineId } = await authAndSetupMachineIfNeeded();
    const api = await ApiClient.create(credentials);
    logger.debug('[DAEMON RUN] Auth and machine setup complete');

    // Setup state - key by PID
    const pidToTrackedSession = new Map<number, AutomationTrackedSession>();

    // Reconnect material is durable, but live process registration is not.
    // A session owns its own lifetime and re-registers with each daemon instance.
    const sessionIdToFinishedSession = new Map<string, AutomationTrackedSession>();
    const persisted = readPersistedSessions();
    const persistedSession = (sessionId: string): AutomationTrackedSession | undefined => {
      const saved = persisted[sessionId];
      if (!saved) return undefined;
      return trackedSessionWithAutomationProvenance({
        startedBy: 'persisted reconnect material',
        happySessionId: sessionId,
        happyherdSessionMetadataFromLocalWebhook: saved.metadata,
        encryption: {
          encryptionKey: decodeBase64(saved.encryptionKey),
          encryptionVariant: saved.encryptionVariant,
          seq: saved.seq,
          metadataVersion: saved.metadataVersion,
          agentStateVersion: saved.agentStateVersion,
        },
        pid: 0,
      }, saved.metadata);
    };
    for (const session of handoffSessions) {
      if (hasProviderProcessExited(session.pid)) continue;
      const reconnect = persistedSession(session.happySessionId);
      pidToTrackedSession.set(session.pid, trackedSessionWithAutomationProvenance({
        ...reconnect,
        startedBy: session.startedBy,
        happySessionId: session.happySessionId,
        pid: session.pid,
      }, reconnect?.happyherdSessionMetadataFromLocalWebhook));
    }
    if (handoffSessions.length > 0) {
      logger.debug(`[DAEMON RUN] Rebuilt the in-memory index for ${pidToTrackedSession.size} live sessions during handoff`);
    }

    const sessionProcessLifecycle = new SessionProcessLifecycle({
      trackedSessions: pidToTrackedSession,
      finishedSessions: sessionIdToFinishedSession,
      deactivateSession: (sessionId) => api.deactivateSession(sessionId),
      log: (message) => logger.debug(`[DAEMON RUN] ${message}`),
    });
    let automations: HappyHerdAutomationService | null = null;
    let automationReconcileRunning = false;
    const bootTimeMs = machineBootTimeMs(os.uptime(), Date.now());
    // Sessions started by a CLI without control tokens re-register without one,
    // within seconds of finding daemon.state.json. Open that only briefly.
    let legacyRegistrationOpenUntilMs = 0;
    let legacyRegistrationWindow: ReturnType<typeof setTimeout> | undefined;
    const admitLegacySessionRegistration = createLegacySessionRegistrationAdmission({
      storedSessions: persisted, bootTimeMs,
      daemonStartedAtMs: Date.now() - process.uptime() * 1000,
      isOpen: () => Date.now() < legacyRegistrationOpenUntilMs,
    });
    const stoppingPids = new Set<number>();
    const registeringPids = new Set<number>();
    type ResumeMilestone = {
      registration?: Promise<SpawnSessionResult>;
      native: Promise<boolean>;
      resolveNative: (success: boolean) => void;
      nativeId?: string;
      pid?: number;
    };
    const resumesInFlight = new Map<string, ResumeMilestone>();
    // A normal resume returns at registration, but rotation may join that same
    // child before or after registration and needs its later native receipt.
    const nativeResumes = new Map<string, ResumeMilestone>();
    // Keep a replacement attempt attached to its rotation even if that child
    // exits before the rotation's stop poll reaches resumeProvider.
    type RotationResume = {
      milestone?: ResumeMilestone;
      cancelWait?: boolean;
      pendingUserMessages: Set<Promise<void>>;
      userMessageAccepted?: boolean;
      userMessageFailed?: boolean;
    };
    const activeRotationResumes = new Map<string, RotationResume>();
    const cancelledResumes = new Set<string>();
    let recoverWaiting = async (_wait: ProviderAccountWait, _current: () => boolean): Promise<'accepted' | 'archived' | 'failed'> => 'failed';
    const accountWaits = new ProviderAccountWaits(join(configuration.happyHomeDir, 'provider-account-waits.json'), {
      isStored: (sessionId) => {
        const saved = persisted[sessionId] ?? readPersistedSessions({ throwOnError: true })[sessionId];
        if (saved) persisted[sessionId] = saved;
        return saved?.metadata.machineId === machineId;
      },
      select: (provider) => selectCredentialAccount(provider),
      recover: (wait, current) => recoverWaiting(wait, current),
      onError: (error) => logger.warn('[CREDENTIAL POOL] Failed to recover waiting session', error),
    });

    const onChildExited = async (pid: number): Promise<void> => {
      if (!hasProviderProcessExited(pid)) {
        logger.debug(`[DAEMON RUN] PID ${pid} has not been confirmed exited; keeping it active`);
        return;
      }
      const session = pidToTrackedSession.get(pid);
      if (!session) return;
      if (session.happySessionId) {
        const milestone = nativeResumes.get(session.happySessionId);
        if (milestone?.pid === pid) {
          milestone.resolveNative(false);
          nativeResumes.delete(session.happySessionId);
        }
      }
      stoppingPids.delete(pid);
      registeringPids.delete(pid);
      const exitedBeforeWebhook = pidToPreWebhookExitAwaiter.has(pid);
      try {
        await finalizeExitedAutomationSession(session);
      } catch (error) {
        logger.warn(`[AUTOMATIONS] Failed to reconcile exited provider PID ${pid}; the run remains active`, error);
      } finally {
        await sessionProcessLifecycle.recordExit(pid);
      }
      if (exitedBeforeWebhook) {
        const resolveEarlyExit = pidToPreWebhookExitAwaiter.get(pid);
        pidToPreWebhookExitAwaiter.delete(pid);
        resolveEarlyExit?.();
      }
    };

    // Session spawning awaiter system
    // A reconnecting provider can report its existing HappyHerd session before
    // the resumed backend has accepted a new launch receipt. Returning false
    // keeps the awaiter installed for the provider-ready webhook.
    const pidToAwaiter = new Map<number, (session: TrackedSession, nativeResumeId?: string) => boolean>();
    const pidToPreWebhookExitAwaiter = new Map<number, () => void>();

    // Helper functions
    const getCurrentChildren = () => Array.from(pidToTrackedSession.values());

    const sessionTransport = new SessionTransportRecovery({
      endpoint: configuration.serverUrl,
      owner: (sessionId) => {
        const owners = getCurrentChildren().filter((session) => (
          session.happySessionId === sessionId && !stoppingPids.has(session.pid)
        ));
        if (owners.length !== 1) return undefined;
        const owner = owners[0];
        return { pid: owner.pid, running: !hasProviderProcessExited(owner.pid), isSuperSession: owner.happyherdSessionMetadataFromLocalWebhook?.isSuperSession === true };
      },
    });

    // Handle webhook from happyherd session reporting itself
    const onHappyHerdSessionWebhook = (sessionId: string, sessionMetadata: Metadata, encryption?: SessionEncryptionData, nativeResumeId?: string, nativeResumeFailed?: boolean) => {
      logger.debugLargeJson(`[DAEMON RUN] Session reported`, sessionMetadata);

      const pid = sessionMetadata.hostPid;
      if (!pid) {
        logger.debug(`[DAEMON RUN] Session webhook missing hostPid for sessionId: ${sessionId}`);
        return;
      }

      // Registration cannot replace another live owner, or repurpose a child
      // reserved for a different reconnect target.
      const reserved = pidToTrackedSession.get(pid);
      if (reserved?.happySessionId && reserved.happySessionId !== sessionId) return;
      if ([...pidToTrackedSession.values()].some((candidate) =>
        candidate.pid !== pid && candidate.happySessionId === sessionId
        && !hasProviderProcessExited(candidate.pid))) return;
      if (stoppingPids.has(pid)) return;

      const currentMetadata = reserved?.happyherdSessionMetadataFromLocalWebhook;
      if (reserved?.happySessionId === sessionId
        && currentMetadata?.providerAccountId
        && currentMetadata.providerAccountId === sessionMetadata.providerAccountId
        && typeof currentMetadata.providerAccountCredentialVersion === 'number'
        && typeof sessionMetadata.providerAccountCredentialVersion === 'number'
        && currentMetadata.providerAccountCredentialVersion > sessionMetadata.providerAccountCredentialVersion) {
        sessionMetadata = { ...sessionMetadata, providerAccountCredentialVersion: currentMetadata.providerAccountCredentialVersion };
      }

      const nativeMilestone = nativeResumes.get(sessionId);
      if (nativeMilestone?.pid === pid && nativeResumeId === nativeMilestone.nativeId) {
        nativeMilestone.resolveNative(!nativeResumeFailed);
      }
      // A cancelled native restore is a milestone failure, not a new session
      // registration; keep the existing tracked metadata and watcher intact.
      if (nativeResumeFailed) return;

      logger.debug(`[DAEMON RUN] Session webhook: ${sessionId}, PID: ${pid}, started by: ${sessionMetadata.startedBy || 'unknown'}, hasEncryption: ${!!encryption}`);
      logger.debug(`[DAEMON RUN] Current tracked sessions before webhook: ${Array.from(pidToTrackedSession.keys()).join(', ')}`);

      // Track immediately, but HTTP success waits for the shared durable save.
      let registrationSaved: Promise<void> | undefined;
      if (encryption) {
        const savedSession: PersistedSession = {
          encryptionKey: encodeBase64(encryption.encryptionKey),
          encryptionVariant: encryption.encryptionVariant,
          seq: encryption.seq,
          metadataVersion: encryption.metadataVersion,
          agentStateVersion: encryption.agentStateVersion,
          metadata: sessionMetadata,
          savedAt: Date.now(),
        };
        registrationSaved = persistSessionRegistration(sessionId, savedSession, bootTimeMs);
        persisted[sessionId] = savedSession;
      }

      // Check if we already have this PID (daemon-spawned)
      const existingSession = pidToTrackedSession.get(pid);
      const hadPendingSpawnAwaiter = pidToAwaiter.has(pid);
      if (!hadPendingSpawnAwaiter) registeringPids.delete(pid);

      if (existingSession) {
        // Refresh either a daemon-spawned session or a session carried across
        // daemon handoff. The provider remains authoritative for its lifetime.
        existingSession.happySessionId = sessionId;
        existingSession.happyherdSessionMetadataFromLocalWebhook = sessionMetadata;
        if (encryption) existingSession.encryption = encryption;
        existingSession.automationId ??= sessionMetadata.automationId;
        existingSession.automationRunId ??= sessionMetadata.automationRunId;
        logger.debug(`[DAEMON RUN] Updated daemon-spawned session ${sessionId} with metadata`);

        // Resolve any awaiter for this PID
        const awaiter = existingSession.startedBy === 'daemon' ? pidToAwaiter.get(pid) : undefined;
        if (awaiter) {
          if (awaiter(existingSession, nativeResumeId)) {
            registeringPids.delete(pid);
            pidToAwaiter.delete(pid);
            logger.debug(`[DAEMON RUN] Resolved session awaiter for PID ${pid}`);
          } else {
            logger.debug(`[DAEMON RUN] Session PID ${pid} registered before its target launch receipt was ready`);
          }
        }
      } else if (!existingSession) {
        // New session started externally
        const trackedSession = trackedSessionWithAutomationProvenance({
          startedBy: 'happyherd directly - likely by user from terminal',
          happySessionId: sessionId,
          happyherdSessionMetadataFromLocalWebhook: sessionMetadata,
          encryption,
          pid
        }, sessionMetadata);
        pidToTrackedSession.set(pid, trackedSession);
        logger.debug(`[DAEMON RUN] Registered externally-started session ${sessionId}`);
      }
      const registeredSession = pidToTrackedSession.get(pid);
      if (!hadPendingSpawnAwaiter
        && automations
        && registeredSession
        && automationWebhookMatchesTrackedSession(registeredSession, sessionMetadata)) {
        void automations.confirmRunStarted({
          automationId: registeredSession.automationId!,
          runId: registeredSession.automationRunId!,
          sessionId,
        }).then(() => reconcileAutomationRuns()).catch((error) => {
          logger.warn(`[AUTOMATIONS] Refused late session registration ${sessionId}`, error);
        });
      }
      setTimeout(() => {
        void reconcileAutomationRuns().catch((error) => {
          logger.warn('[AUTOMATIONS] Failed to reconcile after session registration', error);
        });
      }, 0).unref?.();
      return registrationSaved;
    };

    // Spawn a new session (sessionId reserved for future --resume functionality)
    const spawnSession = async (options: SpawnSessionOptions): Promise<SpawnSessionResult> => {
      logger.debugLargeJson('[DAEMON RUN] Spawning session', options.automation
        ? {
          ...options,
          automation: {
            id: options.automation.id,
            runId: options.automation.runId,
            kind: options.automation.kind,
            instructionLength: options.automation.instruction.length,
          },
        }
        : options);

      let providerLaunchAttempted = false;
      let contextBundle: Awaited<ReturnType<typeof prepareCommanderContext>>;
      try {
        contextBundle = await prepareCommanderContext(options.commanderId, options.directory);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        logger.debug('[DAEMON RUN] Failed to prepare session context:', error);
        return {
          type: 'error',
          errorMessage: `Failed to spawn session: ${errorMessage}`,
          retrySafe: true,
        };
      }
      // Commander workspace is the picker's default, not authority to replace
      // the directory the user actually selected for this session. Keeping the
      // spawn cwd and the closest project guide on the same requested path
      // prevents a valid Commander identity from loading guidance for one
      // project while operating in another.
      const directory = options.directory;
      const { sessionId, machineId, approvedNewDirectoryCreation = true } = options;
      let directoryCreated = false;

      try {
        await fs.access(directory);
        logger.debug(`[DAEMON RUN] Directory exists: ${directory}`);
      } catch (error) {
        logger.debug(`[DAEMON RUN] Directory doesn't exist, creating: ${directory}`);

        // Check if directory creation is approved
        if (!approvedNewDirectoryCreation) {
          logger.debug(`[DAEMON RUN] Directory creation not approved for: ${directory}`);
          return {
            type: 'requestToApproveDirectoryCreation',
            directory
          };
        }

        try {
          await fs.mkdir(directory, { recursive: true });
          logger.debug(`[DAEMON RUN] Successfully created directory: ${directory}`);
          directoryCreated = true;
        } catch (mkdirError: any) {
          let errorMessage = `Unable to create directory at '${directory}'. `;

          // Provide more helpful error messages based on the error code
          if (mkdirError.code === 'EACCES') {
            errorMessage += `Permission denied. You don't have write access to create a folder at this location. Try using a different path or check your permissions.`;
          } else if (mkdirError.code === 'ENOTDIR') {
            errorMessage += `A file already exists at this path or in the parent path. Cannot create a directory here. Please choose a different location.`;
          } else if (mkdirError.code === 'ENOSPC') {
            errorMessage += `No space left on device. Your disk is full. Please free up some space and try again.`;
          } else if (mkdirError.code === 'EROFS') {
            errorMessage += `The file system is read-only. Cannot create directories here. Please choose a writable location.`;
          } else {
            errorMessage += `System error: ${mkdirError.message || mkdirError}. Please verify the path is valid and you have the necessary permissions.`;
          }

          logger.debug(`[DAEMON RUN] Directory creation failed: ${errorMessage}`);
          return {
            type: 'error',
            errorMessage,
            retrySafe: true,
          };
        }
      }

      try {

        // Build environment variables for session spawning
        // Authentication tokens are resolved here

        // Resolve authentication token if provided
        const authEnv: Record<string, string> = {};
        const credentialProvider = credentialProviderForAgent(options.agent);
        const preserveUnmanagedCodexHome = options.agent === 'codex'
          && options.providerAccount === null;
        const credentialResolution = credentialProvider && !preserveUnmanagedCodexHome
          ? await resolveCredentialAccountEnvironment(
            credentialProvider,
            options.providerAccount ? { preferred: options.providerAccount } : {},
          )
          : { selection: { type: 'unconfigured' as const }, env: {} };
        if (credentialResolution.selection.type === 'all-limited') {
          return {
            type: 'error',
            errorMessage: `All ${credentialProvider} accounts are limited until ${new Date(credentialResolution.selection.limitedUntil).toISOString()}.`,
            retrySafe: true,
          };
        }
        Object.assign(authEnv, credentialResolution.env);
        if (options.agent === 'codex' && options.codexHome) {
          authEnv.CODEX_HOME = options.codexHome;
        }
        if (
          options.token
          && !preserveUnmanagedCodexHome
          && credentialResolution.selection.type === 'unconfigured'
        ) {
          if (options.agent === 'codex') {

            // Create a temporary directory for Codex
            const codexHomeDir = tmp.dirSync();

            // Write the token to the temporary directory
            await fs.writeFile(join(codexHomeDir.name, 'auth.json'), options.token);

            // Set the environment variable for Codex
            authEnv.CODEX_HOME = codexHomeDir.name;
          } else if (options.agent !== 'grok') { // Existing non-Grok providers retain their current token behavior.
            authEnv.CLAUDE_CODE_OAUTH_TOKEN = options.token;
          }
        }

        const automationBootstrap = options.automation
          ? await prepareAutomationBootstrap({
            schemaVersion: 1,
            automationId: options.automation.id,
            runId: options.automation.runId,
            kind: options.automation.kind,
            instruction: options.automation.instruction,
          })
          : null;
        let extraEnv: Record<string, string> = {
          ...authEnv,
          ...contextEnvironment(contextBundle),
          ...sanitizeSessionEnvironment(options.environmentVariables ?? {}),
          ...happyHerdAgentSessionRuntimeEnvironment(options.agentRuntimeContext),
          ...(automationBootstrap ? automationBootstrapEnvironment(automationBootstrap) : {}),
          ...machineSessionSettingsEnvironment(options.effectiveSettings),
        };
        if (options.parentSessionId) {
          extraEnv.HAPPYHERD_FORKED_FROM_SESSION_ID = options.parentSessionId;
        }
        if (options.forkedFromMessageId) {
          extraEnv.HAPPYHERD_FORKED_FROM_MESSAGE_ID = options.forkedFromMessageId;
        }
        if (options.continuedFromSessionId) {
          extraEnv.HAPPYHERD_CONTINUED_FROM_SESSION_ID = options.continuedFromSessionId;
        }
        if (options.orchestratorSessionId) {
          extraEnv.HAPPYHERD_ORCHESTRATOR_SESSION_ID = options.orchestratorSessionId;
        }
        if (options.isSideChat) {
          extraEnv.HAPPYHERD_SIDE_CHAT = '1';
        }
        if (options.isSuperSession) {
          extraEnv.HAPPYHERD_SUPER_SESSION = '1';
        }
        // For fork: spawned HappyHerd CLI needs to know which Claude JSONL to
        // backfill into the fresh HappyHerd session row. Without this, the
        // SDK reads the JSONL silently as context but never re-emits the
        // historical messages, so the app shows an empty chat.
        if (options.resumeClaudeSessionId) {
          extraEnv.HAPPYHERD_FORK_CLAUDE_SESSION_ID = options.resumeClaudeSessionId;
        }
        if (options.resumeCodexThreadId) {
          extraEnv.HAPPYHERD_FORK_CODEX_THREAD_ID = options.resumeCodexThreadId;
        }
        logger.debug(`[DAEMON RUN] Environment variable keys (before expansion) (${Object.keys(extraEnv).length}): ${Object.keys(extraEnv).join(', ')}`);

        // Expand ${VAR} references from the sanitized daemon environment.
        // This ensures variable substitution works in both tmux and non-tmux modes
        // Example: ANTHROPIC_AUTH_TOKEN="${Z_AI_AUTH_TOKEN}" → ANTHROPIC_AUTH_TOKEN="sk-real-key"
        extraEnv = expandEnvironmentVariables(extraEnv, ambientEnvironment);
        logger.debug(`[DAEMON RUN] After variable expansion: ${Object.keys(extraEnv).join(', ')}`);

        // Fail fast if any passed-through environment variable still contains an
        // unresolved ${VAR} reference after expansion.
        const unresolvedEnvEntries = Object.entries(extraEnv).flatMap(([key, value]) => {
          if (typeof value !== 'string' || !value.includes('${')) {
            return [];
          }

          const unresolvedMatch = value.match(/\$\{([^}]+)\}/);
          if (!unresolvedMatch) {
            return [];
          }

          const expression = unresolvedMatch[1];
          const defaultSeparatorIndex = expression.indexOf(':-');
          const missingVar = defaultSeparatorIndex === -1
            ? expression
            : expression.slice(0, defaultSeparatorIndex);

          return [`${key} references \${${missingVar}} which is not defined`];
        });

        if (unresolvedEnvEntries.length > 0) {
          const errorMessage = `Session environment is invalid - environment variables not found in daemon: ${unresolvedEnvEntries.join('; ')}. ` +
            `Ensure these variables are set in the daemon's environment before starting sessions.`;
          logger.warn(`[DAEMON RUN] ${errorMessage}`);
          return {
            type: 'error',
            errorMessage,
            retrySafe: true,
          };
        }

        // Only probe tmux for an explicitly requested session. list-sessions
        // contacts the user's tmux socket, even for ordinary process spawns.
        // An empty string requests the current/most recent session.
        const tmuxSessionName = extraEnv.TMUX_SESSION_NAME;
        let useTmux = !options.automation && tmuxSessionName !== undefined && await isTmuxAvailable();
        if (useTmux && tmuxSessionName !== undefined) {
          // Try to spawn in tmux session
          const sessionDesc = tmuxSessionName || 'current/most recent session';
          logger.debug(`[DAEMON RUN] Attempting to spawn session in tmux: ${sessionDesc}`);

          const tmux = getTmuxUtilities(tmuxSessionName);

          // Construct command for the CLI
          const cliPath = join(projectPath(), 'dist', 'index.mjs');
          const agent = resolveDaemonAgentCommand(options.agent);
          if (!agent) {
            return {
              type: 'error',
              errorMessage: `Unsupported agent type: '${options.agent}'. Please update your CLI to the latest version.`,
              retrySafe: true,
            };
          }
          const resumeId = agent === 'claude'
            ? options.resumeClaudeSessionId
            : (agent === 'codex' ? options.resumeCodexThreadId : undefined);
          const resumeFragment = resumeId
            ? ` --resume ${shellescape(resumeId)}`
            : '';
          const launchArgs = [
            agent,
            '--happyherd-starting-mode', 'remote',
            '--started-by', 'daemon',
          ];
          appendDaemonSpawnModeArgs(launchArgs, options, agent);
          const modeFragment = launchArgs.map(shellescape).join(' ');
          const fullCommand = `node --no-warnings --no-deprecation ${shellescape(cliPath)} ${modeFragment}${resumeFragment}`;
          const sanitizedTmuxCommand = wrapTmuxCommandWithSessionEnvironmentSanitizer(fullCommand, extraEnv);

          // Spawn in tmux with environment variables.
          // IMPORTANT: Pass the complete safe environment (ambient + extraEnv) because:
          // 1. tmux sessions need daemon's expanded auth variables (e.g., ANTHROPIC_AUTH_TOKEN)
          // 2. regular spawning uses the same clean environment
          // 3. tmux needs explicit -e values, and the command unsets omitted
          //    session variables that could otherwise survive in its server environment
          const windowName = `happyherd-${Date.now()}-${agent}`;
          const tmuxEnv: Record<string, string> = {};

          // Add all safe daemon environment variables (filtering out undefined)
          for (const [key, value] of Object.entries(buildSessionChildEnvironment(ambientEnvironment, extraEnv))) {
            if (value !== undefined) {
              tmuxEnv[key] = value;
            }
          }

          providerLaunchAttempted = true;
          const tmuxResult = await tmux.spawnInTmux([sanitizedTmuxCommand], {
            sessionName: tmuxSessionName,
            windowName: windowName,
            cwd: directory
          }, tmuxEnv);  // Pass complete environment for tmux session

          if (tmuxResult.success) {
            logger.debug(`[DAEMON RUN] Successfully spawned in tmux session: ${tmuxResult.sessionId}, PID: ${tmuxResult.pid}`);

            // Validate we got a PID from tmux
            if (!tmuxResult.pid) {
              throw new Error('Tmux window created but no PID returned');
            }

            // Create a tracked session for tmux windows - now we have the real PID!
            const trackedSession: AutomationTrackedSession = {
              startedBy: 'daemon',
              automationId: options.automation?.id,
              automationRunId: options.automation?.runId,
              pid: tmuxResult.pid, // Real PID from tmux -P flag
              tmuxSessionId: tmuxResult.sessionId,
              directoryCreated,
              message: directoryCreated
                ? `The path '${directory}' did not exist. We created a new folder and spawned a new session in tmux session '${tmuxSessionName}'. Use 'tmux attach -t ${tmuxSessionName}' to view the session.`
                : `Spawned new session in tmux session '${tmuxSessionName}'. Use 'tmux attach -t ${tmuxSessionName}' to view the session.`
            };

            // Add to tracking map so webhook can find it later
            pidToTrackedSession.set(tmuxResult.pid, trackedSession);

            // Wait for webhook to populate session with happySessionId (exact same as regular flow)
            logger.debug(`[DAEMON RUN] Waiting for session webhook for PID ${tmuxResult.pid} (tmux)`);

            return new Promise((resolve) => {
              // Set timeout for webhook (same as regular flow)
              const timeout = setTimeout(() => {
                pidToAwaiter.delete(tmuxResult.pid!);
                logger.debug(`[DAEMON RUN] Session webhook timeout for PID ${tmuxResult.pid} (tmux)`);
                resolve({
                  type: 'error',
                  errorMessage: `Session webhook timeout for PID ${tmuxResult.pid} (tmux)`
                });
              }, 15_000); // Same timeout as regular sessions

              // Register awaiter for tmux session (exact same as regular flow)
              pidToAwaiter.set(tmuxResult.pid!, (completedSession) => {
                clearTimeout(timeout);
                logger.debug(`[DAEMON RUN] Session ${completedSession.happySessionId} fully spawned with webhook (tmux)`);
                if (!persistedMachineSessionSettingsMatch(
                  completedSession.happyherdSessionMetadataFromLocalWebhook,
                  options.effectiveSettings,
                )) {
                  resolve({
                    type: 'error',
                    errorMessage: `Session ${completedSession.happySessionId} did not persist the target daemon's effective settings`,
                  });
                  return true;
                }
                resolve({
                  type: 'success',
                  sessionId: completedSession.happySessionId!,
                  ...(options.effectiveSettings ? { settings: options.effectiveSettings } : {}),
                });
                return true;
              });
            });
          } else {
            logger.debug(`[DAEMON RUN] Failed to spawn in tmux: ${tmuxResult.error}, falling back to regular spawning`);
            useTmux = false;
          }
        }

        // Regular process spawning (fallback or if tmux not available)
        if (!useTmux) {
          logger.debug(`[DAEMON RUN] Using regular process spawning`);

          // Construct arguments for the CLI - support claude, codex, and gemini
          const agentCommand = resolveDaemonAgentCommand(options.agent);
          if (!agentCommand) {
            return {
              type: 'error',
              errorMessage: `Unsupported agent type: '${options.agent}'. Please update your CLI to the latest version.`,
              retrySafe: true,
            };
          }
          const args = [
            agentCommand,
            '--happyherd-starting-mode', 'remote',
            '--started-by', 'daemon'
          ];
          appendDaemonSpawnModeArgs(args, options, agentCommand);

          // Resume ids attach the new HappyHerd session to a pre-existing provider
          // conversation created by the fork / duplicate RPC.
          if (options.resumeClaudeSessionId && agentCommand === 'claude') {
            args.push('--resume', options.resumeClaudeSessionId);
          }
          if (options.resumeCodexThreadId && agentCommand === 'codex') {
            args.push('--resume', options.resumeCodexThreadId);
          }

          // TODO: In future, sessionId could be used with --resume to continue existing sessions
          // For now, we ignore it - each spawn creates a new session
          const childEnvironment = buildSessionChildEnvironment(ambientEnvironment, extraEnv);
          providerLaunchAttempted = true;
          return spawnTrackedHappyHerdProcess({
            args,
            cwd: directory,
            env: childEnvironment,
            directoryCreated,
            message: directoryCreated ? `The path '${directory}' did not exist. We created a new folder and spawned a new session there.` : undefined,
            automation: options.automation
              ? { id: options.automation.id, runId: options.automation.runId }
              : undefined,
            settings: options.effectiveSettings,
          });
        }

        // This should never be reached, but TypeScript requires a return statement
        return {
          type: 'error',
          errorMessage: 'Unexpected error in session spawning'
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        logger.debug('[DAEMON RUN] Failed to spawn session:', error);
        return {
          type: 'error',
          errorMessage: `Failed to spawn session: ${errorMessage}`,
          ...(providerLaunchAttempted ? {} : { retrySafe: true }),
        };
      }
    };

    const spawnTrackedHappyHerdProcess = ({
      args,
      cwd,
      env,
      directoryCreated = false,
      message,
      automation,
      settings,
      deferSettingsReceipt = false,
      nativeResumeId,
      resumeMilestone,
      reconnect,
    }: {
      args: string[];
      cwd: string;
      env: NodeJS.ProcessEnv;
      directoryCreated?: boolean;
      message?: string;
      automation?: { id: string; runId: string };
      settings?: HappyHerdMachineSessionSettings;
      deferSettingsReceipt?: boolean;
      nativeResumeId?: string;
      resumeMilestone?: ResumeMilestone;
      reconnect?: { happySessionId: string; happyherdSessionMetadataFromLocalWebhook: Metadata; encryption: SessionEncryptionData };
    }): Promise<SpawnSessionResult> => {
      const happyherdProcess = spawnHappyHerdCLI(args, {
        cwd,
        detached: true,
        stdio: 'ignore',
        env,
      });

      if (!happyherdProcess.pid) {
        logger.debug('[DAEMON RUN] Failed to spawn process - no PID returned');
        return Promise.resolve({
          type: 'error',
          errorMessage: 'Failed to spawn HappyHerd process - no PID returned',
          retrySafe: true,
        });
      }

      if (resumeMilestone && nativeResumeId && reconnect) {
        resumeMilestone.pid = happyherdProcess.pid;
        resumeMilestone.nativeId = nativeResumeId;
        nativeResumes.set(reconnect.happySessionId, resumeMilestone);
        const rotation = activeRotationResumes.get(reconnect.happySessionId);
        if (rotation && !rotation.milestone) rotation.milestone = resumeMilestone;
      }

      logger.debug(`[DAEMON RUN] Spawned process with PID ${happyherdProcess.pid}`);

      const trackedSession: AutomationTrackedSession = {
        startedBy: 'daemon',
        automationId: automation?.id,
        automationRunId: automation?.runId,
        pid: happyherdProcess.pid,
        childProcess: happyherdProcess,
        directoryCreated,
        message,
        ...reconnect,
      };

      pidToTrackedSession.set(happyherdProcess.pid, trackedSession);
      if (reconnect) registeringPids.add(happyherdProcess.pid);

      happyherdProcess.on('exit', (code, signal) => {
        logger.debug(`[DAEMON RUN] Child PID ${happyherdProcess.pid} exited with code ${code}, signal ${signal}`);
        if (happyherdProcess.pid) {
          void onChildExited(happyherdProcess.pid);
        }
      });

      happyherdProcess.on('error', (error) => {
        logger.debug(`[DAEMON RUN] Child process error:`, error);
        if (happyherdProcess.pid && hasProviderProcessExited(happyherdProcess.pid)) {
          void onChildExited(happyherdProcess.pid);
        } else if (happyherdProcess.pid) {
          logger.debug(`[DAEMON RUN] Child PID ${happyherdProcess.pid} still exists after process error; keeping session active`);
        }
      });

      logger.debug(`[DAEMON RUN] Waiting for session webhook for PID ${happyherdProcess.pid}`);

      return new Promise((resolve) => {
        let settled = false;
        const timeout = setTimeout(() => {
          if (settled) return;
          settled = true;
          pidToAwaiter.delete(happyherdProcess.pid!);
          pidToPreWebhookExitAwaiter.delete(happyherdProcess.pid!);
          logger.debug(`[DAEMON RUN] Session webhook timeout for PID ${happyherdProcess.pid}`);
          resolve({
            type: 'error',
            errorMessage: `Session webhook timeout for PID ${happyherdProcess.pid}`
          });
        }, 15_000);

        if (automation || reconnect) {
          pidToPreWebhookExitAwaiter.set(happyherdProcess.pid!, () => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            pidToAwaiter.delete(happyherdProcess.pid!);
            resolve({
              type: 'error',
              errorMessage: `Provider PID ${happyherdProcess.pid} exited before registering a HappyHerd session`,
            });
          });
        }

        pidToAwaiter.set(happyherdProcess.pid!, (completedSession) => {
          if (settled) return true;
          logger.debug(`[DAEMON RUN] Session ${completedSession.happySessionId} fully spawned with webhook`);
          if (!persistedMachineSessionSettingsMatch(
            completedSession.happyherdSessionMetadataFromLocalWebhook,
            settings,
          )) {
            if (deferSettingsReceipt) return false;
            settled = true;
            clearTimeout(timeout);
            pidToPreWebhookExitAwaiter.delete(happyherdProcess.pid!);
            resolve({
              type: 'error',
              errorMessage: `Session ${completedSession.happySessionId} did not persist the target daemon's effective settings`,
            });
            return true;
          }
          settled = true;
          clearTimeout(timeout);
          pidToPreWebhookExitAwaiter.delete(happyherdProcess.pid!);
          resolve({
            type: 'success',
            sessionId: completedSession.happySessionId!,
            ...(settings ? { settings } : {}),
          });
          if (automation) {
            setTimeout(() => {
              void reconcileAutomationRuns().catch((error) => {
                logger.warn('[AUTOMATIONS] Failed to reconcile new automation run', error);
              });
            }, 0).unref?.();
          }
          return true;
        });
      });
    };

    const findTrackedSessionById = (happySessionId: string): TrackedSession | undefined => {
      for (const session of pidToTrackedSession.values()) {
        if (session.happySessionId === happySessionId) return session;
      }
      return sessionIdToFinishedSession.get(happySessionId) ?? persistedSession(happySessionId);
    };

    const fetchServerSessionMetadata = async (sessionId: string, encryptionKey: Uint8Array, encryptionVariant: 'legacy' | 'dataKey'): Promise<Metadata | null> => {
      try {
        const [matched] = await loadSessionRecords(credentials.token, {
          exactId: sessionId,
          timeout: 10_000,
        });
        if (!matched) return null;
        const decrypted = decrypt(encryptionKey, encryptionVariant, decodeBase64(matched.metadata));
        return decrypted as Metadata | null;
      } catch (error) {
        logger.debug(`[DAEMON RUN] Failed to fetch session metadata from server: ${error instanceof Error ? error.message : error}`);
        return null;
      }
    };

    async function finalizeExitedAutomationSession(session: AutomationTrackedSession): Promise<void> {
      if (!automations || !session.automationId || !session.automationRunId) return;
      // Rotation stops one provider to replace it in the same run. Both exit
      // callbacks and periodic reconciliation must wait for that handoff.
      if (session.happySessionId && activeRotationResumes.has(session.happySessionId)) return;
      if (!session.happySessionId) {
        await automations.confirmRunDidNotStart({
          automationId: session.automationId,
          runId: session.automationRunId,
          message: `Provider PID ${session.pid} exited before registering a HappyHerd session.`,
        });
        return;
      }
      if ([...pidToTrackedSession.values()].some((candidate) => (
        candidate.happySessionId === session.happySessionId && !hasProviderProcessExited(candidate.pid)
      ))) return;
      const run = (await automations.listActiveRuns()).find((candidate) => (
        candidate.automationId === session.automationId
        && candidate.id === session.automationRunId
        && candidate.sessionId === session.happySessionId
      ));
      if (!run) return;
      if (!hasProviderProcessExited(session.pid)) return;

      const localMetadata = session.happyherdSessionMetadataFromLocalWebhook;
      if (!automationSessionMatchesRun(run, session, localMetadata)) {
        logger.warn(`[AUTOMATIONS] Refusing to close run ${run.id}: tracked session provenance does not match`);
        return;
      }

      if (!session.encryption) {
        await automations.confirmRunTermination({
          automationId: run.automationId,
          runId: run.id,
          sessionId: run.sessionId!,
          status: 'failed',
          message: 'Provider exited without the encryption metadata required to read its one-shot outcome.',
        });
        return;
      }
      const freshMetadata = await fetchServerSessionMetadata(
        session.happySessionId,
        session.encryption.encryptionKey,
        session.encryption.encryptionVariant,
      );
      if (!freshMetadata) {
        logger.warn(`[AUTOMATIONS] Run ${run.id} exited while its server metadata was unavailable; keeping it active for retry`);
        return;
      }
      const outcome = resolveExitedAutomationProviderOutcome(run, session, freshMetadata);
      session.happyherdSessionMetadataFromLocalWebhook = freshMetadata;
      await automations.confirmRunTermination({
        automationId: run.automationId,
        runId: run.id,
        sessionId: run.sessionId!,
        status: outcome.status,
        message: outcome.message,
      });
    }

    const findExactTrackedAutomationSession = (
      run: HappyHerdAutomationRun,
    ): AutomationTrackedSession | undefined => [...pidToTrackedSession.values()]
      .find((session) => automationSessionMatchesRun(run, session));

    async function reconcileAutomationRuns(): Promise<void> {
      if (!automations || automationReconcileRunning) return;
      automationReconcileRunning = true;
      try {
        const activeRuns = await automations.listActiveRuns();

        for (const run of activeRuns) {
          if (run.status !== 'started' || !run.sessionId) continue;
          let session = findExactTrackedAutomationSession(run);
          if (!session) {
            const reconnect = persistedSession(run.sessionId);
            const metadata = reconnect?.happyherdSessionMetadataFromLocalWebhook;
            const pid = metadata?.hostPid;
            if (reconnect && pid && pid > 0) {
              const candidate = trackedSessionWithAutomationProvenance({ ...reconnect, pid }, metadata);
              const occupied = pidToTrackedSession.get(pid);
              if ((!occupied || occupied.happySessionId === run.sessionId)
                && automationSessionMatchesRun(run, candidate, metadata)) {
                if (hasProviderProcessExited(pid)) {
                  // Persisted metadata is sufficient to reconcile a process
                  // already proven gone. A live process re-registers with this
                  // daemon (or arrives through handoff) before normal exit
                  // reconciliation can use it.
                  session = candidate;
                }
              }
            }
          }
          if (!session) continue;
          if (hasProviderProcessExited(session.pid)) {
            await finalizeExitedAutomationSession(session);
          }
        }
      } finally {
        automationReconcileRunning = false;
      }
    }

    type DaemonResumeSessionOptions = {
      model?: string;
      effortLevel?: string;
      permissionMode?: string;
      agentRuntimeContext?: unknown;
      replayQueueMessageId?: string;
      /** Rotation waits for the provider to restore its retained native conversation. */
      waitForNativeResume?: boolean;
      /** Replacement started while this rotation was stopping its old child. */
      coalescedResume?: ResumeMilestone;
      /** Side-chat-only fresh provider restart attached to the same encrypted HappyHerd session. */
      freshSideChatProvider?: FreshSideChatResumeProvider;
      /** Daemon-only receipt selected by the Grok permission transition RPC. */
      grokPermissionTransitionSettings?: HappyHerdMachineSessionSettings;
      preserveAccountWait?: boolean;
      rotationResume?: boolean;
    };

    const resumeSession = (
      happySessionId: string,
      options?: DaemonResumeSessionOptions,
    ): Promise<SpawnSessionResult> => {
      if (!options?.preserveAccountWait) {
        accountWaits.cancel(happySessionId);
        if (!options?.rotationResume) {
          const rotation = activeRotationResumes.get(happySessionId);
          if (rotation) rotation.cancelWait = true;
        }
      }
      const waitForNative = (milestone: ResumeMilestone): Promise<SpawnSessionResult> =>
        milestone.registration!.then(async (registered) => {
          if (registered.type !== 'success') return registered;
          const unavailable = () => milestone.pid !== undefined
            && (stoppingPids.has(milestone.pid) || hasProviderProcessExited(milestone.pid));
          if (!unavailable() && await milestone.native && !unavailable()) return registered;
          return { type: 'error', errorMessage: `Provider native resume failed for session ${happySessionId}` };
        });
      if (options?.waitForNativeResume && options.coalescedResume) return waitForNative(options.coalescedResume);
      const pending = resumesInFlight.get(happySessionId);
      if (pending) return options?.waitForNativeResume ? waitForNative(pending) : pending.registration!;
      const existing = nativeResumes.get(happySessionId);
      if (options?.waitForNativeResume && existing?.pid && !hasProviderProcessExited(existing.pid)) {
        return waitForNative(existing);
      }
      let resolveNative!: (success: boolean) => void;
      const milestone: ResumeMilestone = {
        native: new Promise<boolean>((resolve) => { resolveNative = resolve; }),
        resolveNative: (success) => resolveNative(success),
      };
      resumesInFlight.set(happySessionId, milestone);
      const attempt = resumeSessionAttempt(happySessionId, options, milestone).then((result) => {
        if (result.type !== 'success' || !milestone.nativeId) milestone.resolveNative(result.type === 'success');
        return result;
      }).finally(() => {
        if (resumesInFlight.get(happySessionId) === milestone) resumesInFlight.delete(happySessionId);
        cancelledResumes.delete(happySessionId);
      });
      milestone.registration = attempt;
      return options?.waitForNativeResume ? waitForNative(milestone) : attempt;
    };

    const resumeConflict = (sessionId: string, saved: PersistedSession | undefined): SpawnSessionResult | undefined => {
      for (const [pid, session] of pidToTrackedSession) {
        if (session.happySessionId !== sessionId) continue;
        // Exit/deactivation remains owned by the existing lifecycle, including
        // its async reconciliation. Until it completes retain the reservation.
        if (hasProviderProcessExited(pid)) {
          void onChildExited(pid);
          return { type: 'error', errorMessage: `Session ${sessionId} is finishing its previous process. Try again.` };
        }
        if (stoppingPids.has(pid) || registeringPids.has(pid)) {
          return { type: 'error', errorMessage: `Session ${sessionId} is still starting or stopping. Try again after its process settles.` };
        }
        return { type: 'error', errorMessage: `Session ${sessionId} is already running with PID ${pid}.` };
      }
      const finished = sessionIdToFinishedSession.get(sessionId);
      const confirmedFinished = finished && saved?.metadata?.hostPid === finished.pid;
      if (!confirmedFinished && hasPersistedProcessConflict(saved, bootTimeMs)) {
        return { type: 'error', errorMessage: `Session ${sessionId} may still have a running process from a previous daemon. Wait for it to exit or register before retrying.` };
      }
      return undefined;
    };

    const resumeSessionAttempt = async (
      happySessionId: string,
      options?: DaemonResumeSessionOptions,
      resumeMilestone?: ResumeMilestone,
    ): Promise<SpawnSessionResult> => {
      try {
        // Capture the local PID provenance before refreshing metadata. A server
        // snapshot cannot make a pre-boot PID current by changing savedAt.
        const savedOwner = readPersistedSessions()[happySessionId];
        const conflict = resumeConflict(happySessionId, savedOwner);
        if (conflict) return conflict;
        let resolvedSessionId = happySessionId;
        let tracked = findTrackedSessionById(happySessionId);
        if (!tracked) {
          const recovered = await backfillReconnectableSessionForMachine(happySessionId, machineId);
          resolvedSessionId = recovered.session.id;
          persisted[resolvedSessionId] = recovered.persisted;
          tracked = persistedSession(resolvedSessionId);
          if (!tracked) {
            throw new Error(`Recovered HappyHerd session ${resolvedSessionId} could not be indexed.`);
          }
        }
        if (!tracked.happyherdSessionMetadataFromLocalWebhook) {
          return { type: 'error', errorMessage: `Session ${resolvedSessionId} has no metadata. Cannot resume.` };
        }
        if (!tracked.encryption) {
          return { type: 'error', errorMessage: `Session ${resolvedSessionId} has no stored encryption data. Cannot resume.` };
        }
        const authoritative = (await api.inspectSessionAuthoritative({
          id: resolvedSessionId,
          seq: tracked.encryption.seq,
          encryptionKey: tracked.encryption.encryptionKey,
          encryptionVariant: tracked.encryption.encryptionVariant,
          metadata: tracked.happyherdSessionMetadataFromLocalWebhook,
          metadataVersion: tracked.encryption.metadataVersion,
          agentState: null,
          agentStateVersion: tracked.encryption.agentStateVersion,
        })).session;
        if (options?.preserveAccountWait && (
          authoritative.metadata.lifecycleState === 'archiveRequested' || authoritative.metadata.lifecycleState === 'archived'
        )) {
          return { type: 'error', errorMessage: `Session ${resolvedSessionId} was archived while waiting for an account.` };
        }
        const refreshedEncryption: SessionEncryptionData = {
          encryptionKey: authoritative.encryptionKey,
          encryptionVariant: authoritative.encryptionVariant,
          seq: authoritative.seq,
          metadataVersion: authoritative.metadataVersion,
          agentStateVersion: authoritative.agentStateVersion,
        };
        const refreshedPersisted: PersistedSession = {
          encryptionKey: encodeBase64(authoritative.encryptionKey),
          encryptionVariant: authoritative.encryptionVariant,
          seq: authoritative.seq,
          metadataVersion: authoritative.metadataVersion,
          agentStateVersion: authoritative.agentStateVersion,
          metadata: authoritative.metadata,
          // Only a local registration dates process ownership. Recovery alone
          // must not turn an old server hostPid into a current-boot owner.
          savedAt: savedOwner?.savedAt ?? 0,
        };
        if (!persistSession(resolvedSessionId, refreshedPersisted)) {
          throw new Error(`Cannot recover HappyHerd session "${resolvedSessionId}" because its reconnect record could not be persisted.`);
        }
        persisted[resolvedSessionId] = refreshedPersisted;
        tracked.happyherdSessionMetadataFromLocalWebhook = authoritative.metadata;
        tracked.encryption = refreshedEncryption;
        const metadata = authoritative.metadata;

        const freshSideChatProvider = options?.freshSideChatProvider;
        if (freshSideChatProvider
          && (metadata.isSideChat !== true || metadata.flavor !== freshSideChatProvider)) {
          throw new Error(`Session ${resolvedSessionId} is not a ${freshSideChatProvider} side chat.`);
        }
        const initialAssistantProvider = metadata.isSuperSession === true && !hasAssistantProviderIdentity(metadata)
          ? resolveDaemonResumeAgent(metadata) : null;
        const freshProvider = freshSideChatProvider ?? initialAssistantProvider;
        const launch = freshProvider
          ? {
            args: [freshProvider, ...(freshSideChatProvider || freshProvider === 'claude'
              ? ['--happyherd-starting-mode', 'remote'] : []), '--started-by', 'daemon'],
            cwd: metadata.path,
          }
          : buildResumeLaunch(
            { id: resolvedSessionId, active: true, metadata },
            { startedBy: 'daemon', claudeStartingMode: 'remote' },
          );

        const resumeAgent = freshSideChatProvider ?? resolveDaemonResumeAgent(metadata);
        if (!resumeAgent) {
          throw new Error(`Session ${resolvedSessionId} uses unsupported flavor "${metadata.flavor ?? 'unknown'}".`);
        }
        const nativeResumeId = !freshProvider
          ? resumeAgent === 'codex' ? metadata.codexThreadId
            : resumeAgent === 'grok' ? metadata.acpSessionId
              : resumeAgent === 'claude' ? metadata.claudeSessionId
              : undefined
          : undefined;
        const credentialProvider = credentialProviderForAgent(resumeAgent);
        const preserveUnmanagedCodex = !freshProvider && isUnmanagedCodexSession(metadata);
        const credentialResolution = credentialProvider && !preserveUnmanagedCodex
          ? await resolveCredentialAccountEnvironment(credentialProvider, {
            preferred: metadata.providerAccount,
            preferredId: metadata.providerAccountId,
          })
          : { selection: { type: 'unconfigured' as const }, env: {} };
        if (credentialResolution.selection.type === 'all-limited') {
          throw new Error(
            `All ${credentialProvider} accounts are limited until ${new Date(credentialResolution.selection.limitedUntil).toISOString()}.`,
          );
        }
        const codexHome = resumeAgent === 'codex'
          ? await resolveCodexHomeForResume(metadata, ambientEnvironment)
          : undefined;
        const grokHome = resumeAgent === 'grok'
          ? metadata.grokHome?.trim() || undefined
          : undefined;
        const persistedLaunchPermission = resumeAgent === 'grok' || resumeAgent === 'dsh'
          ? persistedProviderPermissionMode(metadata, resumeAgent)
          : undefined;
        const parsedProviderReceipt = HappyHerdMachineSessionSettingsSchema.safeParse(metadata.spawnSettings);
        const persistedProviderSettings = parsedProviderReceipt.success
          && parsedProviderReceipt.data.provider === resumeAgent
          ? parsedProviderReceipt.data
          : undefined;
        const usesCatalogResumeSettings = resumeAgent === 'claude'
          || resumeAgent === 'codex'
          || resumeAgent === 'dsh'
          || freshSideChatProvider === 'dsh'
          || freshSideChatProvider === 'agy';
        const providerResumeSettings = usesCatalogResumeSettings
          ? resolveEffectiveSessionSettings(machine.metadata, machine.id, {
            provider: resumeAgent,
            // An app resume sends its latest complete picker tuple. Terminal
            // and legacy callers fall back through synced current metadata to
            // the immutable launch receipt, then exact-machine defaults.
            model: options?.model
              ?? metadata.modelMode
              ?? persistedProviderSettings?.model
              ?? undefined,
            effort: options?.effortLevel
              ?? metadata.effortLevel
              ?? persistedProviderSettings?.effort
              ?? undefined,
            permission: resumeAgent === 'dsh'
              ? persistedLaunchPermission
              : options?.permissionMode
                ?? metadata.permissionMode
                ?? persistedProviderSettings?.permission
                ?? undefined,
          })
          : undefined;
        const grokResumeSettings = resumeAgent === 'grok'
          ? options?.grokPermissionTransitionSettings
            ?? resolveEffectiveSessionSettings(machine.metadata, machine.id, {
              provider: 'grok',
              // The original session receipt is authoritative. A resume RPC
              // may repeat this value, but it cannot replace or weaken it.
              permission: persistedLaunchPermission,
            })
          : undefined;
        const grokResumePermission = grokResumeSettings?.permission ?? undefined;
        if (resumeAgent === 'grok' && !grokResumePermission) {
          throw new Error(`Grok resume requires a validated advertised permission mode on machine ${machine.id}`);
        }
        appendDaemonSpawnModeArgs(launch.args, {
          directory: launch.cwd,
          agent: resumeAgent,
          modelMode: providerResumeSettings?.model ?? options?.model,
          effortLevel: providerResumeSettings?.effort ?? options?.effortLevel,
          permissionMode: resumeAgent === 'grok'
            ? grokResumePermission
            : providerResumeSettings?.permission ?? options?.permissionMode,
        }, resumeAgent);

        await fs.access(launch.cwd);
        const resumedContextBundle = await prepareCommanderContext(metadata.commanderId, launch.cwd);
        const agentRuntimeEnvironment = happyHerdAgentSessionRuntimeEnvironment(options?.agentRuntimeContext);

        if (options?.preserveAccountWait) {
          const latest = (await api.inspectSessionAuthoritative({
            ...authoritative, metadata, metadataVersion: refreshedEncryption.metadataVersion,
          })).session;
          if (latest.metadata.lifecycleState === 'archiveRequested' || latest.metadata.lifecycleState === 'archived') {
            return { type: 'error', errorMessage: `Session ${resolvedSessionId} was archived while waiting for an account.` };
          }
        }
        const automationRun = metadata.startedFromDaemon && metadata.automationId && metadata.automationRunId
          ? (await automations?.listActiveRuns())?.find((run) => (
            run.status === 'started' && run.sessionId === resolvedSessionId
            && run.automationId === metadata.automationId && run.id === metadata.automationRunId
          ))
          : undefined;
        const automationBootstrap = automationRun
          ? await prepareAutomationBootstrap({
            schemaVersion: 1,
            automationId: automationRun.automationId,
            runId: automationRun.id,
            kind: metadata.automationKind!,
            // Continue through the ordinary encrypted message path; never
            // enqueue the original scheduled instruction a second time.
            instruction: null,
          })
          : null;
        if (cancelledResumes.has(happySessionId)) {
          return { type: 'error', errorMessage: `Resume of session ${happySessionId} was cancelled by a stop request.` };
        }
        const lateConflict = resumeConflict(resolvedSessionId, savedOwner);
        if (lateConflict) return lateConflict;
        const resumed = await spawnTrackedHappyHerdProcess({
          args: launch.args,
          cwd: launch.cwd,
          automation: automationRun ? { id: automationRun.automationId, runId: automationRun.id } : undefined,
          reconnect: { happySessionId: resolvedSessionId, happyherdSessionMetadataFromLocalWebhook: metadata, encryption: tracked.encryption },
          env: buildSessionChildEnvironment(ambientEnvironment, {
            ...contextEnvironment(resumedContextBundle),
            ...agentRuntimeEnvironment,
            ...credentialResolution.env,
            ...(automationBootstrap ? automationBootstrapEnvironment(automationBootstrap) : {}),
            ...(codexHome ? { CODEX_HOME: codexHome } : {}),
            ...(grokHome ? { GROK_HOME: grokHome } : {}),
            ...machineSessionSettingsEnvironment(providerResumeSettings ?? grokResumeSettings),
            HAPPYHERD_RECONNECT_SESSION_ID: resolvedSessionId,
            HAPPYHERD_RECONNECT_ENCRYPTION_KEY: encodeBase64(tracked.encryption.encryptionKey),
            HAPPYHERD_RECONNECT_ENCRYPTION_VARIANT: tracked.encryption.encryptionVariant,
            HAPPYHERD_RECONNECT_SEQ: String(tracked.encryption.seq),
            HAPPYHERD_RECONNECT_METADATA_VERSION: String(tracked.encryption.metadataVersion),
            HAPPYHERD_RECONNECT_AGENT_STATE_VERSION: String(tracked.encryption.agentStateVersion),
            ...(options?.replayQueueMessageId
              ? { HAPPYHERD_RECONNECT_QUEUE_MESSAGE_ID: options.replayQueueMessageId }
              : {}),
            ...(nativeResumeId ? { HAPPYHERD_ROTATION_RESUME_ID: nativeResumeId } : {}),
            ...(freshSideChatProvider
              ? { HAPPYHERD_FRESH_PROVIDER_RECONNECT: '1' }
              : {}),
          }),
          settings: providerResumeSettings ?? grokResumeSettings,
          deferSettingsReceipt: resumeAgent === 'grok',
          nativeResumeId,
          resumeMilestone,
        });
        if (resumed.type === 'success' && !options?.grokPermissionTransitionSettings) {
          return resumed;
        }
        return resumed;
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : (error && typeof error === 'object' ? JSON.stringify(error) : String(error));
        logger.debug(`[DAEMON RUN] Failed to resume session: ${errorMessage}`, error instanceof Error ? error.stack : undefined);
        return {
          type: 'error',
          errorMessage: `Failed to resume session: ${errorMessage}`,
        };
      }
    };

    // Stop a session by sessionId or PID fallback
    const stopSession = (sessionId: string, internal = false): boolean => {
      const cancelledWait = internal ? false : accountWaits.cancel(sessionId);
      if (!internal) {
        const rotation = activeRotationResumes.get(sessionId);
        if (rotation) rotation.cancelWait = true;
      }
      const cancellingResume = resumesInFlight.has(sessionId);
      if (cancellingResume) cancelledResumes.add(sessionId);
      logger.debug(`[DAEMON RUN] Attempting to stop session ${sessionId}`);

      // Try to find by sessionId first
      for (const [pid, session] of pidToTrackedSession.entries()) {
        if (session.happySessionId === sessionId ||
          (sessionId.startsWith('PID-') && pid === parseInt(sessionId.replace('PID-', '')))) {
          if (!internal && session.happySessionId) {
            const rotation = activeRotationResumes.get(session.happySessionId);
            if (rotation) rotation.cancelWait = true;
          }
          stoppingPids.add(pid);

          if (session.startedBy === 'daemon' && session.childProcess) {
            // Signal the whole process group, not just the HappyHerd CLI parent.
            // The harness runs its own backend as a grandchild — Codex spawns
            // `codex app-server` (codexAppServerClient.ts:647) and only kills it
            // from its own disconnect path, which a bare SIGTERM to the parent
            // never reaches. Killing the parent alone therefore left the agent
            // running, reparented and invisible. The daemon spawns with
            // `detached: true` (see spawnSession above), which makes the parent
            // a group leader, so the negative pid covers every descendant.
            let signalled = false;
            if (process.platform !== 'win32') {
              try {
                process.kill(-pid, 'SIGTERM');
                signalled = true;
                logger.debug(`[DAEMON RUN] Sent SIGTERM to process group of session ${sessionId}`);
              } catch (error) {
                logger.debug(`[DAEMON RUN] Group kill failed for session ${sessionId}, falling back:`, error);
              }
            }
            // Windows has no process groups to signal, and a group kill can
            // still fail if the child already exited or never led a group.
            // Either way the parent is worth killing on its own.
            if (!signalled) {
              try {
                session.childProcess.kill('SIGTERM');
                logger.debug(`[DAEMON RUN] Sent SIGTERM to daemon-spawned session ${sessionId}`);
              } catch (error) {
                logger.debug(`[DAEMON RUN] Failed to kill session ${sessionId}:`, error);
                if (hasProviderProcessExited(pid)) {
                  void onChildExited(pid);
                }
              }
            }
          } else {
            // For externally started sessions, try to kill by PID
            try {
              process.kill(pid, 'SIGTERM');
              logger.debug(`[DAEMON RUN] Sent SIGTERM to external session PID ${pid}`);
            } catch (error) {
              logger.debug(`[DAEMON RUN] Failed to kill external session PID ${pid}:`, error);
              if (hasProviderProcessExited(pid)) {
                void onChildExited(pid);
              }
            }
          }

          logger.debug(`[DAEMON RUN] Waiting for provider process ${sessionId} to exit before marking it inactive`);
          return true;
        }
      }

      logger.debug(`[DAEMON RUN] Session ${sessionId} not found`);
      return cancellingResume || cancelledWait;
    };

    const waitForProviderExit = async (pid: number, timeoutMs = 12_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!hasProviderProcessExited(pid)) {
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for Grok provider process ${pid} to exit`);
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };

    const changeGrokPermissionMode = async (
      request: GrokPermissionModeTransitionRequest,
    ): Promise<GrokPermissionModeTransitionReceipt> => {
      const live = [...pidToTrackedSession.values()].find((candidate) => (
        candidate.happySessionId === request.sessionId
        && !hasProviderProcessExited(candidate.pid)
      ));
      if (!live?.happyherdSessionMetadataFromLocalWebhook || !live.encryption) {
        throw new Error(`Grok session ${request.sessionId} is not running on this daemon`);
      }

      const metadata = live.happyherdSessionMetadataFromLocalWebhook;
      if (metadata.machineId !== machineId) {
        throw new Error(`Session ${request.sessionId} belongs to machine ${metadata.machineId ?? 'unknown'}, not ${machineId}`);
      }
      if (metadata.flavor !== 'grok') {
        throw new Error(`Session ${request.sessionId} is not a Grok session`);
      }
      if (!metadata.acpSessionId) {
        throw new Error(`Grok session ${request.sessionId} is missing its provider resume identity`);
      }

      const validated = resolveEffectiveSessionSettings(machine.metadata, machine.id, {
        provider: 'grok',
        permission: request.permissionMode,
      });
      if (!validated.permission) {
        throw new Error(`Grok permission mode ${request.permissionMode} is unavailable on machine ${machine.id}`);
      }

      // Permission is the only changing launch dimension. Retain the prior
      // daemon receipt for model/effort so restarting the process cannot turn
      // a permission pick into a broader agent-settings reset.
      const previous = HappyHerdMachineSessionSettingsSchema.safeParse(metadata.spawnSettings);
      const nextSettings = HappyHerdMachineSessionSettingsSchema.parse({
        provider: 'grok',
        model: previous.success && previous.data.provider === 'grok' ? previous.data.model : null,
        effort: previous.success && previous.data.provider === 'grok' ? previous.data.effort : null,
        permission: validated.permission,
      });

      if (persistedProviderPermissionMode(metadata, 'grok') === nextSettings.permission) {
        return GrokPermissionModeTransitionReceiptSchema.parse({
          type: 'success',
          sessionId: request.sessionId,
          permissionMode: nextSettings.permission,
        });
      }

      if (!stopSession(request.sessionId)) {
        throw new Error(`Could not stop Grok session ${request.sessionId}`);
      }
      await waitForProviderExit(live.pid);
      await onChildExited(live.pid);

      const resumed = await resumeSession(request.sessionId, {
        grokPermissionTransitionSettings: nextSettings,
      });
      if (resumed.type !== 'success') {
        throw new Error(
          resumed.type === 'error'
            ? resumed.errorMessage
            : `Grok permission transition unexpectedly requested directory creation for ${resumed.directory}`,
        );
      }
      if (resumed.sessionId !== request.sessionId) {
        throw new Error(`Grok permission transition resumed unexpected session ${resumed.sessionId}`);
      }
      if (JSON.stringify(resumed.settings) !== JSON.stringify(nextSettings)) {
        throw new Error(`Grok session ${request.sessionId} did not confirm the requested permission launch receipt`);
      }

      return GrokPermissionModeTransitionReceiptSchema.parse({
        type: 'success',
        sessionId: resumed.sessionId,
        permissionMode: nextSettings.permission,
      });
    };

    const loadHeartbeatTarget = async (happySessionId: string) => {
      let tracked = findTrackedSessionById(happySessionId);
      if (!tracked) {
        const recovered = await backfillReconnectableSessionForMachine(happySessionId, machineId);
        persisted[recovered.session.id] = recovered.persisted;
        tracked = persistedSession(recovered.session.id);
      }
      if (!tracked?.happyherdSessionMetadataFromLocalWebhook || !tracked.encryption) {
        throw new Error(`Session ${happySessionId} is missing resumable local metadata`);
      }
      const local: Session = {
        id: happySessionId,
        seq: tracked.encryption.seq,
        encryptionKey: tracked.encryption.encryptionKey,
        encryptionVariant: tracked.encryption.encryptionVariant,
        metadata: tracked.happyherdSessionMetadataFromLocalWebhook,
        metadataVersion: tracked.encryption.metadataVersion,
        agentState: null,
        agentStateVersion: tracked.encryption.agentStateVersion,
      };
      const inspected = await api.inspectSessionForHeartbeat(local);
      const live = [...pidToTrackedSession.values()].find((candidate) => (
        candidate.happySessionId === happySessionId && !hasProviderProcessExited(candidate.pid)
      ));
      return { session: inspected.session, running: Boolean(live) };
    };

    automations = new HappyHerdAutomationService(machineId, spawnSession, {
      loadTarget: loadHeartbeatTarget,
      postMessage: (target, input) => api.postHeartbeatMessage(target, input),
      resumeTarget: resumeSession,
    }, {
      hasExactTrackedRun: (run) => {
        const session = findExactTrackedAutomationSession(run);
        return Boolean(session && !hasProviderProcessExited(session.pid));
      },
      stopExactTrackedRun: (run) => {
        const session = findExactTrackedAutomationSession(run);
        if (!session || hasProviderProcessExited(session.pid)) return false;
        return stopSession(session.happySessionId ?? `PID-${session.pid}`);
      },
    }, undefined, (input) => api.postAutomationBlocked(input));
    await automations.start();
    await reconcileAutomationRuns();

    let manageLocalSideChat = async (_request: SideChatLifecycleRequest): Promise<SideChatLifecycleReceipt> => {
      throw new Error('HappyHerd daemon is still starting; retry the side-chat lifecycle action.');
    };
    type LocalSideChatCreation = {
      sessionId: string;
      context: SideChatContext;
      settings?: HappyHerdMachineSessionSettings;
      briefDelivery: SideChatOperationResult | null;
    };
    let createLocalSideChat = async (
      _parentSessionId: string,
      _brief: SideChatDelegationBrief | null,
      _launch: SideChatLaunchOptions | undefined,
      _context: SideChatContext | undefined,
    ): Promise<LocalSideChatCreation> => {
      throw new Error('HappyHerd daemon is still starting; retry side-chat creation.');
    };

    const providerLimitRotations = new Map<string, Promise<void>>();
    const postProviderAccountSwitched = async (
      sessionId: string, provider: CredentialProvider, fromAccount: string, toAccount: string, incidentId: string,
    ): Promise<void> => {
      const resumed = findTrackedSessionById(sessionId);
      if (!resumed?.happyherdSessionMetadataFromLocalWebhook || !resumed.encryption) {
        throw new Error(`Resumed session ${sessionId} is missing encrypted event persistence state`);
      }
      try {
        await api.postSessionEvent({
          id: sessionId,
          seq: resumed.encryption.seq,
          encryptionKey: resumed.encryption.encryptionKey,
          encryptionVariant: resumed.encryption.encryptionVariant,
          metadata: resumed.happyherdSessionMetadataFromLocalWebhook,
          metadataVersion: resumed.encryption.metadataVersion,
          agentState: null,
          agentStateVersion: resumed.encryption.agentStateVersion,
        }, { type: 'provider-account-switched', provider, fromAccount, toAccount, incidentId }, incidentId);
      } catch (error) {
        logger.warn(`[CREDENTIAL POOL] Failed to persist account switch for ${sessionId}`, error);
      }
    };
    const postProviderQuotaExhausted = async (
      notice: ProviderLimitNotice,
      incidentId: string,
    ): Promise<void> => {
      const tracked = findTrackedSessionById(notice.sessionId);
      if (!tracked?.happyherdSessionMetadataFromLocalWebhook || !tracked.encryption) {
        throw new Error(`Session ${notice.sessionId} is missing encrypted quota-event persistence state`);
      }
      await api.postSessionEvent({
        id: notice.sessionId,
        seq: tracked.encryption.seq,
        encryptionKey: tracked.encryption.encryptionKey,
        encryptionVariant: tracked.encryption.encryptionVariant,
        metadata: tracked.happyherdSessionMetadataFromLocalWebhook,
        metadataVersion: tracked.encryption.metadataVersion,
        agentState: null,
        agentStateVersion: tracked.encryption.agentStateVersion,
      }, {
        type: 'provider-quota-exhausted',
        provider: notice.provider,
        incidentId,
      }, incidentId);
    };
    const onProviderLimited = (notice: ProviderLimitNotice): boolean => {
      if (notice.sourcePid !== undefined && findTrackedSessionById(notice.sessionId)?.pid !== notice.sourcePid) {
        return false;
      }
      if (notice.accountId) {
        const tracked = findTrackedSessionById(notice.sessionId);
        const metadata = tracked?.happyherdSessionMetadataFromLocalWebhook;
        if (metadata?.providerAccountId === notice.accountId
          && notice.sourcePid !== undefined
          && pidToTrackedSession.get(notice.sourcePid) === tracked
          && typeof notice.credentialVersion === 'number'
          && typeof metadata.providerAccountCredentialVersion === 'number'
          && notice.credentialVersion > metadata.providerAccountCredentialVersion) {
          metadata.providerAccountCredentialVersion = notice.credentialVersion;
        }
        if (
          metadata?.providerAccountId !== notice.accountId
          || metadata.providerAccountCredentialVersion !== notice.credentialVersion
        ) {
          logger.debug(`[CREDENTIAL POOL] Ignoring stale ${notice.provider} limit notice for ${notice.sessionId}`);
          return false;
        }
      } else if (notice.account) {
        const metadata = findTrackedSessionById(notice.sessionId)?.happyherdSessionMetadataFromLocalWebhook;
        if (metadata?.providerAccount && metadata.providerAccount !== notice.account) {
          logger.debug(`[CREDENTIAL POOL] Ignoring stale ${notice.provider} limit notice for ${notice.sessionId}`);
          return false;
        }
      }
      if (accountWaits.has(notice.sessionId) && ![...pidToTrackedSession.values()].some((candidate) => (
        candidate.happySessionId === notice.sessionId
        && !stoppingPids.has(candidate.pid)
        && !hasProviderProcessExited(candidate.pid)
      ))) return true;
      const key = `${notice.sessionId}:${notice.provider}:${notice.accountId ?? notice.account ?? 'unmanaged'}:${notice.credentialVersion ?? 'legacy'}`;
      if (providerLimitRotations.has(key)) return true;
      const rotationIncidentId = randomUUID();
      const quotaIncidentId = randomUUID();
      const rotationResume: RotationResume = { pendingUserMessages: new Set() };
      const rotationCancelled = new Error(`Rotation was cancelled for ${notice.sessionId}`);
      const waitForUserMessages = async (): Promise<void> => {
        while (rotationResume.pendingUserMessages.size > 0) {
          await Promise.all(rotationResume.pendingUserMessages);
        }
      };
      activeRotationResumes.set(notice.sessionId, rotationResume);
      let quotaMessagePosted = false;
      const postQuotaOnce = async (): Promise<void> => {
        if (quotaMessagePosted) return;
        await postProviderQuotaExhausted(notice, quotaIncidentId);
        quotaMessagePosted = true;
      };
      const handling = (async () => {
        if (notice.provider === 'dsh' || !notice.account) {
          await postQuotaOnce();
          return;
        }
        const managedNotice: ManagedProviderLimitNotice = {
          ...notice,
          provider: notice.provider,
          account: notice.account,
        };
        const stopProvider = async (sessionId: string): Promise<void> => {
          const live = [...pidToTrackedSession.values()].find((candidate) => (
            candidate.happySessionId === sessionId && !hasProviderProcessExited(candidate.pid)
          ));
          if (!live) return;
          if (!stopSession(sessionId, true)) throw new Error(`Could not stop limited provider for ${sessionId}`);
          const deadline = Date.now() + 15_000;
          while (!hasProviderProcessExited(live.pid)) {
            if (Date.now() >= deadline) throw new Error(`Timed out stopping limited provider for ${sessionId}`);
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          await onChildExited(live.pid);
        };
        const activeOneShotPid = async (): Promise<number | undefined> => {
          const tracked = findTrackedSessionById(notice.sessionId);
          if (!tracked?.happyherdSessionMetadataFromLocalWebhook?.startedFromDaemon) return undefined;
          const session = trackedSessionWithAutomationProvenance(tracked);
          const activeRun = (await automations?.listActiveRuns())?.some((run) => (
            run.status === 'started' && run.sessionId === notice.sessionId
            && run.automationId === session.automationId && run.id === session.automationRunId
          ));
          return activeRun ? tracked.pid : undefined;
        };
        const continueProvider = async (oneShotPid?: number): Promise<void> => {
          const receipt = await sendLocalMessage({
            sessionId: notice.sessionId,
            messageId: `${rotationIncidentId}-continue`,
            text: 'continue',
          }, () => !rotationResume.cancelWait
            && (oneShotPid === undefined || !hasProviderProcessExited(oneShotPid)));
          if (!receipt.success) {
            if (oneShotPid !== undefined && rotationResume.cancelWait) await waitForUserMessages();
            const userInputFailed = rotationResume.userMessageFailed && !rotationResume.userMessageAccepted
              && receipt.seq === undefined;
            if (oneShotPid !== undefined && !hasProviderProcessExited(oneShotPid)
              && (!rotationResume.cancelWait || userInputFailed)) {
              throw new Error(`Could not continue one-shot provider: ${receipt.error}`);
            }
            logger.warn(`[CREDENTIAL POOL] Failed to deliver continuation for ${notice.sessionId}: ${receipt.error}`);
          }
        };
        let result: Awaited<ReturnType<typeof rotateProviderSessionAfterLimit>>;
        try {
          result = await rotateProviderSessionAfterLimit(managedNotice, {
            stopProvider,
            resumeProvider: async (sessionId) => {
              if (rotationResume.cancelWait) throw rotationCancelled;
              const result = await resumeSession(sessionId, {
                waitForNativeResume: true,
                coalescedResume: rotationResume.milestone,
                rotationResume: true,
              });
              if (result.type !== 'success') {
                throw new Error(result.type === 'error'
                  ? result.errorMessage
                  : `Provider resume unexpectedly requires directory approval for ${result.directory}`);
              }
              if (result.sessionId !== sessionId) {
                throw new Error(`Provider rotation resumed unexpected session ${result.sessionId}`);
              }
              const resumed = findTrackedSessionById(sessionId);
              const providerAccount = resumed?.happyherdSessionMetadataFromLocalWebhook?.providerAccount;
              if (!providerAccount) {
                throw new Error(`Resumed session ${sessionId} did not report its selected provider account`);
              }
              return providerAccount;
            },
            onAccountSwitched: async ({ sessionId, provider, fromAccount, toAccount }) => {
              const oneShotPid = await activeOneShotPid();
              await postProviderAccountSwitched(sessionId, provider, fromAccount, toAccount, rotationIncidentId);
              await continueProvider(oneShotPid);
            },
            onNoUsableAccount: async () => {
              const tracked = findTrackedSessionById(notice.sessionId);
              if (!rotationResume.cancelWait && (!tracked || !trackedSessionWithAutomationProvenance(tracked).automationRunId)) {
                accountWaits.add({
                  sessionId: notice.sessionId,
                  provider: managedNotice.provider,
                  account: managedNotice.account,
                  ...(notice.accountId ? { accountId: notice.accountId } : {}),
                  incidentId: rotationIncidentId,
                  limitedUntil: notice.limitedUntil,
                });
              }
              await postQuotaOnce();
            },
            onWaitForAccount: async () => {
              accountWaits.stopped(notice.sessionId);
            },
          });
          if (result.type === 'refreshed' || result.type === 'unchanged') {
            const oneShotPid = await activeOneShotPid();
            if (oneShotPid !== undefined) await continueProvider(oneShotPid);
          }
        } catch (error) {
          accountWaits.cancel(notice.sessionId);
          try {
            if (error === rotationCancelled) await postQuotaOnce();
          } finally {
            if (error === rotationCancelled) await waitForUserMessages();
            const userInputFailed = rotationResume.userMessageFailed && !rotationResume.userMessageAccepted;
            if ((error !== rotationCancelled || userInputFailed) && await activeOneShotPid() !== undefined) {
              // A failed native restoration or registration can leave its host
              // alive. End that one-shot provider before recording failed history.
              await stopProvider(notice.sessionId);
            }
          }
          logger.warn(`[CREDENTIAL POOL] Failed to rotate ${notice.provider} account for ${notice.sessionId}`, error);
          await postQuotaOnce();
          return;
        }
        logger.debug(`[CREDENTIAL POOL] ${notice.provider} rotation for ${notice.sessionId}: ${result.type}`);
        if (result.type === 'ignored' || result.type === 'unchanged') {
          await postQuotaOnce();
        }
      })().catch((error) => {
        logger.warn(`[CREDENTIAL POOL] Failed to persist ${notice.provider} quota exhaustion for ${notice.sessionId}`, error);
      }).finally(async () => {
        // A user message can replace the rotation's continuation before it has
        // spawned a provider. Keep this run open until that send settles.
        while (rotationResume.pendingUserMessages.size > 0) {
          await Promise.all(rotationResume.pendingUserMessages);
        }
        providerLimitRotations.delete(key);
        if (activeRotationResumes.get(notice.sessionId) === rotationResume) {
          activeRotationResumes.delete(notice.sessionId);
          try {
            await reconcileAutomationRuns();
          } catch (error) {
            logger.warn('[AUTOMATIONS] Failed to reconcile after account rotation', error);
          }
        }
      });
      providerLimitRotations.set(key, handling);
      return true;
    };

    let ensureDefaultAssistant = async (_fresh?: boolean): Promise<DefaultAssistantReceipt> => {
      throw new Error('HappyHerd daemon is still starting; retry Assistant setup.');
    };
    let createLocalSession = async (_request: LocalSessionCreationRequest): Promise<LocalSessionCreationReceipt> => {
      throw new Error('HappyHerd daemon is still starting; retry local session creation.');
    };
    let sendLocalMessage = async (_request: LocalSessionSendRequest, _current?: () => boolean): Promise<LocalSessionSendReceipt> => {
      throw new Error('HappyHerd daemon is still starting; retry local session messaging.');
    };
    let inspectLocalSession = async (_request: LocalSessionInspectRequest): Promise<LocalSessionInspectReceipt> => {
      throw new Error('HappyHerd daemon is still starting; retry local session inspection.');
    };
    let assertCredentialAccountMutationAllowed = async (_request: {
      provider: CredentialProvider;
      name: string;
    }): Promise<void> => {
      throw new Error('HappyHerd daemon is still starting; retry credential account management.');
    };

    let devicePairing: DevicePairingService | undefined;

    // Start control server
    const { port: controlPort, controlToken, stop: stopControlServer } = await startDaemonControlServer({
      getChildren: getCurrentChildren,
      sessionTransport,
      devicePairing: () => devicePairing,
      stopSession,
      spawnSession,
      sideChat: (request) => manageLocalSideChat(request),
      onProviderLimited,
      requestShutdown: () => requestShutdown('happy-cli'),
      onHappyHerdSessionWebhook,
      automations,
      ensureDefaultAssistant: (fresh) => ensureDefaultAssistant(fresh),
      createLocalSession: (request) => createLocalSession(request),
      sendLocalMessage: (request) => sendLocalMessage(request),
      inspectLocalSession: (request) => inspectLocalSession(request),
      assertCredentialAccountMutationAllowed: (request) => assertCredentialAccountMutationAllowed(request),
      admitLegacySessionRegistration,
    });

    // Write initial daemon state (no lock needed for state file)
    const daemonInstanceId = randomUUID();
    const fileState: DaemonLocallyPersistedState & { controlToken: string } = {
      controlToken,
      pid: process.pid,
      httpPort: controlPort,
      startTime: new Date().toLocaleString(),
      startedWithCliVersion: configuration.currentCliVersion,
      instanceId: daemonInstanceId,
      daemonLogPath: logger.logFilePath
    };
    writeDaemonState(fileState);
    // Write after the authenticated file, so a new CLI never reads only this one.
    if (admitLegacySessionRegistration) {
      writeLegacyDaemonState(fileState);
      legacyRegistrationOpenUntilMs = Date.now() + LEGACY_SESSION_REGISTRATION_WINDOW_MS;
      // An older CLI binary can misjudge or force-stop a daemon it finds there.
      legacyRegistrationWindow = setTimeout(() => {
        clearLegacyDaemonState({ pid: process.pid, instanceId: daemonInstanceId });
      }, LEGACY_SESSION_REGISTRATION_WINDOW_MS);
      legacyRegistrationWindow.unref?.();
    }
    logger.debug('[DAEMON RUN] Daemon state written');

    // Capture the bundled CLI's mtime at startup so the heartbeat can detect
    // when npm replaces `dist/index.mjs` on disk (= the user upgraded @happyherd/cli).
    // We previously compared disk `package.json.version` to our bundled version,
    // but that produced infinite restart loops (#1107) when the manifest version
    // diverged from the bundled version (e.g. `happy-coder@0.13.1` deprecation
    // stub bumped package.json without rebuilding dist). File mtime is a more
    // reliable signal: it only changes when the bundle is actually replaced.
    const bundlePath = join(projectPath(), 'dist', 'index.mjs');
    let initialBundleMtimeMs = 0;
    try {
      initialBundleMtimeMs = statSync(bundlePath).mtimeMs;
    } catch {
      // dist/index.mjs not present (e.g. dev mode via tsx) — skip upgrade detection.
      logger.debug(`[DAEMON RUN] Bundle at ${bundlePath} not found; self-restart on upgrade disabled`);
    }

    // Prepare initial daemon state
    const initialDaemonState: DaemonState = {
      status: 'offline',
      pid: process.pid,
      httpPort: controlPort,
      startedAt: Date.now()
    };

    // Get or create machine
    const machine = await api.getOrCreateMachine({
      machineId,
      metadata: initialMachineMetadata,
      daemonState: initialDaemonState
    });
    logger.debug(`[DAEMON RUN] Machine registered: ${machine.id}`);

    // Create realtime machine session
    const apiMachine = api.machineSyncClient(machine);
    apiMachine.getRunningSessionCount = () => [...pidToTrackedSession.values()]
      .filter((session) => !hasProviderProcessExited(session.pid)).length;
    devicePairing = new DevicePairingService(
      { machineId: machine.id, host: machine.metadata.host },
      configuration.serverUrl,
    );
    const activeCredentialAccounts = new CredentialAccountManager({
      onCooldownReset: (provider) => accountWaits.changed(provider),
      isLegacyAccountInUse: (target) => [...pidToTrackedSession.values()].some((session) => {
        if (hasProviderProcessExited(session.pid)) return false;
        const metadata = session.happyherdSessionMetadataFromLocalWebhook;
        if (!metadata?.providerAccount) return false;
        const provider = metadata.flavor === 'codex' || metadata.flavor === 'grok'
          ? metadata.flavor
          : metadata.flavor === undefined || metadata.flavor === 'claude'
            ? 'claude'
            : null;
        if (provider !== target.provider) return false;
        const matches = metadata.providerAccountId
          ? metadata.providerAccountId === target.id
          : metadata.providerAccount === target.name;
        return matches && (
          !metadata.providerAccountId
          || !Number.isInteger(metadata.providerAccountCredentialVersion)
        );
      }),
    });
    credentialAccounts = activeCredentialAccounts;
    assertCredentialAccountMutationAllowed = (request) => (
      activeCredentialAccounts.assertNamedMutationAllowed(request)
    );

    createLocalSession = async (request) => {
      if (request.isSuperSession && !request.commanderId) throw new Error('Super Session creation requires a Commander');
      const effectiveSettings = resolveEffectiveSessionSettings(machine.metadata, machine.id, {
        provider: request.agent,
        model: request.modelMode,
        effort: request.effortLevel,
        permission: request.permissionMode,
      });
      const result = await spawnSession({ ...request, effectiveSettings });
      if (result.type !== 'success') {
        throw new Error(result.type === 'error' ? result.errorMessage : `Directory creation requires approval: ${result.directory}`);
      }
      const metadata = persisted[result.sessionId]?.metadata;
      if (!metadata || metadata.machineId !== machineId
        || !persistedMachineSessionSettingsMatch(metadata, effectiveSettings)
        || await fs.realpath(metadata.path) !== await fs.realpath(request.directory)) {
        throw new Error(`Session ${result.sessionId} did not persist its confirmed machine-session settings`);
      }
      let commander: LocalSessionCreationReceipt['commander'] = null;
      if (request.commanderId) {
        if (metadata.commanderId !== request.commanderId || !metadata.commanderName || !metadata.commanderPath
          || !metadata.commanderWorkspace || !metadata.commanderAgentContextPath) {
          throw new Error(`Session ${result.sessionId} did not persist Commander ${request.commanderId}`);
        }
        commander = {
          id: metadata.commanderId, name: metadata.commanderName, path: metadata.commanderPath,
          workspace: metadata.commanderWorkspace, agentContextPath: metadata.commanderAgentContextPath,
        };
      }
      if (request.isSuperSession && metadata.isSuperSession !== true) {
        throw new Error(`Session ${result.sessionId} did not persist the Super Session marker`);
      }
      if (request.orchestratorSessionId && metadata.orchestratorSessionId !== request.orchestratorSessionId) {
        throw new Error(`Session ${result.sessionId} did not persist parent session ${request.orchestratorSessionId}`);
      }
      return {
        success: true,
        sessionId: result.sessionId,
        machine: { id: machineId, host: machine.metadata.host, platform: machine.metadata.platform },
        path: metadata.path,
        settings: HappyHerdMachineSessionSettingsSchema.parse(result.settings),
        commander,
        ...(request.isSuperSession ? { superSession: true as const } : {}),
        ...(request.orchestratorSessionId ? { orchestratorSessionId: request.orchestratorSessionId } : {}),
      };
    };

    // Set RPC handlers
    apiMachine.setRPCHandlers({
      sessionTransport,
      spawnSession,
      resumeSession,
      stopSession,
      changeGrokPermissionMode,
      requestShutdown: () => requestShutdown('happyherd-app'),
      automations,
      sideChat: (request) => manageLocalSideChat(request),
      credentialAccounts: activeCredentialAccounts,
      devicePairing,
    });

    const localSessionFromPersistence = (sessionId: string): Session => {
      const saved = persisted[sessionId];
      if (!saved) throw new Error(`Side chat ${sessionId} is not stored by this daemon`);
      return {
        id: sessionId,
        seq: saved.seq,
        encryptionKey: decodeBase64(saved.encryptionKey),
        encryptionVariant: saved.encryptionVariant,
        metadata: saved.metadata,
        metadataVersion: saved.metadataVersion,
        agentState: null,
        agentStateVersion: saved.agentStateVersion,
      };
    };

    const inFlightLocalSideChats = new Map<string, {
      brief: SideChatDelegationBrief | null;
      launch: SideChatLaunchOptions | undefined;
      context: SideChatContext;
      creation: Promise<LocalSideChatCreation>;
    }>();
    createLocalSideChat = async (parentSessionId, brief, launch, context = 'inherit') => {
      let parent: Session;
      try {
        const session = await resolveLocalReconnectableSession(parentSessionId);
        parent = { ...session, agentState: null };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`Side chats must be created on the parent session's owning machine: ${detail}`);
      }

      // The reconnect snapshot retains local identity and encryption, but
      // Commander and mutable permission selections can change on the server.
      parent = (await api.inspectSessionAuthoritative(parent)).session;

      const existing = inFlightLocalSideChats.get(parent.id);
      if (existing) {
        const briefMatches = existing.brief === null || brief === null
          ? existing.brief === brief
          : sameSideChatDelegationBrief(existing.brief, brief);
        if (!briefMatches || !sameSideChatLaunchOptions(existing.launch, launch) || existing.context !== context) {
          throw new Error(`Side-chat creation for parent ${parent.id} is already carrying a different delegation brief or launch selection.`);
        }
        return existing.creation;
      }

      const creation = (async (): Promise<LocalSideChatCreation> => {
        const parentProvider = resolveSideChatProvider(parent.metadata);
        const provider = launch?.provider !== undefined
          ? resolveSideChatProvider({ flavor: launch.provider })
          : parentProvider;
        if (!provider) {
          throw new Error(`Unsupported side-chat provider "${launch?.provider ?? parent.metadata.flavor ?? 'unknown'}".`);
        }
        const sameProvider = provider === parentProvider;
        const isCodexParent = sameProvider && provider === 'codex';
        const nativeFork = context === 'inherit' && sameProvider && (provider === 'claude' || provider === 'codex');
        const parentReceipt = parent.metadata.spawnSettings?.provider === provider
          ? parent.metadata.spawnSettings
          : undefined;
        // Launch-only providers must inherit their actual process policy, not
        // an ACP operating mode. Mutable providers use the latest synced mode.
        const inheritedPermission = provider === 'grok' || provider === 'dsh'
          ? persistedProviderPermissionMode(parent.metadata, provider)
          : parent.metadata.permissionMode ?? parentReceipt?.permission ?? undefined;
        const permission = launch?.permission ?? (sameProvider ? inheritedPermission : undefined);
        const shouldResolveLaunchSettings = !sameProvider || launch !== undefined
          || permission !== undefined
          || (!nativeFork && provider !== 'gemini');
        const effectiveLaunchSettings = shouldResolveLaunchSettings
          ? resolveEffectiveSessionSettings(machine.metadata, machine.id, {
            provider,
            ...(launch?.model ? { model: launch.model } : {}),
            ...(launch?.effort ? { effort: launch.effort } : {}),
            ...(permission ? { permission } : {}),
          })
          : undefined;
        const effectiveLaunch = effectiveLaunchSettings
          ? {
            ...(launch?.provider ? { provider: launch.provider } : {}),
            ...(effectiveLaunchSettings.model ? { model: effectiveLaunchSettings.model } : {}),
            ...(effectiveLaunchSettings.effort ? { effort: effectiveLaunchSettings.effort } : {}),
            ...(effectiveLaunchSettings.permission ? { permission: effectiveLaunchSettings.permission } : {}),
          }
          : undefined;
        const inheritedProviderAccount = isCodexParent
          ? parent.metadata.providerAccount?.trim() || null
          : null;
        const codexHome = isCodexParent
          ? await resolveCodexHomeForResume(parent.metadata, ambientEnvironment)
          : undefined;
        const codexCredentialResolution = isCodexParent && inheritedProviderAccount
          ? await resolveCredentialAccountEnvironment('codex', {
            preferred: inheritedProviderAccount,
            preferredId: parent.metadata.providerAccountId,
          })
          : null;
        if (codexCredentialResolution?.selection.type === 'all-limited') {
          throw new Error(
            `All codex accounts are limited until ${new Date(codexCredentialResolution.selection.limitedUntil).toISOString()}.`,
          );
        }
        const providerAccount = codexCredentialResolution?.selection.type === 'available'
          ? codexCredentialResolution.selection.account.name
          : undefined;
        const codexForkEnvironment = isCodexParent
          ? buildSessionChildEnvironment(ambientEnvironment, {
            ...codexCredentialResolution?.env,
            ...(codexHome ? { CODEX_HOME: codexHome } : {}),
          })
          : undefined;
        const freshProviderContext = context === 'inherit' && brief !== null && !nativeFork
          ? buildBoundedVisibleSideChatContext(await api.readRecentSessionMessages(parent))
          : undefined;

        const created = await createChildSideChat(parent.id, {
          resolveSession: async () => parent,
          resolveMachine: async (requestedMachineId) => {
            if (requestedMachineId !== machineId) {
              throw new Error(
                `Side chats must be created on the parent session's owning machine (${requestedMachineId}).`,
              );
            }
            return { id: machineId, active: true };
          },
          machineRpc: async (_target, method, params) => {
            if (method === 'claude-fork-session') {
              return apiMachine.forkClaudeBackendSession(params.directory, params.claudeSessionId);
            }
            if (method === 'codex-fork-thread') {
              return apiMachine.forkCodexBackendThread(
                params.directory,
                params.codexThreadId,
                codexForkEnvironment,
              );
            }
            throw new Error(`Unsupported local side-chat RPC: ${method}`);
          },
          createMachineSession: async ({ machine: _target, ...options }) => spawnSession({
            ...options,
            commanderId: parent.metadata.commanderId,
            ...(effectiveLaunchSettings ? {
              permissionMode: effectiveLaunchSettings.permission ?? undefined,
              effectiveSettings: effectiveLaunchSettings,
            } : {}),
            ...(codexHome ? { codexHome } : {}),
            ...(isCodexParent ? { providerAccount: providerAccount ?? null } : {}),
          }),
        }, effectiveLaunch, context);
        if (brief === null) {
          return { ...created, briefDelivery: null };
        }
        try {
          await api.postSideChatBrief(localSessionFromPersistence(created.sessionId), {
            localId: randomUUID(),
            text: formatSideChatDelegationPrompt(
              parent.id,
              created.sessionId,
              brief,
              freshProviderContext,
            ),
          });
          return { ...created, briefDelivery: { success: true } };
        } catch (error) {
          return {
            ...created,
            briefDelivery: {
              success: false,
              message: error instanceof Error ? error.message : String(error),
            },
          };
        }
      })();
      inFlightLocalSideChats.set(parent.id, { brief, launch, context, creation });
      try {
        return await creation;
      } finally {
        if (inFlightLocalSideChats.get(parent.id)?.creation === creation) {
          inFlightLocalSideChats.delete(parent.id);
        }
      }
    };

    const waitFor = async (
      description: string,
      predicate: () => boolean | Promise<boolean>,
      timeoutMs = 15_000,
    ): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!(await predicate())) {
        if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };

    const persistAuthoritativeSession = (session: Session): void => {
      // Keep process ownership from this machine's registration. A resumed host
      // never rewrites the server's hostPid, so the server may name an exited
      // process while the live one keeps running.
      const local = persisted[session.id];
      const saved: PersistedSession = {
        encryptionKey: encodeBase64(session.encryptionKey),
        encryptionVariant: session.encryptionVariant,
        seq: session.seq,
        metadataVersion: session.metadataVersion,
        agentStateVersion: session.agentStateVersion,
        metadata: local?.metadata.hostPid === undefined
          ? session.metadata
          : { ...session.metadata, hostPid: local.metadata.hostPid },
        savedAt: local?.savedAt ?? 0,
      };
      if (!persistSession(session.id, saved)) {
        throw new Error(`Failed to persist authoritative side-chat state for ${session.id}`);
      }
      persisted[session.id] = saved;
    };

    const readSideChat = async (sessionId: string): Promise<SideChatStatusReceipt> => {
      const inspected = await api.inspectSessionAuthoritative(localSessionFromPersistence(sessionId));
      const metadata = inspected.session.metadata;
      if (metadata.isSideChat !== true || typeof metadata.parentSessionId !== 'string' || !metadata.parentSessionId) {
        throw new Error(`Session ${sessionId} is not a side chat`);
      }
      if (metadata.machineId !== machineId) {
        throw new Error(`Side chat ${sessionId} is owned by machine ${metadata.machineId ?? 'unknown'}, not ${machineId}`);
      }
      persistAuthoritativeSession(inspected.session);
      const live = [...pidToTrackedSession.values()].find((candidate) => (
        candidate.happySessionId === sessionId && !hasProviderProcessExited(candidate.pid)
      ));
      const status = metadata.lifecycleState === 'archived'
        ? 'archived'
        : live ? 'running' : 'stopped';
      return {
        sessionId,
        parentSessionId: metadata.parentSessionId,
        status,
        providerRunning: Boolean(live),
        active: inspected.active,
        resumable: !live && resolveSideChatResumeProvider(metadata) !== null,
      };
    };

    const sideChatLifecycle = new DaemonSideChatLifecycle({
      create: createLocalSideChat,
      // The durable encrypted reconnect store is the child index. The live
      // daemon list contains processes only and loses stopped children after
      // restart, so it must never be used for list or close-all discovery.
      listSessionIds: async (parentSessionId) => Object.entries(persisted)
        .filter(([, saved]) => saved.metadata.isSideChat === true
          && saved.metadata.parentSessionId === parentSessionId
          && saved.metadata.machineId === machineId)
        .map(([sessionId]) => sessionId)
        .sort(),
      read: readSideChat,
      stopProvider: async (sessionId) => {
        const live = [...pidToTrackedSession.values()].find((candidate) => (
          candidate.happySessionId === sessionId && !hasProviderProcessExited(candidate.pid)
        ));
        if (!live) return { success: true, message: 'Provider already stopped' };
        if (!stopSession(sessionId)) return { success: false, message: 'Daemon could not signal the provider process' };
        try {
          await waitFor(`provider process ${live.pid} to exit`, () => hasProviderProcessExited(live.pid));
          await onChildExited(live.pid);
          return { success: true };
        } catch (error) {
          return { success: false, message: error instanceof Error ? error.message : String(error) };
        }
      },
      archiveMetadata: async (sessionId) => {
        let client: ReturnType<ApiClient['sessionSyncClient']> | null = null;
        try {
          const inspected = await api.inspectSessionAuthoritative(localSessionFromPersistence(sessionId));
          client = api.sessionSyncClient(inspected.session);
          await client.waitForConnected();
          client.suppressNextArchiveSignal();
          await client.updateMetadata((metadata) => ({
            ...metadata,
            lifecycleState: 'archived',
            lifecycleStateSince: Date.now(),
            archivedBy: 'cli',
            archiveReason: 'Side chat closed from HappyHerd CLI',
          }), 10_000);
          return { success: true };
        } catch (error) {
          return { success: false, message: error instanceof Error ? error.message : String(error) };
        } finally {
          await client?.close();
        }
      },
      deactivate: async (sessionId) => {
        const success = await api.deactivateSession(sessionId);
        return success ? { success } : { success, message: 'Server did not confirm active=false' };
      },
      resumeProvider: async (sessionId) => {
        const current = localSessionFromPersistence(sessionId);
        const provider = resolveSideChatResumeProvider(current.metadata);
        const nativeProvider = resolveDaemonResumeAgent(current.metadata);
        let replayQueueMessageId: string | undefined;
        let freshSideChatProvider: FreshSideChatResumeProvider | undefined;
        if (
          provider === 'gemini'
          || provider === 'agy'
          || (provider === 'dsh' && (!nativeProvider || !current.metadata.acpSessionId))
        ) {
          freshSideChatProvider = provider;
          const authoritative = (await api.inspectSessionAuthoritative(current)).session;
          const recentMessages = await api.readRecentSessionMessages(authoritative);
          const retryableHandoff = findRetryableFreshSideChatHandoff(
            recentMessages,
            queueMessageIdsForResume(authoritative.agentState?.messageQueue),
          );
          replayQueueMessageId = retryableHandoff ?? randomUUID();
          if (!retryableHandoff) {
            const context = buildBoundedVisibleSideChatContext(recentMessages);
            await api.postSideChatBrief(authoritative, {
              localId: replayQueueMessageId,
              text: formatFreshSideChatResumePrompt(provider, context),
              providerContinuationHandoff: true,
            });
          }
        }
        const result = await resumeSession(sessionId, {
          ...(replayQueueMessageId ? { replayQueueMessageId } : {}),
          ...(freshSideChatProvider ? { freshSideChatProvider } : {}),
        });
        if (result.type !== 'success') {
          return { success: false, message: result.type === 'error' ? result.errorMessage : 'Resume unexpectedly requires directory approval' };
        }
        try {
          // Spawn acknowledgement precedes the provider reconnect metadata and
          // server heartbeat. Bound the wait and verify both sources of truth.
          await waitFor(`side chat ${sessionId} to become running and active`, async () => {
            const child = await readSideChat(sessionId);
            return child.providerRunning && child.active && child.status === 'running';
          });
          return { success: true };
        } catch (error) {
          return { success: false, message: error instanceof Error ? error.message : String(error) };
        }
      },
      sampleResources: sampleHostResourceUsage,
    });
    manageLocalSideChat = (request) => sideChatLifecycle.execute(request);

    const readOwnedLocalSession = async (sessionId: string) => {
      const saved = persisted[sessionId];
      if (!saved || saved.metadata.machineId !== machineId) {
        throw new Error(`Session ${sessionId} is not stored on this machine`);
      }
      const inspected = await api.inspectSessionAuthoritative(localSessionFromPersistence(sessionId));
      if (inspected.session.id !== sessionId || inspected.session.metadata.machineId !== machineId) {
        throw new Error(`Session ${sessionId} belongs to another machine`);
      }
      persistAuthoritativeSession(inspected.session);
      return inspected;
    };
    const isLocalProviderRunning = (sessionId: string) => {
      const tracked = [...pidToTrackedSession.values()].find(item => item.happySessionId === sessionId);
      return Boolean(tracked && !hasProviderProcessExited(tracked.pid));
    };
    sendLocalMessage = async (request, current) => {
      let finishUserMessage: (() => void) | undefined;
      const rotation = current ? undefined : activeRotationResumes.get(request.sessionId);
      if (!current) {
        accountWaits.cancel(request.sessionId);
        if (rotation) {
          rotation.cancelWait = true;
          let finish!: () => void;
          const pending = new Promise<void>((resolve) => { finish = resolve; });
          rotation.pendingUserMessages.add(pending);
          finishUserMessage = () => {
            rotation.pendingUserMessages.delete(pending);
            finish();
          };
        }
      }
      const identity = {
        schemaVersion: 1 as const, type: 'session-message' as const,
        sessionId: request.sessionId, messageId: request.messageId,
      };
      let seq: number | undefined;
      try {
        const { session } = await readOwnedLocalSession(request.sessionId);
        const archived = session.metadata.lifecycleState === 'archiveRequested' || session.metadata.lifecycleState === 'archived';
        if (current && (!current() || archived)) {
          throw new Error('Waiting session was stopped or archived');
        }
        if (request.unlessArchived && archived) throw new Error(`Session ${request.sessionId} is archived`);
        ({ seq } = await api.postSessionTask(session, { localId: request.messageId, text: request.text }));
        if (current && !current()) throw new Error('Waiting session was stopped');
        if (!isLocalProviderRunning(request.sessionId)) {
          const pending = queueMessageIdsForResume(session.agentState?.messageQueue).includes(request.messageId);
          if (seq <= session.seq && !pending) {
            throw new Error('Message is persisted, but prior execution is unknown while the provider is stopped. Inspect the session before submitting a new message ID.');
          }
          const resumed = await resumeSession(request.sessionId, {
            ...(seq > session.seq ? { replayQueueMessageId: request.messageId } : {}),
            preserveAccountWait: Boolean(current),
          });
          if (resumed.type !== 'success') {
            throw new Error(resumed.type === 'error' ? resumed.errorMessage : 'Session workspace is unavailable');
          }
        }
        if (rotation) rotation.userMessageAccepted = true;
        return { ...identity, success: true, status: 'queued', seq };
      } catch (error) {
        if (rotation) rotation.userMessageFailed = true;
        return {
          ...identity, success: false, status: seq === undefined ? 'failed' : 'queued',
          ...(seq === undefined ? {} : { seq }),
          error: error instanceof Error ? error.message : String(error),
        };
      } finally {
        finishUserMessage?.();
      }
    };
    recoverWaiting = async (wait, current) => {
      const { session } = await readOwnedLocalSession(wait.sessionId);
      if (!current()) return 'failed';
      if (session.metadata.lifecycleState === 'archiveRequested' || session.metadata.lifecycleState === 'archived') return 'archived';
      if (!isLocalProviderRunning(wait.sessionId)) {
        const resumed = await resumeSession(wait.sessionId, { preserveAccountWait: true });
        if (resumed.type !== 'success' || !current()) return 'failed';
      }
      const metadata = findTrackedSessionById(wait.sessionId)?.happyherdSessionMetadataFromLocalWebhook;
      if (!metadata?.providerAccount) return 'failed';
      const switched = wait.accountId && metadata.providerAccountId
        ? wait.accountId !== metadata.providerAccountId
        : wait.account !== metadata.providerAccount;
      if (switched) await postProviderAccountSwitched(wait.sessionId, wait.provider, wait.account, metadata.providerAccount, wait.incidentId);
      if (!current()) return 'failed';
      const receipt = await sendLocalMessage({
        sessionId: wait.sessionId,
        messageId: `${wait.incidentId}-continue`,
        text: 'continue',
      }, current);
      return receipt.success ? 'accepted' : 'failed';
    };
    accountWaits.start();
    const codexCooldowns = new CodexCooldownRefresher({
      environment: ambientEnvironment,
      onChanged: () => accountWaits.changed('codex'),
    });
    codexCooldowns.start();
    inspectLocalSession = async (request) => {
      const { session, active } = await readOwnedLocalSession(request.sessionId);
      const messages = await api.readRecentSessionMessages(session, request.limit);
      const metadata = session.metadata;
      return {
        schemaVersion: 1, type: 'session-inspection', recent: true, limit: request.limit,
        session: {
          id: session.id, active, seq: session.seq, providerRunning: isLocalProviderRunning(session.id),
          ...(session.projectId === undefined ? {} : { projectId: session.projectId ?? null }),
          ...(metadata.isSuperSession ? { transport: sessionTransport.status(session.id) } : {}),
          metadata: {
            path: metadata.path, flavor: metadata.flavor,
            commanderId: metadata.commanderId, commanderName: metadata.commanderName,
            modelMode: metadata.modelMode, effortLevel: metadata.effortLevel, permissionMode: metadata.permissionMode,
            title: metadata.summary?.text, isSuperSession: metadata.isSuperSession, lifecycleState: metadata.lifecycleState,
          },
        },
        messages: [...messages].sort((left, right) => left.seq - right.seq),
      };
    };

    const defaultAssistant = new DefaultAssistantBootstrap({
      machineId,
      api: new DefaultAssistantApi(credentials),
      sessions: () => Object.keys(persisted).map(localSessionFromPersistence),
      persist: persistAuthoritativeSession,
      readAuthoritative: async (session) => (await api.findSessionAuthoritative(session))?.session ?? null,
      ensureCommander: ensureDefaultAssistantCommander,
      machineMetadata: () => machine.metadata,
      createMetadata: (commander, settings) => ({
        path: commander.workspace,
        host: os.hostname(),
        homeDir: os.homedir(),
        happyHomeDir: configuration.happyHomeDir,
        happyLibDir: projectPath(),
        happyToolsDir: join(projectPath(), 'tools', 'unpacked'),
        machineId,
        flavor: settings.provider,
        spawnSettings: settings,
        isSuperSession: true,
        commanderId: commander.id,
        commanderName: commander.name,
        summary: { text: commander.name, updatedAt: Date.now() },
        commanderPath: commander.commanderPath,
        commanderWorkspace: commander.workspace,
        commanderAgentContextPath: commander.agentContextPath,
      }),
      isRunning: (session) => {
        const tracked = [...pidToTrackedSession.values()].find(item => item.happySessionId === session.id);
        return Boolean(tracked && !hasProviderProcessExited(tracked.pid));
      },
      start: async (session) => {
        const result = await resumeSession(session.id);
        if (result.type !== 'success') {
          throw new Error(result.type === 'error' ? result.errorMessage : 'Assistant workspace is unavailable');
        }
      },
      stop: async (session) => {
        const live = [...pidToTrackedSession.values()].find(item => item.happySessionId === session.id && !hasProviderProcessExited(item.pid));
        if (!live) return;
        if (!stopSession(session.id)) throw new Error('Daemon could not signal the Assistant provider');
        await waitFor(`provider process ${live.pid} to exit`, () => hasProviderProcessExited(live.pid));
        await onChildExited(live.pid);
      },
      archive: async (session) => {
        const inspected = await api.inspectSessionAuthoritative(session);
        const client = api.sessionSyncClient(inspected.session);
        try {
          await client.waitForConnected();
          client.suppressNextArchiveSignal();
          await client.updateMetadata(metadata => ({
            ...metadata,
            isSuperSession: false,
            lifecycleState: 'archived',
            lifecycleStateSince: Date.now(),
            archivedBy: 'cli',
            archiveReason: 'Assistant replaced from HappyHerd CLI',
          }), 10_000);
          return (await api.inspectSessionAuthoritative(inspected.session)).session;
        } finally {
          await client.close();
        }
      },
    });
    ensureDefaultAssistant = (fresh) => defaultAssistant.ensure(fresh);
    apiMachine.onCapabilitiesReady = () => {
      void ensureDefaultAssistant().catch(error => {
        logger.debug('[DEFAULT ASSISTANT] Setup deferred:', error instanceof Error ? error.message : String(error));
      });
    };

    // Connect to server
    apiMachine.connect();

    // Every 60 seconds:
    // 1. Prune stale sessions
    // 2. Remove expired log files hourly
    // 3. Check if daemon needs update
    // 4. If outdated, restart with latest version
    // 5. Write heartbeat
    const heartbeatIntervalMs = parseInt(process.env.HAPPYHERD_DAEMON_HEARTBEAT_INTERVAL || '60000');
    let heartbeatRunning = false
    let lastLogCleanupStarted = 0;
    const restartOnStaleVersionAndHeartbeat = setInterval(async () => {
      if (heartbeatRunning) {
        return;
      }
      heartbeatRunning = true;

      if (process.env.DEBUG) {
        logger.debug(`[DAEMON RUN] Health check started at ${new Date().toLocaleString()}`);
      }

      // Prune stale sessions
      for (const [pid, _] of pidToTrackedSession.entries()) {
        if (hasProviderProcessExited(pid)) {
          // The operating system confirmed the process is gone: preserve
          // resume state and explicitly deactivate the session. Elapsed time
          // and inconclusive process probes never perform this transition.
          await onChildExited(pid);
        }
      }
      await sessionProcessLifecycle.retryPending();
      await reconcileAutomationRuns();
      const now = Date.now();
      if (now - lastLogCleanupStarted >= 60 * 60 * 1000) {
        lastLogCleanupStarted = now;
        void removeExpiredLogFiles(configuration.logsDir).then(count => {
          if (count > 0) logger.debug(`[DAEMON RUN] Removed ${count} expired log files`);
        });
      }

      // Check if daemon needs update by detecting whether `dist/index.mjs` was
      // replaced on disk since the daemon started (npm install rewrites the file).
      // Skip if we never captured an initial mtime (dev mode).
      let bundleReplaced = false;
      if (initialBundleMtimeMs > 0) {
        try {
          const currentMtimeMs = statSync(bundlePath).mtimeMs;
          bundleReplaced = currentMtimeMs !== initialBundleMtimeMs;
        } catch {
          // File temporarily missing (e.g. mid-install) — retry on next heartbeat.
        }
      }
      if (bundleReplaced) {
        // The daemon deliberately hands off to the upstream detached lifecycle.
        // Provider sessions are independent processes and remain alive while the
        // daemon changes version and reconnects to them.
        logger.debug('[DAEMON RUN] Daemon bundle replaced on disk, handing off to new daemon');

        clearInterval(restartOnStaleVersionAndHeartbeat);

        // Release the daemon lock BEFORE spawning the new daemon. Otherwise the spawned
        // `happyherd daemon start` reads our still-present daemon.state.json, sees
        // isDaemonRunningCurrentlyInstalledHappyHerdVersion() === true, and exits —
        // leaving nothing running once we also exit.
        await automations.stop();
        await codexCooldowns.dispose();
        accountWaits.dispose();
        await activeCredentialAccounts.dispose();
        await apiMachine.shutdown();
        await stopControlServer();
        await cleanupDaemonState({ pid: process.pid, instanceId: daemonInstanceId });
        await releaseDaemonLock(daemonLockHandle);
        await stopCaffeinate();

        try {
          spawnHappyHerdCLI(['daemon', 'start'], {
            detached: true,
            stdio: 'ignore',
            env: ambientEnvironment,
          });
        } catch (error) {
          logger.debug('[DAEMON RUN] Failed to spawn new daemon, this is quite likely to happen during integration tests as we are cleaning out dist/ directory', error);
        }

        process.exit(0);
      }

      // Before overwriting the daemon state file, confirm this process still holds the active daemon role.
      // Race condition is possible, but thats okay for the time being :D
      const daemonState = await readDaemonState();
      if (daemonState && daemonState.pid !== process.pid) {
        logger.debug('[DAEMON RUN] Somehow a different daemon was started without killing us. We should kill ourselves.')
        requestShutdown('exception', 'A different daemon was started without killing us. We should kill ourselves.')
        // Stop here: overwriting the state file would replace the other daemon's
        // record, which this daemon's shutdown would then delete as its own.
        return;
      }

      // Heartbeat
      try {
        const updatedState: DaemonLocallyPersistedState & { controlToken: string } = {
          pid: process.pid,
          httpPort: controlPort,
          startTime: fileState.startTime,
          startedWithCliVersion: configuration.currentCliVersion,
          instanceId: daemonInstanceId,
          controlToken,
          lastHeartbeat: new Date().toLocaleString(),
          daemonLogPath: fileState.daemonLogPath,
        };
        writeDaemonState(updatedState);
        if (process.env.DEBUG) {
          logger.debug(`[DAEMON RUN] Health check completed at ${updatedState.lastHeartbeat}`);
        }
      } catch (error) {
        logger.debug('[DAEMON RUN] Failed to write heartbeat', error);
      }

      heartbeatRunning = false;
    }, heartbeatIntervalMs); // Every 60 seconds in production

    // Setup signal handlers
    const cleanupAndShutdown = async (source: 'happyherd-app' | 'happy-cli' | 'os-signal' | 'exception', errorMessage?: string) => {
      logger.debug(`[DAEMON RUN] Starting proper cleanup (source: ${source}, errorMessage: ${errorMessage})...`);

      // Clear health check interval
      if (restartOnStaleVersionAndHeartbeat) {
        clearInterval(restartOnStaleVersionAndHeartbeat);
        logger.debug('[DAEMON RUN] Health check interval cleared');
      }
      clearTimeout(legacyRegistrationWindow);

      // Update daemon state before shutting down
      await apiMachine.updateDaemonState((state: DaemonState | null) => ({
        ...state,
        status: 'shutting-down',
        shutdownRequestedAt: Date.now(),
        shutdownSource: source
      }));

      // Give time for metadata update to send
      await new Promise(resolve => setTimeout(resolve, 100));

      await automations.stop();
      await codexCooldowns.dispose();
      accountWaits.dispose();
      await activeCredentialAccounts.dispose();
      await apiMachine.shutdown();
      await stopControlServer();
      // A daemon that stops after another one started must leave that
      // daemon's state and lock files in place.
      await cleanupDaemonState({ pid: process.pid, instanceId: daemonInstanceId });
      await stopCaffeinate();
      await releaseDaemonLock(daemonLockHandle);

      logger.debug('[DAEMON RUN] Cleanup completed, exiting process');
      process.exit(0);
    };

    logger.debug('[DAEMON RUN] Daemon started successfully, waiting for shutdown request');

    // Refresh stored Commander labels without delaying daemon readiness.
    void (async () => {
      const { commanders } = await listCommanders();
      const registry = new Map(commanders.map(commander => [commander.id, commander]));
      const updated = new Map<string, Session>();
      const refresh = async ([sessionId, saved]: [string, PersistedSession]) => {
        const commander = registry.get(saved.metadata.commanderId ?? '');
        if (saved.metadata.machineId !== machineId || !commander) return;
        const binding = {
          commanderName: commander.name,
          commanderPath: commander.commanderPath,
          commanderWorkspace: commander.workspace,
          commanderAgentContextPath: commander.agentContextPath,
        };
        if (Object.entries(binding).every(([key, value]) => saved.metadata[key as keyof Metadata] === value)) return;
        try {
          const session = localSessionFromPersistence(sessionId);
          const client = api.sessionSyncClient(session);
          try {
            await client.waitForConnected();
            const alreadyCurrent = Symbol('Commander metadata already current');
            const applyBinding = (metadata: Metadata): Metadata => {
              const current = registry.get(metadata.commanderId ?? '');
              if (metadata.machineId !== machineId || !current) throw new Error('Session Commander changed');
              const currentBinding = {
                commanderName: current.name,
                commanderPath: current.commanderPath,
                commanderWorkspace: current.workspace,
                commanderAgentContextPath: current.agentContextPath,
              };
              if (Object.entries(currentBinding).every(([key, value]) => metadata[key as keyof Metadata] === value)) throw alreadyCurrent;
              return { ...metadata, ...currentBinding };
            };
            for (let attempt = 0; ; attempt++) {
              try {
                await client.updateMetadata(applyBinding, 10_000);
                break;
              } catch (error) {
                if (error === alreadyCurrent) break;
                if (!(error instanceof Error) || error.message !== 'Metadata version mismatch' || attempt === 2) throw error;
              }
            }
            updated.set(sessionId, session);
          } finally {
            await client.close();
          }
        } catch (error) {
          logger.warn(`[DAEMON RUN] Failed to refresh Commander metadata for session ${sessionId}`, error);
        }
      };
      const entries = Object.entries(persisted);
      for (let i = 0; i < entries.length; i += 10) {
        await Promise.all(entries.slice(i, i + 10).map(refresh));
      }
      if (updated.size === 0) return;
      const records = await loadSessionRecords(credentials.token, { timeout: 60_000 });
      for (const raw of records) {
        const session = updated.get(raw.id);
        if (!session) continue;
        try {
          persistAuthoritativeSession({
            ...session,
            ...(raw.projectId === undefined ? {} : { projectId: raw.projectId }),
            seq: raw.seq,
            metadata: decrypt(session.encryptionKey, session.encryptionVariant, decodeBase64(raw.metadata)) as Metadata,
            metadataVersion: raw.metadataVersion,
            agentState: raw.agentState
              ? decrypt(session.encryptionKey, session.encryptionVariant, decodeBase64(raw.agentState)) as Session['agentState']
              : null,
            agentStateVersion: raw.agentStateVersion,
          });
        } catch (error) {
          logger.warn(`[DAEMON RUN] Failed to refresh Commander metadata for session ${raw.id}`, error);
        }
      }
    })().catch(error => {
      logger.warn('[DAEMON RUN] Failed to load Commanders for session metadata refresh', error);
    });

    // Wait for shutdown request
    const shutdownRequest = await resolvesWhenShutdownRequested;
    await cleanupAndShutdown(shutdownRequest.source, shutdownRequest.errorMessage);
  } catch (error) {
    logger.debug('[DAEMON RUN][FATAL] Failed somewhere unexpectedly - exiting with code 1', error);
    await credentialAccounts?.dispose().catch((cleanupError) => {
      logger.debug('[DAEMON RUN][FATAL] Failed to clean up credential logins', cleanupError);
    });
    process.exit(1);
  }
}
