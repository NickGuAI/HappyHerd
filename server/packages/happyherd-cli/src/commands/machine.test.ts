import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { HappyHerdControlClient, type DecryptedMachine, type DecryptedSession } from 'happyherd-control-agent/control';
import { io } from 'socket.io-client';
import { encodeBase64, encrypt } from '@/api/encryption';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));
import { authLogout, authStatus } from 'happyherd-control-agent/auth';
import {
  HAPPYHERD_MACHINE_SESSION_PROTOCOL_VERSION,
  type HappyHerdCommanderListResponse,
  type HappyHerdCommanderSummary,
} from '@happyherd/wire';

import type { AgentCapabilityCatalog, MachineMetadata } from '@/api/types';
import { configuration } from '@/configuration';
import { getLocalHappyHerdAgentCredentialPath } from '@/resume/localHappyHerdAgentAuth';

import {
  createDefaultClient,
  handleMachineCommand,
  handleSessionCommand,
  machineListReceipt,
  parseSessionCreateOptions,
  resolveMachineSelector,
  validateSessionSettings,
  type MachineControlClient,
} from './machine';

const sideChatBrief = {
  outcome: 'Deliver the delegated change.',
  scope: 'Use the owned files only.',
  dependencies: 'Use the parent context.',
  writeOwnership: '/srv/project/owned.ts',
  verification: 'Run the focused checks.',
  handoff: 'Return result, evidence, blockers, and remaining work.',
} as const;
const sideChatBriefArgs = [
  '--outcome', sideChatBrief.outcome,
  '--scope', sideChatBrief.scope,
  '--dependencies', sideChatBrief.dependencies,
  '--write-ownership', sideChatBrief.writeOwnership,
  '--verification', sideChatBrief.verification,
  '--handoff', sideChatBrief.handoff,
];

const targetAthena: HappyHerdCommanderSummary = {
  id: 'athena',
  name: 'Athena on target',
  workspace: '/remote/project',
  commanderPath: '/remote/.happyherd/commanders/athena/COMMANDER.md',
  agentContextPath: '/remote/.happyherd/commanders/athena/agentcontext',
};

const testProject = { id: 'project-one', name: 'Example Project A', kind: 'work' };

function option(code: string, extra: Record<string, unknown> = {}) {
  return { code, value: code, description: null, ...extra };
}

function catalog(overrides: Partial<AgentCapabilityCatalog> = {}): AgentCapabilityCatalog {
  return {
    detectedAt: 1,
    providerVersion: '1.0.0',
    sources: {
      models: 'test',
      effortLevels: 'test',
      permissionModes: 'test',
    },
    models: [
      option('default'),
      option('gpt-5.6', {
        isDefault: true,
        effortLevels: [option('medium'), option('high')],
      }),
    ],
    effortLevels: [option('low'), option('medium'), option('high')],
    permissionModes: [option('default'), option('plan'), option('yolo', { isDefault: true })],
    ...overrides,
  } as AgentCapabilityCatalog;
}

function metadata(overrides: Partial<MachineMetadata> = {}): MachineMetadata {
  return {
    host: 'workstation',
    platform: 'linux',
    happyCliVersion: '1.2.3',
    machineSessionProtocolVersion: HAPPYHERD_MACHINE_SESSION_PROTOCOL_VERSION,
    homeDir: '/home/user',
    happyHomeDir: '/home/user/.happyherd',
    happyLibDir: '/opt/happyherd',
    cliAvailability: {
      claude: true,
      codex: true,
      gemini: false,
      grok: false,
      agy: false,
      detectedAt: 1,
    },
    agentCapabilities: {
      claude: catalog({ models: [option('default'), option('opus')] }),
      codex: catalog(),
    },
    ...overrides,
  };
}

function machine(
  id = 'machine-1',
  overrides: Partial<DecryptedMachine> = {},
): DecryptedMachine {
  return {
    id,
    seq: 1,
    createdAt: 1,
    updatedAt: 2,
    active: true,
    activeAt: 3,
    metadata: metadata(),
    metadataVersion: 4,
    daemonState: null,
    daemonStateVersion: 5,
    dataEncryptionKey: null,
    encryption: { key: new Uint8Array(32).fill(7), variant: 'dataKey' },
    ...overrides,
  };
}

function rigMachine(id = 'rig-machine'): DecryptedMachine {
  return machine(id, {
    metadata: {
      host: 'rig-host',
      platform: 'darwin',
      happyCliVersion: '0.0.30',
      homeDir: '/Users/rig',
      happyHomeDir: '/Users/rig/.happyherd/rig',
      machineKind: 'rig',
      rigOnly: true,
      client: { id: 'rig', name: 'Rig', version: '0.0.136' },
      cliAvailability: {
        claude: false,
        codex: false,
        gemini: false,
        agy: false,
        rig: true,
        detectedAt: 1,
      },
      capabilities: { newSession: true },
      defaults: { providerId: 'codex', modelId: 'gpt-5.6', effort: 'high' },
      models: [{ providerId: 'codex', id: 'gpt-5.6', thinkingLevels: ['high'] }],
    },
  });
}

function sessionArgs(...extra: string[]): string[] {
  return [
    '--machine', 'machine-1',
    '--path', '/srv/project',
    '--provider', 'codex',
    ...extra,
  ];
}

function session(
  id = 'parent-session',
  metadataValue: Record<string, unknown> = {
    flavor: 'claude',
    machineId: 'machine-1',
    path: '/srv/project',
    claudeSessionId: '11111111-1111-4111-8111-111111111111',
  },
  projectId?: string | null,
): DecryptedSession {
  return {
    id,
    ...(projectId === undefined ? {} : { projectId }),
    seq: 1,
    createdAt: 1,
    updatedAt: 2,
    active: true,
    activeAt: 3,
    metadata: metadataValue,
    metadataVersion: 1,
    agentState: null,
    dataEncryptionKey: null,
    encryption: { key: new Uint8Array(32).fill(5), variant: 'dataKey' },
  };
}

function fakeClient(options: {
  listed?: DecryptedMachine[];
  refreshed?: DecryptedMachine;
  parent?: DecryptedSession;
  forkResult?: unknown;
  commanderList?: HappyHerdCommanderListResponse;
  createdCommander?: HappyHerdCommanderSummary;
  sessionId?: string;
  settings?: { provider: 'claude' | 'codex' | 'gemini' | 'grok' | 'agy'; model: string | null; effort: string | null; permission: string | null };
} = {}) {
  const listed = options.listed ?? [machine()];
  const refreshed = options.refreshed ?? listed[0];
  const listMachines = vi.fn(async () => listed);
  const listProjects = vi.fn(async () => [testProject]);
  const resolveProject = vi.fn(async (projectId: string) => {
    if (projectId !== testProject.id) throw new Error(`Project "${projectId}" was not found in this account`);
    return testProject;
  });
  const resolveMachine = vi.fn(async (_machineId: string) => refreshed);
  let spawnedSession: DecryptedSession | null = null;
  const resolveSession = vi.fn(async (sessionId: string) => options.parent ?? spawnedSession ?? session(sessionId));
  const setSessionProject = vi.fn(async (sessionId: string, projectId: string | null) => ({
    ...(options.parent ?? spawnedSession ?? session(sessionId)),
    id: sessionId,
    projectId,
  }));
  const callMachineRpc = vi.fn(async (
    _machine: DecryptedMachine,
    method: string,
  ) => method === 'happyherd-list-commanders'
    ? options.commanderList ?? {
      commanders: [targetAthena],
      globalAgentsPath: '/remote/.happyherd/AGENTS.md',
    }
    : options.forkResult ?? {
      type: 'success',
      newClaudeSessionId: '22222222-2222-4222-8222-222222222222',
    });
  const spawnSessionOnMachineConfirmed = vi.fn(async (
    targetMachine: DecryptedMachine,
    launch: Parameters<MachineControlClient['spawnSessionOnMachineConfirmed']>[1],
  ) => {
    const settings = options.settings ?? {
      provider: launch.agent,
      model: launch.modelMode ?? 'gpt-5.6',
      effort: launch.effortLevel ?? null,
      permission: launch.permissionMode ?? 'yolo',
    };
    const createdCommander = options.createdCommander
      ?? (launch.commanderId === targetAthena.id ? targetAthena : null);
    spawnedSession = session(options.sessionId ?? 'session-real', {
        machineId: targetMachine.id,
        path: launch.directory,
        spawnSettings: settings,
        ...(createdCommander ? {
          commanderId: createdCommander.id,
          commanderName: createdCommander.name,
          commanderPath: createdCommander.commanderPath,
          commanderWorkspace: createdCommander.workspace,
          commanderAgentContextPath: createdCommander.agentContextPath,
        } : {}),
        ...(launch.isSuperSession ? { isSuperSession: true } : {}),
      });
    return {
      session: spawnedSession,
      settings,
    };
  });
  const updateSessionMetadata = vi.fn(async (
    target: DecryptedSession,
    update: Parameters<MachineControlClient['updateSessionMetadata']>[1],
  ) => ({ ...target, metadata: update(target.metadata) }));
  return {
    client: {
      listMachines,
      listProjects,
      createProject: vi.fn(),
      renameProject: vi.fn(),
      resolveProject,
      resolveMachine,
      resolveSession,
      setSessionProject,
      callMachineRpc,
      spawnSessionOnMachineConfirmed,
      updateSessionMetadata,
    } as unknown as MachineControlClient,
    listMachines,
    listProjects,
    resolveProject,
    resolveMachine,
    resolveSession,
    setSessionProject,
    callMachineRpc,
    spawnSessionOnMachineConfirmed,
    updateSessionMetadata,
  };
}

describe('machine and session command parsing', () => {
  it('shows help without loading account credentials', async () => {
    const createClient = vi.fn(async () => fakeClient().client);
    const output = vi.fn();

    await handleMachineCommand(['list', '--help'], { createClient, output });
    await handleSessionCommand(['create', '--help'], { createClient, output });
    await handleSessionCommand(['side-chat', '--help'], { createClient, output });

    expect(createClient).not.toHaveBeenCalled();
    expect(output.mock.calls.join('\n')).toContain('happyherd machine list');
    expect(output.mock.calls.join('\n')).toContain('happyherd session create');
    expect(output.mock.calls.join('\n')).toContain('happyherd session set-commander');
    expect(output.mock.calls.join('\n')).toContain('happyherd session side-chat');
  });

  it('routes account-control auth through the configured HappyHerd home', async () => {
    const login = vi.fn(async () => undefined);
    const status = vi.fn(async () => undefined);
    const logout = vi.fn(async () => undefined);
    const createClient = vi.fn(async () => fakeClient().client);
    const dependencies = {
      accountAuth: { login, status, logout },
      createClient,
      output: vi.fn(),
    };

    await handleMachineCommand(['auth', 'login'], dependencies);
    await handleMachineCommand(['auth', 'status'], dependencies);
    await handleMachineCommand(['auth', 'logout'], dependencies);

    const expectedConfig = {
      serverUrl: configuration.serverUrl.replace(/\/+$/, ''),
      homeDir: configuration.happyHomeDir,
      credentialPath: getLocalHappyHerdAgentCredentialPath(configuration.happyHomeDir),
    };
    expect(login).toHaveBeenCalledWith(expectedConfig);
    expect(status).toHaveBeenCalledWith(expectedConfig);
    expect(logout).toHaveBeenCalledWith(expectedConfig);
    expect(createClient).not.toHaveBeenCalled();
  });

  it('shows machine-auth help without linking and rejects extra arguments', async () => {
    const accountAuth = {
      login: vi.fn(async () => undefined),
      status: vi.fn(async () => undefined),
      logout: vi.fn(async () => undefined),
    };
    const output = vi.fn();

    await handleMachineCommand(['auth', '--help'], { accountAuth, output });
    expect(output.mock.calls.join('\n')).toContain('happyherd machine auth login');
    expect(accountAuth.login).not.toHaveBeenCalled();
    await expect(handleMachineCommand(['auth', 'login', 'extra'], { accountAuth, output }))
      .rejects.toThrow('accepts no arguments');
  });

  it('requires all creation inputs and rejects unknown, missing, or duplicate flags', () => {
    expect(() => parseSessionCreateOptions(['--machine', 'm'])).toThrow('--path is required');
    expect(() => parseSessionCreateOptions(sessionArgs('--model'))).toThrow('--model requires a value');
    expect(() => parseSessionCreateOptions(sessionArgs('--wat'))).toThrow('Unknown option: --wat');
    expect(() => parseSessionCreateOptions(sessionArgs('--json', '--json'))).toThrow('may only be specified once');
    expect(() => parseSessionCreateOptions(sessionArgs('--super-session'))).toThrow('--super-session requires --commander');
    expect(() => parseSessionCreateOptions([
      '--machine', 'm', '--path', '/x', '--provider', 'unknown',
    ])).toThrow('Unsupported HappyHerd CLI daemon provider "unknown"');
    expect(parseSessionCreateOptions(sessionArgs('--commander', 'athena', '--project', 'project-one')))
      .toMatchObject({ commanderId: 'athena', projectId: 'project-one' });
  });

  it('records the calling session as parent only for a local --notify-parent create', () => {
    const local = ['--local', '--path', '/srv/project', '--provider', 'claude'];
    expect(parseSessionCreateOptions([...local, '--notify-parent'], { HAPPYHERD_SESSION_ID: ' parent-session ' }))
      .toMatchObject({ local: true, orchestratorSessionId: 'parent-session' });
    expect(parseSessionCreateOptions(local, { HAPPYHERD_SESSION_ID: 'parent-session' }))
      .not.toHaveProperty('orchestratorSessionId');
    expect(() => parseSessionCreateOptions([...local, '--notify-parent'], {}))
      .toThrow('--notify-parent must run inside a HappyHerd session');
    expect(() => parseSessionCreateOptions(sessionArgs('--notify-parent'), { HAPPYHERD_SESSION_ID: 'parent-session' }))
      .toThrow('--notify-parent requires --local');
  });
});

describe('machine discovery and resolution', () => {
  const capacity = {
    sampledAt: '2026-11-18T12:00:00.000Z',
    cpu: { busyPercent: 25, sampleWindowMs: 250 },
    loadAverage: { oneMinute: 1, fiveMinutes: 2, fifteenMinutes: 3 },
    memory: { usedBytes: 4096, totalBytes: 8192 },
    runningSessions: 4,
  };

  it('queries online native machines in parallel and bounds unanswered requests without failing the list', async () => {
    vi.useFakeTimers();
    try {
      const answering = machine('answering');
      const machines = [answering, machine('old'), machine('offline', { active: false }), machine('silent'), rigMachine()];
      const sockets: { close: ReturnType<typeof vi.fn> }[] = [];
      vi.mocked(io).mockImplementation(() => {
        let timeoutMs = 0;
        const socket = {
          connected: true, connect: vi.fn(), close: vi.fn(),
          timeout: vi.fn((ms: number) => { timeoutMs = ms; return socket; }),
          emitWithAck: vi.fn(async (_event: string, payload: { method: string }) => {
            if (payload.method === 'old:machine-capacity') return { ok: false, error: 'RPC method not available' };
            if (payload.method === 'silent:machine-capacity') {
              // Socket.IO rejects the acknowledgement when its configured timeout expires.
              return new Promise((_resolve, reject) => setTimeout(() => reject(new Error('operation has timed out')), timeoutMs));
            }
            return { ok: true, result: encodeBase64(encrypt(answering.encryption.key, answering.encryption.variant, capacity)) };
          }),
        };
        sockets.push(socket);
        return socket as unknown as ReturnType<typeof io>;
      });
      const control = new HappyHerdControlClient({
        config: { serverUrl: 'https://server.example', homeDir: '/tmp/test', credentialPath: '/tmp/test/key' },
        credentials: { token: 'fixture', secret: new Uint8Array(32), contentKeyPair: { publicKey: new Uint8Array(32), secretKey: new Uint8Array(32) } },
      });
      const fake = fakeClient({ listed: machines });
      const call = vi.spyOn(control, 'callMachineRpc');
      fake.client.callMachineRpc = control.callMachineRpc.bind(control);
      const output = vi.fn();
      const command = handleMachineCommand(['list', '--json'], { createClient: async () => fake.client, output });
      await vi.advanceTimersByTimeAsync(0);
      expect(call.mock.calls.map(([target, method, params, timeouts]) => [target.id, method, params, timeouts])).toEqual([
        ['answering', 'machine-capacity', {}, { connectTimeoutMs: 4_000, responseTimeoutMs: 4_000 }],
        ['old', 'machine-capacity', {}, { connectTimeoutMs: 4_000, responseTimeoutMs: 4_000 }],
        ['silent', 'machine-capacity', {}, { connectTimeoutMs: 4_000, responseTimeoutMs: 4_000 }],
      ]);
      expect(output).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(4_000);
      await command;
      const receipt = JSON.parse(output.mock.calls[0][0]);
      expect(receipt.machines.map(({ id, capacity }: { id: string; capacity: unknown }) => ({ id, capacity }))).toEqual([
        { id: 'answering', capacity }, { id: 'offline', capacity: null }, { id: 'old', capacity: null },
        { id: 'rig-machine', capacity: null }, { id: 'silent', capacity: null },
      ]);
      expect(sockets).toHaveLength(3);
      for (const socket of sockets) expect(socket.close).toHaveBeenCalledOnce();
      expect(machineListReceipt(machines).machines.every((entry) => entry.capacity === null)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('prints online state and capacity figures in the text table', async () => {
    const current = { ...capacity, sampledAt: new Date().toISOString() };
    const fake = fakeClient({ listed: [
      machine('current'),
      machine('offline', { active: false }),
    ] });
    fake.client.callMachineRpc = vi.fn().mockResolvedValue(current);
    const output = vi.fn();
    await handleMachineCommand(['list'], { createClient: async () => fake.client, output });
    const text = output.mock.calls[0][0];
    expect(text).toContain('CPU%\tLOAD_1/5/15\tMEMORY_USED/TOTAL_BYTES\tSESSIONS\tSAMPLED_AT');
    expect(text).toContain('\tonline\t');
    expect(text).toContain(`\t25\t1/2/3\t4096/8192\t4\t${current.sampledAt}`);
    expect(text).toContain('\toffline\t');
    expect(text).toContain('\t-\t-\t-/-\t-\t-');
  });

  it('gives exact IDs priority and accepts only an unambiguous exact hostname', () => {
    const first = machine('same-host-id', { metadata: metadata({ host: 'duplicate' }) });
    const second = machine('machine-2', { metadata: metadata({ host: 'duplicate' }) });
    const unique = machine('machine-3', { metadata: metadata({ host: 'unique-host' }) });

    expect(resolveMachineSelector([first, second], 'same-host-id')).toBe(first);
    expect(resolveMachineSelector([first, unique], 'unique-host')).toBe(unique);
    expect(() => resolveMachineSelector([first, second], 'duplicate')).toThrow('Ambiguous machine hostname');
    expect(() => resolveMachineSelector([first], 'missing')).toThrow('No machine found');
  });

  it('emits sorted, stable JSON without encryption, daemon, or unknown metadata fields', async () => {
    const secretMachine = machine('z-machine', {
      metadata: { ...metadata(), apiToken: 'metadata-secret' },
      daemonState: { token: 'daemon-secret' },
      dataEncryptionKey: 'wrapped-key-secret',
      encryption: { key: new Uint8Array([1, 2, 3]), variant: 'dataKey' },
    });
    const fake = fakeClient({ listed: [secretMachine, machine('a-machine')] });
    const output = vi.fn();

    await handleMachineCommand(['list', '--json'], {
      createClient: async () => fake.client,
      output,
    });

    const raw = output.mock.calls[0][0] as string;
    const receipt = JSON.parse(raw);
    expect(receipt).toEqual(machineListReceipt([secretMachine, machine('a-machine')]));
    expect(receipt.machines.map((entry: { id: string }) => entry.id)).toEqual(['a-machine', 'z-machine']);
    expect(raw).not.toMatch(/metadata-secret|daemon-secret|wrapped-key-secret|encryption|dataEncryptionKey/);
    expect(receipt.machines[0]).toMatchObject({
      kind: 'happyherd-cli-daemon',
      machineSessionProtocolVersion: HAPPYHERD_MACHINE_SESSION_PROTOCOL_VERSION,
      sessionCreateSupported: true,
      availableProviders: ['claude', 'codex'],
    });
  });

  it('labels Rig machines truthfully and resolves them by their published hostname', () => {
    const rig = rigMachine();
    const receipt = machineListReceipt([rig]);

    expect(resolveMachineSelector([rig], 'rig-host')).toBe(rig);
    expect(receipt.machines[0]).toMatchObject({
      id: 'rig-machine',
      host: 'rig-host',
      platform: 'darwin',
      kind: 'rig',
      sessionCreateSupported: false,
      availableProviders: [],
      providers: {},
    });
  });

  it('does not advertise session creation for missing or unsupported confirmed-protocol versions', () => {
    for (const version of [undefined, HAPPYHERD_MACHINE_SESSION_PROTOCOL_VERSION + 1]) {
      const unsupported = machine('unsupported-daemon', {
        metadata: metadata({ machineSessionProtocolVersion: version }),
      });

      expect(machineListReceipt([unsupported]).machines[0]).toMatchObject({
        kind: 'happyherd-cli-daemon',
        machineSessionProtocolVersion: version ?? null,
        sessionCreateSupported: false,
      });
    }
  });
});

describe('exact-machine capability validation', () => {
  it('accepts POSIX, Windows drive, and Windows UNC absolute paths', () => {
    expect(validateSessionSettings(machine(), parseSessionCreateOptions(sessionArgs())).provider).toBe('codex');

    const windows = machine('windows', { metadata: metadata({ platform: 'win32' }) });
    expect(validateSessionSettings(windows, parseSessionCreateOptions([
      '--machine', 'windows', '--path', 'C:\\Users\\user\\project', '--provider', 'codex',
    ])).provider).toBe('codex');
    expect(validateSessionSettings(windows, parseSessionCreateOptions([
      '--machine', 'windows', '--path', '\\\\server\\share\\project', '--provider', 'codex',
    ])).provider).toBe('codex');
  });

  it('rejects relative, platform-mismatched, and NUL-containing paths', () => {
    for (const targetPath of ['project', 'C:\\project', `/srv/pro\0ject`]) {
      expect(() => validateSessionSettings(machine(), parseSessionCreateOptions([
        '--machine', 'machine-1', '--path', targetPath, '--provider', 'codex',
      ]))).toThrow('--path must be an absolute linux path');
    }
  });

  it('rejects offline targets and unavailable providers', () => {
    expect(() => validateSessionSettings(
      machine('offline', { active: false }),
      parseSessionCreateOptions(sessionArgs()),
    )).toThrow('offline');
    expect(() => validateSessionSettings(
      machine(),
      parseSessionCreateOptions([
        '--machine', 'machine-1', '--path', '/srv/project', '--provider', 'gemini',
      ]),
    )).toThrow('Provider gemini is unavailable');
  });

  it('allows an available provider to launch with defaults when no catalog is advertised', () => {
    const target = machine('legacy-machine', {
      metadata: metadata({
        cliAvailability: {
          claude: true,
          codex: true,
          gemini: true,
          grok: false,
          agy: false,
          detectedAt: 1,
        },
        agentCapabilities: {},
      }),
    });
    const options = parseSessionCreateOptions([
      '--machine', 'legacy-machine',
      '--path', '/srv/project',
      '--provider', 'gemini',
    ]);

    expect(validateSessionSettings(target, options)).toEqual({
      provider: 'gemini',
      model: null,
      effort: null,
      permission: null,
    });
    expect(() => validateSessionSettings(target, {
      ...options,
      model: 'gemini-override',
    })).toThrow('no valid advertised capability catalog');
  });

  it('rejects invalid model, permission, and effort without another provider fallback', () => {
    expect(() => validateSessionSettings(machine(), parseSessionCreateOptions(
      sessionArgs('--model', 'opus'),
    ))).toThrow('does not advertise model "opus"');
    expect(() => validateSessionSettings(machine(), parseSessionCreateOptions(
      sessionArgs('--permission', 'bypassPermissions'),
    ))).toThrow('does not advertise permission mode');
    expect(() => validateSessionSettings(machine(), parseSessionCreateOptions(
      sessionArgs('--model', 'gpt-5.6', '--effort', 'max'),
    ))).toThrow('does not advertise effort level');
  });

  it('treats an explicit empty model effort catalog as unsupported', () => {
    const explicitEmpty = catalog({
      models: [option('default'), option('gpt-empty', { isDefault: true, effortLevels: [] })],
      effortLevels: [option('high')],
    });
    const target = machine('machine-1', {
      metadata: metadata({
        agentCapabilities: { codex: explicitEmpty },
      }),
    });
    expect(() => validateSessionSettings(target, parseSessionCreateOptions(
      sessionArgs('--model', 'gpt-empty', '--effort', 'high'),
    ))).toThrow('does not support an explicit effort level');
  });
});

describe('remote tracked session creation', () => {
  it('refreshes the exact selected machine immediately before validation and RPC', async () => {
    const listed = machine('machine-1', { metadata: metadata({ host: 'workstation' }) });
    const refreshed = machine('machine-1', {
      activeAt: 99,
      metadataVersion: 20,
      metadata: metadata({ host: 'workstation-latest' }),
    });
    const fake = fakeClient({ listed: [listed], refreshed, sessionId: 'session-tracked-123' });
    const output = vi.fn();

    await handleSessionCommand(['create', ...sessionArgs(
      '--model', 'gpt-5.6',
      '--effort', 'high',
      '--permission', 'plan',
      '--create-dir',
      '--json',
    )], {
      createClient: async () => fake.client,
      output,
    });

    expect(fake.listMachines).toHaveBeenCalledTimes(1);
    expect(fake.resolveMachine).toHaveBeenCalledWith('machine-1');
    expect(fake.spawnSessionOnMachineConfirmed).toHaveBeenCalledWith(refreshed, {
      directory: '/srv/project',
      approvedNewDirectoryCreation: true,
      agent: 'codex',
      modelMode: 'gpt-5.6',
      effortLevel: 'high',
      permissionMode: 'plan',
    });
    expect(JSON.parse(output.mock.calls[0][0] as string)).toEqual({
      schemaVersion: 1,
      type: 'session-created',
      sessionId: 'session-tracked-123',
      machine: { id: 'machine-1', host: 'workstation-latest', platform: 'linux' },
      path: '/srv/project',
      settings: { provider: 'codex', model: 'gpt-5.6', effort: 'high', permission: 'plan' },
      commander: null,
      project: null,
    });
  });

  it('lets the target validate creation and reports the target canonical Commander metadata', async () => {
    const fake = fakeClient({ createdCommander: targetAthena });
    const output = vi.fn();

    await handleSessionCommand(['create', ...sessionArgs(
      '--commander', 'athena',
      '--json',
    )], {
      createClient: async () => fake.client,
      output,
    });

    expect(fake.spawnSessionOnMachineConfirmed.mock.calls[0][1]).toMatchObject({
      commanderId: 'athena',
    });
    expect(fake.callMachineRpc).not.toHaveBeenCalled();
    expect(JSON.parse(output.mock.calls[0][0] as string).commander).toEqual({
      id: 'athena',
      name: 'Athena on target',
      path: targetAthena.commanderPath,
      workspace: targetAthena.workspace,
      agentContextPath: targetAthena.agentContextPath,
    });
  });

  it('creates a Commander-bound Super Session on the exact requested workspace', async () => {
    const fake = fakeClient({ createdCommander: targetAthena });
    const output = vi.fn();

    await handleSessionCommand(['create', ...sessionArgs(
      '--commander', 'athena',
      '--super-session',
      '--json',
    )], {
      createClient: async () => fake.client,
      output,
    });

    expect(fake.spawnSessionOnMachineConfirmed).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'machine-1' }),
      expect.objectContaining({
        directory: '/srv/project',
        commanderId: 'athena',
        isSuperSession: true,
      }),
    );
    expect(JSON.parse(output.mock.calls[0][0] as string)).toMatchObject({
      sessionId: 'session-real',
      path: '/srv/project',
      superSession: true,
      commander: { id: 'athena', workspace: '/remote/project' },
    });
  });

  it('preserves the target daemon error for an unknown Commander', async () => {
    const fake = fakeClient();
    fake.spawnSessionOnMachineConfirmed.mockRejectedValueOnce(
      new Error('Commander "missing" was not found'),
    );

    await expect(handleSessionCommand(['create', ...sessionArgs(
      '--commander', 'missing',
    )], {
      createClient: async () => fake.client,
      output: vi.fn(),
    })).rejects.toThrow('Commander "missing" was not found');

    expect(fake.spawnSessionOnMachineConfirmed.mock.calls[0][1]).toMatchObject({
      commanderId: 'missing',
    });
  });

  it('never approves directory creation unless --create-dir is explicit', async () => {
    const fake = fakeClient();
    await handleSessionCommand(['create', ...sessionArgs()], {
      createClient: async () => fake.client,
      output: vi.fn(),
    });
    expect(fake.spawnSessionOnMachineConfirmed.mock.calls[0][1]).toMatchObject({
      approvedNewDirectoryCreation: false,
    });
  });

  it('reports target-confirmed settings instead of reconstructing omitted caller values', async () => {
    const confirmed = {
      provider: 'codex' as const,
      model: 'gpt-target-default',
      effort: 'medium',
      permission: 'default',
    };
    const fake = fakeClient({ settings: confirmed });
    const output = vi.fn();

    await handleSessionCommand(['create', ...sessionArgs('--json')], {
      createClient: async () => fake.client,
      output,
    });

    expect(JSON.parse(output.mock.calls[0][0] as string).settings).toEqual(confirmed);
    expect(fake.spawnSessionOnMachineConfirmed.mock.calls[0][1]).not.toHaveProperty('modelMode');
    expect(fake.spawnSessionOnMachineConfirmed.mock.calls[0][1]).not.toHaveProperty('effortLevel');
    expect(fake.spawnSessionOnMachineConfirmed.mock.calls[0][1]).not.toHaveProperty('permissionMode');
  });

  it('preflights an exact Project ID and creates one Commander-bound remote session with it', async () => {
    const fake = fakeClient({ createdCommander: targetAthena });
    const output = vi.fn();
    await handleSessionCommand(['create', ...sessionArgs(
      '--commander', 'athena', '--project', 'project-one',
      '--model', 'gpt-5.6', '--effort', 'high', '--permission', 'plan', '--json',
    )], { createClient: async () => fake.client, output });

    expect(fake.resolveProject).toHaveBeenCalledExactlyOnceWith('project-one');
    expect(fake.resolveProject.mock.invocationCallOrder[0])
      .toBeLessThan(fake.spawnSessionOnMachineConfirmed.mock.invocationCallOrder[0]);
    expect(fake.setSessionProject).toHaveBeenCalledExactlyOnceWith('session-real', 'project-one');
    expect(fake.spawnSessionOnMachineConfirmed).toHaveBeenCalledTimes(1);
    expect(fake.spawnSessionOnMachineConfirmed.mock.calls[0][1]).toMatchObject({
      directory: '/srv/project',
      agent: 'codex',
      commanderId: 'athena',
      modelMode: 'gpt-5.6',
      effortLevel: 'high',
      permissionMode: 'plan',
    });
    expect(JSON.parse(output.mock.calls[0][0] as string)).toMatchObject({
      type: 'session-created', sessionId: 'session-real',
      project: testProject,
      settings: { provider: 'codex', model: 'gpt-5.6', effort: 'high', permission: 'plan' },
      commander: { id: 'athena', name: targetAthena.name },
    });
  });

  it('rejects an unknown remote Project before spawning a session', async () => {
    const fake = fakeClient();
    await expect(handleSessionCommand(['create', ...sessionArgs('--project', 'missing-project')], {
      createClient: async () => fake.client,
      output: vi.fn(),
    })).rejects.toThrow('Project "missing-project" was not found');
    expect(fake.spawnSessionOnMachineConfirmed).not.toHaveBeenCalled();
  });

  it('requires account auth and preflights local Project creation before spawning', async () => {
    const fake = fakeClient();
    const createLocalSession = vi.fn(async () => ({
      success: true as const, sessionId: 'local-session', machine: { id: 'machine-local', host: 'workstation', platform: 'linux' },
      path: '/srv/project', settings: { provider: 'claude' as const, model: 'opus', effort: null, permission: 'default' },
      commander: null,
    }));
    await expect(handleSessionCommand([
      'create', '--local', '--path', '/srv/project', '--provider', 'claude', '--project', 'missing-project',
    ], {
      createClient: async () => fake.client,
      createLocalSession,
      output: vi.fn(),
    })).rejects.toThrow('Project "missing-project" was not found');
    expect(createLocalSession).not.toHaveBeenCalled();
  });

  it('retains the created local session ID and actual Project on partial assignment failure', async () => {
    const fake = fakeClient();
    const assignmentError = Object.assign(new Error('Project assignment response was unavailable'), {
      actualProjectId: null,
    });
    fake.setSessionProject.mockRejectedValueOnce(assignmentError);
    const createLocalSession = vi.fn(async () => ({
      success: true as const, sessionId: 'local-session', machine: { id: 'machine-local', host: 'workstation', platform: 'linux' },
      path: '/srv/project', settings: { provider: 'claude' as const, model: 'opus', effort: null, permission: 'default' },
      commander: null,
    }));
    const output = vi.fn();
    const setExitCode = vi.fn();
    await handleSessionCommand([
      'create', '--local', '--path', '/srv/project', '--provider', 'claude', '--project', 'project-one', '--json',
    ], {
      createClient: async () => fake.client,
      createLocalSession,
      output,
      setExitCode,
    });
    expect(JSON.parse(output.mock.calls[0][0] as string)).toMatchObject({
      type: 'session-created-partial', success: false, sessionId: 'local-session',
      project: { requested: testProject, status: 'not-confirmed', actualProjectId: null },
    });
    expect(createLocalSession).toHaveBeenCalledOnce();
    expect(fake.setSessionProject).toHaveBeenCalledOnce();
    expect(setExitCode).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('passes the calling session to the local daemon and reports it as the parent', async () => {
    vi.stubEnv('HAPPYHERD_SESSION_ID', 'parent-session');
    try {
      const createLocalSession = vi.fn(async (request: { orchestratorSessionId?: string }) => ({
        success: true as const, sessionId: 'worker-session', machine: { id: 'machine-local', host: 'workstation', platform: 'linux' },
        path: '/srv/project', settings: { provider: 'claude' as const, model: 'opus', effort: null, permission: 'default' },
        commander: null, orchestratorSessionId: request.orchestratorSessionId,
      }));
      const output = vi.fn();
      await handleSessionCommand([
        'create', '--local', '--path', '/srv/project', '--provider', 'claude', '--notify-parent', '--json',
      ], { createLocalSession, output });
      expect(createLocalSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ orchestratorSessionId: 'parent-session' }));
      expect(JSON.parse(output.mock.calls[0][0] as string)).toMatchObject({
        type: 'session-created', sessionId: 'worker-session', orchestratorSessionId: 'parent-session',
      });

      const text = vi.fn();
      await handleSessionCommand([
        'create', '--local', '--path', '/srv/project', '--provider', 'claude', '--notify-parent',
      ], { createLocalSession, output: text });
      expect(text.mock.calls.flat()).toContain('Notifies parent session parent-session after each turn');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps retained auth commands private and explains explicit directory approval', async () => {
    const authFailure = fakeClient();
    authFailure.listMachines.mockRejectedValueOnce(
      new Error('Authentication expired. Run `happyherd-control-agent auth login` to re-authenticate.'),
    );
    await expect(handleSessionCommand(['create', ...sessionArgs()], {
      createClient: async () => authFailure.client,
      output: vi.fn(),
    })).rejects.toThrow('Run `happyherd machine auth login`');

    const approvalFailure = fakeClient();
    approvalFailure.spawnSessionOnMachineConfirmed.mockRejectedValueOnce(
      new Error('Directory creation requires approval: /srv/project'),
    );
    await expect(handleSessionCommand(['create', ...sessionArgs()], {
      createClient: async () => approvalFailure.client,
      output: vi.fn(),
    })).rejects.toThrow('Rerun with --create-dir to approve it');
  });

  it('rejects a refresh that does not return the exact selected machine', async () => {
    const fake = fakeClient({
      listed: [machine('machine-1')],
      refreshed: machine('machine-other'),
    });
    await expect(handleSessionCommand(['create', ...sessionArgs()], {
      createClient: async () => fake.client,
      output: vi.fn(),
    })).rejects.toThrow('could not be refreshed exactly');
    expect(fake.spawnSessionOnMachineConfirmed).not.toHaveBeenCalled();
  });

  it('rejects missing or unsupported target protocol versions before the side-effecting spawn RPC', async () => {
    for (const version of [undefined, HAPPYHERD_MACHINE_SESSION_PROTOCOL_VERSION + 1]) {
      const unsupported = machine('machine-1', {
        metadata: metadata({ machineSessionProtocolVersion: version }),
      });
      const fake = fakeClient({ listed: [unsupported], refreshed: unsupported });

      await expect(handleSessionCommand(['create', ...sessionArgs()], {
        createClient: async () => fake.client,
        output: vi.fn(),
      })).rejects.toThrow('does not advertise target-confirmed machine-session protocol version');

      expect(fake.resolveMachine).toHaveBeenCalledWith('machine-1');
      expect(fake.spawnSessionOnMachineConfirmed).not.toHaveBeenCalled();
    }
  });

  it('fails closed on Rig before applying the HappyHerd CLI daemon schema or spawning', async () => {
    const rig = rigMachine();
    const fake = fakeClient({ listed: [rig], refreshed: rig });

    await expect(handleSessionCommand([
      'create',
      '--machine', 'rig-host',
      '--path', '/Users/rig/project',
      '--provider', 'codex',
    ], {
      createClient: async () => fake.client,
      output: vi.fn(),
    })).rejects.toThrow('Rig machine; native happyherd session create supports HappyHerd CLI daemon machines only');
    expect(fake.resolveMachine).toHaveBeenCalledWith('rig-machine');
    expect(fake.spawnSessionOnMachineConfirmed).not.toHaveBeenCalled();
  });
});

describe('session Commander reassignment', () => {
  it('persists the canonical Commander fields and reports that live context is unchanged', async () => {
    const target = session('session-real', {
      machineId: 'machine-B',
      path: '/srv/project',
      commanderId: 'old',
      commanderName: 'Old',
      commanderPath: '/old/COMMANDER.md',
      commanderWorkspace: '/old',
      commanderAgentContextPath: '/old/agentcontext',
      commanderContextFiles: [{ kind: 'commander', path: '/old/COMMANDER.md' }],
      contextHash: 'live-context-hash',
    }, 'project-one');
    const owningMachine = machine('machine-B');
    const fake = fakeClient({
      parent: target,
      refreshed: owningMachine,
      commanderList: {
        commanders: [targetAthena],
        globalAgentsPath: '/remote/.happyherd/AGENTS.md',
      },
    });
    const output = vi.fn();

    await handleSessionCommand(['set-commander', 'session-real', 'athena', '--json'], {
      createClient: async () => fake.client,
      output,
    });

    expect(fake.resolveSession).toHaveBeenCalledWith('session-real');
    expect(fake.resolveMachine).toHaveBeenCalledWith('machine-B');
    expect(fake.callMachineRpc).toHaveBeenCalledWith(
      owningMachine,
      'happyherd-list-commanders',
      {},
    );
    const update = fake.updateSessionMetadata.mock.calls[0][1];
    expect(update(target.metadata)).not.toHaveProperty('commanderContextFiles');
    expect(update(target.metadata))
      .toMatchObject({
        path: '/srv/project',
        commanderId: 'athena',
        commanderName: 'Athena on target',
        commanderPath: targetAthena.commanderPath,
        commanderWorkspace: targetAthena.workspace,
        commanderAgentContextPath: targetAthena.agentContextPath,
        contextHash: 'live-context-hash',
      });
    expect(JSON.parse(output.mock.calls[0][0] as string)).toMatchObject({
      type: 'session-commander-updated',
      sessionId: 'session-real',
      commander: { id: 'athena', name: 'Athena on target' },
      project: testProject,
      takesEffect: 'next-resume',
    });
  });

  it('detaches cleanly without resolving a Commander', async () => {
    const fake = fakeClient({
      parent: session('session-real', {
        path: '/srv/project',
        commanderId: 'athena',
        commanderName: 'Athena',
        commanderPath: targetAthena.commanderPath,
        commanderWorkspace: targetAthena.workspace,
        commanderAgentContextPath: targetAthena.agentContextPath,
        commanderContextFiles: [{ kind: 'commander', path: targetAthena.commanderPath }],
      }),
    });
    const output = vi.fn();

    await handleSessionCommand(['set-commander', 'session-real', 'none', '--json'], {
      createClient: async () => fake.client,
      output,
    });

    expect(fake.resolveMachine).not.toHaveBeenCalled();
    expect(fake.callMachineRpc).not.toHaveBeenCalled();
    const updated = await fake.updateSessionMetadata.mock.results[0].value;
    expect(updated.metadata).toEqual({ path: '/srv/project' });
    expect(JSON.parse(output.mock.calls[0][0] as string).commander).toBeNull();
  });

  it('rejects a Commander missing from the session owning machine', async () => {
    const owningMachine = machine('machine-B');
    const fake = fakeClient({
      parent: session('session-real', {
        machineId: 'machine-B',
        path: '/srv/project',
      }),
      refreshed: owningMachine,
      commanderList: {
        commanders: [],
        globalAgentsPath: '/remote/.happyherd/AGENTS.md',
      },
    });

    await expect(handleSessionCommand(['set-commander', 'session-real', 'missing'], {
      createClient: async () => fake.client,
      output: vi.fn(),
    })).rejects.toThrow('Commander "missing" was not found on machine machine-B');

    expect(fake.callMachineRpc).toHaveBeenCalledWith(
      owningMachine,
      'happyherd-list-commanders',
      {},
    );
    expect(fake.updateSessionMetadata).not.toHaveBeenCalled();
  });
});

describe('session Project reassignment', () => {
  const commanderMetadata = {
    path: '/srv/project',
    machineId: 'machine-1',
    commanderId: 'athena',
    commanderName: 'Athena',
    commanderPath: '/commanders/athena/COMMANDER.md',
    commanderWorkspace: '/srv/project',
    commanderAgentContextPath: '/commanders/athena/agentcontext',
    spawnSettings: { provider: 'codex', model: 'gpt-5.6', effort: 'high', permission: 'yolo' },
  };

  it('assigns an existing session without spawning and returns authoritative Project and Commander', async () => {
    const fake = fakeClient({ parent: session('session-real', commanderMetadata, 'project-old') });
    const output = vi.fn();
    await handleSessionCommand(['set-project', 'session-real', 'project-one', '--json'], {
      createClient: async () => fake.client,
      output,
    });

    expect(fake.resolveProject).toHaveBeenCalledExactlyOnceWith('project-one');
    expect(fake.setSessionProject).toHaveBeenCalledExactlyOnceWith('session-real', 'project-one');
    expect(fake.spawnSessionOnMachineConfirmed).not.toHaveBeenCalled();
    expect(JSON.parse(output.mock.calls[0][0] as string)).toMatchObject({
      type: 'session-project-updated', sessionId: 'session-real', projectId: 'project-one',
      project: testProject, commander: { id: 'athena', name: 'Athena' },
    });
    expect(await fake.setSessionProject.mock.results[0].value).toMatchObject({
      metadata: commanderMetadata,
      projectId: 'project-one',
    });
  });

  it('clears an existing Project explicitly without changing the Commander or launch tuple', async () => {
    const fake = fakeClient({ parent: session('session-real', commanderMetadata, 'project-one') });
    const output = vi.fn();
    await handleSessionCommand(['set-project', 'session-real', 'none', '--json'], {
      createClient: async () => fake.client,
      output,
    });

    expect(fake.resolveProject).not.toHaveBeenCalled();
    expect(fake.setSessionProject).toHaveBeenCalledExactlyOnceWith('session-real', null);
    expect(fake.spawnSessionOnMachineConfirmed).not.toHaveBeenCalled();
    expect(JSON.parse(output.mock.calls[0][0] as string)).toMatchObject({
      type: 'session-project-updated', project: null, projectId: null,
      commander: { id: 'athena' },
    });
  });

  it('returns a retained partial Commander binding without requiring canonical paths', async () => {
    const metadata = { commanderId: 'athena', commanderName: 'Athena' };
    const fake = fakeClient({ parent: session('session-real', metadata, 'project-old') });
    const output = vi.fn();

    await handleSessionCommand(['set-project', 'session-real', 'project-one', '--json'], {
      createClient: async () => fake.client,
      output,
    });

    expect(JSON.parse(output.mock.calls[0][0] as string)).toMatchObject({
      type: 'session-project-updated',
      commander: { id: 'athena', name: 'Athena' },
      projectId: 'project-one',
    });
  });

  it('rejects an unknown or non-owned Project before changing the session', async () => {
    const fake = fakeClient();
    await expect(handleSessionCommand(['set-project', 'session-real', 'foreign-project'], {
      createClient: async () => fake.client,
      output: vi.fn(),
    })).rejects.toThrow('Project "foreign-project" was not found');
    expect(fake.setSessionProject).not.toHaveBeenCalled();
    expect(fake.spawnSessionOnMachineConfirmed).not.toHaveBeenCalled();
  });
});

describe('session settings command routing', () => {
  it('shows set-settings syntax and auth/timing details in session help', async () => {
    const output = vi.fn();
    await handleSessionCommand(['--help'], { output });
    expect(output.mock.calls[0][0]).toContain('session set-settings <session-id>');
    expect(output.mock.calls[0][0]).toContain('account-level machine control authentication');
    expect(output.mock.calls[0][0]).toContain('next message');
  });

  it('routes set-settings help without loading an account client', async () => {
    const createClient = vi.fn();
    const output = vi.fn();
    await handleSessionCommand(['set-settings', '--help'], { createClient, output });
    expect(createClient).not.toHaveBeenCalled();
    expect(output.mock.calls[0][0]).toContain('happyherd session set-settings');
  });
});

describe('local side-chat creation', () => {
  it('uses the existing local daemon without loading account-control credentials', async () => {
    const createClient = vi.fn(async () => fakeClient().client);
    const manageLocalSideChat = vi.fn(async () => ({
      schemaVersion: 1 as const,
      type: 'side-chat' as const,
      action: 'create' as const,
      success: true,
      parentSessionId: 'parent-codex',
      sessionId: 'child-session',
      child: {
        sessionId: 'child-session',
        parentSessionId: 'parent-codex',
        status: 'running' as const,
        providerRunning: true,
        active: true,
        resumable: false,
      },
      phases: [],
    }));
    const output = vi.fn();

    await handleSessionCommand(['side-chat', 'parent-codex', ...sideChatBriefArgs, '--json'], {
      createClient,
      manageLocalSideChat,
      output,
    });

    expect(manageLocalSideChat).toHaveBeenCalledWith({
      action: 'create',
      parentSessionId: 'parent-codex',
      brief: sideChatBrief,
    });
    expect(createClient).not.toHaveBeenCalled();
    expect(output).toHaveBeenCalledWith(expect.stringContaining('"sessionId":"child-session"'));
  });

  it('does not fall back to account-control or a QR flow after a local failure', async () => {
    const createClient = vi.fn(async () => fakeClient().client);
    const manageLocalSideChat = vi.fn(async () => {
      throw new Error("Side chats must be created on the parent session's owning machine.");
    });

    await expect(handleSessionCommand(['side-chat', 'parent-session', ...sideChatBriefArgs], {
      createClient,
      manageLocalSideChat,
      output: vi.fn(),
    })).rejects.toThrow("parent session's owning machine");

    expect(createClient).not.toHaveBeenCalled();
  });
});

describe('account credential authority', () => {
  it('makes auth status, logout, and machine-command access agree on agent.key only', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'happyherd-machine-auth-'));
    const credentialPath = getLocalHappyHerdAgentCredentialPath(homeDir);
    const authConfig = {
      serverUrl: 'https://happy.example',
      homeDir,
      credentialPath,
    };
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const create = vi.fn(() => fakeClient().client);
    try {
      writeFileSync(credentialPath, JSON.stringify({
        token: 'account-control-token',
        secret: Buffer.alloc(32, 7).toString('base64'),
      }));
      // A native session key may coexist, but it never grants machine control.
      writeFileSync(join(homeDir, 'access.key'), JSON.stringify({
        token: 'native-session-token',
        encryption: { type: 'legacy', secret: Buffer.alloc(32, 9).toString('base64') },
      }));

      await authStatus(authConfig);
      expect(output.mock.calls.flat().join('\n')).toContain('Status: Authenticated');
      await expect(createDefaultClient({ homeDir, create })).resolves.toBeTruthy();
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ token: 'account-control-token' }));

      output.mockClear();
      await authLogout(authConfig);
      await authStatus(authConfig);
      expect(output.mock.calls.flat().join('\n')).toContain('Status: Not authenticated');
      await expect(createDefaultClient({ homeDir, create })).rejects.toThrow('machine control is not linked');
      expect(existsSync(join(homeDir, 'access.key'))).toBe(true);
    } finally {
      output.mockRestore();
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
