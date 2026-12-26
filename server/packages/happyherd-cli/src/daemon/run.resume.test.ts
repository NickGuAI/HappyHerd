import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { renameSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { configuration } from '@/configuration';
import axios from 'axios';
import { loadSessionRecords } from '@/api/sessionLookup';
import { encrypt, decrypt, encodeBase64, decodeBase64 } from '@/api/encryption';

import type { Metadata, Session } from '@/api/types';
import type { PersistedSession } from '@/persistence';
import type { ProviderLimitNotice } from '@/credentialPool/providerLimitNotice';
import type { ProviderLimitRotationDependencies } from '@/credentialPool/rotation';
import type {
  SideChatDelegationBrief,
  SideChatLifecycleReceipt,
  SideChatLifecycleRequest,
} from '@/commands/sideChat';
import { formatSideChatDelegationPrompt } from '@/commands/sideChat';
import type { SessionEncryptionData } from './types';
import type { SessionTransportRecovery } from './sessionTransport';
import { superSessionMetadataForReconnect } from '@/utils/createSessionMetadata';

const mocks = vi.hoisted(() => ({
  automationService: undefined as import('@/automations/service').HappyHerdAutomationService | undefined,
  authoritativeActive: false,
  backfillReconnectableSessionForMachine: vi.fn(),
  controlHandlers: undefined as unknown,
  credentialOptions: undefined as { onCooldownReset?: (provider: 'claude' | 'codex' | 'grok') => void } | undefined,
  machineClient: undefined as ({ getRunningSessionCount?: () => number } & Record<string, unknown>) | undefined,
  deactivateSession: vi.fn(),
  exitedPids: new Set<number>(),
  resolveCredentialAccountEnvironment: vi.fn(async (): Promise<any> => ({
    selection: { type: 'unconfigured' },
    env: {},
  })),
  forkClaudeBackendSession: vi.fn(async () => ({
    type: 'success',
    newClaudeSessionId: '22222222-2222-4222-8222-222222222222',
  })),
  forkCodexBackendThread: vi.fn(async () => ({
    type: 'success',
    newCodexThreadId: 'thread-child',
  })),
  hasProviderProcessExited: vi.fn((_pid: number) => false),
  inspectSessionAuthoritative: vi.fn(async (session: unknown) => ({ session, active: false })),
  listCommanders: vi.fn(async (): Promise<any> => ({ commanders: [], globalAgentsPath: null })),
  sessionSyncClient: vi.fn(),
  findSessionAuthoritative: vi.fn(async (session: unknown) => ({ session, active: false })),
  heartbeatDependencies: undefined as { postMessage: (session: unknown, input: unknown) => Promise<unknown> } | undefined,
  persistSession: vi.fn<(id: string, session: PersistedSession) => boolean>(() => true),
  realSessionPersistence: false,
  postSessionEvent: vi.fn(async () => undefined),
  postSideChatBrief: vi.fn(async () => undefined),
  postSessionTask: vi.fn(async (): Promise<{ seq: number }> => ({ seq: 9 })),
  postHeartbeatMessage: vi.fn(async () => undefined),
  readRecentSessionMessages: vi.fn(async (): Promise<any[]> => []),
  readPersistedSessions: vi.fn(() => ({})),
  resolveLocalReconnectableSession: vi.fn(),
  rotateProviderSessionAfterLimit: vi.fn(),
  rotationDependencies: undefined as ProviderLimitRotationDependencies | undefined,
  rpcHandlers: undefined as unknown,
  spawnHappyHerdCLI: vi.fn(),
  isTmuxAvailable: vi.fn(async () => false),
  spawnInTmux: vi.fn(),
}));

vi.mock('@/api/api', () => ({
  ApiClient: {
    create: vi.fn(async () => ({
      deactivateSession: mocks.deactivateSession,
      inspectSessionAuthoritative: mocks.inspectSessionAuthoritative,
      sessionSyncClient: mocks.sessionSyncClient,
      findSessionAuthoritative: mocks.findSessionAuthoritative,
      postSessionEvent: mocks.postSessionEvent,
      postHeartbeatMessage: mocks.postHeartbeatMessage,
      postSideChatBrief: mocks.postSideChatBrief,
      postSessionTask: mocks.postSessionTask,
      readRecentSessionMessages: mocks.readRecentSessionMessages,
      getOrCreateMachine: vi.fn(async ({ metadata }: { metadata: Metadata }) => ({
        id: 'machine-record',
        metadata,
      })),
      machineSyncClient: vi.fn(() => (mocks.machineClient = {
        connect: vi.fn(),
        forkClaudeBackendSession: mocks.forkClaudeBackendSession,
        forkCodexBackendThread: mocks.forkCodexBackendThread,
        setRPCHandlers: vi.fn((handlers: unknown) => {
          mocks.rpcHandlers = handlers;
        }),
        shutdown: vi.fn(),
        updateDaemonState: vi.fn(async () => undefined),
      })),
    })),
  },
}));

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  return { ...original, renameSync: vi.fn(original.renameSync) };
});

vi.mock('@/persistence', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/persistence')>();
  return {
    ...original,
    persistSessionRegistration: (id: string, session: PersistedSession, bootTimeMs: number) => mocks.realSessionPersistence
      ? original.persistSessionRegistration(id, session, bootTimeMs)
      : Promise.resolve(mocks.persistSession(id, session)).then(() => undefined),
    acquireDaemonLock: vi.fn(async () => ({})),
    persistSession: mocks.persistSession,
    readDaemonState: vi.fn(async () => null),
    readPersistedSessions: mocks.readPersistedSessions,
    releaseDaemonLock: vi.fn(async () => undefined),
    writeDaemonState: vi.fn(),
    writeLegacyDaemonState: vi.fn(),
  };
});

vi.mock('@/daemon/controlClient', () => ({
  cleanupDaemonState: vi.fn(async () => undefined),
  isDaemonRunningCurrentlyInstalledHappyHerdVersion: vi.fn(async () => false),
  listDaemonSessions: vi.fn(async () => []),
  stopDaemon: vi.fn(async () => undefined),
}));

vi.mock('@/daemon/controlServer', () => ({
  startDaemonControlServer: vi.fn(async (handlers: unknown) => {
    mocks.controlHandlers = handlers;
    return { port: 39001, controlToken: '1'.repeat(64), stop: vi.fn(async () => undefined) };
  }),
}));

vi.mock('@/resume/localResumeStore', () => ({
  backfillReconnectableSessionForMachine: mocks.backfillReconnectableSessionForMachine,
  resolveLocalReconnectableSession: mocks.resolveLocalReconnectableSession,
}));

vi.mock('@/utils/spawnHappyHerdCLI', () => ({
  spawnHappyHerdCLI: mocks.spawnHappyHerdCLI,
}));

vi.mock('@/utils/tmux', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/utils/tmux')>(),
  isTmuxAvailable: mocks.isTmuxAvailable,
  getTmuxUtilities: () => ({ spawnInTmux: mocks.spawnInTmux }),
}));

vi.mock('@/ui/auth', () => ({
  authAndSetupMachineIfNeeded: vi.fn(async () => ({
    credentials: { token: 'test-token' },
    machineId: 'machine-1',
  })),
}));

vi.mock('@/ui/logger', () => ({
  logger: {
    debug: vi.fn(),
    debugLargeJson: vi.fn(),
    logFilePath: '/tmp/happyherd-daemon-test.log',
    warn: vi.fn(),
  },
}));

vi.mock('@/ui/doctor', () => ({
  getEnvironmentInfo: vi.fn(() => ({})),
}));

vi.mock('@/utils/caffeinate', () => ({
  startCaffeinate: vi.fn(() => false),
  stopCaffeinate: vi.fn(async () => undefined),
}));

vi.mock('@/utils/detectCLI', () => ({
  detectCLIAvailability: vi.fn(() => ({ claude: true, codex: true, gemini: false, grok: true, dsh: true, opencode: false, agy: true, detectedAt: 1 })),
}));

vi.mock('@/capabilities/agentCapabilities', () => ({
  buildBaselineAgentCapabilities: vi.fn(() => ({
    claude: {
      detectedAt: 1,
      sources: { models: 'test', effortLevels: 'test', permissionModes: 'test' },
      models: [
        { code: 'default', value: 'Default' },
        { code: 'claude-opus-test', value: 'Claude Opus Test' },
      ],
      effortLevels: [
        { code: 'max', value: 'Max', isDefault: true },
        { code: 'high', value: 'High' },
      ],
      permissionModes: [
        { code: 'default', value: 'Default', isDefault: true },
        { code: 'bypassPermissions', value: 'Bypass permissions' },
        { code: 'plan', value: 'Plan' },
        { code: 'dontAsk', value: 'Deny without asking' },
      ],
    },
    codex: {
      detectedAt: 1,
      sources: { models: 'test', effortLevels: 'test', permissionModes: 'test' },
      models: [
        { code: 'gpt-5.6-codex', value: 'GPT-5.6 Codex', isDefault: true },
        { code: 'gpt-custom', value: 'GPT Custom' },
      ],
      effortLevels: [
        { code: 'xhigh', value: 'Extra high', isDefault: true },
        { code: 'high', value: 'High' },
      ],
      permissionModes: [
        { code: 'default', value: 'Ask first' },
        { code: 'auto', value: 'Auto' },
        { code: 'read-only', value: 'Read only' },
        { code: 'safe-yolo', value: 'Workspace', isDefault: true },
        { code: 'yolo', value: 'Full access' },
      ],
    },
    grok: {
      detectedAt: 1,
      sources: { models: 'test', effortLevels: 'test', permissionModes: 'test' },
      models: [{ code: 'grok-build', value: 'GrokBuild', isDefault: true }],
      effortLevels: [],
      permissionModes: [
        { code: 'default', value: 'Default', isDefault: true },
        { code: 'bypassPermissions', value: 'Bypass permissions' },
        { code: 'dontAsk', value: 'Deny without asking' },
      ],
      acp: { loadSession: true, prompt: { image: true } },
    },
    dsh: {
      detectedAt: 1,
      sources: { models: 'test', effortLevels: 'test', permissionModes: 'test' },
      models: [{ code: 'deepseek-chat', value: 'DeepSeek Chat', isDefault: true }],
      effortLevels: [],
      permissionModes: [
        { code: 'default', value: 'Default', isDefault: true },
        { code: 'danger-full-access', value: 'Full access' },
      ],
      acp: { loadSession: false, resumeSession: true, prompt: { image: false } },
    },
    agy: {
      detectedAt: 1,
      sources: { models: 'test', effortLevels: 'test', permissionModes: 'test' },
      models: [{
        code: 'Gemini 3.8 Flash', value: 'Gemini 3.8 Flash', isDefault: true,
        effortLevels: [
          { code: 'low', value: 'Low' },
          { code: 'medium', value: 'Medium', isDefault: true },
          { code: 'high', value: 'High' },
        ],
      }, { code: 'Claude Sonnet 4.6 (Thinking)', value: 'Claude Sonnet 4.6 (Thinking)', effortLevels: [] }],
      effortLevels: [],
      permissionModes: [
        { code: 'default', value: 'Default', isDefault: true },
        { code: 'bypassPermissions', value: 'Bypass permissions' },
      ],
    },
  })),
}));

vi.mock('@/resume/localHappyHerdAgentAuth', () => ({
  detectResumeSupport: vi.fn(() => ({ happyAgentAuthenticated: true })),
}));

vi.mock('@/agentContext/commanderContext', () => ({
  agentContextRoot: () => configuration.happyHomeDir,
  listCommanders: mocks.listCommanders,
  contextEnvironment: vi.fn(() => ({})),
  prepareCommanderContext: vi.fn(async () => ({
    commander: null,
    contextHash: 'context-hash',
    bundlePath: '/tmp/context.md',
    globalAgentsPath: null,
    globalAgentContextPath: '/tmp/agentcontext',
    projectGuidancePath: null,
  })),
}));

vi.mock('@/automations/service', () => ({
  HappyHerdAutomationService: class {
    constructor(_machine: unknown, _spawn: unknown, heartbeat: typeof mocks.heartbeatDependencies) {
      mocks.heartbeatDependencies = heartbeat;
      if (mocks.automationService) return mocks.automationService as unknown as this;
    }
    start = vi.fn(async () => undefined);
    stop = vi.fn(async () => undefined);
    listActiveRuns = vi.fn(async () => []);
  },
}));

vi.mock('@/daemon/processStatus', () => ({
  hasProviderProcessExited: mocks.hasProviderProcessExited,
}));

vi.mock('@/daemon/happyherdTerminalBoot', () => ({
  startHappyHerdTerminalDaemon: vi.fn(),
}));

vi.mock('@/credentialPool/store', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/credentialPool/store')>(),
  resolveCredentialAccountEnvironment: mocks.resolveCredentialAccountEnvironment,
}));

vi.mock('@/credentialPool/manager', () => ({
  CredentialAccountManager: class {
    constructor(options: typeof mocks.credentialOptions) { mocks.credentialOptions = options; }
    dispose = vi.fn(async () => undefined);
  },
}));

vi.mock('@/credentialPool/rotation', () => ({
  rotateProviderSessionAfterLimit: mocks.rotateProviderSessionAfterLimit,
}));

import {
  initialMachineMetadata,
  resolveDaemonAgentCommand,
  resolveDaemonResumeAgent,
  resolveSideChatResumeProvider,
  startDaemon,
} from './run';
import { prepareCommanderContext } from '@/agentContext/commanderContext';
import { resolveEffectiveSessionSettings } from '@/capabilities/sessionLaunchSettings';
import { DefaultAssistantApi } from '@/api/defaultAssistant';
import { CodexAppServerClient } from '@/codex/codexAppServerClient';
import { CodexCooldownRefresher } from '@/credentialPool/codexCooldownRefresh';
import * as defaultAssistantCommander from '@/agentContext/defaultAssistant';
import { logger } from '@/ui/logger';

type CapturedRpcHandlers = {
  requestShutdown: () => void;
  spawnSession: (options: {
    directory: string;
    agent: 'claude' | 'codex';
    effectiveSettings: import('@/modules/common/registerCommonHandlers').SpawnSessionOptions['effectiveSettings'];
    automation?: import('@/modules/common/registerCommonHandlers').SpawnSessionOptions['automation'];
    continuedFromSessionId?: string;
    isSuperSession?: boolean;
    environmentVariables?: Record<string, string>;
  }) => Promise<{ type: string; sessionId?: string; errorMessage?: string; settings?: unknown }>;
  resumeSession: (
    sessionId: string,
    options?: {
      model?: string;
      effortLevel?: string;
      permissionMode?: string;
      replayQueueMessageId?: string;
    },
  ) => Promise<{ type: string; sessionId?: string; errorMessage?: string; settings?: unknown }>;
  changeGrokPermissionMode: (request: {
    sessionId: string;
    permissionMode: string;
  }) => Promise<{ type: 'success'; sessionId: string; permissionMode: string }>;
};

type CapturedControlHandlers = {
  sessionTransport: SessionTransportRecovery;
  stopSession: (sessionId: string) => boolean;
  sendLocalMessage: (request: import('./localSessionClient').LocalSessionSendRequest) => Promise<import('./localSessionClient').LocalSessionSendReceipt>;
  inspectLocalSession: (request: import('./localSessionClient').LocalSessionInspectRequest) => Promise<import('./localSessionClient').LocalSessionInspectReceipt>;
  ensureDefaultAssistant: (fresh?: boolean) => Promise<import('./defaultAssistant').DefaultAssistantReceipt>;
  createLocalSession: (request: import('./controlServer').LocalSessionCreationRequest) => Promise<import('./controlServer').LocalSessionCreationReceipt>;
  onHappyHerdSessionWebhook: (
    sessionId: string,
    metadata: Metadata,
    encryption?: SessionEncryptionData,
    nativeResumeId?: string,
    nativeResumeFailed?: boolean,
  ) => void | Promise<void>;
  onProviderLimited: (notice: ProviderLimitNotice) => boolean;
  sideChat: (request: SideChatLifecycleRequest) => Promise<SideChatLifecycleReceipt>;
};

const originalSessionsFile = configuration.sessionsFile;
let daemonRun: Promise<void> | undefined;
let originalCodexHome: string | undefined;
const temporaryDirectories: string[] = [];
const defaultAgentCapabilities = initialMachineMetadata.agentCapabilities;
const defaultCLIAvailability = initialMachineMetadata.cliAvailability;
const sideChatBrief: SideChatDelegationBrief = {
  outcome: 'Deliver the delegated change.',
  scope: 'Change the owned workstream only.',
  dependencies: 'Use the parent context.',
  writeOwnership: '/srv/project/owned.ts',
  verification: 'Run the focused checks.',
  handoff: 'Return result, evidence, blockers, and remaining work.',
};
const codexAdvertisedDefaultSettings = {
  provider: 'codex' as const,
  model: 'gpt-5.6-codex',
  effort: 'xhigh',
  permission: 'safe-yolo',
};
const commanderResumeCases = [
  {
    label: 'uses a reassigned Commander from authoritative metadata',
    commander: {
      id: 'athena',
      name: 'Athena',
      path: '/home/test/.happyherd/commanders/athena/COMMANDER.md',
      workspace: '/srv/project',
      agentContextPath: '/home/test/.happyherd/commanders/athena/agentcontext',
    },
  },
  {
    label: 'honors authoritative Commander detachment',
    commander: null,
  },
] as const;

describe('daemon session continuity', () => {
  it('resolves first-class ACP resume commands for GrokBuild and DSH', () => {
    expect(resolveDaemonAgentCommand('grok')).toBe('grok');
    expect(resolveDaemonResumeAgent({ flavor: 'grok' } as Metadata)).toBe('grok');
    expect(resolveDaemonAgentCommand('dsh')).toBe('dsh');
    expect(resolveDaemonResumeAgent({ flavor: 'dsh', acpSessionId: 'provider-session' } as Metadata)).toBe('dsh');
    expect(resolveSideChatResumeProvider({ flavor: 'dsh', isSideChat: true } as Metadata)).toBe('dsh');
    expect(resolveSideChatResumeProvider({ flavor: 'gemini', isSideChat: true } as Metadata)).toBe('gemini');
    expect(resolveSideChatResumeProvider({ flavor: 'agy', isSideChat: true } as Metadata)).toBe('agy');
    expect(resolveSideChatResumeProvider({ flavor: 'dsh' } as Metadata)).toBe('dsh');
    expect(resolveDaemonAgentCommand('future-provider' as any)).toBeNull();
    expect(resolveDaemonResumeAgent({ flavor: 'future-provider' } as Metadata)).toBeNull();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    daemonRun = undefined;
    mocks.controlHandlers = undefined;
    mocks.automationService = undefined;
    mocks.credentialOptions = undefined;
    mocks.heartbeatDependencies = undefined;
    mocks.rpcHandlers = undefined;
    mocks.authoritativeActive = false;
    mocks.exitedPids.clear();
    mocks.hasProviderProcessExited.mockImplementation((pid: number) => mocks.exitedPids.has(pid));
    mocks.inspectSessionAuthoritative.mockImplementation(async (session: unknown) => ({
      session,
      active: mocks.authoritativeActive,
    }));
    mocks.persistSession.mockReturnValue(true);
    mocks.realSessionPersistence = false;
    mocks.postSessionTask.mockResolvedValue({ seq: 9 });
    mocks.readRecentSessionMessages.mockResolvedValue([]);
    mocks.readPersistedSessions.mockReturnValue({});
    mocks.listCommanders.mockResolvedValue({ commanders: [], globalAgentsPath: null });
    mocks.sessionSyncClient.mockReset();
    mocks.isTmuxAvailable.mockResolvedValue(false);
    mocks.resolveCredentialAccountEnvironment.mockResolvedValue({
      selection: { type: 'unconfigured' },
      env: {},
    });
    mocks.rotateProviderSessionAfterLimit.mockImplementation(async (
      _notice: ProviderLimitNotice,
      dependencies: ProviderLimitRotationDependencies,
    ) => {
      mocks.rotationDependencies = dependencies;
      return { type: 'rotated', account: 'account-two' };
    });
    mocks.rotationDependencies = undefined;
    initialMachineMetadata.agentCapabilities = defaultAgentCapabilities;
    initialMachineMetadata.cliAvailability = defaultCLIAvailability;
    originalCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = '/ambient/wrong-provider-home';
    vi.spyOn(process, 'on').mockImplementation((() => process) as typeof process.on);
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  });

  afterEach(async () => {
    const rpc = mocks.rpcHandlers as CapturedRpcHandlers | undefined;
    if (daemonRun && rpc?.requestShutdown) {
      const timeoutSpy = vi.spyOn(global, 'setTimeout');
      rpc.requestShutdown();
      // Own the timers created synchronously by shutdown instead of guessing
      // their delay. process.exit is mocked, so its fallback otherwise escapes
      // this fixture and can fire after the process mock has been restored.
      const shutdownTimers = timeoutSpy.mock.results
        .filter((result) => result.type === 'return')
        .map((result) => result.value as ReturnType<typeof setTimeout>);
      try {
        expect(shutdownTimers).toHaveLength(1);
        await daemonRun;
      } finally {
        for (const timer of shutdownTimers) clearTimeout(timer);
      }
    }
    if (originalCodexHome === undefined) {
      delete process.env.CODEX_HOME;
    } else {
      process.env.CODEX_HOME = originalCodexHome;
    }
    for (const directory of temporaryDirectories.splice(0)) {
      await rm(directory, { recursive: true, force: true });
    }
    Object.defineProperty(configuration, 'sessionsFile', { value: originalSessionsFile });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    { changed: false, http: false }, { changed: true, http: false },
    { changed: false, http: true }, { changed: true, http: true },
  ])('answers a large registration burst (changed: $changed, HTTP: $http)', async ({ changed, http }) => {
    const actual = await vi.importActual<typeof import('@/persistence')>('@/persistence');
    const directory = await mkdtemp(join(tmpdir(), 'registration-burst-'));
    temporaryDirectories.push(directory);
    Object.defineProperty(configuration, 'sessionsFile', { value: join(directory, 'sessions.json') });
    mocks.realSessionPersistence = true;
    const records: Record<string, PersistedSession> = Object.fromEntries(Array.from({ length: 2000 }, (_, index) => [
      `burst-${index}`, {
        encryptionKey: Buffer.alloc(32, 5).toString('base64'), encryptionVariant: 'dataKey',
        seq: 8, metadataVersion: 2, agentStateVersion: 3, savedAt: Date.now(),
        metadata: {
          path: '/workspace/session', host: 'test-host', machineId: 'machine-1', hostPid: 20000 + index,
          homeDir: '/home/test', happyHomeDir: '/home/test/.happyherd', happyLibDir: '/app', happyToolsDir: '/app/tools',
          summary: { text: 'x'.repeat(11000), updatedAt: 1 },
        },
      },
    ]));
    const serialized = JSON.stringify({ sessions: records }, null, 2);
    expect(Buffer.byteLength(serialized)).toBeGreaterThan(20_000_000);
    await writeFile(configuration.sessionsFile, serialized);
    mocks.readPersistedSessions.mockImplementation(actual.readPersistedSessions);
    mocks.persistSession.mockImplementation(actual.persistSession);
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    vi.mocked(renameSync).mockClear();
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const requests = Object.entries(records).slice(0, 120).map(([id, saved]) => ({
      sessionId: id, metadata: { ...saved.metadata, ...(changed ? { path: '/workspace/changed' } : {}) },
      encryption: {
        encryptionKey: Buffer.alloc(32, changed ? 6 : 5), encryptionVariant: changed ? 'legacy' as const : 'dataKey' as const,
        seq: changed ? 9 : 8, metadataVersion: changed ? 3 : 2, agentStateVersion: changed ? 4 : 3,
      },
    }));
    if (http) {
      const realControl = await vi.importActual<typeof import('./controlServer')>('./controlServer');
      const server = await realControl.startDaemonControlServer(
        mocks.controlHandlers as Parameters<typeof realControl.startDaemonControlServer>[0],
      );
      try {
        const durations = await Promise.all(requests.map(async (request) => {
          const start = performance.now();
          const response = await fetch(`http://127.0.0.1:${server.port}/session-started`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.controlToken}` }, signal: AbortSignal.timeout(5000),
            body: JSON.stringify({ ...request, encryption: {
              ...request.encryption, encryptionKey: request.encryption.encryptionKey.toString('base64'),
            } }),
          });
          expect(response.status).toBe(200);
          expect(await response.json()).toEqual({ status: 'ok' });
          return performance.now() - start;
        }));
        expect(Math.max(...durations)).toBeLessThan(5000);
        console.log(JSON.stringify({ registrations: requests.length, bytes: Buffer.byteLength(serialized), changed,
          maximumResponseMs: Math.round(Math.max(...durations)) }));
      } finally {
        await server.stop();
      }
    } else {
      await Promise.all(requests.map(({ sessionId, metadata, encryption }) => (
        control.onHappyHerdSessionWebhook(sessionId, metadata, encryption)
      )));
    }
    const rewrites = vi.mocked(renameSync).mock.calls.filter(([, target]) => target === configuration.sessionsFile);
    // The handler burst gives a deterministic work count; real HTTP above also
    // proves that clients receive the response well inside their 10s deadline.
    if (!http || !changed) expect(rewrites).toHaveLength(changed ? 1 : 0);
    const reloaded = actual.readPersistedSessions();
    expect(Object.keys(reloaded)).toHaveLength(2000);
    for (const [id, saved] of Object.entries(records).slice(0, 120)) {
      expect(reloaded[id]).toMatchObject(changed ? {
        encryptionKey: Buffer.alloc(32, 6).toString('base64'), encryptionVariant: 'legacy',
        seq: 9, metadataVersion: 3, agentStateVersion: 4, metadata: { path: '/workspace/changed' },
      } : saved);
    }
  }, 90_000);

  it('persists a newer account version on host re-registration and skips an unchanged repeat', async () => {
    const actual = await vi.importActual<typeof import('@/persistence')>('@/persistence');
    const directory = await mkdtemp(join(tmpdir(), 'registration-version-'));
    temporaryDirectories.push(directory);
    Object.defineProperty(configuration, 'sessionsFile', { value: join(directory, 'sessions.json') });
    mocks.realSessionPersistence = true;
    mocks.readPersistedSessions.mockImplementation(actual.readPersistedSessions);
    mocks.persistSession.mockImplementation(actual.persistSession);
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.controlHandlers).toBeDefined());
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const metadata: Metadata = {
      path: '/workspace', host: 'host', machineId: 'machine-1', hostPid: 4333,
      homeDir: '/home/test', happyHomeDir: '/home/test/.happyherd', happyLibDir: '/app', happyToolsDir: '/app/tools',
      flavor: 'claude', providerAccount: 'one', providerAccountId: 'account-id', providerAccountCredentialVersion: 1,
    };
    const encryption: SessionEncryptionData = {
      encryptionKey: new Uint8Array(32).fill(5), encryptionVariant: 'dataKey', seq: 8, metadataVersion: 2, agentStateVersion: 3,
    };
    await control.onHappyHerdSessionWebhook('version-session', metadata, encryption);
    vi.mocked(renameSync).mockClear();
    const current = { ...metadata, providerAccountCredentialVersion: 2 };
    const currentEncryption = { ...encryption, metadataVersion: 3 };
    await control.onHappyHerdSessionWebhook('version-session', current, currentEncryption);
    expect(actual.readPersistedSessions()['version-session']).toMatchObject({
      metadataVersion: 3, metadata: { providerAccountId: 'account-id', providerAccountCredentialVersion: 2 },
    });
    expect(vi.mocked(renameSync).mock.calls.filter(([, target]) => target === configuration.sessionsFile)).toHaveLength(1);
    await control.onHappyHerdSessionWebhook('version-session', current, currentEncryption);
    expect(vi.mocked(renameSync).mock.calls.filter(([, target]) => target === configuration.sessionsFile)).toHaveLength(1);
    const notice = { sessionId: 'version-session', provider: 'claude' as const, account: 'one', accountId: 'account-id', limitedUntil: Date.now() + 60_000 };
    expect(control.onProviderLimited({ ...notice, credentialVersion: 1 })).toBe(false);
    expect(control.onProviderLimited({ ...notice, credentialVersion: 2 })).toBe(true);
    await vi.waitFor(() => expect(mocks.rotateProviderSessionAfterLimit).toHaveBeenCalledOnce());
  });

  async function localMessagingFixture(machineId = 'machine-1', provider: 'codex' | 'claude' = 'codex') {
    const sessionId = 'local-command-session';
    const metadata: Metadata = {
      path: process.cwd(), host: 'test-host', machineId,
      homeDir: '/home/test', happyHomeDir: '/home/test/.happyherd', happyLibDir: '/app', happyToolsDir: '/app/tools',
      flavor: provider,
      ...(provider === 'codex' ? { codexThreadId: 'thread-local' } : { claudeSessionId: '44444444-4444-4444-8444-444444444444' }),
      commanderId: 'selected', commanderName: 'Selected Commander',
      summary: { text: 'Delegated task', updatedAt: 1 },
    };
    const encryption: SessionEncryptionData = {
      encryptionKey: new Uint8Array(32).fill(5), encryptionVariant: 'dataKey', seq: 8, metadataVersion: 2, agentStateVersion: 3,
    };
    mocks.readPersistedSessions.mockReturnValue({ [sessionId]: {
      ...encryption, encryptionKey: Buffer.from(encryption.encryptionKey).toString('base64'), metadata, savedAt: 1,
    } });
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 4321, kill: vi.fn(), on: vi.fn() });
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    return { sessionId, metadata, encryption, control: mocks.controlHandlers as CapturedControlHandlers };
  }

  it('removes a wait for a session missing from this machine before account selection', async () => {
    const root = await mkdtemp(join(tmpdir(), 'daemon-missing-wait-'));
    temporaryDirectories.push(root);
    const originalHome = configuration.happyHomeDir;
    Object.defineProperty(configuration, 'happyHomeDir', { value: root, configurable: true });
    try {
      const file = join(root, 'provider-account-waits.json');
      await writeFile(file, JSON.stringify([{
        sessionId: 'missing', provider: 'codex', account: 'one',
        incidentId: 'missing-incident', limitedUntil: Date.now() + 60_000,
      }]));
      daemonRun = startDaemon();
      await vi.waitFor(async () => expect(JSON.parse(await readFile(file, 'utf8'))).toEqual([]));
      expect(mocks.inspectSessionAuthoritative).not.toHaveBeenCalled();
      expect(mocks.spawnHappyHerdCLI).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(configuration, 'happyHomeDir', { value: originalHome, configurable: true });
    }
  });

  it('keeps a wait when the local session store cannot be read', async () => {
    const root = await mkdtemp(join(tmpdir(), 'daemon-unreadable-wait-'));
    temporaryDirectories.push(root);
    const originalHome = configuration.happyHomeDir;
    Object.defineProperty(configuration, 'happyHomeDir', { value: root, configurable: true });
    const wait = { sessionId: 'waiting', provider: 'codex', account: 'one', incidentId: 'incident', limitedUntil: 1 };
    try {
      const file = join(root, 'provider-account-waits.json');
      await writeFile(file, JSON.stringify([wait]));
      mocks.readPersistedSessions.mockReturnValueOnce({}).mockImplementationOnce(() => { throw new Error('read failed'); });
      daemonRun = startDaemon();
      await vi.waitFor(() => expect(mocks.readPersistedSessions).toHaveBeenCalledWith({ throwOnError: true }));
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual([wait]);
    } finally {
      Object.defineProperty(configuration, 'happyHomeDir', { value: originalHome, configurable: true });
    }
  });

  it.each(['stop', 'resume', 'message', 'archive', 'archive-requested'] as const)(
    'removes a persisted quota wait on the actual %s path', async (action) => {
      const root = await mkdtemp(join(tmpdir(), 'daemon-account-wait-'));
      temporaryDirectories.push(root);
      const originalHome = configuration.happyHomeDir;
      const originalPool = configuration.credentialPoolFile;
      const originalAccounts = configuration.credentialPoolDir;
      const paths = { stateFile: join(root, 'pool.json'), accountsDir: join(root, 'accounts') };
      Object.defineProperty(configuration, 'happyHomeDir', { value: root, configurable: true });
      Object.defineProperty(configuration, 'credentialPoolFile', { value: paths.stateFile, configurable: true });
      Object.defineProperty(configuration, 'credentialPoolDir', { value: paths.accountsDir, configurable: true });
      try {
        const { upsertCredentialAccount } = await vi.importActual<typeof import('@/credentialPool/store')>('@/credentialPool/store');
        const account = await upsertCredentialAccount({
          provider: 'codex', name: 'one', credential: { type: 'auth-file', path: join(root, 'auth.json') },
          limitedUntil: action.startsWith('archive') ? null : Date.now() + 60_000,
        }, { paths, now: 1 });
        await writeFile(join(root, 'provider-account-waits.json'), JSON.stringify([{
          sessionId: 'local-command-session', provider: 'codex', account: 'one',
          accountId: account.id, incidentId: 'wait-incident', limitedUntil: Date.now() + 60_000,
        }]));
        if (action.startsWith('archive')) {
          mocks.inspectSessionAuthoritative.mockImplementation(async (input: unknown) => {
            const session = input as Session;
            return { session: { ...session, metadata: { ...session.metadata, lifecycleState: action === 'archive' ? 'archived' : 'archiveRequested' } }, active: false };
          });
        }
        const { sessionId, metadata, encryption, control } = await localMessagingFixture();
        if (action === 'stop') expect(control.stopSession(sessionId)).toBe(true);
        if (action === 'message' || action === 'resume') {
          const rpc = mocks.rpcHandlers as CapturedRpcHandlers;
          const operation = action === 'message'
            ? control.sendLocalMessage({ sessionId, messageId: 'user-message', text: 'hello' })
            : rpc.resumeSession(sessionId);
          await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
          control.onHappyHerdSessionWebhook(sessionId, { ...metadata, hostPid: 4321, spawnSettings: codexAdvertisedDefaultSettings }, encryption);
          const receipt = await operation;
          if (action === 'message') expect(receipt).toMatchObject({ success: true });
          else expect(receipt).toMatchObject({ type: 'success' });
        }
        await vi.waitFor(async () => expect(JSON.parse(await readFile(join(root, 'provider-account-waits.json'), 'utf8'))).toEqual([]));
        if (action.startsWith('archive') || action === 'stop') expect(mocks.postSessionTask).not.toHaveBeenCalled();
        if (action.startsWith('archive')) expect(mocks.spawnHappyHerdCLI).not.toHaveBeenCalled();
        if (action === 'message') expect(mocks.postSessionTask).toHaveBeenCalledWith(expect.anything(), { localId: 'user-message', text: 'hello' });
      } finally {
        Object.defineProperty(configuration, 'happyHomeDir', { value: originalHome, configurable: true });
        Object.defineProperty(configuration, 'credentialPoolFile', { value: originalPool, configurable: true });
        Object.defineProperty(configuration, 'credentialPoolDir', { value: originalAccounts, configurable: true });
      }
    },
  );

  it.each([
    { trigger: 'expired', target: 'one' }, { trigger: 'timer', target: 'one' },
    { trigger: 'expired', target: 'two' }, { trigger: 'refreshed', target: 'one' },
  ] as const)(
    'continues a persisted quota wait after daemon start when $trigger using $target', async ({ trigger, target }) => {
      const root = await mkdtemp(join(tmpdir(), 'daemon-recover-wait-'));
      temporaryDirectories.push(root);
      const originalHome = configuration.happyHomeDir;
      const originalPool = configuration.credentialPoolFile;
      const originalAccounts = configuration.credentialPoolDir;
      const paths = { stateFile: join(root, 'pool.json'), accountsDir: join(root, 'accounts') };
      Object.defineProperty(configuration, 'happyHomeDir', { value: root, configurable: true });
      Object.defineProperty(configuration, 'credentialPoolFile', { value: paths.stateFile, configurable: true });
      Object.defineProperty(configuration, 'credentialPoolDir', { value: paths.accountsDir, configurable: true });
      try {
        const { upsertCredentialAccount } = await vi.importActual<typeof import('@/credentialPool/store')>('@/credentialPool/store');
        const account = await upsertCredentialAccount({
          provider: 'codex', name: 'one', credential: { type: 'auth-file', path: join(root, 'auth.json') },
          limitedUntil: trigger === 'timer' ? Date.now() + 800 : trigger === 'refreshed' ? Date.now() + 3_600_000 : null,
        }, { paths, now: 1 });
        if (trigger === 'refreshed') {
          await writeFile(join(root, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fixture', account_id: 'fixture' } }));
          vi.spyOn(CodexAppServerClient.prototype, 'connect').mockResolvedValue();
          vi.spyOn(CodexAppServerClient.prototype, 'readAccountRateLimits').mockResolvedValue({ ordinaryUsageAllowed: true });
        }
        let refresherStopped = false;
        const disposeRefresher = CodexCooldownRefresher.prototype.dispose;
        vi.spyOn(CodexCooldownRefresher.prototype, 'dispose').mockImplementation(async function (this: CodexCooldownRefresher) {
          await disposeRefresher.call(this);
          refresherStopped = true;
        });
        onTestFinished(() => expect(refresherStopped).toBe(true));
        const other = target === 'two' ? await upsertCredentialAccount({
          provider: 'codex', name: 'two', credential: { type: 'auth-file', path: join(root, 'other-auth.json') },
        }, { paths, now: 2 }) : account;
        await writeFile(join(root, 'provider-account-waits.json'), JSON.stringify([{
          sessionId: 'local-command-session', provider: 'codex', account: 'one', accountId: account.id,
          incidentId: 'wait-incident', limitedUntil: Date.now() + 800,
        }]));
        const { sessionId, metadata, encryption, control } = await localMessagingFixture();
        await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce(), { timeout: 5_000 });
        expect(mocks.postSessionTask).not.toHaveBeenCalled();
        control.onHappyHerdSessionWebhook(sessionId, { ...metadata, hostPid: 4321, providerAccount: target, providerAccountId: other.id, spawnSettings: codexAdvertisedDefaultSettings }, encryption);
        await vi.waitFor(async () => expect(JSON.parse(await readFile(join(root, 'provider-account-waits.json'), 'utf8'))).toEqual([]));
        expect(mocks.postSessionTask).toHaveBeenCalledWith(expect.objectContaining({ id: sessionId }), {
          localId: 'wait-incident-continue', text: 'continue',
        });
        expect(mocks.postSessionTask).toHaveBeenCalledOnce();
        if (target === 'two') {
          expect(mocks.postSessionEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
            type: 'provider-account-switched', fromAccount: 'one', toAccount: 'two', incidentId: 'wait-incident',
          }), 'wait-incident');
          expect(mocks.postSessionEvent.mock.invocationCallOrder[0]).toBeLessThan(mocks.postSessionTask.mock.invocationCallOrder[0]);
        } else {
          expect(mocks.postSessionEvent).not.toHaveBeenCalled();
        }
      } finally {
        Object.defineProperty(configuration, 'happyHomeDir', { value: originalHome, configurable: true });
        Object.defineProperty(configuration, 'credentialPoolFile', { value: originalPool, configurable: true });
        Object.defineProperty(configuration, 'credentialPoolDir', { value: originalAccounts, configurable: true });
      }
    },
  );

  it.each([2, 3])('does not start a waiting session archived on recovery read %i', async (archiveAt) => {
    const root = await mkdtemp(join(tmpdir(), 'daemon-wait-archive-race-'));
    temporaryDirectories.push(root);
    const originalHome = configuration.happyHomeDir;
    const originalPool = configuration.credentialPoolFile;
    const originalAccounts = configuration.credentialPoolDir;
    const paths = { stateFile: join(root, 'pool.json'), accountsDir: join(root, 'accounts') };
    Object.defineProperty(configuration, 'happyHomeDir', { value: root, configurable: true });
    Object.defineProperty(configuration, 'credentialPoolFile', { value: paths.stateFile, configurable: true });
    Object.defineProperty(configuration, 'credentialPoolDir', { value: paths.accountsDir, configurable: true });
    try {
      const { upsertCredentialAccount } = await vi.importActual<typeof import('@/credentialPool/store')>('@/credentialPool/store');
      const account = await upsertCredentialAccount({
        provider: 'codex', name: 'one', credential: { type: 'auth-file', path: join(root, 'auth.json') },
      }, { paths, now: 1 });
      await writeFile(join(root, 'provider-account-waits.json'), JSON.stringify([{
        sessionId: 'local-command-session', provider: 'codex', account: 'one', accountId: account.id,
        incidentId: 'wait-incident', limitedUntil: 1,
      }]));
      let reads = 0;
      mocks.inspectSessionAuthoritative.mockImplementation(async (input: unknown) => {
        const session = input as Session;
        reads += 1;
        return { session: reads < archiveAt ? session : { ...session, metadata: { ...session.metadata, lifecycleState: 'archived' } }, active: false };
      });
      await localMessagingFixture();
      await vi.waitFor(() => expect(reads).toBeGreaterThanOrEqual(archiveAt));
      expect(mocks.spawnHappyHerdCLI).not.toHaveBeenCalled();
      expect(mocks.postSessionTask).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(configuration, 'happyHomeDir', { value: originalHome, configurable: true });
      Object.defineProperty(configuration, 'credentialPoolFile', { value: originalPool, configurable: true });
      Object.defineProperty(configuration, 'credentialPoolDir', { value: originalAccounts, configurable: true });
    }
  });

  it('continues the retained conversation in a stand-in provider process after a reset', async () => {
    const root = await mkdtemp(join(tmpdir(), 'daemon-wait-standin-'));
    temporaryDirectories.push(root);
    const originalHome = configuration.happyHomeDir;
    const originalPool = configuration.credentialPoolFile;
    const originalAccounts = configuration.credentialPoolDir;
    const paths = { stateFile: join(root, 'pool.json'), accountsDir: join(root, 'accounts') };
    Object.defineProperty(configuration, 'happyHomeDir', { value: root, configurable: true });
    Object.defineProperty(configuration, 'credentialPoolFile', { value: paths.stateFile, configurable: true });
    Object.defineProperty(configuration, 'credentialPoolDir', { value: paths.accountsDir, configurable: true });
    let child: import('node:child_process').ChildProcess | undefined;
    try {
      const store = await vi.importActual<typeof import('@/credentialPool/store')>('@/credentialPool/store');
      const account = await store.upsertCredentialAccount({
        provider: 'codex', name: 'one', credential: { type: 'auth-file', path: join(root, 'auth.json') }, limitedUntil: Date.now() + 60_000,
      }, { paths, now: 1 });
      await writeFile(join(root, 'provider-account-waits.json'), JSON.stringify([{
        sessionId: 'local-command-session', provider: 'codex', account: 'one', accountId: account.id,
        incidentId: 'wait-incident', limitedUntil: Date.now() + 60_000,
      }]));
      const { sessionId, metadata, encryption, control } = await localMessagingFixture();
      const { spawn } = await import('node:child_process');
      const received: unknown[] = [];
      mocks.spawnHappyHerdCLI.mockImplementation((args: string[]) => {
        const nativeId = args[args.indexOf('--resume') + 1];
        child = spawn(process.execPath, ['-e', `
          process.on('message', (message) => process.send({ nativeId: process.argv[1], message }));
        `, nativeId], { env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
        child.on('message', (message) => received.push(message));
        return child;
      });
      mocks.postSessionTask.mockImplementation(async (...args: unknown[]) => {
        child!.send!(args[1] as any);
        return { seq: 9 };
      });
      await store.resetCredentialAccountCooldown('codex', 'one', paths, { id: account.id, credentialVersion: account.credentialVersion });
      mocks.credentialOptions!.onCooldownReset!('codex');
      await vi.waitFor(() => expect(child?.pid).toBeDefined());
      await control.onHappyHerdSessionWebhook(sessionId, {
        ...metadata, hostPid: child!.pid, providerAccount: 'one', providerAccountId: account.id, spawnSettings: codexAdvertisedDefaultSettings,
      }, encryption);
      await vi.waitFor(() => expect(received).toEqual([{ nativeId: 'thread-local', message: { localId: 'wait-incident-continue', text: 'continue' } }]));
      expect(mocks.postSessionTask).toHaveBeenCalledOnce();
      await vi.waitFor(async () => expect(JSON.parse(await readFile(join(root, 'provider-account-waits.json'), 'utf8'))).toEqual([]));
    } finally {
      if (child?.pid) {
        mocks.exitedPids.add(child.pid);
        const exited = new Promise<void>((resolve) => child!.once('exit', () => resolve()));
        child.kill('SIGTERM');
        await exited;
      }
      Object.defineProperty(configuration, 'happyHomeDir', { value: originalHome, configurable: true });
      Object.defineProperty(configuration, 'credentialPoolFile', { value: originalPool, configurable: true });
      Object.defineProperty(configuration, 'credentialPoolDir', { value: originalAccounts, configurable: true });
    }
  });

  it.each(['wait', 'switch'] as const)('accepts a refreshed host limit and proceeds to %s without registration', async (outcome) => {
    const root = await mkdtemp(join(tmpdir(), 'daemon-current-version-'));
    temporaryDirectories.push(root);
    const originalHome = configuration.happyHomeDir;
    const originalPool = configuration.credentialPoolFile;
    const originalAccounts = configuration.credentialPoolDir;
    const paths = { stateFile: join(root, 'pool.json'), accountsDir: join(root, 'accounts') };
    Object.defineProperty(configuration, 'happyHomeDir', { value: root, configurable: true });
    Object.defineProperty(configuration, 'credentialPoolFile', { value: paths.stateFile, configurable: true });
    Object.defineProperty(configuration, 'credentialPoolDir', { value: paths.accountsDir, configurable: true });
    try {
      const store = await vi.importActual<typeof import('@/credentialPool/store')>('@/credentialPool/store');
      const rotation = await vi.importActual<typeof import('@/credentialPool/rotation')>('@/credentialPool/rotation');
      const account = await store.upsertCredentialAccount({
        provider: 'claude', name: 'one', credential: { type: 'oauth-token', token: 'old-token' },
      }, { paths, now: 1 });
      const other = outcome === 'switch' ? await store.upsertCredentialAccount({
        provider: 'claude', name: 'two', credential: { type: 'oauth-token', token: 'other-token' },
      }, { paths, now: 2 }) : undefined;
      mocks.rotateProviderSessionAfterLimit.mockImplementation(rotation.rotateProviderSessionAfterLimit);
      vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
        mocks.exitedPids.add(Math.abs(pid));
        return true;
      }) as typeof process.kill);
      const { sessionId, metadata, encryption, control } = await localMessagingFixture('machine-1', 'claude');
      const bound = { ...metadata, providerAccount: 'one', providerAccountId: account.id, providerAccountCredentialVersion: account.credentialVersion };
      await control.onHappyHerdSessionWebhook(sessionId, { ...bound, hostPid: 7331 }, encryption);
      const refreshed = await store.upsertCredentialAccount({
        provider: 'claude', name: 'one', credential: { type: 'oauth-token', token: 'new-token' },
      }, { paths, now: 3 });
      expect(refreshed.credentialVersion).toBe(account.credentialVersion + 1);
      const notice = { sessionId, provider: 'claude' as const, account: 'one', accountId: account.id,
        credentialVersion: refreshed.credentialVersion, sourcePid: 7331, limitedUntil: Date.now() + 60_000 };
      expect(control.onProviderLimited({ ...notice, sourcePid: 9999 })).toBe(false);
      expect(control.onProviderLimited({ ...notice, accountId: 'different-account' })).toBe(false);
      expect(control.onProviderLimited({ ...notice, sourcePid: undefined })).toBe(false);
      expect(control.onProviderLimited(notice)).toBe(true);
      // A registration already in flight can carry the earlier host snapshot.
      await control.onHappyHerdSessionWebhook(sessionId, { ...bound, hostPid: 7331 }, encryption);
      expect(control.onProviderLimited({ ...notice, credentialVersion: account.credentialVersion })).toBe(false);
      if (outcome === 'wait') {
        await vi.waitFor(async () => expect(JSON.parse(await readFile(join(root, 'provider-account-waits.json'), 'utf8'))).toHaveLength(1));
        await vi.waitFor(() => expect(mocks.exitedPids.has(7331)).toBe(true));
        expect(mocks.spawnHappyHerdCLI).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
        const registration = { ...bound, hostPid: 4321, providerAccount: 'two',
          providerAccountId: other!.id, providerAccountCredentialVersion: other!.credentialVersion,
          spawnSettings: resolveEffectiveSessionSettings(initialMachineMetadata, 'machine-1', { provider: 'claude' }) };
        await control.onHappyHerdSessionWebhook(sessionId, registration, encryption);
        await control.onHappyHerdSessionWebhook(sessionId, registration, encryption, metadata.claudeSessionId);
        await vi.waitFor(() => expect(mocks.postSessionTask).toHaveBeenCalledOnce());
        expect(mocks.postSessionEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
          type: 'provider-account-switched', fromAccount: 'one', toAccount: 'two',
        }), expect.any(String));
      }
    } finally {
      Object.defineProperty(configuration, 'happyHomeDir', { value: originalHome, configurable: true });
      Object.defineProperty(configuration, 'credentialPoolFile', { value: originalPool, configurable: true });
      Object.defineProperty(configuration, 'credentialPoolDir', { value: originalAccounts, configurable: true });
    }
  });

  it.each(['all-limited', 'alternate'] as const)('does not resume after the user stops during account selection (%s)', async (outcome) => {
    const root = await mkdtemp(join(tmpdir(), 'daemon-stop-selecting-'));
    temporaryDirectories.push(root);
    const originalHome = configuration.happyHomeDir;
    const originalPool = configuration.credentialPoolFile;
    const originalAccounts = configuration.credentialPoolDir;
    const paths = { stateFile: join(root, 'pool.json'), accountsDir: join(root, 'accounts') };
    Object.defineProperty(configuration, 'happyHomeDir', { value: root, configurable: true });
    Object.defineProperty(configuration, 'credentialPoolFile', { value: paths.stateFile, configurable: true });
    Object.defineProperty(configuration, 'credentialPoolDir', { value: paths.accountsDir, configurable: true });
    try {
      const store = await vi.importActual<typeof import('@/credentialPool/store')>('@/credentialPool/store');
      const rotation = await vi.importActual<typeof import('@/credentialPool/rotation')>('@/credentialPool/rotation');
      const account = await store.upsertCredentialAccount({
        provider: 'codex', name: 'one', credential: { type: 'auth-file', path: join(root, 'auth.json') },
      }, { paths, now: 1 });
      if (outcome === 'alternate') await store.upsertCredentialAccount({
        provider: 'codex', name: 'two', credential: { type: 'auth-file', path: join(root, 'other-auth.json') },
      }, { paths, now: 2 });
      let release!: () => void;
      const selecting = new Promise<void>((resolve) => { release = resolve; });
      mocks.rotateProviderSessionAfterLimit.mockImplementation(async (notice, dependencies) => {
        await selecting;
        return rotation.rotateProviderSessionAfterLimit(notice, dependencies);
      });
      vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
        mocks.exitedPids.add(Math.abs(pid));
        return true;
      }) as typeof process.kill);
      const { sessionId, metadata, encryption, control } = await localMessagingFixture();
      await control.onHappyHerdSessionWebhook(sessionId, { ...metadata, hostPid: 7331,
        providerAccount: 'one', providerAccountId: account.id, providerAccountCredentialVersion: account.credentialVersion }, encryption);
      expect(control.onProviderLimited({ sessionId, provider: 'codex', account: 'one', accountId: account.id,
        credentialVersion: account.credentialVersion, sourcePid: 7331, limitedUntil: Date.now() + 60_000 })).toBe(true);
      expect(control.stopSession(sessionId)).toBe(true);
      release();
      await vi.waitFor(() => expect(mocks.postSessionEvent).toHaveBeenCalled());
      await store.resetCredentialAccountCooldown('codex', 'one', paths, { id: account.id, credentialVersion: account.credentialVersion });
      mocks.credentialOptions!.onCooldownReset!('codex');
      await new Promise((resolve) => setTimeout(resolve, 100));
      await expect(readFile(join(root, 'provider-account-waits.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      expect(mocks.spawnHappyHerdCLI).not.toHaveBeenCalled();
      expect(mocks.postSessionTask).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(configuration, 'happyHomeDir', { value: originalHome, configurable: true });
      Object.defineProperty(configuration, 'credentialPoolFile', { value: originalPool, configurable: true });
      Object.defineProperty(configuration, 'credentialPoolDir', { value: originalAccounts, configurable: true });
    }
  });

  it('does not continue when the user stops while the switch event is posted', async () => {
    const { sessionId, metadata, encryption, control } = await localMessagingFixture();
    await control.onHappyHerdSessionWebhook(sessionId, { ...metadata, hostPid: 7331, providerAccount: 'two' }, encryption);
    vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill);
    let release!: () => void;
    const posting = new Promise<void>((resolve) => { release = resolve; });
    mocks.postSessionEvent.mockImplementationOnce(async () => { await posting; });
    mocks.rotateProviderSessionAfterLimit.mockImplementationOnce(async (notice, dependencies) => {
      await dependencies.onAccountSwitched!({ sessionId: notice.sessionId, provider: 'codex', fromAccount: 'one', toAccount: 'two' });
      return { type: 'rotated', account: 'two' };
    });
    expect(control.onProviderLimited({ sessionId, provider: 'codex', account: 'two', limitedUntil: Date.now() + 60_000 })).toBe(true);
    await vi.waitFor(() => expect(mocks.postSessionEvent).toHaveBeenCalledOnce());
    expect(control.stopSession(sessionId)).toBe(true);
    release();
    await mocks.rotateProviderSessionAfterLimit.mock.results[0].value;
    expect(mocks.postSessionTask).not.toHaveBeenCalled();
    expect(mocks.spawnHappyHerdCLI).not.toHaveBeenCalled();
  });

  it.each([
    ['claude', 'completed'], ['codex', 'completed'], ['claude', 'early-completed'],
    ['claude', 'all-limited'], ['codex', 'all-limited'],
    ['claude', 'spawn-failed'], ['claude', 'pre-webhook-exit'], ['claude', 'native-failed'],
    ['claude', 'continuation-failed'],
    ['claude', 'refreshed-completed'], ['codex', 'refreshed-completed'],
    ['claude', 'unchanged-completed'], ['codex', 'unchanged-completed'],
    ['claude', 'refreshed-continuation-failed'], ['codex', 'refreshed-continuation-failed'],
    ['claude', 'unchanged-continuation-failed'], ['codex', 'unchanged-continuation-failed'],
    ['claude', 'user-message-completed'], ['codex', 'user-message-completed'],
    ['claude', 'user-message-failed'], ['codex', 'user-message-failed'],
    ['claude', 'user-message-before-resume-completed'], ['codex', 'user-message-before-resume-completed'],
    ['claude', 'user-message-before-resume-timeout'], ['codex', 'user-message-before-resume-timeout'],
    ['claude', 'pending-user-message-completed'], ['codex', 'pending-user-message-completed'],
    ['claude', 'pending-user-message-failed'], ['codex', 'pending-user-message-failed'],
    ['claude', 'user-stop'], ['codex', 'user-stop'],
  ] as const)('keeps exact one-shot history through %s rotation: %s', async (provider, outcome) => {
    const completes = outcome.endsWith('completed');
    const observeIdentity = completes && outcome !== 'early-completed';
    const refreshed = outcome.startsWith('refreshed');
    const unchanged = outcome.startsWith('unchanged');
    const continuationFails = outcome.endsWith('continuation-failed');
    const userMessageFails = outcome === 'user-message-failed';
    const userAction = outcome === 'user-message-completed' || userMessageFails || outcome === 'user-stop';
    const pendingUserMessage = outcome.startsWith('pending-user-message');
    const userBeforeResume = outcome.startsWith('user-message-before-resume') || pendingUserMessage;
    const userRegistrationTimeout = outcome === 'user-message-before-resume-timeout';
    const pendingUserMessageFails = outcome === 'pending-user-message-failed';
    let releaseStopped!: () => void;
    let signalStopped!: () => void;
    const stopped = new Promise<void>((resolve) => { signalStopped = resolve; });
    const stopGate = new Promise<void>((resolve) => { releaseStopped = resolve; });
    let releaseUserPost!: () => void;
    let signalUserPost!: () => void;
    const userPostStarted = new Promise<void>((resolve) => { signalUserPost = resolve; });
    const userPostGate = new Promise<void>((resolve) => { releaseUserPost = resolve; });
    const root = await mkdtemp(join(tmpdir(), 'daemon-one-shot-rotation-'));
    temporaryDirectories.push(root);
    const original = {
      happyHomeDir: configuration.happyHomeDir,
      credentialPoolFile: configuration.credentialPoolFile,
      credentialPoolDir: configuration.credentialPoolDir,
    };
    const paths = { stateFile: join(root, 'pool.json'), accountsDir: join(root, 'accounts') };
    Object.defineProperties(configuration, {
      happyHomeDir: { value: root, configurable: true },
      credentialPoolFile: { value: paths.stateFile, configurable: true },
      credentialPoolDir: { value: paths.accountsDir, configurable: true },
    });
    try {
      const { HappyHerdAutomationService } = await vi.importActual<typeof import('@/automations/service')>('@/automations/service');
      const { HappyHerdAutomationStore } = await vi.importActual<typeof import('@/automations/store')>('@/automations/store');
      const store = new HappyHerdAutomationStore();
      const instruction = 'Original task, exactly once.';
      const automation = await store.create('machine-1', {
        name: 'Rotation test', kind: 'scheduled', rail: provider, instruction,
        schedule: '0 0 1 1 *', timezone: 'UTC', workspace: root, commanderId: null, status: 'paused', maxRetries: 0,
      });
      const service = new HappyHerdAutomationService('machine-1', vi.fn());
      mocks.automationService = service;
      const termination = vi.spyOn(service, 'confirmRunTermination');
      const pool = await vi.importActual<typeof import('@/credentialPool/store')>('@/credentialPool/store');
      const rotation = await vi.importActual<typeof import('@/credentialPool/rotation')>('@/credentialPool/rotation');
      const account = await pool.upsertCredentialAccount({
        provider, name: 'one', credential: provider === 'claude'
          ? { type: 'oauth-token', token: 'fixture-one' } : { type: 'auth-file', path: join(root, 'one.json') },
      }, { paths, now: 1 });
      const other = outcome === 'all-limited' ? undefined : await pool.upsertCredentialAccount({
        provider, name: 'two', credential: provider === 'claude'
          ? { type: 'oauth-token', token: 'fixture-two' } : { type: 'auth-file', path: join(root, 'two.json') },
      }, { paths, now: 2 });
      mocks.rotateProviderSessionAfterLimit.mockImplementation((notice, dependencies) => (
        rotation.rotateProviderSessionAfterLimit(notice, {
          ...dependencies,
          stopProvider: async (sessionId) => {
            await dependencies.stopProvider(sessionId);
            if (userBeforeResume) {
              signalStopped();
              await stopGate;
            }
            if (unchanged) {
              // The original account becomes available before the replacement
              // starts; the real rotation then sees that same account restored.
              await pool.resetCredentialAccountCooldown(provider, 'one', paths, {
                id: account.id, credentialVersion: account.credentialVersion,
              });
            }
          },
        })
      ));
      vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
        mocks.exitedPids.add(Math.abs(pid));
        return true;
      }) as typeof process.kill);
      const { sessionId, metadata, encryption, control } = await localMessagingFixture('machine-1', provider);
      const runId = crypto.randomUUID();
      await store.appendRun({
        id: runId, automationId: automation.id, source: 'schedule', scheduledFor: new Date().toISOString(),
        startedAt: new Date().toISOString(), finishedAt: null, status: 'started', attempt: 1, sessionId, message: null,
      });
      let serverMetadata: Metadata = {
        ...metadata, hostPid: 7331, startedFromDaemon: true,
        automationId: automation.id, automationRunId: runId, automationKind: 'scheduled',
        spawnSettings: resolveEffectiveSessionSettings(initialMachineMetadata, 'machine-1', {
          provider, permission: provider === 'claude' ? 'bypassPermissions' : 'yolo',
        }),
        providerAccount: 'one', providerAccountId: account.id, providerAccountCredentialVersion: account.credentialVersion,
      };
      vi.spyOn(axios, 'get').mockImplementation(async () => ({ data: { sessions: [{
        id: sessionId, metadata: encodeBase64(encrypt(encryption.encryptionKey, encryption.encryptionVariant, serverMetadata)),
      }] } }));
      const providerObservations: Array<{
        environment: Record<string, string>;
        bootstrap: { automationId: string; runId: string; instruction: string | null };
      }> = [];
      const observeProviderEnvironment = (env: NodeJS.ProcessEnv) => {
        // The daemon supplies this environment through its production launch
        // path. A fresh child reads it, without starting an authenticated provider.
        const child = spawnSync(process.execPath, ['-e', `
          const { readFileSync } = require('node:fs');
          process.stdout.write(JSON.stringify({
            environment: {
              HAPPYHERD_AUTOMATION_ID: process.env.HAPPYHERD_AUTOMATION_ID,
              HAPPYHERD_AUTOMATION_RUN_ID: process.env.HAPPYHERD_AUTOMATION_RUN_ID,
              HAPPYHERD_AUTOMATION_KIND: process.env.HAPPYHERD_AUTOMATION_KIND,
            },
            bootstrap: JSON.parse(readFileSync(process.env.HAPPYHERD_AUTOMATION_BOOTSTRAP_PATH, 'utf8')),
          }));
        `], { env, encoding: 'utf8', timeout: 5_000 });
        expect(child.error).toBeUndefined();
        expect(child.status).toBe(0);
        providerObservations.push(JSON.parse(child.stdout));
      };
      if (observeIdentity) {
        mocks.spawnHappyHerdCLI.mockImplementation((_args: string[], options: { env: NodeJS.ProcessEnv }) => {
          observeProviderEnvironment(options.env);
          return { pid: 7331, kill: vi.fn(() => { mocks.exitedPids.add(7331); return true; }), on: vi.fn() };
        });
        const initialSpawn = (mocks.rpcHandlers as CapturedRpcHandlers).spawnSession({
          directory: root, agent: provider, effectiveSettings: serverMetadata.spawnSettings!,
          automation: { id: automation.id, runId, kind: 'scheduled', instruction },
        });
        await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
        await control.onHappyHerdSessionWebhook(sessionId, serverMetadata, encryption);
        await expect(initialSpawn).resolves.toMatchObject({ type: 'success', sessionId });
        expect(providerObservations).toEqual([{
          environment: {
            HAPPYHERD_AUTOMATION_ID: automation.id,
            HAPPYHERD_AUTOMATION_RUN_ID: runId,
            HAPPYHERD_AUTOMATION_KIND: 'scheduled',
          },
          bootstrap: expect.objectContaining({ automationId: automation.id, runId, instruction }),
        }]);
        mocks.spawnHappyHerdCLI.mockClear();
      } else {
        await control.onHappyHerdSessionWebhook(sessionId, serverMetadata, encryption);
      }
      const currentAccount = refreshed ? await pool.upsertCredentialAccount({
        provider, name: 'one', credential: provider === 'claude'
          ? { type: 'oauth-token', token: 'fixture-one-refreshed' }
          : { type: 'auth-file', path: join(root, 'one-refreshed.json') },
      }, { paths, now: 3 }) : account;
      const resumedAccount = refreshed || unchanged ? currentAccount : other;
      let releaseSwitch!: () => void;
      let signalSwitchStarted!: () => void;
      const switchStarted = new Promise<void>((resolve) => { signalSwitchStarted = resolve; });
      const switchGate = new Promise<void>((resolve) => { releaseSwitch = resolve; });
      if (userAction) mocks.postSessionEvent.mockImplementationOnce(async () => {
        signalSwitchStarted();
        await switchGate;
      });
      if (pendingUserMessage) mocks.postSessionTask.mockImplementationOnce(async () => {
        signalUserPost();
        await userPostGate;
        if (pendingUserMessageFails) throw new Error('Fixture user message delivery failed');
        return { seq: 9 };
      });
      let exitHandler!: (code: number, signal: string | null) => void;
      mocks.spawnHappyHerdCLI.mockImplementation((_args: string[], options: { env: NodeJS.ProcessEnv }) => {
        if (outcome === 'spawn-failed') throw new Error('Fixture spawn failure');
        if (observeIdentity) observeProviderEnvironment(options.env);
        return { pid: 4321, kill: vi.fn(() => { mocks.exitedPids.add(4321); return true; }), on: vi.fn((event: string, handler: typeof exitHandler) => {
          if (event === 'exit') exitHandler = handler;
        }) };
      });
      const notice = { sessionId, provider, account: 'one', accountId: account.id,
        credentialVersion: account.credentialVersion, sourcePid: 7331, limitedUntil: Date.now() + 60_000 };
      expect(control.onProviderLimited(notice)).toBe(true);
      expect(control.onProviderLimited(notice)).toBe(true);
      const awaitCancelledRotation = async () => {
        await expect(mocks.rotateProviderSessionAfterLimit.mock.results[0].value).rejects.toThrow('Rotation was cancelled');
        await vi.waitFor(() => expect(mocks.postSessionEvent).toHaveBeenCalledWith(expect.anything(),
          expect.objectContaining({ type: 'provider-quota-exhausted' }), expect.any(String)));
        // The quota event marks entry to cancellation handling; finish its
        // turn before checking history held open by a pending user send.
        await new Promise<void>((resolve) => setImmediate(resolve));
      };
      let earlyUserReceipt: ReturnType<typeof control.sendLocalMessage> | undefined;
      if (userBeforeResume) {
        await stopped;
        expect(mocks.exitedPids.has(7331)).toBe(true);
        if (userRegistrationTimeout) {
          // Shorten only the fixture timer; exercise the real timeout callback.
          const realSetTimeout = global.setTimeout;
          vi.spyOn(global, 'setTimeout').mockImplementation(((fn: (...args: any[]) => void, ms?: number, ...args: any[]) =>
            realSetTimeout(fn, ms === 15_000 ? 20 : ms, ...args)) as typeof setTimeout);
        }
        earlyUserReceipt = control.sendLocalMessage({
          sessionId, messageId: 'user-before-resume', text: 'Report progress.',
        });
        if (pendingUserMessage) {
          await userPostStarted;
          releaseStopped();
          await awaitCancelledRotation();
          expect(mocks.spawnHappyHerdCLI).not.toHaveBeenCalled();
          expect(termination).not.toHaveBeenCalled();
          expect((await service.history(automation.id)).runs[0]).toMatchObject({ id: runId, status: 'started', finishedAt: null });
          releaseUserPost();
          if (pendingUserMessageFails) await expect(earlyUserReceipt).resolves.toMatchObject({
            success: false, status: 'failed', error: 'Fixture user message delivery failed',
          });
        }
      }
      if (outcome !== 'all-limited' && outcome !== 'spawn-failed' && !pendingUserMessageFails) {
        await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
        expect(termination).not.toHaveBeenCalled();
        expect((await service.history(automation.id)).runs[0]).toMatchObject({ id: runId, status: 'started', finishedAt: null });
        const [args, options] = mocks.spawnHappyHerdCLI.mock.calls[0];
        expect(args).toContain(metadata.claudeSessionId ?? metadata.codexThreadId);
        expect(options.env).toMatchObject({
          HAPPYHERD_RECONNECT_SESSION_ID: sessionId, HAPPYHERD_AUTOMATION_ID: automation.id,
          HAPPYHERD_AUTOMATION_RUN_ID: runId, HAPPYHERD_AUTOMATION_KIND: 'scheduled',
        });
        expect(JSON.parse(await readFile(options.env.HAPPYHERD_AUTOMATION_BOOTSTRAP_PATH, 'utf8')))
          .toMatchObject({ automationId: automation.id, runId, instruction: null });
        if (userRegistrationTimeout) {
          await expect(earlyUserReceipt).resolves.toMatchObject({
            success: false, status: 'queued', seq: 9, error: expect.stringContaining('timeout'),
          });
          expect(mocks.exitedPids.has(4321)).toBe(false);
          releaseStopped();
          await awaitCancelledRotation();
          expect(mocks.postSessionTask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: sessionId }), {
            localId: 'user-before-resume', text: 'Report progress.',
          });
        } else if (outcome === 'pre-webhook-exit') {
          mocks.exitedPids.add(4321);
          exitHandler(1, null);
        } else {
          serverMetadata = { ...serverMetadata, hostPid: 4321, providerAccount: resumedAccount!.name, providerAccountId: resumedAccount!.id,
            providerAccountCredentialVersion: resumedAccount!.credentialVersion };
          await control.onHappyHerdSessionWebhook(sessionId, serverMetadata, encryption);
          if (userBeforeResume) await expect(earlyUserReceipt).resolves.toMatchObject({ success: true, status: 'queued', seq: 9 });
          else expect(mocks.postSessionTask).not.toHaveBeenCalled();
          const completeAndExit = () => {
            serverMetadata = { ...serverMetadata, automationProviderOutcome: {
              schemaVersion: 1, automationId: automation.id, runId, status: 'completed',
              finishedAt: new Date().toISOString(), message: null,
            } };
            mocks.exitedPids.add(4321);
            exitHandler(0, null);
          };
          if (continuationFails) mocks.postSessionTask.mockRejectedValueOnce(new Error('Fixture message delivery failed'));
          if (outcome === 'early-completed') mocks.postSessionTask.mockImplementationOnce(async () => {
            completeAndExit();
            return { seq: 9 };
          });
          await control.onHappyHerdSessionWebhook(sessionId, serverMetadata, encryption,
            metadata.claudeSessionId ?? metadata.codexThreadId, outcome === 'native-failed');
          if (userBeforeResume) {
            releaseStopped();
            await awaitCancelledRotation();
            expect(mocks.postSessionTask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: sessionId }), {
              localId: 'user-before-resume', text: 'Report progress.',
            });
            expect(mocks.exitedPids.has(4321)).toBe(false);
            expect((await service.history(automation.id)).runs[0]).toMatchObject({ id: runId, status: 'started' });
          } else if (userAction) {
            await switchStarted;
            try {
              if (outcome !== 'user-stop') {
                if (userMessageFails) mocks.postSessionTask.mockRejectedValueOnce(new Error('Fixture user message delivery failed'));
                await expect(control.sendLocalMessage({
                  sessionId, messageId: 'user-during-rotation', text: 'Report progress.',
                })).resolves.toMatchObject(userMessageFails
                  ? { success: false, status: 'failed', error: 'Fixture user message delivery failed' }
                  : { success: true, status: 'queued', seq: 9 });
              } else {
                expect(control.stopSession(sessionId)).toBe(true);
                expect(mocks.exitedPids.has(4321)).toBe(true);
                exitHandler(0, 'SIGTERM');
              }
            } finally {
              releaseSwitch();
            }
            if (userMessageFails) await expect(mocks.rotateProviderSessionAfterLimit.mock.results[0].value).rejects.toThrow();
            else await expect(mocks.rotateProviderSessionAfterLimit.mock.results[0].value)
              .resolves.toMatchObject({ type: 'rotated', account: resumedAccount!.name });
            if (outcome !== 'user-stop') {
              expect(mocks.postSessionTask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: sessionId }), {
                localId: 'user-during-rotation', text: 'Report progress.',
              });
            }
            if (outcome === 'user-message-completed') {
              expect(mocks.exitedPids.has(4321)).toBe(false);
              expect((await service.history(automation.id)).runs[0]).toMatchObject({ id: runId, status: 'started' });
            }
          } else if (completes) {
            await vi.waitFor(() => expect(mocks.postSessionTask).toHaveBeenCalledOnce());
            expect(mocks.postSessionTask).toHaveBeenCalledWith(expect.objectContaining({ id: sessionId }),
              { localId: expect.stringMatching(/-continue$/), text: 'continue' });
            await expect(mocks.rotateProviderSessionAfterLimit.mock.results[0].value)
              .resolves.toMatchObject({ type: refreshed ? 'refreshed' : unchanged ? 'unchanged' : 'rotated' });
            expect(mocks.postSessionTask).toHaveBeenCalledOnce();
          }
          if (observeIdentity) {
            expect(providerObservations).toHaveLength(2);
            const [initialProvider, resumedProvider] = providerObservations;
            expect(resumedProvider.environment).toEqual(initialProvider.environment);
            expect(resumedProvider.bootstrap).toMatchObject({
              automationId: initialProvider.environment.HAPPYHERD_AUTOMATION_ID,
              runId: initialProvider.environment.HAPPYHERD_AUTOMATION_RUN_ID,
              instruction: null,
            });
            expect(mocks.exitedPids.has(4321)).toBe(false);
            completeAndExit();
          }
        }
      }
      const expected = completes ? 'completed' : 'failed';
      await vi.waitFor(async () => expect((await service.history(automation.id)).runs[0])
        .toMatchObject({ id: runId, automationId: automation.id, sessionId, status: expected, finishedAt: expect.any(String) }));
      expect(await service.listActiveRuns()).toEqual([]);
      expect(mocks.exitedPids.has(7331)).toBe(true);
      if (outcome !== 'all-limited' && outcome !== 'spawn-failed' && !pendingUserMessageFails) expect(mocks.exitedPids.has(4321)).toBe(true);
      if (continuationFails || pendingUserMessageFails || userMessageFails || userRegistrationTimeout) expect(mocks.postSessionTask).toHaveBeenCalledOnce();
      else if (expected === 'failed') expect(mocks.postSessionTask).not.toHaveBeenCalled();
      await expect(readFile(join(root, 'provider-account-waits.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      await pool.resetCredentialAccountCooldown(provider, 'one', paths, { id: currentAccount.id, credentialVersion: currentAccount.credentialVersion });
      mocks.credentialOptions!.onCooldownReset!(provider);
      expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledTimes(outcome === 'all-limited' || pendingUserMessageFails ? 0 : 1);
      // Terminal history remains immutable even if an old registration is retried.
      await expect(service.confirmRunStarted({ automationId: automation.id, runId, sessionId })).rejects.toThrow();
      expect((await service.history(automation.id)).runs[0].status).toBe(expected);
    } finally {
      releaseStopped();
      releaseUserPost();
      for (const [key, value] of Object.entries(original)) Object.defineProperty(configuration, key, { value, configurable: true });
    }
  });

  it('does not restore one-shot identity from metadata when its run is no longer active', async () => {
    const { sessionId, metadata, encryption, control } = await localMessagingFixture();
    Object.assign(metadata, {
      startedFromDaemon: true, automationId: crypto.randomUUID(),
      automationRunId: crypto.randomUUID(), automationKind: 'scheduled',
    });
    const resumed = (mocks.rpcHandlers as CapturedRpcHandlers).resumeSession(sessionId);
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    const env = mocks.spawnHappyHerdCLI.mock.calls[0][1].env;
    expect(Object.keys(env).filter((key) => key.startsWith('HAPPYHERD_AUTOMATION_'))).toEqual([]);
    await control.onHappyHerdSessionWebhook(sessionId, {
      ...metadata, hostPid: 4321, automationId: undefined, automationRunId: undefined,
      automationKind: undefined, spawnSettings: codexAdvertisedDefaultSettings,
    }, encryption);
    await expect(resumed).resolves.toMatchObject({ type: 'success', sessionId });
    expect(mocks.postSessionTask).not.toHaveBeenCalled();
  });

  it.each(['native-failed', 'continuation-failed'] as const)('keeps a human-resumed session alive despite closed-run metadata (%s)', async (outcome) => {
    const root = await mkdtemp(join(tmpdir(), 'daemon-closed-run-rotation-'));
    temporaryDirectories.push(root);
    const original = {
      happyHomeDir: configuration.happyHomeDir,
      credentialPoolFile: configuration.credentialPoolFile,
      credentialPoolDir: configuration.credentialPoolDir,
    };
    const paths = { stateFile: join(root, 'pool.json'), accountsDir: join(root, 'accounts') };
    Object.defineProperties(configuration, {
      happyHomeDir: { value: root, configurable: true },
      credentialPoolFile: { value: paths.stateFile, configurable: true },
      credentialPoolDir: { value: paths.accountsDir, configurable: true },
    });
    try {
      const { HappyHerdAutomationService } = await vi.importActual<typeof import('@/automations/service')>('@/automations/service');
      const { HappyHerdAutomationStore } = await vi.importActual<typeof import('@/automations/store')>('@/automations/store');
      const store = new HappyHerdAutomationStore();
      const automation = await store.create('machine-1', {
        name: 'Completed task', kind: 'scheduled', rail: 'claude', instruction: 'Finished task.',
        schedule: '0 0 1 1 *', timezone: 'UTC', workspace: root, commanderId: null, status: 'paused', maxRetries: 0,
      });
      const service = new HappyHerdAutomationService('machine-1', vi.fn());
      mocks.automationService = service;
      const pool = await vi.importActual<typeof import('@/credentialPool/store')>('@/credentialPool/store');
      const rotation = await vi.importActual<typeof import('@/credentialPool/rotation')>('@/credentialPool/rotation');
      const account = await pool.upsertCredentialAccount({
        provider: 'claude', name: 'one', credential: { type: 'oauth-token', token: 'fixture-one' },
      }, { paths, now: 1 });
      const other = await pool.upsertCredentialAccount({
        provider: 'claude', name: 'two', credential: { type: 'oauth-token', token: 'fixture-two' },
      }, { paths, now: 2 });
      mocks.rotateProviderSessionAfterLimit.mockImplementation(rotation.rotateProviderSessionAfterLimit);
      vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
        mocks.exitedPids.add(Math.abs(pid));
        return true;
      }) as typeof process.kill);
      const { sessionId, metadata, encryption, control } = await localMessagingFixture('machine-1', 'claude');
      const runId = crypto.randomUUID();
      await store.appendRun({
        id: runId, automationId: automation.id, source: 'schedule', scheduledFor: new Date().toISOString(),
        startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), status: 'completed', attempt: 1, sessionId, message: null,
      });
      const closedHistory = await service.history(automation.id);
      const retainedMetadata: Metadata = {
        ...metadata, hostPid: 7331, startedFromDaemon: true,
        automationId: automation.id, automationRunId: runId, automationKind: 'scheduled',
        spawnSettings: resolveEffectiveSessionSettings(initialMachineMetadata, 'machine-1', { provider: 'claude' }),
        providerAccount: 'one', providerAccountId: account.id, providerAccountCredentialVersion: account.credentialVersion,
      };
      await control.onHappyHerdSessionWebhook(sessionId, retainedMetadata, encryption);
      expect(control.onProviderLimited({
        sessionId, provider: 'claude', account: 'one', accountId: account.id,
        credentialVersion: account.credentialVersion, sourcePid: 7331, limitedUntil: Date.now() + 60_000,
      })).toBe(true);
      await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
      const env = mocks.spawnHappyHerdCLI.mock.calls[0][1].env;
      expect(Object.keys(env).filter((key) => key.startsWith('HAPPYHERD_AUTOMATION_'))).toEqual([]);
      // Claude reconnect metadata can still carry provenance from the old run.
      const resumedMetadata = { ...retainedMetadata, hostPid: 4321, providerAccount: 'two', providerAccountId: other.id,
        providerAccountCredentialVersion: other.credentialVersion };
      await control.onHappyHerdSessionWebhook(sessionId, resumedMetadata, encryption);
      if (outcome === 'continuation-failed') mocks.postSessionTask.mockRejectedValueOnce(new Error('Fixture message delivery failed'));
      await control.onHappyHerdSessionWebhook(sessionId, resumedMetadata, encryption, metadata.claudeSessionId, outcome === 'native-failed');
      if (outcome === 'native-failed') {
        await vi.waitFor(() => expect(mocks.postSessionEvent).toHaveBeenCalledWith(expect.anything(),
          expect.objectContaining({ type: 'provider-quota-exhausted' }), expect.any(String)));
        expect(mocks.postSessionTask).not.toHaveBeenCalled();
      } else {
        await expect(mocks.rotateProviderSessionAfterLimit.mock.results[0].value).resolves.toMatchObject({ type: 'rotated' });
        expect(mocks.postSessionTask).toHaveBeenCalledOnce();
      }
      expect(mocks.exitedPids.has(7331)).toBe(true);
      expect(mocks.exitedPids.has(4321)).toBe(false);
      expect(await service.history(automation.id)).toEqual(closedHistory);
      expect(await service.listActiveRuns()).toEqual([]);
      await expect(control.sendLocalMessage({ sessionId, messageId: 'after-rotation', text: 'Report progress.' }))
        .resolves.toMatchObject({ success: true, status: 'queued' });
      expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce();
    } finally {
      for (const [key, value] of Object.entries(original)) Object.defineProperty(configuration, key, { value, configurable: true });
    }
  });

  it('does not retain or recover an all-limited one-shot automation session', async () => {
    const root = await mkdtemp(join(tmpdir(), 'daemon-automation-limit-'));
    temporaryDirectories.push(root);
    const originalHome = configuration.happyHomeDir;
    const originalPool = configuration.credentialPoolFile;
    const originalAccounts = configuration.credentialPoolDir;
    const paths = { stateFile: join(root, 'pool.json'), accountsDir: join(root, 'accounts') };
    Object.defineProperty(configuration, 'happyHomeDir', { value: root, configurable: true });
    Object.defineProperty(configuration, 'credentialPoolFile', { value: paths.stateFile, configurable: true });
    Object.defineProperty(configuration, 'credentialPoolDir', { value: paths.accountsDir, configurable: true });
    try {
      const store = await vi.importActual<typeof import('@/credentialPool/store')>('@/credentialPool/store');
      const rotation = await vi.importActual<typeof import('@/credentialPool/rotation')>('@/credentialPool/rotation');
      const account = await store.upsertCredentialAccount({
        provider: 'codex', name: 'one', credential: { type: 'auth-file', path: join(root, 'auth.json') },
      }, { paths, now: 1 });
      mocks.rotateProviderSessionAfterLimit.mockImplementation(rotation.rotateProviderSessionAfterLimit);
      vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
        mocks.exitedPids.add(Math.abs(pid));
        return true;
      }) as typeof process.kill);
      const { sessionId, metadata, encryption, control } = await localMessagingFixture();
      await control.onHappyHerdSessionWebhook(sessionId, { ...metadata, hostPid: 7331,
        automationRunId: 'run-one', providerAccount: 'one', providerAccountId: account.id,
        providerAccountCredentialVersion: account.credentialVersion }, encryption);
      expect(control.onProviderLimited({ sessionId, provider: 'codex', account: 'one', accountId: account.id,
        credentialVersion: account.credentialVersion, sourcePid: 7331, limitedUntil: Date.now() + 60_000 })).toBe(true);
      await vi.waitFor(() => expect(mocks.exitedPids.has(7331)).toBe(true));
      await vi.waitFor(() => expect(mocks.postSessionEvent).toHaveBeenCalledWith(expect.anything(),
        expect.objectContaining({ type: 'provider-quota-exhausted' }), expect.any(String)));
      await expect(readFile(join(root, 'provider-account-waits.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      await store.resetCredentialAccountCooldown('codex', 'one', paths, { id: account.id, credentialVersion: account.credentialVersion });
      mocks.credentialOptions!.onCooldownReset!('codex');
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(mocks.spawnHappyHerdCLI).not.toHaveBeenCalled();
      expect(mocks.postSessionTask).not.toHaveBeenCalled();
      await expect(readFile(join(root, 'provider-account-waits.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      Object.defineProperty(configuration, 'happyHomeDir', { value: originalHome, configurable: true });
      Object.defineProperty(configuration, 'credentialPoolFile', { value: originalPool, configurable: true });
      Object.defineProperty(configuration, 'credentialPoolDir', { value: originalAccounts, configurable: true });
    }
  });

  it('waits and accepts a fresh limit after recovery for a persistent heartbeat session', async () => {
    const root = await mkdtemp(join(tmpdir(), 'daemon-new-limit-'));
    temporaryDirectories.push(root);
    const originalHome = configuration.happyHomeDir;
    const originalPool = configuration.credentialPoolFile;
    const originalAccounts = configuration.credentialPoolDir;
    const paths = { stateFile: join(root, 'pool.json'), accountsDir: join(root, 'accounts') };
    Object.defineProperty(configuration, 'happyHomeDir', { value: root, configurable: true });
    Object.defineProperty(configuration, 'credentialPoolFile', { value: paths.stateFile, configurable: true });
    Object.defineProperty(configuration, 'credentialPoolDir', { value: paths.accountsDir, configurable: true });
    try {
      const store = await vi.importActual<typeof import('@/credentialPool/store')>('@/credentialPool/store');
      const rotation = await vi.importActual<typeof import('@/credentialPool/rotation')>('@/credentialPool/rotation');
      const account = await store.upsertCredentialAccount({
        provider: 'codex', name: 'one', credential: { type: 'auth-file', path: join(root, 'auth.json') },
      }, { paths, now: 1 });
      mocks.rotateProviderSessionAfterLimit.mockImplementation(rotation.rotateProviderSessionAfterLimit);
      vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
        mocks.exitedPids.add(Math.abs(pid));
        return true;
      }) as typeof process.kill);
      const { sessionId, metadata, encryption, control } = await localMessagingFixture();
      const bound = { ...metadata, providerAccount: 'one', providerAccountId: account.id, providerAccountCredentialVersion: account.credentialVersion };
      control.onHappyHerdSessionWebhook(sessionId, { ...bound, hostPid: 7331 }, encryption);
      await mocks.heartbeatDependencies!.postMessage({ id: sessionId }, { automationId: 'heartbeat', text: 'heartbeat' });
      expect(mocks.postHeartbeatMessage).toHaveBeenCalledOnce();
      const notice = { sessionId, provider: 'codex' as const, account: 'one', accountId: account.id,
        credentialVersion: account.credentialVersion, sourcePid: 7331, limitedUntil: Date.now() + 60_000 };
      expect(control.onProviderLimited(notice)).toBe(true);
      await vi.waitFor(async () => expect(JSON.parse(await readFile(join(root, 'provider-account-waits.json'), 'utf8'))).toHaveLength(1));
      const [firstWait] = JSON.parse(await readFile(join(root, 'provider-account-waits.json'), 'utf8'));
      await vi.waitFor(() => expect(mocks.exitedPids.has(7331)).toBe(true));
      expect(control.onProviderLimited(notice)).toBe(true);
      expect(mocks.rotateProviderSessionAfterLimit).toHaveBeenCalledOnce();
      await store.resetCredentialAccountCooldown('codex', 'one', paths, { id: account.id, credentialVersion: account.credentialVersion });
      mocks.credentialOptions!.onCooldownReset!('codex');
      await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
      control.onHappyHerdSessionWebhook(sessionId, { ...bound, hostPid: 4321, spawnSettings: codexAdvertisedDefaultSettings }, encryption);
      expect(control.onProviderLimited(notice)).toBe(false);
      expect(control.onProviderLimited({ ...notice, sourcePid: 4321 })).toBe(true);
      await vi.waitFor(() => expect(mocks.rotateProviderSessionAfterLimit).toHaveBeenCalledTimes(2));
      await vi.waitFor(async () => {
        const waits = JSON.parse(await readFile(join(root, 'provider-account-waits.json'), 'utf8'));
        expect(waits).toHaveLength(1);
        expect(waits[0].incidentId).not.toBe(firstWait.incidentId);
      });
      expect(mocks.postSessionTask).toHaveBeenCalledOnce();
    } finally {
      Object.defineProperty(configuration, 'happyHomeDir', { value: originalHome, configurable: true });
      Object.defineProperty(configuration, 'credentialPoolFile', { value: originalPool, configurable: true });
      Object.defineProperty(configuration, 'credentialPoolDir', { value: originalAccounts, configurable: true });
    }
  });

  async function commanderRefreshFixture(overrides: Partial<Metadata>[]) {
    const commander = {
      id: 'commander-1', name: 'Renamed Commander', workspace: '/workspace/current',
      commanderPath: '/context/current/COMMANDER.md', agentContextPath: '/context/current/agentcontext',
    };
    const binding = {
      commanderName: commander.name, commanderPath: commander.commanderPath,
      commanderWorkspace: commander.workspace, commanderAgentContextPath: commander.agentContextPath,
    };
    const sessions: Record<string, PersistedSession> = Object.fromEntries(overrides.map((override, index) => [
      `refresh-${index}`, {
        encryptionKey: Buffer.alloc(32, 5).toString('base64'), encryptionVariant: 'dataKey',
        seq: 8, metadataVersion: 2, agentStateVersion: 3, savedAt: 1,
        metadata: {
          path: '/workspace/session', host: 'test-host', machineId: 'machine-1',
          homeDir: '/home/test', happyHomeDir: '/home/test/.happyherd', happyLibDir: '/app', happyToolsDir: '/app/tools',
          commanderId: commander.id, commanderName: 'Previous Commander',
          commanderPath: '/context/old/COMMANDER.md', commanderWorkspace: '/workspace/old',
          commanderAgentContextPath: '/context/old/agentcontext',
          summary: { text: 'My session title', updatedAt: 1 }, ...override,
        },
      },
    ]));
    const serverSessions = new Map<string, Session>();
    const missing = new Set<string>();
    const listRequests = vi.spyOn(axios, 'get').mockImplementation(async (_url, config) => {
      const entries = Object.entries(sessions).filter(([id]) => !missing.has(id));
      const start = Number(config?.params?.cursor ?? 0);
      const page = entries.slice(start, start + 200).map(([id, saved]) => {
        const current = serverSessions.get(id);
        return {
          id, active: false, seq: current?.seq ?? saved.seq,
          metadata: encodeBase64(encrypt(Buffer.from(saved.encryptionKey, 'base64'), saved.encryptionVariant, current?.metadata ?? saved.metadata)),
          metadataVersion: current?.metadataVersion ?? saved.metadataVersion,
          agentState: null, agentStateVersion: current?.agentStateVersion ?? saved.agentStateVersion,
          dataEncryptionKey: null,
        };
      });
      return { data: { sessions: page, nextCursor: start + 200 < entries.length ? String(start + 200) : null } };
    });
    const updateMetadata = vi.fn(async () => undefined);
    const close = vi.fn(async () => undefined);
    mocks.readPersistedSessions.mockReturnValue(sessions);
    mocks.listCommanders.mockResolvedValue({ commanders: [commander], globalAgentsPath: null });
    mocks.inspectSessionAuthoritative.mockImplementation(async (input: unknown) => {
      const session = input as Session;
      const [raw] = await loadSessionRecords('test-token', { exactId: session.id });
      if (!raw) throw new Error('Session missing');
      return { session: { ...session, seq: raw.seq, metadata: decrypt(session.encryptionKey, session.encryptionVariant, decodeBase64(raw.metadata)) as Metadata, metadataVersion: raw.metadataVersion }, active: false };
    });
    mocks.sessionSyncClient.mockImplementation((session: Session) => {
      let current = session;
      return {
        waitForConnected: vi.fn(async () => undefined),
        getMetadata: () => current.metadata,
        updateMetadata: async (handler: (metadata: Metadata) => Metadata) => {
          const nextMetadata = handler(current.metadata);
          await updateMetadata();
          if (missing.has(session.id)) throw new Error('Session missing');
          const server = serverSessions.get(session.id);
          if (server && server.metadataVersion > current.metadataVersion) {
            current = server;
            throw new Error('Metadata version mismatch');
          }
          current = { ...current, metadata: nextMetadata, metadataVersion: current.metadataVersion + 1 };
          serverSessions.set(session.id, current);
        },
        close,
      };
    });
    return { sessions, binding, updateMetadata, close, listRequests, missing, serverSessions };
  }

  it('makes no session-list requests when many saved labels already match', async () => {
    const fixture = await commanderRefreshFixture(Array.from({ length: 205 }, () => ({})));
    for (const saved of Object.values(fixture.sessions)) Object.assign(saved.metadata, fixture.binding);
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.listCommanders).toHaveBeenCalledOnce());
    await new Promise(resolve => setTimeout(resolve, 400));
    console.log('matching labels: session-list requests =', fixture.listRequests.mock.calls.length);
    expect(fixture.listRequests).not.toHaveBeenCalled();
  });

  it('refreshes several renamed sessions with one paginated list pass', async () => {
    const fixture = await commanderRefreshFixture(Array.from({ length: 205 }, () => ({})));
    for (let i = 0; i < 202; i++) Object.assign(fixture.sessions[`refresh-${i}`].metadata, fixture.binding);
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.persistSession).toHaveBeenCalledTimes(3), { timeout: 15000 });
    console.log('renamed labels: session-list requests =', fixture.listRequests.mock.calls.length);
    expect(fixture.listRequests).toHaveBeenCalledTimes(2);
    for (let i = 202; i < 205; i++) {
      expect(mocks.persistSession).toHaveBeenCalledWith(`refresh-${i}`, expect.objectContaining({ metadata: expect.objectContaining(fixture.binding) }));
    }
  });

  it('skips a missing saved session and refreshes the others in one pass', async () => {
    const fixture = await commanderRefreshFixture(Array.from({ length: 205 }, () => ({})));
    for (let i = 1; i < 203; i++) Object.assign(fixture.sessions[`refresh-${i}`].metadata, fixture.binding);
    fixture.missing.add('refresh-0');
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.persistSession).toHaveBeenCalledTimes(2), { timeout: 15000 });
    console.log('missing session: session-list requests =', fixture.listRequests.mock.calls.length);
    expect(fixture.listRequests).toHaveBeenCalledTimes(2);
    expect(mocks.persistSession).toHaveBeenCalledWith('refresh-204', expect.objectContaining({ metadata: expect.objectContaining(fixture.binding) }));
  });

  it('refreshes renamed Commander fields at startup and exposes the name through local inspect without changing the title', async () => {
    const fixture = await commanderRefreshFixture([{ isSuperSession: true }]);
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.persistSession).toHaveBeenCalledOnce());
    expect(fixture.close).toHaveBeenCalledOnce();
    expect(mocks.listCommanders).toHaveBeenCalledOnce();
    expect(mocks.persistSession).toHaveBeenCalledWith('refresh-0', expect.objectContaining({
      metadataVersion: 3,
      metadata: expect.objectContaining({ ...fixture.binding, summary: { text: 'My session title', updatedAt: 1 } }),
    }));
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const inspected = await control.inspectLocalSession({ sessionId: 'refresh-0', limit: 1 });
    expect(inspected.session.metadata).toMatchObject({
      commanderName: 'Renamed Commander', isSuperSession: true, title: 'My session title',
    });
  });

  it('retries a stale saved version using server metadata without losing other fields', async () => {
    const fixture = await commanderRefreshFixture([{}]);
    const saved = fixture.sessions['refresh-0'];
    fixture.serverSessions.set('refresh-0', {
      id: 'refresh-0', encryptionKey: Buffer.from(saved.encryptionKey, 'base64'),
      encryptionVariant: saved.encryptionVariant, seq: saved.seq, agentState: null,
      agentStateVersion: saved.agentStateVersion, metadataVersion: saved.metadataVersion + 3,
      metadata: { ...saved.metadata, gitBranch: 'server-change' },
    });
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.persistSession).toHaveBeenCalledOnce());
    expect(fixture.updateMetadata).toHaveBeenCalledTimes(2);
    expect(fixture.listRequests).toHaveBeenCalledTimes(1);
    expect(mocks.persistSession).toHaveBeenCalledWith('refresh-0', expect.objectContaining({
      metadataVersion: 6, metadata: expect.objectContaining({ ...fixture.binding, gitBranch: 'server-change' }),
    }));
  });

  it('does not rewrite server metadata when a stale saved label is already current on the server', async () => {
    const fixture = await commanderRefreshFixture([{}]);
    const saved = fixture.sessions['refresh-0'];
    fixture.serverSessions.set('refresh-0', {
      id: 'refresh-0', encryptionKey: Buffer.from(saved.encryptionKey, 'base64'),
      encryptionVariant: saved.encryptionVariant, seq: saved.seq, agentState: null,
      agentStateVersion: saved.agentStateVersion, metadataVersion: saved.metadataVersion + 1,
      metadata: { ...saved.metadata, ...fixture.binding },
    });
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.persistSession).toHaveBeenCalledOnce());
    expect(fixture.updateMetadata).toHaveBeenCalledOnce();
    expect(mocks.persistSession).toHaveBeenCalledWith('refresh-0', expect.objectContaining({
      metadataVersion: 3, metadata: expect.objectContaining(fixture.binding),
    }));
  });

  it('does not write session metadata or persistence when Commander fields already match', async () => {
    const fixture = await commanderRefreshFixture([{}]);
    Object.assign(fixture.sessions['refresh-0'].metadata, fixture.binding);
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.listCommanders).toHaveBeenCalledOnce());
    expect(fixture.listRequests).not.toHaveBeenCalled();
    expect(mocks.sessionSyncClient).not.toHaveBeenCalled();
    expect(mocks.persistSession).not.toHaveBeenCalled();
  });

  it('leaves unknown Commanders and sessions of other machines unchanged', async () => {
    const fixture = await commanderRefreshFixture([{ commanderId: 'unknown' }, { machineId: 'machine-2' }]);
    const before = structuredClone(fixture.sessions);
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.listCommanders).toHaveBeenCalledOnce());
    expect(mocks.inspectSessionAuthoritative).not.toHaveBeenCalled();
    expect(mocks.sessionSyncClient).not.toHaveBeenCalled();
    expect(mocks.persistSession).not.toHaveBeenCalled();
    expect(fixture.sessions).toEqual(before);
  });

  it('becomes ready while refresh is pending and continues after one session refresh fails', async () => {
    const fixture = await commanderRefreshFixture([{}, {}]);
    let rejectRefresh!: (error: Error) => void;
    fixture.updateMetadata.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRefresh = reject; }));
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(fixture.updateMetadata).toHaveBeenCalledTimes(2));
    expect(logger.debug).toHaveBeenCalledWith('[DAEMON RUN] Daemon started successfully, waiting for shutdown request');
    expect(mocks.machineClient?.connect).toHaveBeenCalledOnce();
    expect(process.exit).not.toHaveBeenCalled();
    rejectRefresh(new Error('metadata update failed'));
    await vi.waitFor(() => expect(mocks.persistSession).toHaveBeenCalledOnce());
    expect(fixture.close).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(
      '[DAEMON RUN] Failed to refresh Commander metadata for session refresh-0', expect.any(Error),
    );
    expect(mocks.persistSession).toHaveBeenCalledOnce();
    expect(mocks.persistSession).toHaveBeenCalledWith('refresh-1', expect.objectContaining({
      metadata: expect.objectContaining(fixture.binding),
    }));
    expect(process.exit).not.toHaveBeenCalled();
  });

  it.each([true, undefined])('uses the reconnect registration designation for transport ownership (%s)', async (isSuperSession) => {
    const { sessionId, metadata, encryption, control } = await localMessagingFixture();
    const rpc = mocks.rpcHandlers as CapturedRpcHandlers;
    const resume = rpc.resumeSession(sessionId);
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    const registration = {
      ...metadata, ...superSessionMetadataForReconnect({ isSuperSession }),
      hostPid: 4321, spawnSettings: codexAdvertisedDefaultSettings,
    };
    control.onHappyHerdSessionWebhook(sessionId, registration, encryption);
    await expect(resume).resolves.toMatchObject({ type: 'success', sessionId });
    expect(mocks.persistSession).toHaveBeenLastCalledWith(sessionId, expect.objectContaining({ metadata: registration }));

    const report = {
      sessionId, pid: 4321,
      transport: { state: 'connected' as const, endpoint: control.sessionTransport.status(sessionId).currentEndpoint, updatedAt: Date.now() },
    };
    if (isSuperSession) {
      expect(control.sessionTransport.exchange(report)).toEqual({});
      expect(control.sessionTransport.status(sessionId)).toMatchObject({ state: 'connected', providerRunning: true, canRecover: false });
    } else {
      expect(() => control.sessionTransport.exchange(report)).toThrow('current live owner');
      expect(control.sessionTransport.status(sessionId)).toMatchObject({ state: 'disconnected', errorCode: 'unavailable', canRecover: false });
    }
  });

  it('coalesces concurrent resumes and keeps a reserved owner until registration', async () => {
    const { sessionId, metadata, encryption, control } = await localMessagingFixture();
    const rpc = mocks.rpcHandlers as CapturedRpcHandlers;
    const attempts = Array.from({ length: 8 }, () => rpc.resumeSession(sessionId));
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    expect(mocks.inspectSessionAuthoritative).toHaveBeenCalledOnce();
    // An unrelated registration must not overwrite this child's reserved ID.
    control.onHappyHerdSessionWebhook('wrong-session', { ...metadata, hostPid: 4321 }, encryption);
    control.onHappyHerdSessionWebhook(sessionId, { ...metadata, hostPid: 4321, spawnSettings: codexAdvertisedDefaultSettings }, encryption);
    for (const result of await Promise.all(attempts)) expect(result).toMatchObject({ type: 'success', sessionId });
    await expect(rpc.resumeSession(sessionId)).resolves.toMatchObject({ type: 'error', errorMessage: expect.stringContaining('already running') });
    expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce();
  });

  it('counts running tracked sessions for machine capacity and excludes exited processes', async () => {
    const { sessionId, metadata, encryption, control } = await localMessagingFixture();
    expect(mocks.machineClient?.getRunningSessionCount?.()).toBe(0);
    control.onHappyHerdSessionWebhook(sessionId, { ...metadata, hostPid: 4321 }, encryption);
    expect(mocks.machineClient?.getRunningSessionCount?.()).toBe(1);
    mocks.exitedPids.add(4321);
    expect(mocks.machineClient?.getRunningSessionCount?.()).toBe(0);
  });

  it.each(['stop', 'webhook'] as const)('rechecks %s arriving during authoritative recovery before spawning', async (race) => {
    const { sessionId, metadata, encryption, control } = await localMessagingFixture();
    let finish!: () => void;
    mocks.inspectSessionAuthoritative.mockImplementationOnce((session: unknown) => new Promise(resolve => {
      finish = () => resolve({ session, active: false });
    }));
    const rpc = mocks.rpcHandlers as CapturedRpcHandlers;
    const attempt = rpc.resumeSession(sessionId);
    await vi.waitFor(() => expect(mocks.inspectSessionAuthoritative).toHaveBeenCalledOnce());
    if (race === 'stop') expect(control.stopSession(sessionId)).toBe(true);
    else control.onHappyHerdSessionWebhook(sessionId, { ...metadata, hostPid: 9876 }, encryption);
    finish();
    await expect(attempt).resolves.toMatchObject({ type: 'error' });
    expect(mocks.spawnHappyHerdCLI).not.toHaveBeenCalled();
  });

  it('retains a timed-out resume child as an owner and allows its late registration', async () => {
    const { sessionId, metadata, encryption, control } = await localMessagingFixture();
    const rpc = mocks.rpcHandlers as CapturedRpcHandlers;
    // Shorten only the fixture timer; exercise the real timeout callback.
    const realSetTimeout = global.setTimeout;
    const timer = vi.spyOn(global, 'setTimeout').mockImplementation(((fn: (...args: any[]) => void, ms?: number, ...args: any[]) =>
      realSetTimeout(fn, ms === 15_000 ? 20 : ms, ...args)) as typeof setTimeout);
    await expect(rpc.resumeSession(sessionId)).resolves.toMatchObject({ type: 'error', errorMessage: expect.stringContaining('timeout') });
    await expect(rpc.resumeSession(sessionId)).resolves.toMatchObject({ type: 'error' });
    expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce();
    control.onHappyHerdSessionWebhook(sessionId, { ...metadata, hostPid: 4321, spawnSettings: codexAdvertisedDefaultSettings }, encryption);
    await expect(rpc.resumeSession(sessionId)).resolves.toMatchObject({ type: 'error', errorMessage: expect.stringContaining('already running') });
    timer.mockRestore();
  });

  it('sends a local task through the original session key and reads only bounded safe metadata and messages', async () => {
    const { sessionId, metadata, encryption, control } = await localMessagingFixture();
    control.onHappyHerdSessionWebhook(sessionId, {
      ...metadata,
      hostPid: 4321,
      modelMode: 'gpt-5.6',
      effortLevel: 'high',
      permissionMode: 'yolo',
    }, encryption);
    mocks.authoritativeActive = true;
    mocks.readRecentSessionMessages.mockResolvedValue([
      { seq: 9, localId: 'reply-one', createdAt: 3, content: { role: 'agent', content: { type: 'text', text: 'Done.' } } },
      { seq: 8, localId: 'task-one', createdAt: 2, content: { role: 'user', content: { type: 'text', text: 'Task' } } },
    ]);
    await expect(control.sendLocalMessage({ sessionId, messageId: 'task-one', text: 'Task' })).resolves.toMatchObject({
      success: true, status: 'queued', sessionId, messageId: 'task-one', seq: 9,
    });
    expect(mocks.postSessionTask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: sessionId, encryptionKey: encryption.encryptionKey }), { localId: 'task-one', text: 'Task' });
    expect(mocks.spawnHappyHerdCLI).not.toHaveBeenCalled();
    const result = await control.inspectLocalSession({ sessionId, limit: 5 });
    expect(result).toMatchObject({ recent: true, limit: 5, session: { id: sessionId, active: true, providerRunning: true,
      metadata: {
        path: metadata.path, commanderId: 'selected', commanderName: 'Selected Commander',
        modelMode: 'gpt-5.6', effortLevel: 'high', permissionMode: 'yolo', title: 'Delegated task',
      } }, messages: [{ seq: 8 }, { seq: 9 }] });
    expect(mocks.readRecentSessionMessages).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ encryptionKey: encryption.encryptionKey }), 5);
    expect(result.session).not.toHaveProperty('encryptionKey');
    expect(result.session.metadata).not.toHaveProperty('hostPid');
  });

  it.each(['persisted', 'authoritative'] as const)('rejects a foreign-machine local session from %s ownership before posting or reading messages', async (ownership) => {
    const { sessionId, control } = await localMessagingFixture(ownership === 'persisted' ? 'foreign-machine' : 'machine-1');
    if (ownership === 'authoritative') mocks.inspectSessionAuthoritative.mockImplementation(async (session: any) => ({
      session: { ...session, metadata: { ...session.metadata, machineId: 'foreign-machine' } }, active: false,
    }));
    await expect(control.sendLocalMessage({ sessionId, messageId: 'task-one', text: 'Task' })).resolves.toMatchObject({ success: false, status: 'failed', sessionId, messageId: 'task-one' });
    await expect(control.inspectLocalSession({ sessionId, limit: 20 })).rejects.toThrow('machine');
    expect(mocks.postSessionTask).not.toHaveBeenCalled(); expect(mocks.readRecentSessionMessages).not.toHaveBeenCalled();
    expect(mocks.spawnHappyHerdCLI).not.toHaveBeenCalled();
  });

  it.each(['fresh', 'known-pending'] as const)('resumes stopped local work with original identity when the message is %s', async (kind) => {
    const { sessionId, metadata, encryption, control } = await localMessagingFixture();
    if (kind === 'known-pending') mocks.inspectSessionAuthoritative.mockImplementation(async (session: any) => ({
      session: { ...session, seq: 9, agentState: { messageQueue: { currentMessageIds: [], pendingMessageIds: ['task-one'], updatedAt: 1 } } }, active: false,
    }));
    const send = control.sendLocalMessage({ sessionId, messageId: 'task-one', text: 'Task' });
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    const [, launch] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [string[], { env: NodeJS.ProcessEnv }];
    expect(launch.env.HAPPYHERD_RECONNECT_SESSION_ID).toBe(sessionId);
    expect(launch.env.HAPPYHERD_RECONNECT_ENCRYPTION_KEY).toBe(Buffer.from(encryption.encryptionKey).toString('base64'));
    expect(launch.env.HAPPYHERD_RECONNECT_QUEUE_MESSAGE_ID).toBe(kind === 'fresh' ? 'task-one' : undefined);
    control.onHappyHerdSessionWebhook(sessionId, { ...metadata, hostPid: 4321, spawnSettings: codexAdvertisedDefaultSettings }, encryption);
    await expect(send).resolves.toMatchObject({ success: true, status: 'queued', sessionId, messageId: 'task-one', seq: 9 });
  });

  it('keeps a live unregistered provider when the server still names the process it replaced', async () => {
    // Issue 534: a session resumed by the daemon keeps the first host's hostPid
    // on the server. Refreshing from the server must not hide the live host.
    const exitedPid = spawnSync(process.execPath, ['-e', '']).pid;
    const sessionId = 'live-before-daemon-restart';
    const metadata: Metadata = {
      path: process.cwd(), host: 'test-host', machineId: 'machine-1',
      homeDir: '/home/test', happyHomeDir: '/home/test/.happyherd', happyLibDir: '/app', happyToolsDir: '/app/tools',
      flavor: 'codex', codexThreadId: 'thread-live',
    };
    const records: Record<string, PersistedSession> = { [sessionId]: {
      encryptionKey: Buffer.alloc(32, 5).toString('base64'), encryptionVariant: 'dataKey',
      seq: 8, metadataVersion: 2, agentStateVersion: 3,
      // This boot's registration recorded the live host before the daemon restarted.
      metadata: { ...metadata, hostPid: process.pid }, savedAt: Date.now(),
    } };
    mocks.readPersistedSessions.mockImplementation(() => ({ ...records }));
    mocks.persistSession.mockImplementation((id: string, session: PersistedSession) => { records[id] = session; return true; });
    mocks.inspectSessionAuthoritative.mockImplementation(async (session: any) => ({
      session: { ...session, metadata: { ...session.metadata, hostPid: exitedPid } }, active: true,
    }));
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 4321, kill: vi.fn(), on: vi.fn() });
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const control = mocks.controlHandlers as CapturedControlHandlers;

    await expect(control.sendLocalMessage({ sessionId, messageId: 'task-one', text: 'Task' })).resolves.toMatchObject({
      success: false, status: 'queued', sessionId, messageId: 'task-one', seq: 9,
      error: expect.stringContaining('may still have a running process'),
    });
    await expect((mocks.rpcHandlers as CapturedRpcHandlers).resumeSession(sessionId)).resolves.toMatchObject({
      type: 'error', errorMessage: expect.stringContaining('may still have a running process'),
    });
    expect(mocks.postSessionTask).toHaveBeenCalledOnce();
    expect(mocks.spawnHappyHerdCLI).not.toHaveBeenCalled();
    expect(records[sessionId].metadata.hostPid).toBe(process.pid);
  });

  it.each([
    { stored: 'none', savedAt: undefined },
    { stored: 'an earlier boot', savedAt: 1 },
    { stored: 'this boot', savedAt: Date.now() },
  ])('lets sessions from a CLI without control tokens find this daemon only when $stored may still run', async ({ savedAt }) => {
    const persistence = await import('@/persistence');
    mocks.readPersistedSessions.mockReturnValue(savedAt === undefined ? {} : { 'legacy-session': {
      encryptionKey: Buffer.alloc(32, 5).toString('base64'), encryptionVariant: 'dataKey',
      seq: 1, metadataVersion: 1, agentStateVersion: 1, savedAt,
      metadata: { path: '/srv', host: 'test-host', machineId: 'machine-1', hostPid: process.pid,
        homeDir: '/home/test', happyHomeDir: '/home/test/.happyherd', happyLibDir: '/app', happyToolsDir: '/app/tools' },
    } });
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const admit = (mocks.controlHandlers as { admitLegacySessionRegistration?: unknown }).admitLegacySessionRegistration;
    const writeLegacy = vi.mocked(persistence.writeLegacyDaemonState);
    if (savedAt !== undefined && savedAt > 1) {
      expect(admit).toBeTypeOf('function');
      expect(writeLegacy).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pid: process.pid, httpPort: 39001 }));
      expect(vi.mocked(persistence.writeDaemonState).mock.invocationCallOrder[0])
        .toBeLessThan(writeLegacy.mock.invocationCallOrder[0]);
    } else {
      expect(admit).toBeUndefined();
      expect(writeLegacy).not.toHaveBeenCalled();
    }
  });

  it('leaves an archived parent archived for a turn-end notice, while an ordinary send still reaches it', async () => {
    const { sessionId, metadata, encryption, control } = await localMessagingFixture();
    mocks.inspectSessionAuthoritative.mockImplementation(async (session: any) => ({
      session: { ...session, metadata: { ...session.metadata, lifecycleState: 'archived' } }, active: false,
    }));
    await expect(control.sendLocalMessage({ sessionId, messageId: 'turn-end-worker-1', text: 'Worker finished a turn.', unlessArchived: true }))
      .resolves.toMatchObject({ success: false, status: 'failed', sessionId, error: `Session ${sessionId} is archived` });
    expect(mocks.postSessionTask).not.toHaveBeenCalled();
    expect(mocks.spawnHappyHerdCLI).not.toHaveBeenCalled();
    const send = control.sendLocalMessage({ sessionId, messageId: 'task-one', text: 'Task' });
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    expect(mocks.postSessionTask).toHaveBeenCalledOnce();
    control.onHappyHerdSessionWebhook(sessionId, { ...metadata, hostPid: 4321, spawnSettings: codexAdvertisedDefaultSettings }, encryption);
    await expect(send).resolves.toMatchObject({ success: true, status: 'queued', sessionId, messageId: 'task-one' });
  });

  it('reports ambiguous delivery after a lost acknowledgement without skipping or replaying a stopped duplicate', async () => {
    const { sessionId, control } = await localMessagingFixture();
    const request = { sessionId, messageId: 'task-one', text: 'Task' };
    mocks.postSessionTask.mockRejectedValueOnce(new Error('Acknowledgement lost'));
    await expect(control.sendLocalMessage(request)).resolves.toMatchObject({ success: false, sessionId, messageId: 'task-one', error: 'Acknowledgement lost' });
    mocks.inspectSessionAuthoritative.mockImplementation(async (session: any) => ({ session: { ...session, seq: 9 }, active: false }));
    await expect(control.sendLocalMessage(request)).resolves.toMatchObject({
      success: false, status: 'queued', sessionId, messageId: 'task-one', seq: 9, error: expect.stringContaining('prior execution is unknown'),
    });
    expect(mocks.spawnHappyHerdCLI).not.toHaveBeenCalled();
  });

  it('does not rerun a completed message when a stopped session receives the same ID again', async () => {
    const { sessionId, control } = await localMessagingFixture();
    mocks.inspectSessionAuthoritative.mockImplementation(async (session: any) => ({
      session: { ...session, seq: 15, agentState: { messageQueue: { currentMessageIds: [], pendingMessageIds: [], updatedAt: 2 } } }, active: false,
    }));
    await expect(control.sendLocalMessage({ sessionId, messageId: 'task-one', text: 'Task' })).resolves.toMatchObject({
      success: false, status: 'queued', seq: 9, error: expect.stringContaining('Inspect the session'),
    });
    expect(mocks.spawnHappyHerdCLI).not.toHaveBeenCalled();
  });

  it.each(['codex', 'claude', 'grok', 'dsh'] as const)('attaches an initial %s Assistant to its precreated HappyHerd ID and original key', async (provider) => {
    const sessionId = 'prepared-assistant';
    const metadata: Metadata = {
      path: process.cwd(), host: 'test-host', machineId: 'machine-1',
      homeDir: '/home/test', happyHomeDir: '/home/test/.happyherd', happyLibDir: '/app', happyToolsDir: '/app/tools',
      flavor: provider, isSuperSession: true, commanderId: 'assistant',
    };
    const encryption: SessionEncryptionData = {
      encryptionKey: new Uint8Array(32).fill(5), encryptionVariant: 'dataKey', seq: 0, metadataVersion: 0, agentStateVersion: 0,
    };
    mocks.readPersistedSessions.mockReturnValue({ [sessionId]: {
      ...encryption, encryptionKey: Buffer.from(encryption.encryptionKey).toString('base64'), metadata, savedAt: 1,
    } });
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 4321, kill: vi.fn(), on: vi.fn() });
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const rpc = mocks.rpcHandlers as CapturedRpcHandlers;
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const resume = rpc.resumeSession(sessionId);
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    const settings = resolveEffectiveSessionSettings(initialMachineMetadata, 'machine-1', { provider });
    control.onHappyHerdSessionWebhook(sessionId, { ...metadata, hostPid: 4321, spawnSettings: settings }, encryption);
    await expect(resume).resolves.toMatchObject({ type: 'success', sessionId });
    const [args, launch] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [string[], { env: NodeJS.ProcessEnv }];
    expect(args[0]).toBe(provider);
    expect(args).not.toContain('--resume');
    expect(launch.env.HAPPYHERD_RECONNECT_SESSION_ID).toBe(sessionId);
    expect(launch.env.HAPPYHERD_RECONNECT_ENCRYPTION_KEY).toBe(Buffer.from(encryption.encryptionKey).toString('base64'));
    expect(mocks.backfillReconnectableSessionForMachine).not.toHaveBeenCalled();
  });

  it('publishes a recognizable title when creating the initial Assistant and waits for its registered session', async () => {
    const sessionId = 'new-default-assistant';
    const commander = {
      id: 'custom-assistant', name: 'My Assistant', workspace: process.cwd(),
      commanderPath: '/context/COMMANDER.md', agentContextPath: '/context/agentcontext',
    };
    const encryption: SessionEncryptionData = {
      encryptionKey: new Uint8Array(32).fill(5), encryptionVariant: 'dataKey', seq: 0, metadataVersion: 0, agentStateVersion: 0,
    };
    let prepared: import('@/api/types').Session | undefined;
    vi.spyOn(defaultAssistantCommander, 'ensureDefaultAssistantCommander').mockResolvedValue(commander);
    vi.spyOn(DefaultAssistantApi.prototype, 'get').mockResolvedValue(null);
    vi.spyOn(DefaultAssistantApi.prototype, 'prepare').mockImplementation((metadata) => {
      prepared = { id: sessionId, ...encryption, metadata, agentState: null };
      return prepared;
    });
    const publish = vi.spyOn(DefaultAssistantApi.prototype, 'publish').mockResolvedValue({
      session: { id: sessionId } as any, isRequestedSession: true,
    });
    vi.spyOn(DefaultAssistantApi.prototype, 'hydrate').mockImplementation((_record, saved) => saved);
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 4321, kill: vi.fn(), on: vi.fn() });
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const control = mocks.controlHandlers as CapturedControlHandlers;
    let completed = false;
    const ensure = control.ensureDefaultAssistant().then(result => { completed = true; return result; });
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    expect(completed).toBe(false);
    expect(publish.mock.calls[0][0].metadata).toMatchObject({
      commanderId: commander.id,
      summary: { text: commander.name, updatedAt: expect.any(Number) },
    });
    const [, launch] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [string[], { env: NodeJS.ProcessEnv }];
    expect(launch.env.HAPPYHERD_RECONNECT_SESSION_ID).toBe(sessionId);
    expect(launch.env.HAPPYHERD_RECONNECT_ENCRYPTION_KEY).toBe(Buffer.from(encryption.encryptionKey).toString('base64'));
    control.onHappyHerdSessionWebhook(sessionId, {
      ...prepared!.metadata, hostPid: 4321, spawnSettings: codexAdvertisedDefaultSettings,
    }, encryption);
    await expect(ensure).resolves.toMatchObject({ status: 'created', sessionId, commanderId: commander.id });
  });

  it('starts a new provider conversation and keeps the retired Assistant readable through the daemon', async () => {
    const oldId = 'old-assistant';
    const newId = 'fresh-assistant';
    const encryption: SessionEncryptionData = {
      encryptionKey: new Uint8Array(32).fill(5), encryptionVariant: 'dataKey', seq: 40, metadataVersion: 2, agentStateVersion: 0,
    };
    let oldMetadata: Metadata = {
      path: process.cwd(), host: 'test-host', machineId: 'machine-1',
      homeDir: '/home/test', happyHomeDir: '/home/test/.happyherd', happyLibDir: '/app', happyToolsDir: '/app/tools',
      flavor: 'codex', isSuperSession: true, codexThreadId: 'old-provider-thread', commanderName: 'Earlier name',
    };
    mocks.readPersistedSessions.mockReturnValue({ [oldId]: {
      ...encryption, encryptionKey: Buffer.from(encryption.encryptionKey).toString('base64'), metadata: oldMetadata, savedAt: 1,
    } });
    mocks.inspectSessionAuthoritative.mockImplementation(async (session: any) => ({
      session: session.id === oldId ? { ...session, metadata: oldMetadata, metadataVersion: oldMetadata.isSuperSession ? 2 : 3 } : session,
      active: false,
    }));
    const archive = vi.fn(async (update: (metadata: Metadata) => Metadata) => { oldMetadata = update(oldMetadata); });
    mocks.sessionSyncClient.mockReturnValue({
      waitForConnected: vi.fn(), suppressNextArchiveSignal: vi.fn(), updateMetadata: archive, close: vi.fn(),
    });
    const messages = [{ id: 'retained-message', seq: 40, content: 'earlier conversation' }];
    mocks.readRecentSessionMessages.mockImplementation(async (...args: unknown[]) => (args[0] as { id: string }).id === oldId ? messages : []);
    const commander = {
      id: 'default-commander', name: 'Current Assistant', workspace: process.cwd(),
      commanderPath: '/context/COMMANDER.md', agentContextPath: '/context/agentcontext',
    };
    vi.spyOn(defaultAssistantCommander, 'ensureDefaultAssistantCommander').mockResolvedValue(commander);
    let winner: { id: string } | null = { id: oldId };
    vi.spyOn(DefaultAssistantApi.prototype, 'get').mockImplementation(async () => winner as any);
    const retire = vi.spyOn(DefaultAssistantApi.prototype, 'retire').mockImplementation(async () => {
      expect(mocks.exitedPids.has(8765)).toBe(true);
      expect(archive).not.toHaveBeenCalled();
      winner = null;
      return { retired: true, session: null };
    });
    let prepared: import('@/api/types').Session;
    vi.spyOn(DefaultAssistantApi.prototype, 'prepare').mockImplementation(metadata => {
      prepared = { ...encryption, id: newId, seq: 0, metadataVersion: 0, metadata, agentState: null };
      return prepared;
    });
    vi.spyOn(DefaultAssistantApi.prototype, 'publish').mockImplementation(async () => {
      expect(oldMetadata).toMatchObject({ isSuperSession: false, lifecycleState: 'archived' });
      winner = { id: newId };
      return { session: winner as any, isRequestedSession: true };
    });
    vi.spyOn(DefaultAssistantApi.prototype, 'hydrate').mockImplementation((_record, saved) => saved);
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 4321, kill: vi.fn(), on: vi.fn() });
    vi.spyOn(process, 'kill').mockImplementation(pid => { mocks.exitedPids.add(Math.abs(pid)); return true; });
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const control = mocks.controlHandlers as CapturedControlHandlers;
    control.onHappyHerdSessionWebhook(oldId, { ...oldMetadata, hostPid: 8765 }, encryption);
    const fresh = control.ensureDefaultAssistant(true);
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    const [args, launch] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [string[], { env: NodeJS.ProcessEnv }];
    expect(args).not.toContain('--resume');
    expect(launch.env.HAPPYHERD_RECONNECT_SESSION_ID).toBe(newId);
    expect(prepared!.metadata).toMatchObject({ commanderName: commander.name, isSuperSession: true });
    expect(prepared!.metadata.codexThreadId).toBeUndefined();
    expect(prepared!.seq).toBe(0);
    control.onHappyHerdSessionWebhook(newId, { ...prepared!.metadata, hostPid: 4321, spawnSettings: codexAdvertisedDefaultSettings }, { ...encryption, seq: 0, metadataVersion: 0 });
    await expect(fresh).resolves.toMatchObject({ sessionId: newId, retiredSessionId: oldId, status: 'created' });
    expect(retire).toHaveBeenCalledExactlyOnceWith(oldId);
    const archived = await control.inspectLocalSession({ sessionId: oldId, limit: 20 });
    expect(archived.session.metadata).toMatchObject({ isSuperSession: false, lifecycleState: 'archived' });
    expect(archived.messages).toEqual(messages);
    expect((await control.inspectLocalSession({ sessionId: newId, limit: 20 })).messages).toEqual([]);
    await expect(control.ensureDefaultAssistant()).resolves.toMatchObject({ sessionId: newId, status: 'existing' });
  });

  it('initializes an Assistant with a reused untracked metadata PID instead of treating that process as its provider', async () => {
    const sessionId = 'assistant-with-stale-pid';
    const metadata: Metadata = {
      path: process.cwd(), host: 'test-host', machineId: 'machine-1', hostPid: 9876,
      homeDir: '/home/test', happyHomeDir: '/home/test/.happyherd', happyLibDir: '/app', happyToolsDir: '/app/tools',
      flavor: 'codex', isSuperSession: true, commanderId: 'assistant',
    };
    const encryption: SessionEncryptionData = {
      encryptionKey: new Uint8Array(32).fill(5), encryptionVariant: 'dataKey', seq: 0, metadataVersion: 0, agentStateVersion: 0,
    };
    mocks.readPersistedSessions.mockReturnValue({ [sessionId]: {
      ...encryption, encryptionKey: Buffer.from(encryption.encryptionKey).toString('base64'), metadata, savedAt: 1,
    } });
    // The old PID is alive, but this daemon has no session registration for it.
    mocks.hasProviderProcessExited.mockReturnValue(false);
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 4321, kill: vi.fn(), on: vi.fn() });
    vi.spyOn(DefaultAssistantApi.prototype, 'get').mockResolvedValue({ id: sessionId } as any);
    vi.spyOn(DefaultAssistantApi.prototype, 'hydrate').mockImplementation((_record, saved) => saved);
    const prepare = vi.spyOn(DefaultAssistantApi.prototype, 'prepare');
    const publish = vi.spyOn(DefaultAssistantApi.prototype, 'publish');
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const ensure = control.ensureDefaultAssistant();
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    control.onHappyHerdSessionWebhook(sessionId, {
      ...metadata, hostPid: 4321, codexThreadId: 'initialized-thread', spawnSettings: codexAdvertisedDefaultSettings,
    }, encryption);
    await expect(ensure).resolves.toMatchObject({ status: 'existing', sessionId });
    const [, launch] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [string[], { env: NodeJS.ProcessEnv }];
    expect(launch.env.HAPPYHERD_RECONNECT_SESSION_ID).toBe(sessionId);
    expect(launch.env.HAPPYHERD_RECONNECT_ENCRYPTION_KEY).toBe(Buffer.from(encryption.encryptionKey).toString('base64'));
    expect(mocks.hasProviderProcessExited).not.toHaveBeenCalledWith(9876);
    await expect(control.ensureDefaultAssistant()).resolves.toMatchObject({ status: 'existing', sessionId });
    expect(mocks.hasProviderProcessExited).toHaveBeenCalledWith(4321);
    expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce();
    expect(prepare).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it.each(['exact', 'trailing-slash', 'symlink'] as const)('confirms local Commander launches with a %s workspace path without account-control auth', async (form) => {
    let directory = form === 'trailing-slash' ? `${process.cwd()}/./` : process.cwd();
    if (form === 'symlink') {
      const temporary = await mkdtemp(join(tmpdir(), 'happyherd-local-create-path-'));
      temporaryDirectories.push(temporary);
      directory = join(temporary, 'workspace');
      await symlink(process.cwd(), directory);
    }
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 4321, kill: vi.fn(), on: vi.fn() });
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const create = control.createLocalSession({
      directory, agent: 'codex', commanderId: 'assistant', isSuperSession: true,
      approvedNewDirectoryCreation: false,
    });
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    control.onHappyHerdSessionWebhook('local-created', {
      path: process.cwd(), host: 'test-host', hostPid: 4321, machineId: 'machine-1',
      homeDir: '/home/test', happyHomeDir: '/home/test/.happyherd', happyLibDir: '/app', happyToolsDir: '/app/tools',
      flavor: 'codex', spawnSettings: codexAdvertisedDefaultSettings, isSuperSession: true,
      commanderId: 'assistant', commanderName: 'Assistant', commanderPath: '/context/COMMANDER.md',
      commanderWorkspace: '/home/test', commanderAgentContextPath: '/context/agentcontext',
    }, { encryptionKey: new Uint8Array(32).fill(8), encryptionVariant: 'dataKey', seq: 0, metadataVersion: 0, agentStateVersion: 0 });
    await expect(create).resolves.toMatchObject({
      success: true, sessionId: 'local-created', path: process.cwd(), settings: codexAdvertisedDefaultSettings,
      commander: { id: 'assistant', name: 'Assistant' }, superSession: true,
    });
    expect(prepareCommanderContext).toHaveBeenCalledWith('assistant', directory);
  });

  it.each([true, false])('hands a --notify-parent parent to the new session host and requires it persisted (persisted: %s)', async (persisted) => {
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 4321, kill: vi.fn(), on: vi.fn() });
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const create = control.createLocalSession({
      directory: process.cwd(), agent: 'codex', orchestratorSessionId: 'parent-session', approvedNewDirectoryCreation: false,
    });
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    const [, launch] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [string[], { env: NodeJS.ProcessEnv }];
    expect(launch.env.HAPPYHERD_ORCHESTRATOR_SESSION_ID).toBe('parent-session');
    control.onHappyHerdSessionWebhook('worker-created', {
      path: process.cwd(), host: 'test-host', hostPid: 4321, machineId: 'machine-1',
      homeDir: '/home/test', happyHomeDir: '/home/test/.happyherd', happyLibDir: '/app', happyToolsDir: '/app/tools',
      flavor: 'codex', spawnSettings: codexAdvertisedDefaultSettings,
      ...(persisted ? { orchestratorSessionId: 'parent-session' } : {}),
    }, { encryptionKey: new Uint8Array(32).fill(8), encryptionVariant: 'dataKey', seq: 0, metadataVersion: 0, agentStateVersion: 0 });
    if (persisted) {
      await expect(create).resolves.toMatchObject({ success: true, sessionId: 'worker-created', orchestratorSessionId: 'parent-session' });
    } else {
      await expect(create).rejects.toThrow('Session worker-created did not persist parent session parent-session');
    }
  });

  it('backfills a missing local record despite a reused stale metadata PID and spawns the same HappyHerd session', async () => {
    const resolvedSessionId = 'csynthetic000000000000001';
    const encryptionKey = new Uint8Array([1, 2, 3, 4]);
    const codexHome = '/unavailable/provider-home';
    const accountAuthFile = '/managed/codex/account-two/auth.json';
    const providerAccountId = '00000000-0000-4000-8000-000000000004';
    const metadata: Metadata = {
      path: process.cwd(),
      flavor: 'codex',
      codexThreadId: 'thread-legacy',
      codexHome,
      providerAccount: 'account-one',
      providerAccountId,
      providerAccountCredentialVersion: 2,
      host: 'test-host',
      hostPid: 9876,
      machineId: 'machine-1',
      homeDir: '/home/test',
      happyHomeDir: '/home/test/.happyherd',
      happyLibDir: '/srv/happyherd',
      happyToolsDir: '/srv/happyherd/tools',
      commanderId: 'athena',
    };
    const encryption: SessionEncryptionData = {
      encryptionKey,
      encryptionVariant: 'dataKey',
      seq: 42,
      metadataVersion: 7,
      agentStateVersion: 9,
    };
    const persisted = {
      encryptionKey: Buffer.from(encryptionKey).toString('base64'),
      encryptionVariant: encryption.encryptionVariant,
      seq: encryption.seq,
      metadataVersion: encryption.metadataVersion,
      agentStateVersion: encryption.agentStateVersion,
      metadata,
      savedAt: Date.now(),
    };
    mocks.backfillReconnectableSessionForMachine.mockResolvedValue({
      session: {
        id: resolvedSessionId,
        active: false,
        metadata,
        ...encryption,
      },
      persisted,
    });
    mocks.resolveCredentialAccountEnvironment.mockResolvedValue({
      selection: {
        type: 'available',
        account: {
          id: providerAccountId,
          provider: 'codex',
          name: 'account-two',
          credential: { type: 'auth-file', path: accountAuthFile },
          createdAt: 1,
          updatedAt: 2,
          limitedUntil: null,
          credentialVersion: 2,
        },
      },
      env: {
        HAPPYHERD_PROVIDER_ACCOUNT: 'account-two',
        HAPPYHERD_PROVIDER_ACCOUNT_TYPE: 'codex',
        HAPPYHERD_CODEX_ACCOUNT_AUTH_FILE: accountAuthFile,
      },
    });
    mocks.spawnHappyHerdCLI.mockReturnValue({
      pid: 4321,
      kill: vi.fn(),
      on: vi.fn(),
    });

    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const rpc = mocks.rpcHandlers as CapturedRpcHandlers;
    const control = mocks.controlHandlers as CapturedControlHandlers;
    expect(mocks.readPersistedSessions).toHaveReturnedWith({});

    const resume = rpc.resumeSession(resolvedSessionId);
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    control.onHappyHerdSessionWebhook(resolvedSessionId, {
      ...metadata,
      hostPid: 4321,
      spawnSettings: codexAdvertisedDefaultSettings,
    }, encryption);

    await expect(resume).resolves.toMatchObject({ type: 'success', sessionId: resolvedSessionId });
    expect(mocks.backfillReconnectableSessionForMachine).toHaveBeenCalledWith(resolvedSessionId, 'machine-1');
    expect(prepareCommanderContext).toHaveBeenCalledWith('athena', metadata.path);
    expect(mocks.hasProviderProcessExited).not.toHaveBeenCalled();

    const [args, spawnOptions] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [
      string[],
      { cwd: string; env: NodeJS.ProcessEnv },
    ];
    expect(args).toEqual([
      'codex',
      '--resume', metadata.codexThreadId,
      '--started-by', 'daemon',
      '--permission-mode', 'safe-yolo',
      '--model', 'gpt-5.6-codex',
      '--effort', 'xhigh',
    ]);
    expect(spawnOptions.cwd).toBe(metadata.path);
    expect(mocks.resolveCredentialAccountEnvironment).toHaveBeenCalledWith('codex', {
      preferred: 'account-one',
      preferredId: providerAccountId,
    });
    expect(spawnOptions.env.CODEX_HOME).toBe(codexHome);
    expect(spawnOptions.env.HAPPYHERD_PROVIDER_ACCOUNT).toBe('account-two');
    expect(spawnOptions.env.HAPPYHERD_CODEX_ACCOUNT_AUTH_FILE).toBe(accountAuthFile);
    expect(spawnOptions.env.HAPPYHERD_RECONNECT_SESSION_ID).toBe(resolvedSessionId);
    expect(spawnOptions.env.HAPPYHERD_RECONNECT_ENCRYPTION_KEY).toBe(persisted.encryptionKey);
    expect(spawnOptions.env.HAPPYHERD_RECONNECT_ENCRYPTION_VARIANT).toBe(encryption.encryptionVariant);
    expect(spawnOptions.env.HAPPYHERD_RECONNECT_SEQ).toBe(String(encryption.seq));
    expect(spawnOptions.env.HAPPYHERD_RECONNECT_METADATA_VERSION).toBe(String(encryption.metadataVersion));
    expect(spawnOptions.env.HAPPYHERD_RECONNECT_AGENT_STATE_VERSION).toBe(String(encryption.agentStateVersion));
    expect(JSON.parse(spawnOptions.env.HAPPYHERD_MACHINE_SESSION_SETTINGS_JSON!)).toEqual(
      codexAdvertisedDefaultSettings,
    );
  });

  it.each([
    { managed: true, limited: false },
    { managed: true, limited: true },
    { managed: false, limited: false },
    { managed: false, limited: true },
  ])('resumes Codex with saved authentication (managed=$managed, limited=$limited)', async ({ managed, limited }) => {
    const store = await vi.importActual<typeof import('@/credentialPool/store')>('@/credentialPool/store');
    const root = await mkdtemp(join(tmpdir(), 'happyherd-daemon-resume-auth-'));
    temporaryDirectories.push(root);
    const paths = { stateFile: join(root, 'pool.json'), accountsDir: join(root, 'accounts') };
    const account = await store.upsertCredentialAccount({
      provider: 'codex', name: 'account-a',
      credential: { type: 'auth-file', path: join(root, 'a-auth.json') },
    }, { paths });
    await store.upsertCredentialAccount({
      provider: 'codex', name: 'account-b',
      credential: { type: 'auth-file', path: join(root, 'b-auth.json') },
    }, { paths });
    await store.renameCredentialAccount('codex', 'account-a', 'renamed-a', paths);
    await store.useCredentialAccount('codex', 'account-b', paths);
    if (limited) {
      await store.markCredentialAccountLimited('codex', 'renamed-a', Date.now() + 60_000, { paths });
      if (!managed) await store.markCredentialAccountLimited('codex', 'account-b', Date.now() + 60_000, { paths });
    }
    mocks.resolveCredentialAccountEnvironment.mockImplementation((...args: unknown[]) => {
      const [provider, options] = args as Parameters<typeof store.resolveCredentialAccountEnvironment>;
      return store.resolveCredentialAccountEnvironment(provider, { ...options, paths });
    });
    const sessionId = 'codex-auth-resume';
    const metadata: Metadata = {
      path: process.cwd(), flavor: 'codex', codexThreadId: 'same-native-thread', codexHome: root,
      isSideChat: true, parentSessionId: 'parent', machineId: 'machine-1',
      host: 'test-host', homeDir: root, happyHomeDir: root, happyLibDir: root, happyToolsDir: root,
      ...(managed ? { providerAccount: 'account-a', providerAccountId: account.id } : {}),
    };
    const encryption: SessionEncryptionData = {
      encryptionKey: new Uint8Array(32).fill(7), encryptionVariant: 'dataKey',
      seq: 42, metadataVersion: 7, agentStateVersion: 9,
    };
    mocks.backfillReconnectableSessionForMachine.mockResolvedValue({
      session: { id: sessionId, active: false, metadata, ...encryption },
      persisted: { ...encryption, encryptionKey: Buffer.from(encryption.encryptionKey).toString('base64'), metadata, savedAt: Date.now() },
    });
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 4321, kill: vi.fn(), on: vi.fn() });
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const rpc = mocks.rpcHandlers as CapturedRpcHandlers;
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const resume = rpc.resumeSession(sessionId);
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    control.onHappyHerdSessionWebhook(sessionId, { ...metadata, hostPid: 4321, spawnSettings: codexAdvertisedDefaultSettings }, encryption);
    await expect(resume).resolves.toMatchObject({ type: 'success', sessionId });
    const [args, { env }] = mocks.spawnHappyHerdCLI.mock.calls[0];
    expect(args).toEqual(expect.arrayContaining(['--resume', 'same-native-thread']));
    expect(env.CODEX_HOME).toBe(root);
    expect(env.HAPPYHERD_RECONNECT_SESSION_ID).toBe(sessionId);
    if (managed) {
      expect(mocks.resolveCredentialAccountEnvironment).toHaveBeenCalledWith('codex', {
        preferred: 'account-a', preferredId: account.id,
      });
      expect(args).not.toContain('--provider-account-mode');
      expect(env.HAPPYHERD_PROVIDER_ACCOUNT).toBe(limited ? 'account-b' : 'renamed-a');
      if (!limited) expect(env.HAPPYHERD_PROVIDER_ACCOUNT_ID).toBe(account.id);
    } else {
      expect(mocks.resolveCredentialAccountEnvironment).not.toHaveBeenCalled();
      expect(args).toEqual(expect.arrayContaining(['--provider-account-mode', 'unmanaged']));
      expect(env).not.toHaveProperty('HAPPYHERD_PROVIDER_ACCOUNT_ID');
      expect(env).not.toHaveProperty('HAPPYHERD_CODEX_ACCOUNT_AUTH_FILE');
    }
  });

  it.each(commanderResumeCases)('$label on the next stopped-session resume', async ({ commander }) => {
    const sessionId = `commander-refresh-${commander?.id ?? 'none'}`;
    const encryptionKey = new Uint8Array(32).fill(7);
    const workingDirectory = process.cwd();
    const localMetadata: Metadata = {
      path: workingDirectory,
      flavor: 'codex',
      codexThreadId: 'thread-continuity',
      machineId: 'machine-1',
      host: 'test-host',
      hostPid: 9876,
      homeDir: '/home/test',
      happyHomeDir: '/home/test/.happyherd',
      happyLibDir: '/srv/happyherd',
      happyToolsDir: '/srv/happyherd/tools',
      codexHome: '/unavailable/provider-home',
      commanderId: 'old-commander',
      commanderName: 'Old Commander',
      commanderPath: '/old/COMMANDER.md',
      commanderWorkspace: '/old/workspace',
      commanderAgentContextPath: '/old/agentcontext',
      spawnSettings: codexAdvertisedDefaultSettings,
      gitBranch: 'preserve-me',
    };
    const authoritativeMetadata: Metadata = { ...localMetadata };
    delete authoritativeMetadata.commanderId;
    delete authoritativeMetadata.commanderName;
    delete authoritativeMetadata.commanderPath;
    delete authoritativeMetadata.commanderWorkspace;
    delete authoritativeMetadata.commanderAgentContextPath;
    if (commander) {
      Object.assign(authoritativeMetadata, {
        commanderId: commander.id,
        commanderName: commander.name,
        commanderPath: commander.path,
        commanderWorkspace: commander.workspace,
        commanderAgentContextPath: commander.agentContextPath,
      });
    }
    const localEncryption: SessionEncryptionData = {
      encryptionKey,
      encryptionVariant: 'dataKey',
      seq: 41,
      metadataVersion: 7,
      agentStateVersion: 8,
    };
    const refreshedEncryption: SessionEncryptionData = {
      ...localEncryption,
      seq: 84,
      metadataVersion: 12,
      agentStateVersion: 13,
    };
    mocks.readPersistedSessions.mockReturnValue({
      [sessionId]: {
        encryptionKey: Buffer.from(encryptionKey).toString('base64'),
        encryptionVariant: localEncryption.encryptionVariant,
        seq: localEncryption.seq,
        metadataVersion: localEncryption.metadataVersion,
        agentStateVersion: localEncryption.agentStateVersion,
        metadata: localMetadata,
        savedAt: 1,
      },
    });
    mocks.inspectSessionAuthoritative.mockImplementationOnce(async (session: any) => ({
      active: false,
      session: {
        ...session,
        seq: refreshedEncryption.seq,
        metadata: authoritativeMetadata,
        metadataVersion: refreshedEncryption.metadataVersion,
        agentStateVersion: refreshedEncryption.agentStateVersion,
      },
    }));
    mocks.spawnHappyHerdCLI.mockReturnValue({
      pid: 4321,
      kill: vi.fn(),
      on: vi.fn(),
    });

    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const rpc = mocks.rpcHandlers as CapturedRpcHandlers;
    const control = mocks.controlHandlers as CapturedControlHandlers;

    const resume = rpc.resumeSession(sessionId);
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    control.onHappyHerdSessionWebhook(sessionId, {
      ...authoritativeMetadata,
      hostPid: 4321,
    }, refreshedEncryption);

    await expect(resume).resolves.toMatchObject({ type: 'success', sessionId });
    expect(prepareCommanderContext).toHaveBeenCalledWith(commander?.id, workingDirectory);
    expect(mocks.inspectSessionAuthoritative).toHaveBeenCalledWith(expect.objectContaining({
      id: sessionId,
      seq: localEncryption.seq,
      metadata: localMetadata,
      metadataVersion: localEncryption.metadataVersion,
      agentStateVersion: localEncryption.agentStateVersion,
    }));
    const [args, spawnOptions] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [
      string[],
      { cwd: string; env: NodeJS.ProcessEnv },
    ];
    expect(args).toEqual([
      'codex',
      '--resume', 'thread-continuity',
      '--provider-account-mode', 'unmanaged',
      '--started-by', 'daemon',
      '--permission-mode', 'safe-yolo',
      '--model', 'gpt-5.6-codex',
      '--effort', 'xhigh',
    ]);
    expect(spawnOptions.cwd).toBe(workingDirectory);
    expect(spawnOptions.env.HAPPYHERD_RECONNECT_SESSION_ID).toBe(sessionId);
    expect(spawnOptions.env.HAPPYHERD_RECONNECT_SEQ).toBe(String(refreshedEncryption.seq));
    expect(spawnOptions.env.HAPPYHERD_RECONNECT_METADATA_VERSION).toBe(String(refreshedEncryption.metadataVersion));
    expect(spawnOptions.env.HAPPYHERD_RECONNECT_AGENT_STATE_VERSION).toBe(String(refreshedEncryption.agentStateVersion));
    expect(mocks.persistSession.mock.calls[0]).toEqual([
      sessionId,
      expect.objectContaining({
        seq: refreshedEncryption.seq,
        metadataVersion: refreshedEncryption.metadataVersion,
        agentStateVersion: refreshedEncryption.agentStateVersion,
        metadata: authoritativeMetadata,
      }),
    ]);
    expect(authoritativeMetadata.gitBranch).toBe('preserve-me');
  });

  it('fails before spawning when authoritative resume metadata cannot be refreshed', async () => {
    const sessionId = 'commander-refresh-unavailable';
    const encryptionKey = new Uint8Array(32).fill(9);
    mocks.readPersistedSessions.mockReturnValue({
      [sessionId]: {
        encryptionKey: Buffer.from(encryptionKey).toString('base64'),
        encryptionVariant: 'dataKey',
        seq: 1,
        metadataVersion: 2,
        agentStateVersion: 3,
        metadata: {
          path: process.cwd(),
          flavor: 'codex',
          codexThreadId: 'thread-stale',
          machineId: 'machine-1',
          commanderId: 'old-commander',
        },
        savedAt: 1,
      },
    });
    mocks.inspectSessionAuthoritative.mockRejectedValueOnce(new Error('authoritative metadata unavailable'));

    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const rpc = mocks.rpcHandlers as CapturedRpcHandlers;

    await expect(rpc.resumeSession(sessionId)).resolves.toMatchObject({
      type: 'error',
      errorMessage: expect.stringContaining('authoritative metadata unavailable'),
    });
    expect(prepareCommanderContext).not.toHaveBeenCalled();
    expect(mocks.spawnHappyHerdCLI).not.toHaveBeenCalled();
    expect(mocks.persistSession).not.toHaveBeenCalled();
  });

  it.each([
    { tmux: false, isSuperSession: false },
    { tmux: false, isSuperSession: true },
    { tmux: true, isSuperSession: false },
    { tmux: true, isSuperSession: true },
  ])('uses only explicit Super Session designation (tmux=$tmux, explicit=$isSuperSession)', async ({ tmux, isSuperSession }) => {
    vi.stubEnv('HAPPYHERD_SUPER_SESSION', '1');
    mocks.isTmuxAvailable.mockResolvedValue(tmux);
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 4322, kill: vi.fn(), on: vi.fn() });
    mocks.spawnInTmux.mockResolvedValue({ success: true, pid: 4322, sessionId: 'test-tmux-session' });

    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const rpc = mocks.rpcHandlers as CapturedRpcHandlers;
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const spawn = rpc.spawnSession({
      directory: process.cwd(), agent: 'codex', effectiveSettings: codexAdvertisedDefaultSettings,
      isSuperSession,
      environmentVariables: { HAPPYHERD_SUPER_SESSION: '1', ...(tmux ? { TMUX_SESSION_NAME: 'test' } : {}) },
    });
    const launch = tmux ? mocks.spawnInTmux : mocks.spawnHappyHerdCLI;
    await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
    control.onHappyHerdSessionWebhook('target-session', {
      path: process.cwd(), flavor: 'codex', codexThreadId: 'fresh-thread',
      host: 'test-host', hostPid: 4322, machineId: 'machine-1',
      homeDir: '/home/test', happyHomeDir: '/home/test/.happyherd',
      happyLibDir: '/srv/happyherd', happyToolsDir: '/srv/happyherd/tools',
      spawnSettings: codexAdvertisedDefaultSettings,
      ...(isSuperSession ? { isSuperSession: true } : {}),
    });
    await expect(spawn).resolves.toMatchObject({ type: 'success', sessionId: 'target-session' });

    const environment = tmux ? launch.mock.calls[0][2] : launch.mock.calls[0][1].env;
    expect(environment.HAPPYHERD_SUPER_SESSION).toBe(isSuperSession ? '1' : undefined);
    if (tmux) {
      const command = launch.mock.calls[0][0][0] as string;
      const unsetCommand = command.split(';')[0];
      expect(unsetCommand.includes('HAPPYHERD_SUPER_SESSION')).toBe(!isSuperSession);
    }
  });

  it('carries provider-continuation lineage into a fresh daemon spawn without native resume state', async () => {
    mocks.spawnHappyHerdCLI.mockReturnValue({
      pid: 4322,
      kill: vi.fn(),
      on: vi.fn(),
    });

    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const rpc = mocks.rpcHandlers as CapturedRpcHandlers;
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const spawn = rpc.spawnSession({
      directory: process.cwd(),
      agent: 'codex',
      effectiveSettings: codexAdvertisedDefaultSettings,
      continuedFromSessionId: 'source-session',
    });

    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    control.onHappyHerdSessionWebhook('target-session', {
      path: process.cwd(),
      flavor: 'codex',
      codexThreadId: 'fresh-codex-thread',
      continuedFromSessionId: 'source-session',
      host: 'test-host',
      hostPid: 4322,
      machineId: 'machine-1',
      homeDir: '/home/test',
      happyHomeDir: '/home/test/.happyherd',
      happyLibDir: '/srv/happyherd',
      happyToolsDir: '/srv/happyherd/tools',
      spawnSettings: codexAdvertisedDefaultSettings,
    });

    await expect(spawn).resolves.toMatchObject({
      type: 'success',
      sessionId: 'target-session',
      settings: codexAdvertisedDefaultSettings,
    });
    const [args, spawnOptions] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [
      string[],
      { cwd: string; env: NodeJS.ProcessEnv },
    ];
    expect(args).not.toContain('--resume');
    expect(spawnOptions.cwd).toBe(process.cwd());
    expect(spawnOptions.env.HAPPYHERD_CONTINUED_FROM_SESSION_ID).toBe('source-session');
    expect(spawnOptions.env.HAPPYHERD_FORKED_FROM_SESSION_ID).toBeUndefined();
  });

  it('replays the next archived turn from an older retained record without changing session identity or encryption', async () => {
    const sessionId = 'happyherd-archived-retained';
    const encryptionKey = new Uint8Array([7, 8, 9, 10]);
    const encryption: SessionEncryptionData = {
      encryptionKey,
      encryptionVariant: 'dataKey',
      seq: 91,
      metadataVersion: 12,
      agentStateVersion: 13,
    };
    const metadata: Metadata = {
      path: process.cwd(),
      flavor: 'codex',
      codexThreadId: 'thread-archived-retained',
      lifecycleState: 'archived',
      lifecycleStateSince: Date.now() - 60_000,
      archivedBy: 'app',
      archiveReason: 'User archived',
      host: 'test-host',
      machineId: 'machine-1',
      homeDir: '/home/test',
      happyHomeDir: '/home/test/.happyherd',
      happyLibDir: '/srv/happyherd',
      happyToolsDir: '/srv/happyherd/tools',
    };
    const persisted = {
      encryptionKey: Buffer.from(encryptionKey).toString('base64'),
      encryptionVariant: encryption.encryptionVariant,
      seq: encryption.seq,
      metadataVersion: encryption.metadataVersion,
      agentStateVersion: encryption.agentStateVersion,
      metadata,
      savedAt: Date.now() - 45 * 24 * 60 * 60 * 1000,
    };
    mocks.readPersistedSessions.mockReturnValue({ [sessionId]: persisted });
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 4324, kill: vi.fn(), on: vi.fn() });

    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const rpc = mocks.rpcHandlers as CapturedRpcHandlers;
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const resume = rpc.resumeSession(sessionId, {
      replayQueueMessageId: 'archived-next-turn',
    });
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    control.onHappyHerdSessionWebhook(sessionId, {
      ...metadata,
      hostPid: 4324,
      spawnSettings: codexAdvertisedDefaultSettings,
    }, encryption);

    await expect(resume).resolves.toMatchObject({ type: 'success', sessionId });
    expect(mocks.backfillReconnectableSessionForMachine).not.toHaveBeenCalled();

    const [args, spawnOptions] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [
      string[],
      { cwd: string; env: NodeJS.ProcessEnv },
    ];
    expect(args).toEqual([
      'codex',
      '--resume', metadata.codexThreadId,
      '--provider-account-mode', 'unmanaged',
      '--started-by', 'daemon',
      '--permission-mode', 'safe-yolo',
      '--model', 'gpt-5.6-codex',
      '--effort', 'xhigh',
    ]);
    expect(spawnOptions.cwd).toBe(metadata.path);
    expect(spawnOptions.env.HAPPYHERD_RECONNECT_SESSION_ID).toBe(sessionId);
    expect(spawnOptions.env.HAPPYHERD_RECONNECT_QUEUE_MESSAGE_ID).toBe('archived-next-turn');
    expect(spawnOptions.env.HAPPYHERD_RECONNECT_ENCRYPTION_KEY).toBe(persisted.encryptionKey);
    expect(spawnOptions.env.HAPPYHERD_RECONNECT_ENCRYPTION_VARIANT).toBe(encryption.encryptionVariant);
    expect(spawnOptions.env.HAPPYHERD_RECONNECT_SEQ).toBe(String(encryption.seq));
    expect(spawnOptions.env.HAPPYHERD_RECONNECT_METADATA_VERSION).toBe(String(encryption.metadataVersion));
    expect(spawnOptions.env.HAPPYHERD_RECONNECT_AGENT_STATE_VERSION).toBe(String(encryption.agentStateVersion));
  });

  it('launches and returns the latest complete Codex tuple from the resume RPC', async () => {
    const sessionId = 'codex-explicit-resume-mode';
    const encryption: SessionEncryptionData = {
      encryptionKey: new Uint8Array([11, 12, 13, 14]),
      encryptionVariant: 'dataKey',
      seq: 5,
      metadataVersion: 6,
      agentStateVersion: 7,
    };
    const metadata: Metadata = {
      path: process.cwd(),
      flavor: 'codex',
      codexThreadId: 'thread-explicit-resume-mode',
      permissionMode: 'read-only',
      spawnSettings: {
        ...codexAdvertisedDefaultSettings,
        model: 'gpt-custom',
        effort: 'high',
        permission: 'yolo',
      },
      host: 'test-host',
      machineId: 'machine-1',
      homeDir: '/home/test',
      happyHomeDir: '/home/test/.happyherd',
      happyLibDir: '/srv/happyherd',
      happyToolsDir: '/srv/happyherd/tools',
    };
    mocks.backfillReconnectableSessionForMachine.mockResolvedValue({
      session: { id: sessionId, active: false, metadata, ...encryption },
      persisted: {
        encryptionKey: Buffer.from(encryption.encryptionKey).toString('base64'),
        encryptionVariant: encryption.encryptionVariant,
        seq: encryption.seq,
        metadataVersion: encryption.metadataVersion,
        agentStateVersion: encryption.agentStateVersion,
        metadata,
        savedAt: Date.now(),
      },
    });
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 4325, kill: vi.fn(), on: vi.fn() });

    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const rpc = mocks.rpcHandlers as CapturedRpcHandlers;
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const resume = rpc.resumeSession(sessionId, {
      model: 'gpt-5.6-codex',
      effortLevel: 'xhigh',
      permissionMode: 'read-only',
    });
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());

    const expectedSettings = {
      ...codexAdvertisedDefaultSettings,
      model: 'gpt-5.6-codex',
      effort: 'xhigh',
      permission: 'read-only',
    };
    control.onHappyHerdSessionWebhook(sessionId, {
      ...metadata,
      hostPid: 4325,
      spawnSettings: expectedSettings,
    }, encryption);

    await expect(resume).resolves.toEqual({
      type: 'success',
      sessionId,
      settings: expectedSettings,
    });
    const [args, spawnOptions] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [
      string[],
      { cwd: string; env: NodeJS.ProcessEnv },
    ];
    expect(args).toEqual([
      'codex',
      '--resume', metadata.codexThreadId,
      '--provider-account-mode', 'unmanaged',
      '--started-by', 'daemon',
      '--permission-mode', 'read-only',
      '--model', 'gpt-5.6-codex',
      '--effort', 'xhigh',
    ]);
    expect(JSON.parse(spawnOptions.env.HAPPYHERD_MACHINE_SESSION_SETTINGS_JSON!)).toEqual(expectedSettings);
  });

  it('launches and returns the complete Claude tuple with the advertised effort default on resume', async () => {
    const sessionId = 'claude-complete-resume-mode';
    const encryption: SessionEncryptionData = {
      encryptionKey: new Uint8Array([21, 22, 23, 24]),
      encryptionVariant: 'dataKey',
      seq: 8,
      metadataVersion: 9,
      agentStateVersion: 10,
    };
    const metadata: Metadata = {
      path: process.cwd(),
      flavor: 'claude',
      claudeSessionId: '11111111-1111-4111-8111-111111111111',
      permissionMode: 'plan',
      modelMode: 'default',
      effortLevel: null,
      spawnSettings: {
        provider: 'claude',
        model: 'default',
        effort: null,
        permission: 'default',
      },
      host: 'test-host',
      machineId: 'machine-1',
      homeDir: '/home/test',
      happyHomeDir: '/home/test/.happyherd',
      happyLibDir: '/srv/happyherd',
      happyToolsDir: '/srv/happyherd/tools',
    };
    mocks.backfillReconnectableSessionForMachine.mockResolvedValue({
      session: { id: sessionId, active: false, metadata, ...encryption },
      persisted: {
        encryptionKey: Buffer.from(encryption.encryptionKey).toString('base64'),
        encryptionVariant: encryption.encryptionVariant,
        seq: encryption.seq,
        metadataVersion: encryption.metadataVersion,
        agentStateVersion: encryption.agentStateVersion,
        metadata,
        savedAt: Date.now(),
      },
    });
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 4326, kill: vi.fn(), on: vi.fn() });

    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const rpc = mocks.rpcHandlers as CapturedRpcHandlers;
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const expectedSettings = {
      provider: 'claude' as const,
      model: 'claude-opus-test',
      effort: 'max',
      permission: 'bypassPermissions',
    };
    const resume = rpc.resumeSession(sessionId, {
      model: expectedSettings.model,
      permissionMode: expectedSettings.permission,
    });
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    control.onHappyHerdSessionWebhook(sessionId, {
      ...metadata,
      hostPid: 4326,
      permissionMode: expectedSettings.permission,
      modelMode: expectedSettings.model,
      effortLevel: expectedSettings.effort,
      spawnSettings: expectedSettings,
    }, encryption);

    await expect(resume).resolves.toEqual({
      type: 'success',
      sessionId,
      settings: expectedSettings,
    });
    const [args, spawnOptions] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [
      string[],
      { env: NodeJS.ProcessEnv },
    ];
    expect(args).toEqual([
      'claude',
      '--happyherd-starting-mode', 'remote',
      '--started-by', 'daemon',
      '--resume', metadata.claudeSessionId,
      '--permission-mode', 'bypassPermissions',
      '--model', 'claude-opus-test',
      '--effort', 'max',
    ]);
    expect(JSON.parse(spawnOptions.env.HAPPYHERD_MACHINE_SESSION_SETTINGS_JSON!)).toEqual(expectedSettings);
  });

  it('keeps the persisted Grok policy authoritative over a mismatched resume RPC', async () => {
    const resolvedSessionId = 'grok-session';
    const encryptionKey = new Uint8Array([1, 2, 3, 4]);
    const metadata: Metadata = {
      path: process.cwd(),
      flavor: 'grok',
      acpSessionId: 'grok-provider-session',
      acpCapabilities: { loadSession: true, prompt: { image: true } },
      grokHome: '/srv/grok/original-home',
      spawnSettings: {
        provider: 'grok',
        model: 'grok-build',
        effort: null,
        permission: 'dontAsk',
      },
      host: 'test-host',
      machineId: 'machine-1',
      homeDir: '/home/test',
      happyHomeDir: '/home/test/.happyherd',
      happyLibDir: '/srv/happyherd',
      happyToolsDir: '/srv/happyherd/tools',
    };
    const encryption: SessionEncryptionData = {
      encryptionKey,
      encryptionVariant: 'dataKey',
      seq: 2,
      metadataVersion: 3,
      agentStateVersion: 4,
    };
    mocks.backfillReconnectableSessionForMachine.mockResolvedValue({
      session: { id: resolvedSessionId, active: false, metadata, ...encryption },
      persisted: {
        encryptionKey: Buffer.from(encryptionKey).toString('base64'),
        encryptionVariant: encryption.encryptionVariant,
        seq: encryption.seq,
        metadataVersion: encryption.metadataVersion,
        agentStateVersion: encryption.agentStateVersion,
        metadata,
        savedAt: Date.now(),
      },
    });
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 4322, kill: vi.fn(), on: vi.fn() });

    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const rpc = mocks.rpcHandlers as CapturedRpcHandlers;
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const resume = rpc.resumeSession(resolvedSessionId, {
      permissionMode: 'bypassPermissions',
    });
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    control.onHappyHerdSessionWebhook(resolvedSessionId, { ...metadata, hostPid: 4322 }, encryption);

    await expect(resume).resolves.toMatchObject({ type: 'success', sessionId: resolvedSessionId });
    const [args, spawnOptions] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [string[], { env: NodeJS.ProcessEnv }];
    expect(spawnOptions.env.GROK_HOME).toBe('/srv/grok/original-home');
    expect(args).toEqual([
      'grok',
      '--started-by', 'daemon',
      '--resume', 'grok-provider-session',
      '--permission-mode', 'dontAsk',
    ]);
  });

  it('resumes DSH through the same daemon session with its retained ACP id and launch settings', async () => {
    const sessionId = 'dsh-session';
    const encryptionKey = new Uint8Array([1, 2, 3, 4]);
    const settings = {
      provider: 'dsh' as const,
      model: 'deepseek-chat',
      effort: null,
      permission: 'default',
    };
    const metadata: Metadata = {
      path: process.cwd(),
      flavor: 'dsh',
      acpSessionId: 'dsh-provider-session',
      acpCapabilities: { loadSession: false, resumeSession: true, prompt: { image: false } },
      spawnSettings: settings,
      host: 'test-host',
      machineId: 'machine-1',
      homeDir: '/home/test',
      happyHomeDir: '/home/test/.happyherd',
      happyLibDir: '/srv/happyherd',
      happyToolsDir: '/srv/happyherd/tools',
    };
    const encryption: SessionEncryptionData = {
      encryptionKey,
      encryptionVariant: 'dataKey',
      seq: 2,
      metadataVersion: 3,
      agentStateVersion: 4,
    };
    mocks.backfillReconnectableSessionForMachine.mockResolvedValue({
      session: { id: sessionId, active: false, metadata, ...encryption },
      persisted: {
        encryptionKey: Buffer.from(encryptionKey).toString('base64'),
        encryptionVariant: encryption.encryptionVariant,
        seq: encryption.seq,
        metadataVersion: encryption.metadataVersion,
        agentStateVersion: encryption.agentStateVersion,
        metadata,
        savedAt: Date.now(),
      },
    });
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 4327, kill: vi.fn(), on: vi.fn() });

    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const rpc = mocks.rpcHandlers as CapturedRpcHandlers;
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const resume = rpc.resumeSession(sessionId);
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    control.onHappyHerdSessionWebhook(sessionId, { ...metadata, hostPid: 4327 }, encryption);

    await expect(resume).resolves.toEqual({ type: 'success', sessionId, settings });
    const [args] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [string[]];
    expect(args).toEqual([
      'dsh',
      '--started-by', 'daemon',
      '--resume', 'dsh-provider-session',
      '--permission-mode', 'default',
      '--model', 'deepseek-chat',
    ]);
  });

  it('uses the advertised default for legacy Grok resumes and rejects raw RPC policy without a valid catalog', async () => {
    const encryptionKey = new Uint8Array([1, 2, 3, 4]);
    const encryption: SessionEncryptionData = {
      encryptionKey,
      encryptionVariant: 'dataKey',
      seq: 2,
      metadataVersion: 3,
      agentStateVersion: 4,
    };
    const metadata = (providerSessionId: string): Metadata => ({
      path: process.cwd(),
      flavor: 'grok',
      acpSessionId: providerSessionId,
      acpCapabilities: { loadSession: true, prompt: { image: true } },
      host: 'test-host',
      machineId: 'machine-1',
      homeDir: '/home/test',
      happyHomeDir: '/home/test/.happyherd',
      happyLibDir: '/srv/happyherd',
      happyToolsDir: '/srv/happyherd/tools',
    });
    const recovered = (sessionId: string, sessionMetadata: Metadata) => ({
      session: { id: sessionId, active: false, metadata: sessionMetadata, ...encryption },
      persisted: {
        encryptionKey: Buffer.from(encryptionKey).toString('base64'),
        encryptionVariant: encryption.encryptionVariant,
        seq: encryption.seq,
        metadataVersion: encryption.metadataVersion,
        agentStateVersion: encryption.agentStateVersion,
        metadata: sessionMetadata,
        savedAt: Date.now(),
      },
    });
    const legacyMetadata = metadata('grok-legacy-provider-session');
    mocks.backfillReconnectableSessionForMachine.mockResolvedValueOnce(
      recovered('grok-legacy-session', legacyMetadata),
    );
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 4323, kill: vi.fn(), on: vi.fn() });

    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const rpc = mocks.rpcHandlers as CapturedRpcHandlers;
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const legacyResume = rpc.resumeSession('grok-legacy-session', {
      permissionMode: 'bypassPermissions',
    });
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    control.onHappyHerdSessionWebhook('grok-legacy-session', {
      ...legacyMetadata,
      hostPid: 4323,
      permissionMode: 'default',
      spawnSettings: {
        provider: 'grok',
        model: 'grok-build',
        effort: null,
        permission: 'default',
      },
    }, encryption);

    await expect(legacyResume).resolves.toMatchObject({ type: 'success', sessionId: 'grok-legacy-session' });
    expect(mocks.spawnHappyHerdCLI.mock.calls[0]?.[0]).toEqual([
      'grok',
      '--started-by', 'daemon',
      '--resume', 'grok-legacy-provider-session',
      '--permission-mode', 'default',
    ]);

    for (const [catalogState, capabilities] of [
      ['missing', {}],
      ['invalid', { grok: { permissionModes: 'invalid' } }],
    ] as const) {
      initialMachineMetadata.agentCapabilities = capabilities as never;
      const sessionId = `grok-${catalogState}-catalog-session`;
      mocks.backfillReconnectableSessionForMachine.mockResolvedValueOnce(
        recovered(sessionId, metadata(`grok-${catalogState}-provider-session`)),
      );

      await expect(rpc.resumeSession(sessionId, {
        permissionMode: 'bypassPermissions',
      })).resolves.toEqual({
        type: 'error',
        errorMessage: 'Failed to resume session: Grok resume requires a validated advertised permission mode on machine machine-record',
      });
      expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledTimes(1);
    }
  });

  it('validates, restarts, and resumes the same Grok session before returning a changed-mode receipt', async () => {
    const sessionId = 'grok-live-session';
    const oldPid = 7001;
    const newPid = 7002;
    const encryption: SessionEncryptionData = {
      encryptionKey: new Uint8Array([1, 2, 3, 4]),
      encryptionVariant: 'dataKey',
      seq: 18,
      metadataVersion: 6,
      agentStateVersion: 7,
    };
    const oldSettings = {
      provider: 'grok' as const,
      model: 'grok-build',
      effort: null,
      permission: 'default',
    };
    const metadata: Metadata = {
      path: process.cwd(),
      flavor: 'grok',
      acpSessionId: 'grok-provider-session',
      acpCapabilities: { loadSession: true, prompt: { image: true } },
      spawnSettings: oldSettings,
      permissionMode: 'default',
      host: 'test-host',
      hostPid: oldPid,
      machineId: 'machine-1',
      homeDir: '/home/test',
      happyHomeDir: '/home/test/.happyherd',
      happyLibDir: '/srv/happyherd',
      happyToolsDir: '/srv/happyherd/tools',
    };
    const kill = vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      mocks.exitedPids.add(Math.abs(pid));
      return true;
    }) as typeof process.kill);
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: newPid, kill: vi.fn(), on: vi.fn() });

    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const rpc = mocks.rpcHandlers as CapturedRpcHandlers;
    const control = mocks.controlHandlers as CapturedControlHandlers;
    control.onHappyHerdSessionWebhook(sessionId, metadata, encryption);

    await expect(rpc.changeGrokPermissionMode({
      sessionId,
      permissionMode: 'unknown-mode',
    })).rejects.toThrow('does not advertise permission mode "unknown-mode"');
    expect(kill).not.toHaveBeenCalled();

    let settled = false;
    const transition = rpc.changeGrokPermissionMode({
      sessionId,
      permissionMode: 'bypassPermissions',
    }).finally(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    expect(kill).toHaveBeenCalledWith(oldPid, 'SIGTERM');

    const [args, spawnOptions] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [
      string[],
      { cwd: string; env: NodeJS.ProcessEnv },
    ];
    expect(args).toEqual([
      'grok',
      '--started-by', 'daemon',
      '--resume', 'grok-provider-session',
      '--permission-mode', 'bypassPermissions',
    ]);
    expect(spawnOptions.cwd).toBe(metadata.path);
    expect(spawnOptions.env.HAPPYHERD_RECONNECT_SESSION_ID).toBe(sessionId);
    expect(JSON.parse(spawnOptions.env.HAPPYHERD_MACHINE_SESSION_SETTINGS_JSON!)).toEqual({
      ...oldSettings,
      permission: 'bypassPermissions',
    });

    // Reconnect registration alone is not a receipt: it still carries the old
    // launch policy and must leave the RPC pending.
    control.onHappyHerdSessionWebhook(sessionId, { ...metadata, hostPid: newPid }, encryption);
    await Promise.resolve();
    expect(settled).toBe(false);

    control.onHappyHerdSessionWebhook(sessionId, {
      ...metadata,
      hostPid: newPid,
      permissionMode: 'bypassPermissions',
      spawnSettings: { ...oldSettings, permission: 'bypassPermissions' },
    }, encryption);
    await expect(transition).resolves.toEqual({
      type: 'success',
      sessionId,
      permissionMode: 'bypassPermissions',
    });
  });

  it.each([false, true])('resumes and queues one continuation for duplicate notices (switch event fails: %s)', async (eventFails) => {
    const { sessionId, metadata, encryption, control } = await localMessagingFixture();
    const realSetTimeout = global.setTimeout;
    const timer = vi.spyOn(global, 'setTimeout').mockImplementation(((fn: (...args: any[]) => void, ms?: number, ...args: any[]) =>
      realSetTimeout(fn, ms === 15_000 ? 50 : ms, ...args)) as typeof setTimeout);
    if (eventFails) mocks.postSessionEvent.mockRejectedValueOnce(new Error('event unavailable'));
    mocks.rotateProviderSessionAfterLimit.mockImplementationOnce(async (notice: ProviderLimitNotice, dependencies: ProviderLimitRotationDependencies) => {
      await dependencies.stopProvider(notice.sessionId);
      const account = await dependencies.resumeProvider(notice.sessionId);
      await dependencies.onAccountSwitched!({ sessionId: notice.sessionId, provider: 'codex', fromAccount: 'one', toAccount: account });
      return { type: 'rotated', account };
    });
    const notice: ProviderLimitNotice = { sessionId, provider: 'codex', account: 'one', limitedUntil: 12345 };
    expect(control.onProviderLimited(notice)).toBe(true);
    expect(control.onProviderLimited(notice)).toBe(true);
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    expect(mocks.postSessionTask).not.toHaveBeenCalled();
    const [, launch] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [string[], { env: NodeJS.ProcessEnv }];
    expect(launch.env.HAPPYHERD_RECONNECT_SESSION_ID).toBe(sessionId);
    expect(launch.env.HAPPYHERD_ROTATION_RESUME_ID).toBe('thread-local');
    control.onHappyHerdSessionWebhook(sessionId, {
      ...metadata, hostPid: 4321, providerAccount: 'two', spawnSettings: codexAdvertisedDefaultSettings,
    }, encryption);
    control.onHappyHerdSessionWebhook(sessionId, {
      ...metadata, hostPid: 4321, providerAccount: 'two', spawnSettings: codexAdvertisedDefaultSettings,
    }, encryption, 'different-thread');
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(mocks.postSessionTask).not.toHaveBeenCalled();
    control.onHappyHerdSessionWebhook(sessionId, {
      ...metadata, hostPid: 4321, providerAccount: 'two', spawnSettings: codexAdvertisedDefaultSettings,
    }, encryption, 'thread-local');
    timer.mockRestore();
    await vi.waitFor(() => expect(mocks.postSessionTask).toHaveBeenCalledOnce());
    expect(control.onProviderLimited(notice)).toBe(false);
    expect(mocks.rotateProviderSessionAfterLimit).toHaveBeenCalledOnce();
    expect(mocks.postSessionTask).toHaveBeenCalledWith(
      expect.objectContaining({ id: sessionId, encryptionKey: encryption.encryptionKey }),
      { localId: expect.stringMatching(/-continue$/), text: 'continue' },
    );
  });

  it('does not send after registration when native thread resume fails', async () => {
    const { sessionId, metadata, encryption, control } = await localMessagingFixture();
    let exitHandler!: (code: number, signal: string | null) => void;
    mocks.spawnHappyHerdCLI.mockReturnValueOnce({
      pid: 4321, kill: vi.fn(), on: vi.fn((event: string, handler: typeof exitHandler) => {
        if (event === 'exit') exitHandler = handler;
      }),
    });
    mocks.rotateProviderSessionAfterLimit.mockImplementationOnce(async (notice: ProviderLimitNotice, dependencies: ProviderLimitRotationDependencies) => {
      await dependencies.stopProvider(notice.sessionId);
      const account = await dependencies.resumeProvider(notice.sessionId);
      await dependencies.onAccountSwitched!({ sessionId: notice.sessionId, provider: 'codex', fromAccount: 'one', toAccount: account });
      return { type: 'rotated', account };
    });
    control.onProviderLimited({ sessionId, provider: 'codex', account: 'one', limitedUntil: 12345 });
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    control.onHappyHerdSessionWebhook(sessionId, {
      ...metadata, hostPid: 4321, providerAccount: 'two', spawnSettings: codexAdvertisedDefaultSettings,
    }, encryption);
    expect(mocks.postSessionTask).not.toHaveBeenCalled();
    mocks.exitedPids.add(4321);
    exitHandler(1, null);
    await vi.waitFor(() => expect(mocks.postSessionEvent).toHaveBeenCalledOnce());
    expect(mocks.postSessionTask).not.toHaveBeenCalled();
  });

  it.each([
    ['before', false], ['before', true], ['after', false], ['after', true], ['ready', false],
  ] as const)('rotation joins an ordinary resume %s registration (native failure: %s)', async (join, fails) => {
    const { sessionId, metadata, encryption, control } = await localMessagingFixture();
    const rpc = mocks.rpcHandlers as CapturedRpcHandlers;
    let exitHandler!: (code: number, signal: string | null) => void;
    mocks.spawnHappyHerdCLI.mockReturnValueOnce({
      pid: 4321, kill: vi.fn(), on: vi.fn((event: string, handler: typeof exitHandler) => {
        if (event === 'exit') exitHandler = handler;
      }),
    });
    let releaseStop!: () => void;
    const stopFinished = new Promise<void>((resolve) => { releaseStop = resolve; });
    let joined = false;
    mocks.rotateProviderSessionAfterLimit.mockImplementationOnce(async (notice: ProviderLimitNotice, dependencies: ProviderLimitRotationDependencies) => {
      await stopFinished;
      joined = true;
      const account = await dependencies.resumeProvider(notice.sessionId);
      await dependencies.onAccountSwitched!({ sessionId: notice.sessionId, provider: 'codex', fromAccount: 'one', toAccount: account });
      return { type: 'rotated', account };
    });
    const ordinary = rpc.resumeSession(sessionId);
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    control.onProviderLimited({ sessionId, provider: 'codex', account: 'one', limitedUntil: 12345 });
    if (join === 'before') {
      releaseStop();
      await vi.waitFor(() => expect(joined).toBe(true));
    }
    const registration = { ...metadata, hostPid: 4321, providerAccount: 'two', spawnSettings: codexAdvertisedDefaultSettings };
    control.onHappyHerdSessionWebhook(sessionId, registration, encryption);
    await expect(ordinary).resolves.toMatchObject({ type: 'success', sessionId });
    if (join === 'ready') {
      control.onHappyHerdSessionWebhook(sessionId, registration, encryption, 'thread-local');
      expect(mocks.postSessionTask).not.toHaveBeenCalled();
    }
    if (join !== 'before') {
      releaseStop();
      await vi.waitFor(() => expect(joined).toBe(true));
    }
    if (join !== 'ready') {
      control.onHappyHerdSessionWebhook(sessionId, registration, encryption, 'wrong-thread');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(mocks.postSessionTask).not.toHaveBeenCalled();
    }
    if (fails) {
      mocks.exitedPids.add(4321);
      exitHandler(1, null);
      await vi.waitFor(() => expect(mocks.postSessionEvent).toHaveBeenCalledOnce());
      expect(mocks.postSessionTask).not.toHaveBeenCalled();
    } else {
      if (join !== 'ready') control.onHappyHerdSessionWebhook(sessionId, registration, encryption, 'thread-local');
      await vi.waitFor(() => expect(mocks.postSessionTask).toHaveBeenCalledOnce());
      expect(mocks.postSessionTask).toHaveBeenCalledWith(
        expect.objectContaining({ id: sessionId }),
        { localId: expect.stringMatching(/-continue$/), text: 'continue' },
      );
    }
    expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce();
  });

  it('does not continue a coalesced resume after the ready child starts stopping', async () => {
    const { sessionId, metadata, encryption, control } = await localMessagingFixture();
    const rpc = mocks.rpcHandlers as CapturedRpcHandlers;
    vi.spyOn(process, 'kill').mockReturnValue(true);
    let releaseStop!: () => void;
    const stopFinished = new Promise<void>((resolve) => { releaseStop = resolve; });
    mocks.rotateProviderSessionAfterLimit.mockImplementationOnce(async (notice: ProviderLimitNotice, dependencies: ProviderLimitRotationDependencies) => {
      await stopFinished;
      const account = await dependencies.resumeProvider(notice.sessionId);
      await dependencies.onAccountSwitched!({ sessionId: notice.sessionId, provider: 'codex', fromAccount: 'one', toAccount: account });
      return { type: 'rotated', account };
    });
    const ordinary = rpc.resumeSession(sessionId);
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    control.onProviderLimited({ sessionId, provider: 'codex', account: 'one', limitedUntil: 12345 });
    const registration = { ...metadata, hostPid: 4321, providerAccount: 'two', spawnSettings: codexAdvertisedDefaultSettings };
    control.onHappyHerdSessionWebhook(sessionId, registration, encryption);
    await expect(ordinary).resolves.toMatchObject({ type: 'success', sessionId });
    control.onHappyHerdSessionWebhook(sessionId, registration, encryption, 'thread-local');
    expect(control.stopSession(sessionId)).toBe(true);
    releaseStop();
    await vi.waitFor(() => expect(mocks.postSessionEvent).toHaveBeenCalledOnce());
    expect(mocks.postSessionTask).not.toHaveBeenCalled();
    expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce();
  });

  it('does not spawn again if an ordinary replacement fails before rotation joins', async () => {
    const { sessionId, metadata, encryption, control } = await localMessagingFixture();
    const rpc = mocks.rpcHandlers as CapturedRpcHandlers;
    let exitHandler!: (code: number, signal: string | null) => void;
    mocks.spawnHappyHerdCLI.mockReturnValueOnce({
      pid: 4321, kill: vi.fn(), on: vi.fn((event: string, handler: typeof exitHandler) => {
        if (event === 'exit') exitHandler = handler;
      }),
    });
    let releaseStop!: () => void;
    const stopFinished = new Promise<void>((resolve) => { releaseStop = resolve; });
    mocks.rotateProviderSessionAfterLimit.mockImplementationOnce(async (notice: ProviderLimitNotice, dependencies: ProviderLimitRotationDependencies) => {
      await stopFinished;
      const account = await dependencies.resumeProvider(notice.sessionId);
      await dependencies.onAccountSwitched!({ sessionId: notice.sessionId, provider: 'codex', fromAccount: 'one', toAccount: account });
      return { type: 'rotated', account };
    });
    control.onProviderLimited({ sessionId, provider: 'codex', account: 'one', limitedUntil: 12345 });
    const ordinary = rpc.resumeSession(sessionId);
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    control.onHappyHerdSessionWebhook(sessionId, {
      ...metadata, hostPid: 4321, providerAccount: 'two', spawnSettings: codexAdvertisedDefaultSettings,
    }, encryption);
    await expect(ordinary).resolves.toMatchObject({ type: 'success', sessionId });
    mocks.exitedPids.add(4321);
    exitHandler(1, null);
    // Wait for exit cleanup before the rotation's stop poll completes.
    await vi.waitFor(() => expect(mocks.deactivateSession).toHaveBeenCalled());
    releaseStop();
    await vi.waitFor(() => expect(mocks.postSessionEvent).toHaveBeenCalledOnce());
    expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce();
    expect(mocks.postSessionTask).not.toHaveBeenCalled();
  });

  it.each(['restored', 'failed', 'aborted'] as const)('Claude rotation joins an ordinary resume and waits for native restoration (%s)', async (outcome) => {
    const { sessionId, metadata, encryption, control } = await localMessagingFixture('machine-1', 'claude');
    const rpc = mocks.rpcHandlers as CapturedRpcHandlers;
    let exitHandler!: (code: number, signal: string | null) => void;
    mocks.spawnHappyHerdCLI.mockReturnValueOnce({
      pid: 4321, kill: vi.fn(), on: vi.fn((event: string, handler: typeof exitHandler) => {
        if (event === 'exit') exitHandler = handler;
      }),
    });
    let releaseStop!: () => void;
    const stopFinished = new Promise<void>((resolve) => { releaseStop = resolve; });
    mocks.rotateProviderSessionAfterLimit.mockImplementationOnce(async (notice: ProviderLimitNotice, dependencies: ProviderLimitRotationDependencies) => {
      await stopFinished;
      const account = await dependencies.resumeProvider(notice.sessionId);
      await dependencies.onAccountSwitched!({ sessionId: notice.sessionId, provider: 'claude', fromAccount: 'one', toAccount: account });
      return { type: 'rotated', account };
    });
    const ordinary = rpc.resumeSession(sessionId);
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    const [, launch] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [string[], { env: NodeJS.ProcessEnv }];
    expect(launch.env.HAPPYHERD_ROTATION_RESUME_ID).toBe(metadata.claudeSessionId);
    const notice: ProviderLimitNotice = { sessionId, provider: 'claude', account: 'one', limitedUntil: 12345 };
    expect(control.onProviderLimited(notice)).toBe(true);
    expect(control.onProviderLimited(notice)).toBe(true);
    const settings = resolveEffectiveSessionSettings(initialMachineMetadata, 'machine-1', { provider: 'claude' });
    const registration = { ...metadata, hostPid: 4321, providerAccount: 'two', spawnSettings: settings };
    control.onHappyHerdSessionWebhook(sessionId, registration, encryption);
    await expect(ordinary).resolves.toMatchObject({ type: 'success', sessionId });
    releaseStop();
    control.onHappyHerdSessionWebhook(sessionId, registration, encryption, 'wrong-session');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mocks.postSessionTask).not.toHaveBeenCalled();
    if (outcome === 'failed') {
      mocks.exitedPids.add(4321);
      exitHandler(1, null);
      await vi.waitFor(() => expect(mocks.postSessionEvent).toHaveBeenCalledOnce());
      expect(mocks.postSessionTask).not.toHaveBeenCalled();
    } else if (outcome === 'aborted') {
      // An abort fails only the native milestone; the session stays running.
      control.onHappyHerdSessionWebhook(sessionId, { ...registration, hostPid: 9876 }, undefined, metadata.claudeSessionId, true);
      control.onHappyHerdSessionWebhook(sessionId, registration, undefined, 'different-session', true);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(mocks.postSessionEvent).not.toHaveBeenCalled();
      control.onHappyHerdSessionWebhook(sessionId, registration, undefined, metadata.claudeSessionId, true);
      await vi.waitFor(() => expect(mocks.postSessionEvent).toHaveBeenCalledOnce());
      expect(mocks.postSessionTask).not.toHaveBeenCalled();
      await expect(rpc.resumeSession(sessionId)).resolves.toMatchObject({ type: 'error', errorMessage: expect.stringContaining('already running') });
    } else {
      control.onHappyHerdSessionWebhook(sessionId, registration, encryption, metadata.claudeSessionId);
      await vi.waitFor(() => expect(mocks.postSessionTask).toHaveBeenCalledOnce());
      expect(mocks.postSessionTask).toHaveBeenCalledWith(
        expect.objectContaining({ id: sessionId }),
        { localId: expect.stringMatching(/-continue$/), text: 'continue' },
      );
    }
    expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce();
  });

  it('does not deliver a continuation when the replacement session fails to resume', async () => {
    const { sessionId, control } = await localMessagingFixture();
    mocks.spawnHappyHerdCLI.mockImplementationOnce(() => { throw new Error('spawn failed'); });
    mocks.rotateProviderSessionAfterLimit.mockImplementationOnce(async (notice: ProviderLimitNotice, dependencies: ProviderLimitRotationDependencies) => {
      await dependencies.stopProvider(notice.sessionId);
      await dependencies.resumeProvider(notice.sessionId);
      throw new Error('unexpected successful resume');
    });
    control.onProviderLimited({ sessionId, provider: 'codex', account: 'one', limitedUntil: 12345 });
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(mocks.postSessionEvent).toHaveBeenCalledOnce());
    expect(mocks.postSessionTask).not.toHaveBeenCalled();
  });

  it('persists one structured provider switch event through the resumed tracked session', async () => {
    const sessionId = 'claude-provider-account-switch';
    const encryption: SessionEncryptionData = {
      encryptionKey: new Uint8Array([31, 32, 33, 34]),
      encryptionVariant: 'dataKey',
      seq: 27,
      metadataVersion: 8,
      agentStateVersion: 9,
    };
    const metadata: Metadata = {
      path: process.cwd(),
      flavor: 'claude',
      claudeSessionId: '44444444-4444-4444-8444-444444444444',
      providerAccount: 'personal 旧',
      providerAccountId: '00000000-0000-4000-8000-000000000008',
      providerAccountCredentialVersion: 3,
      host: 'test-host',
      hostPid: 7331,
      machineId: 'machine-1',
      homeDir: '/home/test',
      happyHomeDir: '/home/test/.happyherd',
      happyLibDir: '/srv/happyherd',
      happyToolsDir: '/srv/happyherd/tools',
    };

    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.controlHandlers).toBeDefined());
    const control = mocks.controlHandlers as CapturedControlHandlers;
    control.onHappyHerdSessionWebhook(sessionId, metadata, encryption);

    const notice: ProviderLimitNotice = {
      sessionId,
      provider: 'claude',
      account: 'personal 旧',
      accountId: metadata.providerAccountId,
      credentialVersion: metadata.providerAccountCredentialVersion,
      limitedUntil: 12_345,
    };
    expect(control.onProviderLimited({ ...notice, credentialVersion: 2 })).toBe(false);
    expect(control.onProviderLimited({
      ...notice, accountId: '00000000-0000-4000-8000-000000000009',
    })).toBe(false);
    expect(mocks.rotateProviderSessionAfterLimit).not.toHaveBeenCalled();
    expect(control.onProviderLimited(notice)).toBe(true);
    expect(control.onProviderLimited(notice)).toBe(true);
    await vi.waitFor(() => expect(mocks.rotationDependencies).toBeDefined());
    expect(mocks.rotateProviderSessionAfterLimit).toHaveBeenCalledOnce();
    expect(mocks.postSessionEvent).not.toHaveBeenCalled();

    await mocks.rotationDependencies!.onAccountSwitched!({
      sessionId,
      provider: 'claude',
      fromAccount: 'personal 旧',
      toAccount: 'work 新',
    });

    expect(mocks.postSessionEvent).toHaveBeenCalledOnce();
    const [session, event, localId] = mocks.postSessionEvent.mock.calls[0] as unknown as [
      { id: string; seq: number; encryptionKey: Uint8Array },
      {
        type: string;
        provider: string;
        fromAccount: string;
        toAccount: string;
        incidentId: string;
      },
      string,
    ];
    expect(session).toMatchObject({
      id: sessionId,
      seq: encryption.seq,
      encryptionKey: encryption.encryptionKey,
    });
    expect(event).toEqual({
      type: 'provider-account-switched',
      provider: 'claude',
      fromAccount: 'personal 旧',
      toAccount: 'work 新',
      incidentId: expect.any(String),
    });
    expect(localId).toBe(event.incidentId);
  });

  it('does not let an in-flight old-revision limit suppress a relogged credential notice', async () => {
    const sessionId = 'codex-provider-relogin-notice';
    const accountId = '00000000-0000-4000-8000-000000000006';
    const encryption: SessionEncryptionData = {
      encryptionKey: new Uint8Array([35, 36, 37, 38]),
      encryptionVariant: 'dataKey',
      seq: 28,
      metadataVersion: 9,
      agentStateVersion: 10,
    };
    const metadata: Metadata = {
      path: process.cwd(),
      flavor: 'codex',
      codexThreadId: 'thread-provider-relogin-notice',
      providerAccount: 'work',
      providerAccountId: accountId,
      providerAccountCredentialVersion: 1,
      host: 'test-host',
      hostPid: 7332,
      machineId: 'machine-1',
      homeDir: '/home/test',
      happyHomeDir: '/home/test/.happyherd',
      happyLibDir: '/srv/happyherd',
      happyToolsDir: '/srv/happyherd/tools',
    };
    let resolveOldRevision!: (result: { type: 'refreshed'; account: string }) => void;
    mocks.rotateProviderSessionAfterLimit
      .mockImplementationOnce(async () => new Promise((resolve) => { resolveOldRevision = resolve; }))
      .mockResolvedValueOnce({ type: 'rotated', account: 'work' });

    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.controlHandlers).toBeDefined());
    const control = mocks.controlHandlers as CapturedControlHandlers;
    control.onHappyHerdSessionWebhook(sessionId, metadata, encryption);
    control.onProviderLimited({
      sessionId,
      provider: 'codex',
      account: 'work',
      accountId,
      credentialVersion: 1,
      limitedUntil: 12_345,
    });
    await vi.waitFor(() => expect(mocks.rotateProviderSessionAfterLimit).toHaveBeenCalledOnce());

    control.onHappyHerdSessionWebhook(sessionId, {
      ...metadata,
      providerAccountCredentialVersion: 2,
    }, encryption);
    control.onProviderLimited({
      sessionId,
      provider: 'codex',
      account: 'work',
      accountId,
      credentialVersion: 2,
      limitedUntil: 23_456,
    });

    await vi.waitFor(() => expect(mocks.rotateProviderSessionAfterLimit).toHaveBeenCalledTimes(2));
    resolveOldRevision({ type: 'refreshed', account: 'work' });
  });

  it.each(['claude', 'codex', 'grok', 'dsh'] as const)(
    'persists one provider-named %s quota event when no managed account can switch',
    async (provider) => {
      const sessionId = `${provider}-unmanaged-quota`;
      const encryption: SessionEncryptionData = {
        encryptionKey: new Uint8Array([41, 42, 43, 44]),
        encryptionVariant: 'dataKey',
        seq: 31,
        metadataVersion: 10,
        agentStateVersion: 11,
      };
      const metadata: Metadata = {
        path: process.cwd(),
        flavor: provider,
        host: 'test-host',
        hostPid: 7441,
        machineId: 'machine-1',
        homeDir: '/home/test',
        happyHomeDir: '/home/test/.happyherd',
        happyLibDir: '/srv/happyherd',
        happyToolsDir: '/srv/happyherd/tools',
      };

      daemonRun = startDaemon();
      await vi.waitFor(() => expect(mocks.controlHandlers).toBeDefined());
      const control = mocks.controlHandlers as CapturedControlHandlers;
      control.onHappyHerdSessionWebhook(sessionId, metadata, encryption);
      control.onProviderLimited({ sessionId, provider, limitedUntil: 45_000 });

      await vi.waitFor(() => expect(mocks.postSessionEvent).toHaveBeenCalledOnce());
      expect(mocks.rotateProviderSessionAfterLimit).not.toHaveBeenCalled();
      const [session, event, localId] = mocks.postSessionEvent.mock.calls[0] as unknown as [
        { id: string; encryptionKey: Uint8Array },
        { type: string; provider: string; incidentId: string },
        string,
      ];
      expect(session).toMatchObject({ id: sessionId, encryptionKey: encryption.encryptionKey });
      expect(event).toEqual({
        type: 'provider-quota-exhausted',
        provider,
        incidentId: expect.any(String),
      });
      expect(localId).toBe(event.incidentId);
    },
  );

  it.each(['out of usable accounts', 'failed', 'ignored', 'unchanged'] as const)(
    'persists a quota event when managed rotation is %s',
    async (_label) => {
      if (_label === 'failed') {
        mocks.rotateProviderSessionAfterLimit.mockRejectedValueOnce(new Error('resume failed'));
      } else if (_label === 'out of usable accounts') {
        mocks.rotateProviderSessionAfterLimit.mockImplementationOnce(async (
          _notice: ProviderLimitNotice,
        dependencies: ProviderLimitRotationDependencies,
      ) => {
        await dependencies.onNoUsableAccount?.();
        await dependencies.onAccountSwitched?.({
          sessionId: _notice.sessionId,
          provider: 'codex',
          fromAccount: 'work-primary',
          toAccount: 'work-backup',
        });
        return { type: 'waited-and-rotated', account: 'work-backup' };
      });
      } else if (_label === 'ignored') {
        mocks.rotateProviderSessionAfterLimit.mockResolvedValueOnce({ type: 'ignored' });
      } else {
        mocks.rotateProviderSessionAfterLimit.mockResolvedValueOnce({
          type: 'unchanged',
          account: 'work-primary',
        });
      }
      const sessionId = `codex-rotation-${_label}`;
      const encryption: SessionEncryptionData = {
        encryptionKey: new Uint8Array([51, 52, 53, 54]),
        encryptionVariant: 'dataKey',
        seq: 32,
        metadataVersion: 12,
        agentStateVersion: 13,
      };
      const metadata: Metadata = {
        path: process.cwd(),
        flavor: 'codex',
        providerAccount: 'work-primary',
        host: 'test-host',
        hostPid: 7551,
        machineId: 'machine-1',
        homeDir: '/home/test',
        happyHomeDir: '/home/test/.happyherd',
        happyLibDir: '/srv/happyherd',
        happyToolsDir: '/srv/happyherd/tools',
      };

      daemonRun = startDaemon();
      await vi.waitFor(() => expect(mocks.controlHandlers).toBeDefined());
      const control = mocks.controlHandlers as CapturedControlHandlers;
      control.onHappyHerdSessionWebhook(sessionId, metadata, encryption);
      control.onProviderLimited({
        sessionId,
        provider: 'codex',
        account: 'work-primary',
        limitedUntil: 45_000,
      });

      const expectedEventCount = _label === 'out of usable accounts' ? 2 : 1;
      await vi.waitFor(() => expect(mocks.postSessionEvent).toHaveBeenCalledTimes(expectedEventCount));
      const calls = mocks.postSessionEvent.mock.calls as unknown as Array<[unknown, { type: string }, string]>;
      const quotaCall = calls.find(([, event]) => event.type === 'provider-quota-exhausted');
      expect(quotaCall?.[1]).toMatchObject({
        type: 'provider-quota-exhausted',
        provider: 'codex',
      });
      if (_label === 'out of usable accounts') {
        const switchCall = calls.find(([, event]) => event.type === 'provider-account-switched');
        expect(switchCall?.[1]).toMatchObject({
          provider: 'codex',
          fromAccount: 'work-primary',
          toAccount: 'work-backup',
        });
        expect(switchCall?.[2]).not.toBe(quotaCall?.[2]);
      }
    },
  );

  it.each([
    ['claude', 'bypassPermissions'],
    ['codex', 'yolo'],
    ['grok', 'dontAsk'],
    ['dsh', 'danger-full-access'],
    ['agy', 'default'],
  ] as const)('inherits the parent directory, permission and Commander for %s side chats', async (provider, permission) => {
    const launchOnly = provider === 'grok' || provider === 'dsh';
    const parentMetadata: Metadata = {
      path: process.cwd(), flavor: provider, machineId: 'machine-1',
      host: 'test-host', homeDir: '/home/test',
      happyHomeDir: '/home/test/.happyherd', happyLibDir: '/srv/happyherd', happyToolsDir: '/srv/happyherd/tools',
      claudeSessionId: 'claude-parent', codexThreadId: 'codex-parent',
      commanderId: 'athena',
      permissionMode: launchOnly ? 'default' : permission,
      spawnSettings: { provider, model: null, effort: null, permission: launchOnly ? permission : 'default' },
    };
    mocks.resolveLocalReconnectableSession.mockResolvedValue({
      id: 'parent', active: false, metadata: parentMetadata,
      seq: 1, metadataVersion: 1, agentStateVersion: 1,
      encryptionKey: new Uint8Array(32), encryptionVariant: 'dataKey',
    });
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 5660, kill: vi.fn(), on: vi.fn() });
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.controlHandlers).toBeDefined());
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const creation = control.sideChat({ action: 'create', parentSessionId: 'parent', brief: null });
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    const [args, spawnOptions] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [
      string[], { cwd: string; env: NodeJS.ProcessEnv },
    ];
    const settings = spawnOptions.env.HAPPYHERD_MACHINE_SESSION_SETTINGS_JSON
      ? JSON.parse(spawnOptions.env.HAPPYHERD_MACHINE_SESSION_SETTINGS_JSON)
      : undefined;
    control.onHappyHerdSessionWebhook('child', {
      ...parentMetadata, hostPid: 5660, parentSessionId: 'parent', isSideChat: true,
      spawnSettings: settings,
    }, {
      encryptionKey: new Uint8Array(32), encryptionVariant: 'dataKey',
      seq: 1, metadataVersion: 1, agentStateVersion: 1,
    });
    await expect(creation).resolves.toMatchObject({ success: true, sessionId: 'child' });
    expect(spawnOptions.cwd).toBe(parentMetadata.path);
    expect(prepareCommanderContext).toHaveBeenCalledWith('athena', parentMetadata.path);
    expect(args).toEqual(expect.arrayContaining(['--permission-mode', permission]));
    expect(settings).toMatchObject({ provider, permission });
  });

  it.each([
    ['reassigned Commander', 'new-commander'],
    ['detached Commander', undefined],
  ] as const)('uses the current parent permission and %s for a side chat', async (_label, commanderId) => {
    const staleMetadata: Metadata = {
      path: process.cwd(), flavor: 'codex', machineId: 'machine-1',
      host: 'test-host', homeDir: '/home/test',
      happyHomeDir: '/home/test/.happyherd', happyLibDir: '/srv/happyherd', happyToolsDir: '/srv/happyherd/tools',
      codexThreadId: 'parent-thread', commanderId: 'old-commander', permissionMode: 'yolo',
    };
    const currentMetadata: Metadata = { ...staleMetadata, commanderId, permissionMode: 'default' };
    mocks.resolveLocalReconnectableSession.mockResolvedValue({
      id: 'parent', metadata: staleMetadata,
      seq: 1, metadataVersion: 1, agentStateVersion: 1,
      encryptionKey: new Uint8Array(32), encryptionVariant: 'dataKey',
    });
    mocks.inspectSessionAuthoritative.mockImplementationOnce(async (session: any) => ({
      session: { ...session, metadata: currentMetadata, metadataVersion: 2 }, active: true,
    }));
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 5661, kill: vi.fn(), on: vi.fn() });
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.controlHandlers).toBeDefined());
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const creation = control.sideChat({ action: 'create', parentSessionId: 'parent', brief: null });
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    const [args, options] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [
      string[], { env: NodeJS.ProcessEnv },
    ];
    const settings = JSON.parse(options.env.HAPPYHERD_MACHINE_SESSION_SETTINGS_JSON!);
    control.onHappyHerdSessionWebhook('current-parent-child', {
      ...currentMetadata, hostPid: 5661, parentSessionId: 'parent', isSideChat: true,
      spawnSettings: settings,
    }, {
      encryptionKey: new Uint8Array(32), encryptionVariant: 'dataKey',
      seq: 1, metadataVersion: 1, agentStateVersion: 1,
    });
    await expect(creation).resolves.toMatchObject({ success: true, sessionId: 'current-parent-child' });
    expect(prepareCommanderContext).toHaveBeenCalledWith(commanderId, staleMetadata.path);
    expect(args).toEqual(expect.arrayContaining(['--permission-mode', 'default']));
    expect(settings.permission).toBe('default');
  });

  it('does not fork with stale inheritance when current parent metadata is unavailable', async () => {
    mocks.resolveLocalReconnectableSession.mockResolvedValue({
      id: 'parent', metadata: {
        path: process.cwd(), flavor: 'codex', machineId: 'machine-1',
        codexThreadId: 'parent-thread', commanderId: 'old-commander', permissionMode: 'yolo',
      },
      seq: 1, metadataVersion: 1, agentStateVersion: 1,
      encryptionKey: new Uint8Array(32), encryptionVariant: 'dataKey',
    });
    mocks.inspectSessionAuthoritative.mockRejectedValueOnce(new Error('current parent unavailable'));
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.controlHandlers).toBeDefined());
    const control = mocks.controlHandlers as CapturedControlHandlers;
    await expect(control.sideChat({ action: 'create', parentSessionId: 'parent', brief: null }))
      .resolves.toMatchObject({ success: false });
    expect(mocks.forkCodexBackendThread).not.toHaveBeenCalled();
    expect(mocks.spawnHappyHerdCLI).not.toHaveBeenCalled();
    expect(prepareCommanderContext).not.toHaveBeenCalled();
  });

  it.each([
    ['gemini', undefined],
    ['grok', { provider: 'grok', model: 'grok-build', effort: null, permission: 'default' }],
    ['dsh', { provider: 'dsh', model: 'deepseek-chat', effort: null, permission: 'default' }],
    ['agy', { provider: 'agy', model: 'Gemini 3.8 Flash', effort: 'medium', permission: 'default' }],
  ] as const)(
    'creates a fresh seeded %s side chat with exact lineage and no native fork',
    async (provider, expectedSettings) => {
      const parentMetadata: Metadata = {
        path: process.cwd(),
        flavor: provider,
        host: 'test-host',
        hostPid: 9876,
        machineId: 'machine-1',
        homeDir: '/home/test',
        happyHomeDir: '/home/test/.happyherd',
        happyLibDir: '/srv/happyherd',
        happyToolsDir: '/srv/happyherd/tools',
      };
      mocks.resolveLocalReconnectableSession.mockResolvedValue({
        id: `${provider}-parent`,
        active: false,
        metadata: parentMetadata,
        seq: 5,
        metadataVersion: 2,
        agentStateVersion: 1,
        encryptionKey: new Uint8Array(32).fill(4),
        encryptionVariant: 'dataKey',
      });
      mocks.readRecentSessionMessages.mockResolvedValueOnce([{
        seq: 5,
        localId: 'parent-message',
        createdAt: 5,
        content: { role: 'user', content: { type: 'text', text: 'parent visible context' } },
      }]);
      mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 5600, kill: vi.fn(), on: vi.fn() });

      daemonRun = startDaemon();
      await vi.waitFor(() => expect(mocks.controlHandlers).toBeDefined());
      const control = mocks.controlHandlers as CapturedControlHandlers;
      const creation = control.sideChat({
        action: 'create',
        parentSessionId: `${provider}-parent`,
        brief: sideChatBrief,
      });
      await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
      control.onHappyHerdSessionWebhook(`${provider}-child`, {
        ...parentMetadata,
        hostPid: 5600,
        parentSessionId: `${provider}-parent`,
        isSideChat: true,
        ...(expectedSettings ? { spawnSettings: expectedSettings } : {}),
      }, {
        encryptionKey: new Uint8Array(32).fill(7),
        encryptionVariant: 'dataKey',
        seq: 1,
        metadataVersion: 1,
        agentStateVersion: 1,
      });

      await expect(creation).resolves.toMatchObject({
        success: true,
        parentSessionId: `${provider}-parent`,
        sessionId: `${provider}-child`,
      });
      expect(mocks.forkCodexBackendThread).not.toHaveBeenCalled();
      const [args, spawnOptions] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [
        string[], { env: NodeJS.ProcessEnv },
      ];
      expect(args[0]).toBe(provider);
      expect(args).not.toContain('--resume');
      expect(spawnOptions.env.HAPPYHERD_FORKED_FROM_SESSION_ID).toBe(`${provider}-parent`);
      expect(spawnOptions.env.HAPPYHERD_SIDE_CHAT).toBe('1');
      expect(spawnOptions.env.HAPPYHERD_MACHINE_SESSION_SETTINGS_JSON)
        .toBe(expectedSettings ? JSON.stringify(expectedSettings) : undefined);
      expect(mocks.postSideChatBrief).toHaveBeenCalledWith(
        expect.objectContaining({ id: `${provider}-child` }),
        expect.objectContaining({ text: expect.stringContaining('parent visible context') }),
      );
    },
  );

  it('does not spawn a fresh-provider child when bounded parent context cannot be read', async () => {
    mocks.resolveLocalReconnectableSession.mockResolvedValue({
      id: 'dsh-parent',
      active: false,
      metadata: {
        path: process.cwd(), flavor: 'dsh', machineId: 'machine-1',
      },
      seq: 1,
      metadataVersion: 1,
      agentStateVersion: 1,
      encryptionKey: new Uint8Array(32),
      encryptionVariant: 'dataKey',
    });
    mocks.readRecentSessionMessages.mockRejectedValueOnce(new Error('context unavailable'));

    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.controlHandlers).toBeDefined());
    const control = mocks.controlHandlers as CapturedControlHandlers;

    await expect(control.sideChat({
      action: 'create', parentSessionId: 'dsh-parent', brief: sideChatBrief,
    })).resolves.toMatchObject({
      success: false,
      sessionId: null,
      phases: [{ phase: 'resolve', status: 'failed', message: 'context unavailable' }],
    });
    expect(mocks.spawnHappyHerdCLI).not.toHaveBeenCalled();
  });

  it('keeps Human one-click creation empty for a fresh-provider parent', async () => {
    const metadata: Metadata = {
      path: process.cwd(),
      flavor: 'dsh',
      host: 'test-host',
      hostPid: 9876,
      machineId: 'machine-1',
      homeDir: '/home/test',
      happyHomeDir: '/home/test/.happyherd',
      happyLibDir: '/srv/happyherd',
      happyToolsDir: '/srv/happyherd/tools',
    };
    mocks.resolveLocalReconnectableSession.mockResolvedValue({
      id: 'dsh-human-parent',
      active: false,
      metadata,
      seq: 1,
      metadataVersion: 1,
      agentStateVersion: 1,
      encryptionKey: new Uint8Array(32),
      encryptionVariant: 'dataKey',
    });
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 5650, kill: vi.fn(), on: vi.fn() });

    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.controlHandlers).toBeDefined());
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const creation = control.sideChat({
      action: 'create', parentSessionId: 'dsh-human-parent', brief: null,
    });
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    control.onHappyHerdSessionWebhook('dsh-human-child', {
      ...metadata,
      hostPid: 5650,
      parentSessionId: 'dsh-human-parent',
      isSideChat: true,
      spawnSettings: { provider: 'dsh', model: 'deepseek-chat', effort: null, permission: 'default' },
    }, {
      encryptionKey: new Uint8Array(32),
      encryptionVariant: 'dataKey',
      seq: 1,
      metadataVersion: 1,
      agentStateVersion: 1,
    });

    await expect(creation).resolves.toMatchObject({ success: true, sessionId: 'dsh-human-child' });
    expect(mocks.readRecentSessionMessages).not.toHaveBeenCalled();
    expect(mocks.postSideChatBrief).not.toHaveBeenCalled();
  });

  it.each([
    ['gemini', undefined],
    ['dsh', { provider: 'dsh', model: 'deepseek-chat', effort: null, permission: 'default' }],
    ['agy', { provider: 'agy', model: 'Gemini 3.8 Flash', effort: 'medium', permission: 'default' }],
  ] as const)(
    'reopens a %s side chat in the same HappyHerd session with a fresh seeded provider process',
    async (provider, spawnSettings) => {
      const sessionId = `${provider}-archived-child`;
      const parentSessionId = `${provider}-parent`;
      const metadata: Metadata = {
        path: process.cwd(),
        flavor: provider,
        host: 'test-host',
        hostPid: 9876,
        machineId: 'machine-1',
        homeDir: '/home/test',
        happyHomeDir: '/home/test/.happyherd',
        happyLibDir: '/srv/happyherd',
        happyToolsDir: '/srv/happyherd/tools',
        parentSessionId,
        isSideChat: true,
        lifecycleState: 'archived',
        ...(spawnSettings ? { spawnSettings } : {}),
      };
      mocks.readPersistedSessions.mockReturnValue({
        [sessionId]: {
          encryptionKey: Buffer.alloc(32, 5).toString('base64'),
          encryptionVariant: 'dataKey',
          seq: 8,
          metadataVersion: 4,
          agentStateVersion: 3,
          metadata,
          savedAt: Date.now(),
        },
      });
      mocks.readRecentSessionMessages.mockResolvedValueOnce([{
        seq: 7,
        localId: 'previous-user',
        createdAt: 7,
        content: { role: 'user', content: { type: 'text', text: 'continue this work' } },
      }]);
      mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 5700, kill: vi.fn(), on: vi.fn() });

      daemonRun = startDaemon();
      await vi.waitFor(() => expect(mocks.controlHandlers).toBeDefined());
      const control = mocks.controlHandlers as CapturedControlHandlers;
      const reopening = control.sideChat({ action: 'reopen', sessionId });
      await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
      mocks.authoritativeActive = true;
      control.onHappyHerdSessionWebhook(sessionId, {
        ...metadata,
        hostPid: 5700,
        lifecycleState: 'running',
      }, {
        encryptionKey: new Uint8Array(32).fill(5),
        encryptionVariant: 'dataKey',
        seq: 9,
        metadataVersion: 5,
        agentStateVersion: 4,
      });

      await expect(reopening).resolves.toMatchObject({
        success: true,
        sessionId,
        parentSessionId,
        child: { status: 'running', providerRunning: true, active: true },
      });
      const [args, spawnOptions] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [
        string[], { env: NodeJS.ProcessEnv },
      ];
      expect(args[0]).toBe(provider);
      expect(args).not.toContain('--resume');
      expect(spawnOptions.env.HAPPYHERD_RECONNECT_SESSION_ID).toBe(sessionId);
      expect(spawnOptions.env.HAPPYHERD_FRESH_PROVIDER_RECONNECT).toBe('1');
      expect(spawnOptions.env.HAPPYHERD_RECONNECT_QUEUE_MESSAGE_ID).toEqual(expect.any(String));
      expect(mocks.postSideChatBrief).toHaveBeenCalledWith(
        expect.objectContaining({ id: sessionId }),
        expect.objectContaining({
          localId: spawnOptions.env.HAPPYHERD_RECONNECT_QUEUE_MESSAGE_ID,
          text: expect.stringContaining('continue this work'),
          providerContinuationHandoff: true,
        }),
      );
    },
  );

  it('reuses an interrupted fresh-provider handoff instead of posting and replaying a duplicate', async () => {
    const sessionId = 'dsh-interrupted-handoff';
    const metadata: Metadata = {
      path: process.cwd(),
      flavor: 'dsh',
      host: 'test-host',
      hostPid: 9876,
      machineId: 'machine-1',
      homeDir: '/home/test',
      happyHomeDir: '/home/test/.happyherd',
      happyLibDir: '/srv/happyherd',
      happyToolsDir: '/srv/happyherd/tools',
      parentSessionId: 'dsh-parent',
      isSideChat: true,
      lifecycleState: 'archived',
      spawnSettings: {
        provider: 'dsh', model: 'deepseek-chat', effort: null, permission: 'default',
      },
    };
    mocks.readPersistedSessions.mockReturnValue({
      [sessionId]: {
        encryptionKey: Buffer.alloc(32, 5).toString('base64'),
        encryptionVariant: 'dataKey',
        seq: 9,
        metadataVersion: 4,
        agentStateVersion: 3,
        metadata,
        savedAt: Date.now(),
      },
    });
    mocks.inspectSessionAuthoritative.mockImplementation(async (session: any) => ({
      session: {
        ...session,
        agentState: {
          messageQueue: { currentMessageIds: ['existing-handoff'], pendingMessageIds: [] },
        },
      },
      active: mocks.authoritativeActive,
    }));
    mocks.readRecentSessionMessages.mockResolvedValueOnce([
      {
        seq: 8,
        localId: 'existing-handoff',
        createdAt: 8,
        content: {
          role: 'user',
          content: { type: 'text', text: 'existing bounded handoff' },
          meta: { providerContinuationHandoff: true },
        },
      },
      {
        seq: 9,
        localId: 'newer-turn-event',
        createdAt: 9,
        content: { role: 'agent', content: { type: 'acp', data: { type: 'message', message: 'started' } } },
      },
    ]);
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 5750, kill: vi.fn(), on: vi.fn() });

    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.controlHandlers).toBeDefined());
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const reopening = control.sideChat({ action: 'reopen', sessionId });
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    mocks.authoritativeActive = true;
    control.onHappyHerdSessionWebhook(sessionId, {
      ...metadata,
      hostPid: 5750,
      lifecycleState: 'running',
    }, {
      encryptionKey: new Uint8Array(32).fill(5),
      encryptionVariant: 'dataKey',
      seq: 9,
      metadataVersion: 5,
      agentStateVersion: 4,
    });

    await expect(reopening).resolves.toMatchObject({ success: true, sessionId });
    const spawnOptions = mocks.spawnHappyHerdCLI.mock.calls[0]?.[1] as { env: NodeJS.ProcessEnv };
    expect(spawnOptions.env.HAPPYHERD_RECONNECT_QUEUE_MESSAGE_ID).toBe('existing-handoff');
    expect(mocks.postSideChatBrief).not.toHaveBeenCalled();
  });

  it.each([
    ['claude', 'bypassPermissions', 'default', 'max'],
    ['codex', 'yolo', 'gpt-5.6-codex', 'xhigh'],
    ['grok', 'bypassPermissions', 'grok-build', null],
    ['dsh', 'danger-full-access', 'deepseek-chat', null],
    ['agy', 'default', 'Gemini 3.8 Flash', 'medium'],
  ] as const)('validates a permission-only %s side chat before fork and returns confirmed settings', async (provider, permission, model, effort) => {
    mocks.authoritativeActive = true;
    const parentMetadata: Metadata = {
      path: process.cwd(), flavor: provider, host: 'test-host', hostPid: 9876,
      machineId: 'machine-1', homeDir: '/home/test', happyHomeDir: '/home/test/.happyherd',
      happyLibDir: '/srv/happyherd', happyToolsDir: '/srv/happyherd/tools',
      permissionMode: 'default',
      spawnSettings: { provider, model, effort, permission: 'default' },
      ...(provider === 'claude' ? { claudeSessionId: '11111111-1111-4111-8111-111111111111' } : {}),
      ...(provider === 'codex' ? { codexThreadId: 'thread-parent' } : {}),
    };
    mocks.resolveLocalReconnectableSession.mockResolvedValue({ id: 'parent-session', metadata: parentMetadata });
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 5432, kill: vi.fn(), on: vi.fn() });
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.controlHandlers).toBeDefined());
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const invalidPermission = provider === 'codex' ? 'bypassPermissions' : 'yolo';
    await expect(control.sideChat({
      action: 'create', parentSessionId: 'parent-session', brief: sideChatBrief,
      launch: { permission: invalidPermission },
    })).resolves.toMatchObject({
      success: false, sessionId: null,
      phases: [{ phase: 'resolve', status: 'failed', message: expect.stringContaining('does not advertise permission mode') }],
    });
    expect(mocks.forkClaudeBackendSession).not.toHaveBeenCalled();
    expect(mocks.forkCodexBackendThread).not.toHaveBeenCalled();
    expect(mocks.spawnHappyHerdCLI).not.toHaveBeenCalled();
    expect(mocks.postSideChatBrief).not.toHaveBeenCalled();

    const settings = { provider, permission, model, effort };
    const creation = control.sideChat({
      action: 'create', parentSessionId: 'parent-session', brief: sideChatBrief,
      launch: { permission },
    });
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    await expect(control.sideChat({
      action: 'create', parentSessionId: 'parent-session', brief: sideChatBrief,
      launch: { permission: invalidPermission },
    })).resolves.toMatchObject({
      success: false,
      phases: [{ phase: 'resolve', status: 'failed', message: expect.stringContaining('different delegation brief or launch selection') }],
    });
    control.onHappyHerdSessionWebhook('child-session', {
      ...parentMetadata, hostPid: 5432, parentSessionId: 'parent-session', isSideChat: true,
      spawnSettings: settings, permissionMode: permission,
    }, {
      encryptionKey: new Uint8Array(32).fill(7), encryptionVariant: 'dataKey',
      seq: 1, metadataVersion: 1, agentStateVersion: 1,
    });
    await expect(creation).resolves.toMatchObject({ success: true, sessionId: 'child-session', settings });
    const [args, options] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [string[], { env: NodeJS.ProcessEnv }];
    expect(args).toEqual(expect.arrayContaining(['--permission-mode', permission]));
    expect(JSON.parse(options.env.HAPPYHERD_MACHINE_SESSION_SETTINGS_JSON!)).toEqual(settings);
    expect(mocks.postSideChatBrief).toHaveBeenCalledOnce();
  });

  it.each(['claude', 'codex'] as const)('applies the context choice for %s children with the same or a different parent provider', async (provider) => {
    mocks.authoritativeActive = true;
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.controlHandlers).toBeDefined());
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const settings = provider === 'codex'
      ? codexAdvertisedDefaultSettings
      : { provider, model: 'default', effort: 'max', permission: 'default' };
    let pid = 5800;
    for (const sameProvider of [true, false]) {
      for (const context of [undefined, 'inherit', 'fresh'] as const) {
        const parentProvider = sameProvider ? provider : provider === 'claude' ? 'codex' : 'claude';
        const parentMetadata: Metadata = {
          path: process.cwd(), flavor: parentProvider, host: 'test-host', hostPid: 9876,
          machineId: 'machine-1', homeDir: '/home/test', happyHomeDir: '/home/test/.happyherd',
          happyLibDir: '/srv/happyherd', happyToolsDir: '/srv/happyherd/tools',
          ...(parentProvider === 'claude' ? { claudeSessionId: '11111111-1111-4111-8111-111111111111' } : { codexThreadId: 'thread-parent' }),
        };
        mocks.resolveLocalReconnectableSession.mockResolvedValue({ id: 'context-parent', metadata: parentMetadata });
        mocks.readRecentSessionMessages.mockClear().mockResolvedValue([{
          seq: 1, localId: 'visible-parent', createdAt: 1,
          content: { role: 'user', content: { type: 'text', text: 'parent-only-message' } },
        }]);
        mocks.forkClaudeBackendSession.mockClear();
        mocks.forkCodexBackendThread.mockClear();
        mocks.postSideChatBrief.mockClear();
        mocks.spawnHappyHerdCLI.mockClear().mockReturnValue({ pid: ++pid, kill: vi.fn(), on: vi.fn() });
        const creation = control.sideChat({
          action: 'create', parentSessionId: 'context-parent', brief: sideChatBrief,
          launch: { provider }, ...(context ? { context } : {}),
        });
        await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
        if (context === 'fresh') {
          await expect(control.sideChat({
            action: 'create', parentSessionId: 'context-parent', brief: sideChatBrief,
            launch: { provider }, context: 'inherit',
          })).resolves.toMatchObject({ success: false, sessionId: null });
          expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce();
        }
        const childId = `context-child-${pid}`;
        control.onHappyHerdSessionWebhook(childId, {
          ...parentMetadata, flavor: provider, hostPid: pid,
          parentSessionId: 'context-parent', isSideChat: true, spawnSettings: settings,
        }, {
          encryptionKey: new Uint8Array(32).fill(7), encryptionVariant: 'dataKey',
          seq: 1, metadataVersion: 1, agentStateVersion: 1,
        });
        await expect(creation).resolves.toMatchObject({
          success: true, context: context ?? 'inherit', parentSessionId: 'context-parent', sessionId: childId, settings,
        });
        const nativeFork = sameProvider && context !== 'fresh';
        expect(mocks.forkClaudeBackendSession).toHaveBeenCalledTimes(nativeFork && provider === 'claude' ? 1 : 0);
        expect(mocks.forkCodexBackendThread).toHaveBeenCalledTimes(nativeFork && provider === 'codex' ? 1 : 0);
        const [args, options] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [string[], { env: NodeJS.ProcessEnv }];
        expect(args.includes('--resume')).toBe(nativeFork);
        expect(options.env.HAPPYHERD_FORKED_FROM_SESSION_ID).toBe('context-parent');
        expect(options.env.HAPPYHERD_SIDE_CHAT).toBe('1');
        const inheritsTranscript = !sameProvider && context !== 'fresh';
        expect(mocks.readRecentSessionMessages).toHaveBeenCalledTimes(inheritsTranscript ? 1 : 0);
        expect(mocks.postSideChatBrief).toHaveBeenCalledOnce();
        const [, posted] = mocks.postSideChatBrief.mock.calls[0] as unknown as [unknown, { text: string }];
        if (inheritsTranscript) {
          expect(posted.text).toContain('parent-only-message');
        } else {
          expect(posted.text).toBe(formatSideChatDelegationPrompt('context-parent', childId, sideChatBrief));
          expect(posted.text).not.toContain('parent-only-message');
        }
      }
    }
  });

  it.each([
    ['claude', 'default', 'max', 'default'],
    ['gemini', null, null, null],
    ['codex', 'gpt-5.6-codex', 'xhigh', 'safe-yolo'],
    ['grok', 'grok-build', null, 'default'],
    ['dsh', 'deepseek-chat', null, 'default'],
    ['agy', 'Gemini 3.8 Flash', 'medium', 'default'],
  ] as const)('creates a cross-provider %s child using only its catalog and fresh context', async (provider, model, effort, permission) => {
    if (provider === 'gemini') {
      // Gemini is launchable but has no advertised settings catalog.
      initialMachineMetadata.cliAvailability = { ...defaultCLIAvailability!, gemini: true };
    }
    const parentProvider = provider === 'codex' ? 'claude' : 'codex';
    const parentMetadata: Metadata = {
      path: process.cwd(), flavor: parentProvider, host: 'test-host', hostPid: 9876,
      machineId: 'machine-1', homeDir: '/home/test', happyHomeDir: '/home/test/.happyherd',
      happyLibDir: '/srv/happyherd', happyToolsDir: '/srv/happyherd/tools',
      commanderId: 'parent-commander', permissionMode: 'parent-only-policy',
      providerAccount: 'parent-only-account', codexHome: '/parent-only-codex-home',
      // No native backend ID: changing providers must not require or fork one.
    };
    mocks.resolveLocalReconnectableSession.mockResolvedValue({ id: 'cross-parent', metadata: parentMetadata });
    mocks.readRecentSessionMessages.mockResolvedValue(Array.from({ length: 6 }, (_, index) => ({
      seq: index + 1, localId: `visible-${index}`, createdAt: index,
      content: { role: 'user', content: { type: 'text', text: `visible-parent-${index}` } },
    })));
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 5670, kill: vi.fn(), on: vi.fn() });
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.controlHandlers).toBeDefined());
    const control = mocks.controlHandlers as CapturedControlHandlers;
    for (const launch of [
      { provider, model: 'not-advertised' },
      { provider, effort: 'not-advertised' },
      { provider, permission: 'parent-only-policy' },
    ]) {
      await expect(control.sideChat({ action: 'create', parentSessionId: 'cross-parent', brief: sideChatBrief, launch }))
        .resolves.toMatchObject({ success: false, sessionId: null });
    }
    expect(mocks.spawnHappyHerdCLI).not.toHaveBeenCalled();
    expect(mocks.forkClaudeBackendSession).not.toHaveBeenCalled();
    expect(mocks.forkCodexBackendThread).not.toHaveBeenCalled();
    expect(mocks.readRecentSessionMessages).not.toHaveBeenCalled();
    const creation = control.sideChat({
      action: 'create', parentSessionId: 'cross-parent', brief: sideChatBrief, launch: { provider },
    });
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    const settings = { provider, model, effort, permission };
    control.onHappyHerdSessionWebhook('cross-child', {
      ...parentMetadata, flavor: provider, permissionMode: permission ?? undefined,
      hostPid: 5670, parentSessionId: 'cross-parent', isSideChat: true, spawnSettings: settings,
    }, {
      encryptionKey: new Uint8Array(32).fill(7), encryptionVariant: 'dataKey',
      seq: 1, metadataVersion: 1, agentStateVersion: 1,
    });
    await expect(creation).resolves.toMatchObject({
      success: true, parentSessionId: 'cross-parent', sessionId: 'cross-child', settings,
    });
    const [args, options] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [string[], { cwd: string; env: NodeJS.ProcessEnv }];
    expect(args[0]).toBe(provider);
    expect(args).not.toContain('--resume');
    expect(args).not.toContain('--fork-session');
    expect(options.cwd).toBe(parentMetadata.path);
    expect(options.env.HAPPYHERD_FORKED_FROM_SESSION_ID).toBe('cross-parent');
    expect(options.env.CODEX_HOME).not.toBe('/parent-only-codex-home');
    expect(mocks.resolveCredentialAccountEnvironment).not.toHaveBeenCalledWith('codex', expect.objectContaining({ preferred: 'parent-only-account' }));
    expect(mocks.forkClaudeBackendSession).not.toHaveBeenCalled();
    expect(mocks.forkCodexBackendThread).not.toHaveBeenCalled();
    expect(mocks.postSideChatBrief).toHaveBeenCalledOnce();
    const [, posted] = mocks.postSideChatBrief.mock.calls[0] as unknown as [unknown, { text: string }];
    const prompt = posted.text;
    expect(prompt).toContain(sideChatBrief.outcome);
    expect(prompt).not.toContain('visible-parent-1');
    expect(prompt).toContain('visible-parent-2');
    expect(prompt).toContain('visible-parent-5');
    await expect(control.sideChat({ action: 'status', sessionId: 'cross-child' }))
      .resolves.toMatchObject({ success: true, child: { parentSessionId: 'cross-parent', providerRunning: true } });
  });

  it.each([
    ['claude', 'default', 'max', 'default', '11111111-1111-4111-8111-111111111111'],
    ['codex', 'gpt-5.6-codex', 'xhigh', 'safe-yolo', 'cross-child-thread'],
  ] as const)('reopens a cross-provider %s child with its own native identity and settings', async (provider, model, effort, permission, nativeId) => {
    const settings = { provider, model, effort, permission };
    const metadata: Metadata = {
      path: process.cwd(), flavor: provider, host: 'test-host', hostPid: 9876,
      machineId: 'machine-1', homeDir: '/home/test', happyHomeDir: '/home/test/.happyherd',
      happyLibDir: '/srv/happyherd', happyToolsDir: '/srv/happyherd/tools',
      parentSessionId: provider === 'claude' ? 'codex-parent' : 'claude-parent',
      isSideChat: true, lifecycleState: 'archived', spawnSettings: settings, permissionMode: permission,
      ...(provider === 'claude' ? { claudeSessionId: nativeId } : { codexThreadId: nativeId }),
    };
    const encryption = {
      encryptionKey: new Uint8Array(32).fill(5), encryptionVariant: 'dataKey' as const,
      seq: 8, metadataVersion: 4, agentStateVersion: 3,
    };
    mocks.readPersistedSessions.mockReturnValue({ 'cross-child': {
      ...encryption, encryptionKey: Buffer.from(encryption.encryptionKey).toString('base64'),
      metadata, savedAt: Date.now(),
    } });
    mocks.spawnHappyHerdCLI.mockReturnValue({ pid: 5701, kill: vi.fn(), on: vi.fn() });
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.controlHandlers).toBeDefined());
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const reopening = control.sideChat({ action: 'reopen', sessionId: 'cross-child' });
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    mocks.authoritativeActive = true;
    control.onHappyHerdSessionWebhook('cross-child', { ...metadata, hostPid: 5701, lifecycleState: 'running' }, encryption);
    await expect(reopening).resolves.toMatchObject({
      success: true, sessionId: 'cross-child', parentSessionId: metadata.parentSessionId,
      child: { status: 'running', providerRunning: true, active: true },
    });
    const [args, options] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [string[], { env: NodeJS.ProcessEnv }];
    expect(args).toEqual(expect.arrayContaining(['--resume', nativeId]));
    expect(options.env.HAPPYHERD_RECONNECT_SESSION_ID).toBe('cross-child');
    expect(options.env.HAPPYHERD_MACHINE_SESSION_SETTINGS_JSON).toBe(JSON.stringify(settings));
    expect(mocks.resolveLocalReconnectableSession).not.toHaveBeenCalled();
    expect(mocks.forkClaudeBackendSession).not.toHaveBeenCalled();
    expect(mocks.forkCodexBackendThread).not.toHaveBeenCalled();
    expect(mocks.postSideChatBrief).not.toHaveBeenCalled();
  });

  it.each(['unknown-provider', 'gemini'])('rejects unknown or unavailable child provider %s before any fork or spawn', async (provider) => {
    mocks.resolveLocalReconnectableSession.mockResolvedValue({ id: 'cross-parent', metadata: {
      path: process.cwd(), flavor: 'claude', machineId: 'machine-1',
    } });
    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.controlHandlers).toBeDefined());
    const control = mocks.controlHandlers as CapturedControlHandlers;
    await expect(control.sideChat({ action: 'create', parentSessionId: 'cross-parent', brief: sideChatBrief, launch: { provider } }))
      .resolves.toMatchObject({ success: false, sessionId: null });
    expect(mocks.forkClaudeBackendSession).not.toHaveBeenCalled();
    expect(mocks.forkCodexBackendThread).not.toHaveBeenCalled();
    expect(mocks.spawnHappyHerdCLI).not.toHaveBeenCalled();
    expect(mocks.readRecentSessionMessages).not.toHaveBeenCalled();
  });

  it('preserves a stale native Codex home while forking with the registered account path', async () => {
    mocks.authoritativeActive = true;
    const testRoot = await mkdtemp(join(tmpdir(), 'happyherd-codex-sidechat-auth-'));
    temporaryDirectories.push(testRoot);
    const codexHome = join(testRoot, 'runtime');
    const providerAccount = 'rotated-account';
    const providerAccountId = '00000000-0000-4000-8000-000000000005';
    const accountHome = join(testRoot, 'accounts', providerAccount);
    const accountAuthFile = join(accountHome, 'auth.json');
    const selectedAccountAuth = '{"account":"rotated"}';
    await mkdir(codexHome, { recursive: true });
    await mkdir(accountHome, { recursive: true });
    await writeFile(join(codexHome, 'auth.json'), '{"account":"stale"}');
    await writeFile(accountAuthFile, selectedAccountAuth);
    let authAtFork: string | undefined;
    mocks.forkCodexBackendThread.mockImplementationOnce(async () => {
      authAtFork = await readFile(join(codexHome, 'auth.json'), 'utf8');
      return {
        type: 'success',
        newCodexThreadId: 'thread-child',
      };
    });
    const parentMetadata: Metadata = {
      path: process.cwd(),
      flavor: 'codex',
      codexThreadId: 'thread-parent',
      codexHome,
      providerAccount,
      providerAccountId,
      providerAccountCredentialVersion: 3,
      host: 'test-host',
      hostPid: 9876,
      machineId: 'machine-1',
      homeDir: '/home/test',
      happyHomeDir: '/home/test/.happyherd',
      happyLibDir: '/srv/happyherd',
      happyToolsDir: '/srv/happyherd/tools',
    };
    mocks.resolveCredentialAccountEnvironment.mockResolvedValue({
      selection: {
        type: 'available',
        account: {
          id: providerAccountId,
          provider: 'codex',
          name: providerAccount,
          credential: { type: 'auth-file', path: accountAuthFile },
          createdAt: 1,
          updatedAt: 2,
          limitedUntil: null,
          credentialVersion: 3,
        },
      },
      env: {
        HAPPYHERD_PROVIDER_ACCOUNT: providerAccount,
        HAPPYHERD_PROVIDER_ACCOUNT_TYPE: 'codex',
        HAPPYHERD_CODEX_ACCOUNT_AUTH_FILE: accountAuthFile,
      },
    });
    mocks.resolveLocalReconnectableSession.mockResolvedValue({
      id: 'parent-session',
      metadata: parentMetadata,
    });
    mocks.spawnHappyHerdCLI.mockReturnValue({
      pid: 5432,
      kill: vi.fn(),
      on: vi.fn(),
    });

    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const control = mocks.controlHandlers as CapturedControlHandlers;

    await expect(control.sideChat({
      action: 'create',
      parentSessionId: 'parent-session',
      brief: null,
      launch: { model: 'not-advertised', effort: 'xhigh' },
    })).resolves.toMatchObject({
      success: false,
      sessionId: null,
      phases: [{
        phase: 'resolve',
        status: 'failed',
        message: expect.stringContaining('does not advertise model "not-advertised"'),
      }],
    });
    expect(mocks.forkCodexBackendThread).not.toHaveBeenCalled();
    expect(mocks.spawnHappyHerdCLI).not.toHaveBeenCalled();

    const sideChat = control.sideChat({
      action: 'create',
      parentSessionId: 'parent-session',
      brief: null,
      launch: { model: 'gpt-custom', effort: 'xhigh' },
    });
    const concurrentSideChat = control.sideChat({
      action: 'create',
      parentSessionId: 'parent-session',
      brief: null,
      launch: { model: 'gpt-custom', effort: 'xhigh' },
    });
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    await expect(control.sideChat({
      action: 'create',
      parentSessionId: 'parent-session',
      brief: null,
      launch: { model: 'gpt-custom', effort: 'high' },
    })).resolves.toMatchObject({
      success: false,
      phases: [{
        phase: 'resolve',
        status: 'failed',
        message: expect.stringContaining('different delegation brief or launch selection'),
      }],
    });
    control.onHappyHerdSessionWebhook('child-session', {
      ...parentMetadata,
      hostPid: 5432,
      codexThreadId: 'thread-child',
      parentSessionId: 'parent-session',
      isSideChat: true,
      spawnSettings: {
        provider: 'codex',
        model: 'gpt-custom',
        effort: 'xhigh',
        permission: 'safe-yolo',
      },
      modelMode: 'gpt-custom',
      effortLevel: 'xhigh',
      permissionMode: 'safe-yolo',
    }, {
      encryptionKey: new Uint8Array(32).fill(7),
      encryptionVariant: 'dataKey',
      seq: 1,
      metadataVersion: 1,
      agentStateVersion: 1,
    });

    await expect(sideChat).resolves.toMatchObject({ success: true, sessionId: 'child-session' });
    await expect(concurrentSideChat).resolves.toMatchObject({ success: true, sessionId: 'child-session' });
    expect(mocks.resolveLocalReconnectableSession).toHaveBeenCalledWith('parent-session');
    expect(mocks.resolveCredentialAccountEnvironment).toHaveBeenCalledWith('codex', {
      preferred: providerAccount,
      preferredId: providerAccountId,
    });
    expect(mocks.forkCodexBackendThread).toHaveBeenCalledWith(
      parentMetadata.path,
      parentMetadata.codexThreadId,
      expect.objectContaining({
        CODEX_HOME: codexHome,
        HAPPYHERD_PROVIDER_ACCOUNT: providerAccount,
        HAPPYHERD_PROVIDER_ACCOUNT_TYPE: 'codex',
        HAPPYHERD_CODEX_ACCOUNT_AUTH_FILE: accountAuthFile,
      }),
    );
    expect(authAtFork).toBe('{"account":"stale"}');
    expect(await readFile(accountAuthFile, 'utf8')).toBe(selectedAccountAuth);
    expect(mocks.postSideChatBrief).not.toHaveBeenCalled();
    const [args, spawnOptions] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [
      string[],
      { cwd: string; env: NodeJS.ProcessEnv },
    ];
    expect(args).toEqual(expect.arrayContaining([
      'codex',
      '--resume', 'thread-child',
      '--started-by', 'daemon',
      '--model', 'gpt-custom',
      '--effort', 'xhigh',
      '--permission-mode', 'safe-yolo',
    ]));
    expect(spawnOptions.cwd).toBe(parentMetadata.path);
    expect(spawnOptions.env.CODEX_HOME).toBe(codexHome);
    expect(spawnOptions.env.HAPPYHERD_PROVIDER_ACCOUNT).toBe(providerAccount);
    expect(spawnOptions.env.HAPPYHERD_PROVIDER_ACCOUNT_TYPE).toBe('codex');
    expect(spawnOptions.env.HAPPYHERD_CODEX_ACCOUNT_AUTH_FILE).toBe(accountAuthFile);
    expect(spawnOptions.env.HAPPYHERD_MACHINE_SESSION_SETTINGS_JSON).toBe(JSON.stringify({
      provider: 'codex',
      model: 'gpt-custom',
      effort: 'xhigh',
      permission: 'safe-yolo',
    }));
  });

  it('preserves an unmanaged Codex custom home through fork and child launch', async () => {
    mocks.authoritativeActive = true;
    const testRoot = await mkdtemp(join(tmpdir(), 'happyherd-codex-sidechat-unmanaged-'));
    temporaryDirectories.push(testRoot);
    const codexHome = join(testRoot, 'native-home');
    const poolAccountHome = join(testRoot, 'accounts', 'daemon-default');
    const poolAccountAuthFile = join(poolAccountHome, 'auth.json');
    const nativeAuth = '{"account":"native-custom"}';
    await mkdir(codexHome, { recursive: true });
    await mkdir(poolAccountHome, { recursive: true });
    await writeFile(join(codexHome, 'auth.json'), nativeAuth);
    await writeFile(poolAccountAuthFile, '{"account":"daemon-default"}');
    let authAtFork: string | undefined;
    mocks.resolveCredentialAccountEnvironment.mockResolvedValue({
      selection: {
        type: 'available',
        account: {
          provider: 'codex',
          name: 'daemon-default',
          credential: { type: 'auth-file', path: poolAccountAuthFile },
          createdAt: 1,
          updatedAt: 2,
          limitedUntil: null,
        },
      },
      env: {
        HAPPYHERD_PROVIDER_ACCOUNT: 'daemon-default',
        HAPPYHERD_PROVIDER_ACCOUNT_TYPE: 'codex',
        HAPPYHERD_CODEX_ACCOUNT_AUTH_FILE: poolAccountAuthFile,
      },
    });
    mocks.forkCodexBackendThread.mockImplementationOnce(async () => {
      authAtFork = await readFile(join(codexHome, 'auth.json'), 'utf8');
      return {
        type: 'success',
        newCodexThreadId: 'thread-unmanaged-child',
      };
    });
    const parentMetadata: Metadata = {
      path: process.cwd(),
      flavor: 'codex',
      codexThreadId: 'thread-unmanaged-parent',
      codexHome,
      host: 'test-host',
      hostPid: 9877,
      machineId: 'machine-1',
      homeDir: '/home/test',
      happyHomeDir: '/home/test/.happyherd',
      happyLibDir: '/srv/happyherd',
      happyToolsDir: '/srv/happyherd/tools',
    };
    mocks.resolveLocalReconnectableSession.mockResolvedValue({
      id: 'unmanaged-parent-session',
      metadata: parentMetadata,
    });
    mocks.spawnHappyHerdCLI.mockReturnValue({
      pid: 5433,
      kill: vi.fn(),
      on: vi.fn(),
    });

    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const control = mocks.controlHandlers as CapturedControlHandlers;
    const sideChat = control.sideChat({
      action: 'create',
      parentSessionId: 'unmanaged-parent-session',
      brief: null,
    });
    await vi.waitFor(() => expect(mocks.spawnHappyHerdCLI).toHaveBeenCalledOnce());
    control.onHappyHerdSessionWebhook('unmanaged-child-session', {
      ...parentMetadata,
      hostPid: 5433,
      codexThreadId: 'thread-unmanaged-child',
      parentSessionId: 'unmanaged-parent-session',
      isSideChat: true,
    }, {
      encryptionKey: new Uint8Array(32).fill(8),
      encryptionVariant: 'dataKey',
      seq: 1,
      metadataVersion: 1,
      agentStateVersion: 1,
    });

    await expect(sideChat).resolves.toMatchObject({
      success: true,
      sessionId: 'unmanaged-child-session',
    });
    expect(mocks.resolveCredentialAccountEnvironment).not.toHaveBeenCalled();
    expect(authAtFork).toBe(nativeAuth);
    const [, , forkEnvironment] = mocks.forkCodexBackendThread.mock.calls[0] as unknown as [
      string,
      string,
      NodeJS.ProcessEnv,
    ];
    expect(forkEnvironment.CODEX_HOME).toBe(codexHome);
    expect(forkEnvironment.HAPPYHERD_PROVIDER_ACCOUNT).toBeUndefined();
    expect(forkEnvironment.HAPPYHERD_PROVIDER_ACCOUNT_TYPE).toBeUndefined();
    expect(forkEnvironment.HAPPYHERD_CODEX_ACCOUNT_AUTH_FILE).toBeUndefined();
    const [args, spawnOptions] = mocks.spawnHappyHerdCLI.mock.calls[0] as unknown as [
      string[],
      { cwd: string; env: NodeJS.ProcessEnv },
    ];
    expect(args).toEqual(expect.arrayContaining([
      'codex',
      '--provider-account-mode', 'unmanaged',
      '--resume', 'thread-unmanaged-child',
    ]));
    expect(spawnOptions.cwd).toBe(parentMetadata.path);
    expect(spawnOptions.env.CODEX_HOME).toBe(codexHome);
    expect(spawnOptions.env.HAPPYHERD_PROVIDER_ACCOUNT).toBeUndefined();
    expect(spawnOptions.env.HAPPYHERD_PROVIDER_ACCOUNT_TYPE).toBeUndefined();
    expect(spawnOptions.env.HAPPYHERD_CODEX_ACCOUNT_AUTH_FILE).toBeUndefined();
  });

  it('lists a stopped side chat after daemon restart from durable metadata and authoritative server state', async () => {
    const metadata: Metadata = {
      path: process.cwd(),
      flavor: 'codex',
      codexThreadId: 'thread-persisted',
      host: 'test-host',
      hostPid: 9999,
      machineId: 'machine-1',
      homeDir: '/home/test',
      happyHomeDir: '/home/test/.happyherd',
      happyLibDir: '/srv/happyherd',
      happyToolsDir: '/srv/happyherd/tools',
      parentSessionId: 'parent-persisted',
      isSideChat: true,
    };
    mocks.readPersistedSessions.mockReturnValue({
      'child-persisted': {
        encryptionKey: Buffer.alloc(32, 5).toString('base64'),
        encryptionVariant: 'dataKey',
        seq: 8,
        metadataVersion: 4,
        agentStateVersion: 3,
        metadata,
        savedAt: Date.now(),
      },
    });

    daemonRun = startDaemon();
    await vi.waitFor(() => expect(mocks.rpcHandlers).toBeDefined());
    const control = mocks.controlHandlers as CapturedControlHandlers;

    await expect(control.sideChat({ action: 'list', parentSessionId: 'parent-persisted' }))
      .resolves.toMatchObject({
        success: true,
        children: [{
          sessionId: 'child-persisted',
          status: 'stopped',
          active: false,
          providerRunning: false,
        }],
      });
    expect(mocks.hasProviderProcessExited).not.toHaveBeenCalledWith(9999);
  });
});
