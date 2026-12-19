import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
    mockApiClientCreate,
    mockCreateSessionScanner,
    mockLoop,
    mockClaudeRemote,
    mockNotifyDaemonSessionStarted,
    mockSetDaemonSessionRegistrationSnapshot,
    mockReadSettings,
    mockStartHappyHerdServer,
    mockStartHookServer,
    mockRegisterKillSessionHandler,
} = vi.hoisted(() => ({
    mockApiClientCreate: vi.fn(),
    mockCreateSessionScanner: vi.fn(),
    mockLoop: vi.fn(),
    mockClaudeRemote: vi.fn(),
    mockNotifyDaemonSessionStarted: vi.fn(),
    mockSetDaemonSessionRegistrationSnapshot: vi.fn(),
    mockReadSettings: vi.fn(),
    mockStartHappyHerdServer: vi.fn(),
    mockStartHookServer: vi.fn(),
    mockRegisterKillSessionHandler: vi.fn(),
}));

vi.mock('@/api/api', () => ({
    ApiClient: {
        create: mockApiClientCreate,
    },
}));

vi.mock('@/persistence', () => ({
    readSettings: mockReadSettings,
}));

vi.mock('@/claude/utils/sessionScanner', () => ({
    createSessionScanner: mockCreateSessionScanner,
}));

vi.mock('@/claude/loop', () => ({
    loop: mockLoop,
}));

vi.mock('@/daemon/controlClient', () => ({
    notifyDaemonSessionStarted: mockNotifyDaemonSessionStarted,
    setDaemonSessionRegistrationSnapshot: mockSetDaemonSessionRegistrationSnapshot,
}));

vi.mock('@/daemon/run', () => ({
    initialMachineMetadata: {},
}));

vi.mock('@/claude/utils/startHappyHerdServer', () => ({
    startHappyHerdServer: mockStartHappyHerdServer,
}));

vi.mock('@/claude/utils/startHookServer', () => ({
    startHookServer: mockStartHookServer,
}));

vi.mock('@/claude/utils/generateHookSettings', () => ({
    generateHookSettingsFile: vi.fn(() => '/tmp/happyherd-hook-settings.json'),
    cleanupHookSettingsFile: vi.fn(),
}));

vi.mock('./registerKillSessionHandler', () => ({
    registerKillSessionHandler: mockRegisterKillSessionHandler,
}));

vi.mock('@/ui/logger', () => ({
    logger: {
        debug: vi.fn(),
        debugLargeJson: vi.fn(),
        infoDeveloper: vi.fn(),
    },
}));

vi.mock('@/ui/doctor', () => ({
    getEnvironmentInfo: vi.fn(() => ({})),
}));

vi.mock('@/utils/serverConnectionErrors', () => ({
    connectionState: {
        setBackend: vi.fn(),
        notifyOffline: vi.fn(),
        fail: vi.fn(),
    },
    startOfflineReconnection: vi.fn(),
}));

vi.mock('@/claude/claudeLocal', () => ({
    claudeLocal: vi.fn(),
}));

vi.mock('./claudeRemote', () => ({
    claudeRemote: mockClaudeRemote,
    ClaudeRequiredResumeError: class extends Error {},
}));
vi.mock('ink', () => ({ render: vi.fn() }));
vi.mock('@/ui/ink/messageBuffer', () => ({
    MessageBuffer: class { addMessage = vi.fn(); clear = vi.fn(); },
}));
vi.mock('@/ui/ink/RemoteModeDisplay', () => ({ RemoteModeDisplay: () => null }));
vi.mock('@/ui/messageFormatterInk', () => ({ formatClaudeMessageForInk: vi.fn() }));
vi.mock('./utils/permissionHandler', () => ({
    PermissionHandler: class {
        reset = vi.fn();
        setOnPermissionRequest = vi.fn();
        getResponseLookup = vi.fn(() => new Map());
        handleToolCall = vi.fn();
        isAborted = vi.fn(() => false);
        handleModeChange = vi.fn();
        setPermissionModeUpdater = vi.fn();
        clearPermissionModeUpdater = vi.fn();
        getResponseForToolUseId = vi.fn();
    },
}));
vi.mock('./utils/OutgoingMessageQueue', () => ({
    OutgoingMessageQueue: class {
        enqueue = vi.fn();
        releaseToolCall = vi.fn();
        flush = vi.fn(async () => undefined);
        destroy = vi.fn();
    },
}));
vi.mock('@/utils/terminalStdinCleanup', () => ({ cleanupStdinAfterInk: vi.fn(async () => undefined) }));

import { runClaude, type StartOptions } from './runClaude';
import { claudeRemoteLauncher } from './claudeRemoteLauncher';
import { sessionTaskSettings } from '@/api/sessionTaskSettings';
import { mergeUsageLimits } from './utils/usageLimits';

const automationTemporaryDirectories: string[] = [];

async function installAutomationBootstrap(instruction: string | null) {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'happyherd-run-claude-automation-'));
    automationTemporaryDirectories.push(directory);
    const bootstrap = {
        schemaVersion: 1 as const,
        automationId: crypto.randomUUID(),
        runId: crypto.randomUUID(),
        kind: 'scheduled' as const,
        instruction,
    };
    const serialized = `${JSON.stringify(bootstrap, null, 2)}\n`;
    const bootstrapPath = path.join(directory, 'bootstrap.json');
    await writeFile(bootstrapPath, serialized);
    Object.assign(process.env, {
        HAPPYHERD_AUTOMATION_ID: bootstrap.automationId,
        HAPPYHERD_AUTOMATION_RUN_ID: bootstrap.runId,
        HAPPYHERD_AUTOMATION_KIND: bootstrap.kind,
        HAPPYHERD_AUTOMATION_BOOTSTRAP_PATH: bootstrapPath,
        HAPPYHERD_AUTOMATION_BOOTSTRAP_HASH: createHash('sha256').update(serialized).digest('hex'),
    });
    return bootstrap;
}

function createDeferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

async function expectPromptRejectsFast(promise: Promise<unknown>, pattern: RegExp) {
    await expect(Promise.race([
        promise,
        new Promise((_resolve, reject) => {
            setTimeout(() => reject(new Error('goal action did not reject')), 10);
        }),
    ])).rejects.toThrow(pattern);
}

async function startRemoteRunClaudeHarness(opts: {
    metadata?: Record<string, unknown>;
    reconnectMetadata?: Record<string, unknown>;
    reconnectAgentState?: Record<string, unknown>;
    updateAgentState?: ReturnType<typeof vi.fn>;
    registerHandler?: ReturnType<typeof vi.fn>;
    runOptions?: Partial<StartOptions>;
} = {}) {
    let metadata = opts.metadata ?? {
        claudeSessionId: 'claude-session-1',
        slashCommands: ['goal'],
    };
    const updateAgentState = opts.updateAgentState ?? vi.fn();
    const registerHandler = opts.registerHandler ?? vi.fn();
    const sessionClient = {
        sessionId: 'happyherd-session-1',
        suppressNextArchiveSignal: vi.fn(),
        skipExistingMessages: vi.fn(),
        updateMetadata: vi.fn((updater: (current: Record<string, unknown>) => Record<string, unknown>) => {
            metadata = updater(metadata);
        }),
        sendClaudeSessionMessage: vi.fn(),
        onUserMessage: vi.fn(),
        onFileEvent: vi.fn(),
        on: vi.fn(),
        trackAttachmentDownload: vi.fn(),
        drainAttachmentsForUserMessage: vi.fn(async () => []),
        downloadAndDecryptAttachment: vi.fn(),
        getMetadata: vi.fn(() => metadata),
        getMetadataVersion: vi.fn(() => 0),
        sendSessionEvent: vi.fn(),
        updateAgentState,
        rpcHandlerManager: {
            registerHandler,
        },
        sendSessionDeath: vi.fn(),
        flush: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
    };
    const api = {
        getOrCreateMachine: vi.fn(async () => ({})),
        getOrCreateSession: vi.fn(async () => ({
            id: 'happyherd-session-1',
            seq: 0,
            metadata: {},
            metadataVersion: 0,
            agentState: {},
            agentStateVersion: 0,
            encryptionKey: new Uint8Array(32),
            encryptionVariant: 'legacy' as const,
        })),
        refreshSessionForReconnect: vi.fn(async (reconnectSession: any) => ({
            ...reconnectSession,
            metadata: { ...reconnectSession.metadata, ...opts.reconnectMetadata },
            agentState: opts.reconnectAgentState ?? reconnectSession.agentState,
            agentStateVersion: opts.reconnectAgentState ? 9 : reconnectSession.agentStateVersion,
        })),
        sessionSyncClient: vi.fn(() => sessionClient),
        deactivateSession: vi.fn(async () => {}),
    };
    mockApiClientCreate.mockResolvedValue(api);

    const loopDeferred = createDeferred<number>();
    mockLoop.mockReturnValue(loopDeferred.promise);

    const runPromise = runClaude({
        token: 'token',
        encryption: { type: 'legacy', secret: new Uint8Array(32) },
    } as any, {
        startingMode: 'remote',
        shouldStartDaemon: false,
        ...opts.runOptions,
    });

    await vi.waitFor(() => {
        expect(mockCreateSessionScanner).toHaveBeenCalled();
        expect(mockLoop).toHaveBeenCalled();
    });

    const scannerOptions = mockCreateSessionScanner.mock.calls.at(-1)?.[0];
    const loopOptions = mockLoop.mock.calls.at(-1)?.[0];
    if (!scannerOptions || !loopOptions) {
        throw new Error('runClaude harness did not start');
    }
    const runtimeSession: { thinking: boolean; cleanup: ReturnType<typeof vi.fn>; sessionId?: string } = { thinking: false, cleanup: vi.fn() };
    loopOptions.onSessionReady(runtimeSession);
    const goalActionHandler = registerHandler.mock.calls.find(([method]) => method === 'goal-action')?.[1];

    const finish = async (expectedExitCode = 0) => {
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
            throw new Error('process.exit');
        }) as never);
        loopDeferred.resolve(0);
        await expect(runPromise).rejects.toThrow('process.exit');
        expect(exitSpy).toHaveBeenCalledWith(expectedExitCode);
        exitSpy.mockRestore();
    };

    return {
        api,
        finish,
        goalActionHandler,
        loopOptions,
        registerHandler,
        runtimeSession,
        scannerOptions,
        sessionClient,
        updateAgentState,
    };
}

function emitClaudeGoalStatus(
    scannerOptions: { onTranscriptEvent: (event: unknown) => void },
    event: {
        uuid: string;
        met: boolean;
        condition: string;
        sourceSessionId?: string;
    },
) {
    scannerOptions.onTranscriptEvent({
        type: 'goal_status',
        uuid: event.uuid,
        sourceRevision: event.uuid,
        sourceSessionId: event.sourceSessionId ?? 'claude-session-1',
        attachment: {
            type: 'goal_status',
            met: event.met,
            sentinel: true,
            condition: event.condition,
        },
    });
}

describe('runClaude remote JSONL scanner', () => {
    const processEvents = ['SIGTERM', 'SIGINT', 'uncaughtException', 'unhandledRejection'] as const;
    const originalListeners = new Map<string, Array<(...args: any[]) => void>>();

    beforeEach(() => {
        vi.clearAllMocks();
        for (const event of processEvents) {
            originalListeners.set(event, process.listeners(event as any) as Array<(...args: any[]) => void>);
        }

        delete process.env.HAPPYHERD_RECONNECT_SESSION_ID;
        delete process.env.HAPPYHERD_RECONNECT_ENCRYPTION_KEY;
        delete process.env.HAPPYHERD_RECONNECT_ENCRYPTION_VARIANT;
        delete process.env.HAPPYHERD_RECONNECT_SEQ;
        delete process.env.HAPPYHERD_RECONNECT_METADATA_VERSION;
        delete process.env.HAPPYHERD_RECONNECT_AGENT_STATE_VERSION;
        delete process.env.HAPPYHERD_RECONNECT_QUEUE_MESSAGE_ID;
        delete process.env.HAPPYHERD_FORKED_FROM_SESSION_ID;
        delete process.env.HAPPYHERD_FORKED_FROM_MESSAGE_ID;
        delete process.env.HAPPYHERD_FORK_CLAUDE_SESSION_ID;
        delete process.env.HAPPYHERD_AUTOMATION_ID;
        delete process.env.HAPPYHERD_AUTOMATION_RUN_ID;
        delete process.env.HAPPYHERD_AUTOMATION_KIND;
        delete process.env.HAPPYHERD_AUTOMATION_BOOTSTRAP_PATH;
        delete process.env.HAPPYHERD_AUTOMATION_BOOTSTRAP_HASH;
        delete process.env.HAPPYHERD_MACHINE_SESSION_SETTINGS_JSON;
        delete process.env.HAPPYHERD_PROVIDER_ACCOUNT;
        delete process.env.HAPPYHERD_PROVIDER_ACCOUNT_TYPE;
        delete process.env.HAPPYHERD_PROVIDER_ACCOUNT_ID;
        delete process.env.HAPPYHERD_PROVIDER_ACCOUNT_CREDENTIAL_VERSION;

        mockReadSettings.mockResolvedValue({
            machineId: 'machine-1',
            sandboxConfig: undefined,
        });
        mockNotifyDaemonSessionStarted.mockResolvedValue({});
        mockStartHappyHerdServer.mockResolvedValue({
            url: 'http://127.0.0.1:12345',
            toolNames: ['change_title'],
            stop: vi.fn(),
        });
        mockStartHookServer.mockResolvedValue({
            port: 23456,
            stop: vi.fn(),
        });
        mockCreateSessionScanner.mockResolvedValue({
            onNewSession: vi.fn(),
            cleanup: vi.fn(),
        });
    });

    afterEach(async () => {
        vi.unstubAllEnvs();
        for (const [event, listeners] of originalListeners) {
            process.removeAllListeners(event as any);
            for (const listener of listeners) {
                process.on(event as any, listener);
            }
        }
        originalListeners.clear();
        delete process.env.HAPPYHERD_AUTOMATION_ID;
        delete process.env.HAPPYHERD_AUTOMATION_RUN_ID;
        delete process.env.HAPPYHERD_AUTOMATION_KIND;
        delete process.env.HAPPYHERD_AUTOMATION_BOOTSTRAP_PATH;
        delete process.env.HAPPYHERD_AUTOMATION_BOOTSTRAP_HASH;
        delete process.env.HAPPYHERD_MACHINE_SESSION_SETTINGS_JSON;
        delete process.env.HAPPYHERD_PROVIDER_ACCOUNT;
        delete process.env.HAPPYHERD_PROVIDER_ACCOUNT_TYPE;
        delete process.env.HAPPYHERD_PROVIDER_ACCOUNT_ID;
        delete process.env.HAPPYHERD_PROVIDER_ACCOUNT_CREDENTIAL_VERSION;
        await Promise.all(automationTemporaryDirectories.splice(0).map((directory) => (
            rm(directory, { recursive: true, force: true })
        )));
    });

    it('forwards same-ID native hooks and registers restoration with current process identity', async () => {
        vi.stubEnv('HAPPYHERD_RECONNECT_SESSION_ID', 'happyherd-session-1');
        vi.stubEnv('HAPPYHERD_RECONNECT_ENCRYPTION_KEY', Buffer.alloc(32).toString('base64'));
        vi.stubEnv('HAPPYHERD_RECONNECT_ENCRYPTION_VARIANT', 'legacy');
        vi.stubEnv('HAPPYHERD_ROTATION_RESUME_ID', 'claude-session-1');
        vi.stubEnv('HAPPYHERD_PROVIDER_ACCOUNT', 'one');
        vi.stubEnv('HAPPYHERD_PROVIDER_ACCOUNT_ID', 'account-id');
        vi.stubEnv('HAPPYHERD_PROVIDER_ACCOUNT_CREDENTIAL_VERSION', '1');
        const harness = await startRemoteRunClaudeHarness({
            metadata: { claudeSessionId: 'claude-session-1', hostPid: 12, providerAccount: 'old', providerAccountId: 'old-id', providerAccountCredentialVersion: 1 },
            runOptions: { permissionMode: 'plan', model: 'claude-opus-test', effort: 'high' },
        });
        try {
            expect(harness.loopOptions.nativeResume.mode).toMatchObject({ permissionMode: 'plan', model: 'claude-opus-test', effort: 'high' });
            harness.runtimeSession.sessionId = 'claude-session-1';
            const observed = vi.fn();
            const unsubscribe = harness.loopOptions.nativeResume.subscribe(observed);
            const hook = mockStartHookServer.mock.calls.at(-1)?.[0].onSessionHook;
            hook('claude-session-1', { source: 'resume' });
            expect(observed).toHaveBeenCalledWith('claude-session-1', 'resume');
            unsubscribe();
            hook('claude-session-1', { source: 'resume' });
            expect(observed).toHaveBeenCalledOnce();
            await harness.loopOptions.nativeResume.onRestored();
            expect(mockNotifyDaemonSessionStarted.mock.calls[1]).toEqual([
                'happyherd-session-1', expect.objectContaining({ hostPid: process.pid, providerAccount: 'one', providerAccountId: 'account-id', providerAccountCredentialVersion: 1 }),
                expect.any(Object), 'claude-session-1',
            ]);
            harness.sessionClient.updateMetadata((current) => ({
                ...current, providerAccount: 'one', providerAccountId: 'account-id', providerAccountCredentialVersion: 2,
            }));
            harness.sessionClient.getMetadataVersion.mockReturnValue(3);
            vi.stubEnv('HAPPYHERD_PROVIDER_ACCOUNT_CREDENTIAL_VERSION', '2');
            const snapshot = mockSetDaemonSessionRegistrationSnapshot.mock.calls.at(-1)?.[1]();
            expect(snapshot).toMatchObject({
                metadata: { hostPid: process.pid, providerAccountId: 'account-id', providerAccountCredentialVersion: 2 },
                metadataVersion: 3,
            });
            await harness.loopOptions.nativeResume.onRestored();
            expect(mockNotifyDaemonSessionStarted).toHaveBeenCalledTimes(3);
            expect(mockNotifyDaemonSessionStarted.mock.calls[2]).toEqual([
                'happyherd-session-1', expect.objectContaining({ hostPid: process.pid, providerAccountCredentialVersion: 2 }),
                expect.objectContaining({ metadataVersion: 3 }), 'claude-session-1',
            ]);
            await harness.loopOptions.nativeResume.onAborted();
            expect(mockNotifyDaemonSessionStarted.mock.calls[3]).toEqual([
                'happyherd-session-1', expect.objectContaining({ hostPid: process.pid }),
                undefined, 'claude-session-1', true,
            ]);
        } finally {
            await harness.finish();
        }
    });

    it.each([true, false, undefined])('registers the authoritative Super Session designation on Claude reconnect (%s)', async (isSuperSession) => {
        vi.stubEnv('HAPPYHERD_SUPER_SESSION', isSuperSession === true ? undefined : '1');
        vi.stubEnv('HAPPYHERD_RECONNECT_SESSION_ID', 'happyherd-session-1');
        vi.stubEnv('HAPPYHERD_RECONNECT_ENCRYPTION_KEY', Buffer.alloc(32).toString('base64'));
        vi.stubEnv('HAPPYHERD_RECONNECT_ENCRYPTION_VARIANT', 'legacy');
        const harness = await startRemoteRunClaudeHarness({
            reconnectMetadata: { isSuperSession, automationRunId: 'server-only-run' },
        });
        try {
            expect(harness.api.refreshSessionForReconnect).toHaveBeenCalledOnce();
            expect(mockNotifyDaemonSessionStarted).toHaveBeenCalledOnce();
            const registration = mockNotifyDaemonSessionStarted.mock.calls[0][1];
            expect(registration.isSuperSession).toBe(isSuperSession === true ? true : undefined);
            expect(registration.automationRunId).toBeUndefined();
        } finally {
            await harness.finish();
        }
    });

    it.each([
        ['overlapping current ID', 'queue-interrupted', ['queue-pending']],
        ['explicit pending ID', 'heartbeat-occurrence', ['queue-pending', 'heartbeat-occurrence']],
    ])('uses only pending queue IDs for Claude reconnect filtering (%s)', async (_label, reconnectQueueMessageId, expectedQueueMessageIds) => {
        process.env.HAPPYHERD_RECONNECT_SESSION_ID = 'happyherd-session-1';
        process.env.HAPPYHERD_RECONNECT_ENCRYPTION_KEY = Buffer.alloc(32).toString('base64');
        process.env.HAPPYHERD_RECONNECT_ENCRYPTION_VARIANT = 'legacy';
        process.env.HAPPYHERD_RECONNECT_SEQ = '42';
        process.env.HAPPYHERD_RECONNECT_METADATA_VERSION = '7';
        process.env.HAPPYHERD_RECONNECT_AGENT_STATE_VERSION = '8';
        process.env.HAPPYHERD_RECONNECT_QUEUE_MESSAGE_ID = reconnectQueueMessageId;
        const harness = await startRemoteRunClaudeHarness({
            runOptions: { permissionMode: 'plan', model: 'claude-opus-test', effort: 'high' },
            reconnectAgentState: {
                messageQueue: {
                    pendingMessageIds: ['queue-pending', 'queue-interrupted', 'queue-pending'],
                    currentMessageIds: ['queue-interrupted'],
                },
            },
        });

        expect(harness.api.refreshSessionForReconnect).toHaveBeenCalledTimes(1);
        expect(harness.api.sessionSyncClient).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'happyherd-session-1' }),
            {
                skipExistingMessages: {
                    queueMessageIds: expectedQueueMessageIds,
                    throughSeq: 42,
                },
            },
        );
        const initialQueueUpdater = harness.updateAgentState.mock.calls
            .map(([updater]) => updater)
            .find((updater) => typeof updater === 'function');
        expect(initialQueueUpdater?.({})).toMatchObject({
            messageQueue: {
                pendingMessageIds: expectedQueueMessageIds,
                currentMessageIds: ['queue-interrupted'],
            },
        });
        const userMessageHandler = harness.sessionClient.onUserMessage.mock.calls[0][0];
        await userMessageHandler({ content: { text: 'next instruction' }, meta: { deliveryMode: 'queue' } });
        expect(harness.loopOptions.messageQueue.queue.at(-1)?.mode).toMatchObject({
            permissionMode: 'plan', model: 'claude-opus-test', effort: 'high',
        });

        await harness.finish();
    });

    it('waits for runClaude queue ownership persistence before allowing provider handoff', async () => {
        let resolveWrite!: () => void;
        let signalWriteStarted!: () => void;
        const writeStarted = new Promise<void>((resolve) => { signalWriteStarted = resolve; });
        const writeGate = new Promise<void>((resolve) => { resolveWrite = resolve; });
        let persisted: Record<string, any> = {};
        const updateAgentState = vi.fn(async (updater: (current: Record<string, any>) => Record<string, any>) => {
            const next = updater(persisted);
            if (next.messageQueue?.currentMessageIds?.includes('claude-current')) {
                signalWriteStarted();
                await writeGate;
            }
            persisted = next;
        });
        const harness = await startRemoteRunClaudeHarness({ updateAgentState });
        const queue = harness.loopOptions.messageQueue;
        const query = vi.fn();
        queue.push('follow-up', { permissionMode: 'default' }, undefined, 'claude-current');
        const batch = await queue.waitForMessagesAndGetAsString();
        expect(batch?.queueMessageIds).toEqual(['claude-current']);

        const handoff = queue.markBatchStarted(batch!.queueMessageIds).then(query);
        await writeStarted;
        expect(query).not.toHaveBeenCalled();
        expect(persisted.messageQueue.currentMessageIds).toEqual([]);
        resolveWrite();
        await handoff;
        expect(persisted.messageQueue.currentMessageIds).toEqual(['claude-current']);
        expect(query).toHaveBeenCalledTimes(1);
        await harness.finish();
    });

    it('does not allow provider handoff when runClaude queue ownership persistence rejects', async () => {
        let persisted: Record<string, any> = {};
        const updateAgentState = vi.fn(async (updater: (current: Record<string, any>) => Record<string, any>) => {
            const next = updater(persisted);
            if (next.messageQueue?.currentMessageIds?.includes('claude-current')) {
                throw new Error('queue ownership update rejected');
            }
            persisted = next;
        });
        const harness = await startRemoteRunClaudeHarness({ updateAgentState });
        const queue = harness.loopOptions.messageQueue;
        const query = vi.fn();
        queue.push('follow-up', { permissionMode: 'default' }, undefined, 'claude-current');
        const batch = await queue.waitForMessagesAndGetAsString();

        await expect(queue.markBatchStarted(batch!.queueMessageIds).then(query))
            .rejects.toThrow('queue ownership update rejected');
        expect(query).not.toHaveBeenCalled();
        expect(queue.getQueueState()).toMatchObject({
            pendingMessageIds: ['claude-current'], currentMessageIds: [],
        });
        await harness.finish();
    });

    it('publishes stable credential-pool identity in Claude session metadata', async () => {
        process.env.HAPPYHERD_PROVIDER_ACCOUNT = 'account-b';
        process.env.HAPPYHERD_PROVIDER_ACCOUNT_TYPE = 'claude';
        process.env.HAPPYHERD_PROVIDER_ACCOUNT_ID = '00000000-0000-4000-8000-000000000006';
        process.env.HAPPYHERD_PROVIDER_ACCOUNT_CREDENTIAL_VERSION = '4';

        const harness = await startRemoteRunClaudeHarness();

        expect(harness.api.getOrCreateSession).toHaveBeenCalledWith(expect.objectContaining({
            metadata: expect.objectContaining({
                providerAccount: 'account-b',
                providerAccountId: '00000000-0000-4000-8000-000000000006',
                providerAccountCredentialVersion: 4,
            }),
        }));
        await harness.finish();
    });

    it('clears account A quota before account B resumes and keeps only B partial data', async () => {
        process.env.HAPPYHERD_RECONNECT_SESSION_ID = 'happyherd-session-1';
        process.env.HAPPYHERD_RECONNECT_ENCRYPTION_KEY = Buffer.alloc(32).toString('base64');
        process.env.HAPPYHERD_RECONNECT_ENCRYPTION_VARIANT = 'legacy';
        process.env.HAPPYHERD_RECONNECT_SEQ = '42';
        process.env.HAPPYHERD_RECONNECT_METADATA_VERSION = '7';
        process.env.HAPPYHERD_RECONNECT_AGENT_STATE_VERSION = '8';
        process.env.HAPPYHERD_PROVIDER_ACCOUNT = 'account-b';
        process.env.HAPPYHERD_PROVIDER_ACCOUNT_TYPE = 'claude';

        let persistedState: Record<string, any> = {
            usageLimits: {
                providerAccount: 'account-a',
                capturedAt: 1,
                windows: [{
                    id: 'five_hour',
                    status: 'rejected',
                    utilization: 100,
                    resetsAt: 2,
                }],
            },
        };
        const updateAgentState = vi.fn(async (
            updater: (current: Record<string, any>) => Record<string, any>,
        ) => {
            persistedState = updater(persistedState);
        });
        const harness = await startRemoteRunClaudeHarness({
            reconnectAgentState: persistedState,
            updateAgentState,
        });

        expect(harness.api.sessionSyncClient).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'happyherd-session-1' }),
            {
                skipExistingMessages: {
                    queueMessageIds: [],
                    throughSeq: 42,
                },
            },
        );
        expect(updateAgentState).toHaveBeenCalled();
        expect(updateAgentState.mock.invocationCallOrder[0]).toBeLessThan(mockLoop.mock.invocationCallOrder[0]);
        expect(persistedState.usageLimits).toBeUndefined();

        persistedState.usageLimits = mergeUsageLimits(persistedState.usageLimits, {
            providerAccount: 'account-b',
            capturedAt: 3,
            windows: [{ id: 'seven_day', status: 'allowed', utilization: 18, resetsAt: 4 }],
        });
        expect(persistedState.usageLimits).toEqual({
            providerAccount: 'account-b',
            capturedAt: 3,
            windows: [{ id: 'seven_day', status: 'allowed', utilization: 18, resetsAt: 4 }],
        });

        await harness.finish();
    });

    it('does not forward terminal JSONL messages while local mode owns the transcript', async () => {
        const sentMessages: unknown[] = [];
        const sessionClient = {
            sessionId: 'happyherd-session-1',
            suppressNextArchiveSignal: vi.fn(),
            skipExistingMessages: vi.fn(),
            updateMetadata: vi.fn(),
            sendClaudeSessionMessage: vi.fn((message: unknown) => {
                sentMessages.push(message);
            }),
            onUserMessage: vi.fn(),
            onFileEvent: vi.fn(),
            on: vi.fn(),
            trackAttachmentDownload: vi.fn(),
            drainAttachmentsForUserMessage: vi.fn(async () => []),
            downloadAndDecryptAttachment: vi.fn(),
            getMetadata: vi.fn(() => ({})),
            getMetadataVersion: vi.fn(() => 0),
            sendSessionEvent: vi.fn(),
            updateAgentState: vi.fn(),
            rpcHandlerManager: {
                registerHandler: vi.fn(),
            },
            sendSessionDeath: vi.fn(),
            flush: vi.fn(async () => {}),
            close: vi.fn(async () => {}),
        };
        const api = {
            getOrCreateMachine: vi.fn(async () => ({})),
            getOrCreateSession: vi.fn(async () => ({
                id: 'happyherd-session-1',
                seq: 0,
                metadata: {},
                metadataVersion: 0,
                agentState: {},
                agentStateVersion: 0,
                encryptionKey: new Uint8Array(32),
                encryptionVariant: 'legacy' as const,
            })),
            refreshSessionForReconnect: vi.fn(async (reconnectSession: any) => reconnectSession),
            sessionSyncClient: vi.fn(() => sessionClient),
            deactivateSession: vi.fn(async () => {}),
        };
        mockApiClientCreate.mockResolvedValue(api);

        const loopDeferred = createDeferred<number>();
        mockLoop.mockReturnValue(loopDeferred.promise);

        const runPromise = runClaude({
            token: 'token',
            encryption: { type: 'legacy', secret: new Uint8Array(32) },
        } as any, {
            startingMode: 'local',
            shouldStartDaemon: false,
        });

        await vi.waitFor(() => {
            expect(mockLoop).toHaveBeenCalled();
            expect(mockCreateSessionScanner).toHaveBeenCalled();
        });

        const scannerOptions = mockCreateSessionScanner.mock.calls[0][0];
        scannerOptions.onMessage({
            type: 'user',
            uuid: 'local-owned-user',
            parentUuid: null,
            isSidechain: false,
            sessionId: 'claude-session-1',
            timestamp: new Date().toISOString(),
            message: {
                role: 'user',
                content: 'typed in local terminal',
            },
        });

        expect(sentMessages).toHaveLength(0);

        const loopOptions = mockLoop.mock.calls[0][0];
        loopOptions.onModeChange('remote');
        scannerOptions.onMessage({
            type: 'user',
            uuid: 'remote-terminal-user',
            parentUuid: null,
            isSidechain: false,
            sessionId: 'claude-session-1',
            timestamp: new Date().toISOString(),
            message: {
                role: 'user',
                content: 'typed in parallel remote terminal',
            },
        });

        expect(sentMessages).toHaveLength(1);
        expect(sessionClient.sendClaudeSessionMessage).toHaveBeenCalledWith(
            expect.objectContaining({ uuid: 'remote-terminal-user' }),
        );

        loopDeferred.resolve(0);
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
            throw new Error('process.exit');
        }) as never);
        await expect(runPromise).rejects.toThrow('process.exit');
        exitSpy.mockRestore();
    });

    it('observes goal_status side-channel events as agent goal state', async () => {
        const sentMessages: unknown[] = [];
        let metadata = {
            claudeSessionId: 'claude-session-1',
            slashCommands: ['goal'],
        };
        const sessionClient = {
            sessionId: 'happyherd-session-1',
            suppressNextArchiveSignal: vi.fn(),
            skipExistingMessages: vi.fn(),
            updateMetadata: vi.fn((updater: (current: typeof metadata) => typeof metadata) => {
                metadata = updater(metadata);
            }),
            sendClaudeSessionMessage: vi.fn((message: unknown) => {
                sentMessages.push(message);
            }),
            onUserMessage: vi.fn(),
            onFileEvent: vi.fn(),
            on: vi.fn(),
            trackAttachmentDownload: vi.fn(),
            drainAttachmentsForUserMessage: vi.fn(async () => []),
            downloadAndDecryptAttachment: vi.fn(),
            getMetadata: vi.fn(() => metadata),
            getMetadataVersion: vi.fn(() => 0),
            sendSessionEvent: vi.fn(),
            updateAgentState: vi.fn(),
            rpcHandlerManager: {
                registerHandler: vi.fn(),
            },
            sendSessionDeath: vi.fn(),
            flush: vi.fn(async () => {}),
            close: vi.fn(async () => {}),
        };
        const api = {
            getOrCreateMachine: vi.fn(async () => ({})),
            getOrCreateSession: vi.fn(async () => ({
                id: 'happyherd-session-1',
                seq: 0,
                metadata: {},
                metadataVersion: 0,
                agentState: {},
                agentStateVersion: 0,
                encryptionKey: new Uint8Array(32),
                encryptionVariant: 'legacy' as const,
            })),
            refreshSessionForReconnect: vi.fn(async (reconnectSession: any) => reconnectSession),
            sessionSyncClient: vi.fn(() => sessionClient),
            deactivateSession: vi.fn(async () => {}),
        };
        mockApiClientCreate.mockResolvedValue(api);

        const loopDeferred = createDeferred<number>();
        mockLoop.mockReturnValue(loopDeferred.promise);

        const runPromise = runClaude({
            token: 'token',
            encryption: { type: 'legacy', secret: new Uint8Array(32) },
        } as any, {
            startingMode: 'remote',
            shouldStartDaemon: false,
        });

        await vi.waitFor(() => {
            expect(mockLoop).toHaveBeenCalled();
            expect(mockCreateSessionScanner).toHaveBeenCalled();
        });

        const scannerOptions = mockCreateSessionScanner.mock.calls[0][0];
        expect(scannerOptions.onTranscriptEvent).toEqual(expect.any(Function));

        scannerOptions.onMessage({
            type: 'attachment',
            uuid: 'goal-event-as-message',
            sessionId: 'claude-session-1',
            timestamp: new Date().toISOString(),
            attachment: {
                type: 'goal_status',
                met: false,
                condition: 'Ship goal observation',
            },
        });
        expect(sentMessages).toHaveLength(0);

        scannerOptions.onTranscriptEvent({
            type: 'goal_status',
            uuid: 'goal-event-ignored',
            sourceSessionId: 'other-claude-session',
            sourceRevision: 'rev-ignored',
            timestamp: new Date().toISOString(),
            attachment: {
                type: 'goal_status',
                met: false,
                condition: 'Wrong session goal',
            },
        });
        expect(sessionClient.updateAgentState).toHaveBeenCalledTimes(1);

        const userMessageHandler = sessionClient.onUserMessage.mock.calls[0][0];
        await userMessageHandler({
            content: { text: '/goal Ship goal observation' },
            meta: {},
        });
        expect(sessionClient.updateAgentState).toHaveBeenCalledTimes(1);

        scannerOptions.onTranscriptEvent({
            type: 'goal_status',
            uuid: 'goal-event-1',
            sourceSessionId: 'claude-session-1',
            sourceRevision: 'rev-1',
            timestamp: new Date().toISOString(),
            attachment: {
                type: 'goal_status',
                met: false,
                condition: 'Ship goal observation',
            },
        });

        expect(sessionClient.updateAgentState).toHaveBeenCalledTimes(2);
        const goalUpdater = sessionClient.updateAgentState.mock.calls[1][0];
        const nextState = goalUpdater({ controlledByUser: false });
        expect(nextState).toMatchObject({
            controlledByUser: false,
            agentGoalStatus: {
                source: 'claude',
                status: 'active',
                sourceSessionId: 'claude-session-1',
                sourceRevision: 'rev-1',
                text: 'Ship goal observation',
                capabilities: { clear: true, edit: true },
            },
        });

        expect(sentMessages).toHaveLength(0);

        loopDeferred.resolve(0);
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
            throw new Error('process.exit');
        }) as never);
        await expect(runPromise).rejects.toThrow('process.exit');
        exitSpy.mockRestore();
    });

    it('registers Claude goal-action and queues clear as an isolated command without optimistic state changes', async () => {
        const harness = await startRemoteRunClaudeHarness();
        await vi.waitFor(() => {
            expect(harness.registerHandler).toHaveBeenCalledWith('goal-action', expect.any(Function));
        });
        const handler = harness.goalActionHandler;
        if (!handler) throw new Error('goal-action handler not registered');

        emitClaudeGoalStatus(harness.scannerOptions, {
            uuid: 'goal-att-active',
            met: false,
            condition: 'finish rpc test',
        });
        expect(harness.updateAgentState).toHaveBeenCalledTimes(2);

        const promise = handler({ action: 'clear' });
        expect(harness.loopOptions.messageQueue.queue).toEqual([
            expect.objectContaining({ message: '/goal clear', isolate: true }),
        ]);
        expect(harness.updateAgentState).toHaveBeenCalledTimes(2);

        emitClaudeGoalStatus(harness.scannerOptions, {
            uuid: 'goal-att-cleared',
            met: true,
            condition: 'finish rpc test',
        });

        await expect(promise).resolves.toEqual({ ok: true });
        await harness.finish();
    });

    it('rejects a second Claude goal action while one is pending', async () => {
        const harness = await startRemoteRunClaudeHarness();
        await vi.waitFor(() => {
            expect(harness.registerHandler).toHaveBeenCalledWith('goal-action', expect.any(Function));
        });
        const handler = harness.goalActionHandler;
        if (!handler) throw new Error('goal-action handler not registered');

        emitClaudeGoalStatus(harness.scannerOptions, {
            uuid: 'goal-att-active',
            met: false,
            condition: 'old rpc goal',
        });

        const first = handler({ action: 'edit', objective: 'new rpc goal' });
        expect(harness.loopOptions.messageQueue.queue).toEqual([
            expect.objectContaining({ message: '/goal new rpc goal', isolate: true }),
        ]);

        await expect(handler({ action: 'clear' })).rejects.toThrow(/already in progress|busy/i);
        expect(harness.loopOptions.messageQueue.queue).toEqual([
            expect.objectContaining({ message: '/goal new rpc goal', isolate: true }),
        ]);

        emitClaudeGoalStatus(harness.scannerOptions, {
            uuid: 'goal-att-edited',
            met: false,
            condition: 'new rpc goal',
        });

        await expect(first).resolves.toEqual({ ok: true });
        await harness.finish();
    });

    it('times out a pending Claude goal action, resets pending, and allows a subsequent action', async () => {
        const harness = await startRemoteRunClaudeHarness();
        await vi.waitFor(() => {
            expect(harness.registerHandler).toHaveBeenCalledWith('goal-action', expect.any(Function));
        });
        const handler = harness.goalActionHandler;
        if (!handler) throw new Error('goal-action handler not registered');

        emitClaudeGoalStatus(harness.scannerOptions, {
            uuid: 'goal-att-active-timeout',
            met: false,
            condition: 'timeout rpc goal',
        });

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            const first = handler({ action: 'clear' });
            expect(harness.loopOptions.messageQueue.queue).toEqual([
                expect.objectContaining({ message: '/goal clear', isolate: true }),
            ]);

            vi.advanceTimersByTime(30000);
            await expect(first).rejects.toThrow(/Timed out waiting for Claude goal confirmation/);

            await harness.loopOptions.messageQueue.waitForMessagesAndGetAsString();
            const second = handler({ action: 'edit', objective: 'goal after timeout' });
            expect(harness.loopOptions.messageQueue.queue).toEqual([
                expect.objectContaining({ message: '/goal goal after timeout', isolate: true }),
            ]);

            emitClaudeGoalStatus(harness.scannerOptions, {
                uuid: 'goal-att-after-timeout',
                met: false,
                condition: 'goal after timeout',
            });
            await expect(second).resolves.toEqual({ ok: true });
        } finally {
            vi.useRealTimers();
            await harness.finish();
        }
    });

    it('resets pending and clears timeout when pushIsolated throwing rejects Claude goal-action', async () => {
        const harness = await startRemoteRunClaudeHarness();
        await vi.waitFor(() => {
            expect(harness.registerHandler).toHaveBeenCalledWith('goal-action', expect.any(Function));
        });
        const handler = harness.goalActionHandler;
        if (!handler) throw new Error('goal-action handler not registered');

        emitClaudeGoalStatus(harness.scannerOptions, {
            uuid: 'goal-att-active-push-failure',
            met: false,
            condition: 'push failure rpc goal',
        });

        const originalPushIsolated = harness.loopOptions.messageQueue.pushIsolated.bind(harness.loopOptions.messageQueue);
        const pushError = new Error('pushIsolated failed');
        const pushIsolatedSpy = vi.spyOn(harness.loopOptions.messageQueue, 'pushIsolated')
            .mockImplementationOnce(() => {
                throw pushError;
            })
            .mockImplementation((...args: unknown[]) => {
                const [message, mode, attachments] = args as [string, any, any];
                originalPushIsolated(message, mode, attachments);
            });
        const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');

        try {
            await expect(handler({ action: 'clear' })).rejects.toThrow(/pushIsolated failed/);
            expect(clearTimeoutSpy).toHaveBeenCalled();

            const second = handler({ action: 'edit', objective: 'goal after push failure' });
            expect(pushIsolatedSpy).toHaveBeenCalledTimes(2);
            expect(harness.loopOptions.messageQueue.queue).toEqual([
                expect.objectContaining({ message: '/goal goal after push failure', isolate: true }),
            ]);

            emitClaudeGoalStatus(harness.scannerOptions, {
                uuid: 'goal-att-after-push-failure',
                met: false,
                condition: 'goal after push failure',
            });
            await expect(second).resolves.toEqual({ ok: true });
        } finally {
            pushIsolatedSpy.mockRestore();
            clearTimeoutSpy.mockRestore();
            await harness.finish();
        }
    });

    it('queues edit Claude goal as isolated command and resolves only after a matching active side-channel status', async () => {
        const harness = await startRemoteRunClaudeHarness();
        await vi.waitFor(() => {
            expect(harness.registerHandler).toHaveBeenCalledWith('goal-action', expect.any(Function));
        });
        const handler = harness.goalActionHandler;
        if (!handler) throw new Error('goal-action handler not registered');

        emitClaudeGoalStatus(harness.scannerOptions, {
            uuid: 'goal-att-active',
            met: false,
            condition: 'old rpc goal',
        });

        let settled = false;
        const promise = handler({ action: 'edit', objective: '  revised rpc goal  ' });
        promise.then(() => { settled = true; });

        expect(harness.loopOptions.messageQueue.queue).toEqual([
            expect.objectContaining({ message: '/goal revised rpc goal', isolate: true }),
        ]);
        expect(harness.updateAgentState).toHaveBeenCalledTimes(2);

        emitClaudeGoalStatus(harness.scannerOptions, {
            uuid: 'goal-att-not-matching',
            met: false,
            condition: 'not yet revised',
        });
        await Promise.resolve();
        expect(settled).toBe(false);

        emitClaudeGoalStatus(harness.scannerOptions, {
            uuid: 'goal-att-matching',
            met: false,
            condition: '  revised rpc goal  ',
        });

        await expect(promise).resolves.toEqual({ ok: true });
        expect(settled).toBe(true);
        await harness.finish();
    });

    it('rejects invalid and unsupported Claude goal-action params', async () => {
        const harness = await startRemoteRunClaudeHarness();
        await vi.waitFor(() => {
            expect(harness.registerHandler).toHaveBeenCalledWith('goal-action', expect.any(Function));
        });
        const handler = harness.goalActionHandler;
        if (!handler) throw new Error('goal-action handler not registered');

        await expect(handler(null)).rejects.toThrow(/Unsupported Claude goal action/);
        await expect(handler(undefined)).rejects.toThrow(/Unsupported Claude goal action/);
        await expect(handler({ action: 'stop' })).rejects.toThrow(/Unsupported Claude goal action/);
        await expect(handler({ action: 'edit', objective: '   ' })).rejects.toThrow(/Unsupported Claude goal action/);
        await harness.finish();
    });

    it('rejects Claude goal-action when no active Claude goal is known', async () => {
        const harness = await startRemoteRunClaudeHarness();
        await vi.waitFor(() => {
            expect(harness.registerHandler).toHaveBeenCalledWith('goal-action', expect.any(Function));
        });
        const handler = harness.goalActionHandler;
        if (!handler) throw new Error('goal-action handler not registered');

        await expect(handler({ action: 'clear' })).rejects.toThrow(/No active Claude goal/);
        await harness.finish();
    });

    it('rejects Claude goal-action when the relevant capability is missing', async () => {
        const harness = await startRemoteRunClaudeHarness({
            metadata: {
                claudeSessionId: 'claude-session-1',
                slashCommands: [],
            },
        });
        await vi.waitFor(() => {
            expect(harness.registerHandler).toHaveBeenCalledWith('goal-action', expect.any(Function));
        });
        const handler = harness.goalActionHandler;
        if (!handler) throw new Error('goal-action handler not registered');

        emitClaudeGoalStatus(harness.scannerOptions, {
            uuid: 'goal-att-active-no-capabilities',
            met: false,
            condition: 'goal without actions',
        });

        await expect(handler({ action: 'clear' })).rejects.toThrow(/clear goal action is not supported/);
        await expect(handler({ action: 'edit', objective: 'new goal' })).rejects.toThrow(/edit goal action is not supported/);
        await harness.finish();
    });

    it('rejects Claude goal-action when the message queue is busy', async () => {
        const harness = await startRemoteRunClaudeHarness();
        await vi.waitFor(() => {
            expect(harness.registerHandler).toHaveBeenCalledWith('goal-action', expect.any(Function));
        });
        const handler = harness.goalActionHandler;
        if (!handler) throw new Error('goal-action handler not registered');

        emitClaudeGoalStatus(harness.scannerOptions, {
            uuid: 'goal-att-active-busy-queue',
            met: false,
            condition: 'busy queue goal',
        });
        harness.loopOptions.messageQueue.push('already queued', { permissionMode: 'default' });

        await expect(handler({ action: 'clear' })).rejects.toThrow(/queue is busy|busy/i);
        expect(harness.loopOptions.messageQueue.queue).toEqual([
            expect.objectContaining({ message: 'already queued' }),
        ]);
        await harness.finish();
    });

    it('rejects Claude goal-action while local mode owns the transcript', async () => {
        const harness = await startRemoteRunClaudeHarness();
        await vi.waitFor(() => {
            expect(harness.registerHandler).toHaveBeenCalledWith('goal-action', expect.any(Function));
        });
        const handler = harness.goalActionHandler;
        if (!handler) throw new Error('goal-action handler not registered');

        emitClaudeGoalStatus(harness.scannerOptions, {
            uuid: 'goal-att-active-local-mode',
            met: false,
            condition: 'local mode goal',
        });
        harness.loopOptions.onModeChange('local');

        await expectPromptRejectsFast(handler({ action: 'clear' }), /not ready|remote/i);
        expect(harness.loopOptions.messageQueue.queue).toEqual([]);
        await harness.finish();
    });

    it('keeps the picked model and effort after an abort resets the other mode defaults', async () => {
        const harness = await startRemoteRunClaudeHarness();
        const userMessageHandler = harness.sessionClient.onUserMessage.mock.calls[0][0];

        await userMessageHandler({
            content: { text: 'first turn' },
            meta: { model: 'claude-fable-5-20260115', effort: 'high' },
        });
        expect(harness.loopOptions.messageQueue.queue[0].mode).toMatchObject({
            model: 'claude-fable-5-20260115',
            effort: 'high',
        });

        // Aborting the turn must not silently revert the picker's choice —
        // the app only sends meta.model/meta.effort when the user changes them.
        harness.loopOptions.onAbort();

        await userMessageHandler({
            content: { text: 'second turn' },
            meta: {},
        });
        expect(harness.loopOptions.messageQueue.queue[1].mode).toMatchObject({
            model: 'claude-fable-5-20260115',
            effort: 'high',
        });

        await harness.finish();
    });

    it('defaults fresh Claude turns to max effort', async () => {
        const harness = await startRemoteRunClaudeHarness();
        const userMessageHandler = harness.sessionClient.onUserMessage.mock.calls[0][0];

        await userMessageHandler({
            content: { text: 'use the configured default' },
            meta: {},
        });

        expect(harness.loopOptions.messageQueue.queue[0].mode).toMatchObject({
            effort: 'max',
        });
        await harness.finish();
    });

    it('defaults fresh Claude Opus 5.5 turns to medium effort', async () => {
        const harness = await startRemoteRunClaudeHarness({
            runOptions: { model: 'claude-opus-5-5' },
        });
        const userMessageHandler = harness.sessionClient.onUserMessage.mock.calls[0][0];

        expect(harness.api.getOrCreateSession).toHaveBeenCalledWith(expect.objectContaining({
            metadata: expect.objectContaining({
                spawnSettings: expect.objectContaining({
                    provider: 'claude',
                    model: 'claude-opus-5-5',
                    effort: 'medium',
                }),
            }),
        }));

        await userMessageHandler({
            content: { text: 'use the model default' },
            meta: {},
        });

        expect(harness.loopOptions.messageQueue.queue[0].mode).toMatchObject({
            model: 'claude-opus-5-5',
            effort: 'medium',
        });
        await harness.finish();
    });

    it('publishes explicit terminal launch modes for the UI', async () => {
        const harness = await startRemoteRunClaudeHarness({
            runOptions: {
                permissionMode: 'plan',
                model: 'claude-fable-5-20260115',
                effort: 'high',
            },
        });

        expect(harness.api.getOrCreateSession).toHaveBeenCalledWith(expect.objectContaining({
            metadata: expect.objectContaining({
                permissionMode: 'plan',
                modelMode: 'claude-fable-5-20260115',
                effortLevel: 'high',
            }),
        }));
        await harness.finish();
    });

    it('keeps queued prompts with different permissions in separate FIFO batches', async () => {
        const harness = await startRemoteRunClaudeHarness();
        const userMessageHandler = harness.sessionClient.onUserMessage.mock.calls[0][0];

        await userMessageHandler({
            content: { text: 'ask before acting' },
            meta: { permissionMode: 'default', deliveryMode: 'queue' },
        });
        await userMessageHandler({
            content: { text: 'skip approvals' },
            meta: { permissionMode: 'bypassPermissions', deliveryMode: 'queue' },
        });

        const first = await harness.loopOptions.messageQueue.waitForMessagesAndGetAsString();
        expect(first).toMatchObject({
            message: 'ask before acting',
            mode: { permissionMode: 'default' },
        });
        harness.loopOptions.messageQueue.completeCurrentBatch();
        const second = await harness.loopOptions.messageQueue.waitForMessagesAndGetAsString();
        expect(second).toMatchObject({
            message: 'skip approvals',
            mode: { permissionMode: 'bypassPermissions' },
        });
        harness.loopOptions.messageQueue.completeCurrentBatch();
        await harness.finish();
    });

    it('suppresses the safeguard for a heartbeat and restores retained Human state afterward', async () => {
        const harness = await startRemoteRunClaudeHarness();
        const userMessageHandler = harness.sessionClient.onUserMessage.mock.calls[0][0];

        await userMessageHandler({
            content: { text: 'first Human turn' },
            meta: {
                appendSystemPrompt: 'render option chips',
                userSafeguardEnabled: true,
            },
        });
        await userMessageHandler({
            localKey: 'heartbeat-occurrence',
            content: { text: 'check session state' },
            meta: {
                sentFrom: 'happyherd-heartbeat',
                deliveryMode: 'queue',
                queueMessageId: 'heartbeat-occurrence',
                heartbeat: {
                    schemaVersion: 1,
                    automationId: '11111111-1111-4111-8111-111111111111',
                    occurrenceId: 'heartbeat-occurrence',
                },
            },
        });
        await userMessageHandler({
            content: { text: 'second Human turn' },
            meta: {},
        });
        await userMessageHandler({
            content: { text: 'third Human turn' },
            meta: { userSafeguardEnabled: false },
        });

        const [enabled, heartbeat, restored, disabled] = harness.loopOptions.messageQueue.queue;
        expect(enabled.mode.appendSystemPrompt).toContain('render option chips');
        expect(enabled.mode.appendSystemPrompt).toContain('# HappyHerd User Safeguard');
        expect(enabled.mode.appendSystemPrompt).toContain('<skill name="happyherd-user-safeguard">');
        expect(heartbeat).toMatchObject({ isolate: true });
        expect(heartbeat.mode.appendSystemPrompt).toContain('# HappyHerd automation boundary');
        expect(heartbeat.mode.appendSystemPrompt).not.toContain('<skill name="happyherd-user-safeguard">');
        expect(restored.mode.appendSystemPrompt).toBe(enabled.mode.appendSystemPrompt);
        expect(disabled.mode.appendSystemPrompt).toContain('render option chips');
        expect(disabled.mode.appendSystemPrompt).toContain('account safeguard is disabled');
        expect(disabled.mode.appendSystemPrompt).not.toContain('<skill name="happyherd-user-safeguard">');

        await harness.finish();
    });

    it('keeps an explicit Queue Msg local ID and publishes it as pending', async () => {
        const harness = await startRemoteRunClaudeHarness();
        const userMessageHandler = harness.sessionClient.onUserMessage.mock.calls[0][0];

        await userMessageHandler({
            localKey: 'persisted-queue-message-1',
            content: { text: 'process this after the active turn' },
            meta: { deliveryMode: 'queue' },
        });

        expect(harness.loopOptions.messageQueue.queue[0]).toMatchObject({
            message: 'process this after the active turn',
            queueMessageId: 'persisted-queue-message-1',
        });
        expect(harness.updateAgentState).toHaveBeenCalledTimes(2);
        const queueUpdater = harness.updateAgentState.mock.calls[1][0];
        expect(queueUpdater({ controlledByUser: false })).toMatchObject({
            controlledByUser: false,
            messageQueue: {
                pendingMessageIds: ['persisted-queue-message-1'],
                currentMessageIds: [],
            },
        });

        await harness.finish();
    });

    it('resets an explicit Claude effort override back to max', async () => {
        const harness = await startRemoteRunClaudeHarness();
        const userMessageHandler = harness.sessionClient.onUserMessage.mock.calls[0][0];

        await userMessageHandler({
            content: { text: 'use less effort once' },
            meta: { effort: 'high' },
        });
        await userMessageHandler({
            content: { text: 'return to the configured default' },
            meta: { effort: null },
        });

        expect(harness.loopOptions.messageQueue.queue[1].mode).toMatchObject({
            effort: 'max',
        });
        await harness.finish();
    });

    it('resets Opus 5.5 effort to its model default', async () => {
        const harness = await startRemoteRunClaudeHarness({
            runOptions: { model: 'claude-opus-5-5' },
        });
        const userMessageHandler = harness.sessionClient.onUserMessage.mock.calls[0][0];

        await userMessageHandler({
            content: { text: 'use less effort once' },
            meta: { effort: 'high' },
        });
        await userMessageHandler({
            content: { text: 'return to the model default' },
            meta: { effort: null },
        });

        expect(harness.loopOptions.messageQueue.queue[1].mode).toMatchObject({
            model: 'claude-opus-5-5',
            effort: 'medium',
        });
        await harness.finish();
    });

    it('keeps an explicit Claude permission exact when HappyHerd sandboxing is enabled', async () => {
        mockReadSettings.mockResolvedValue({
            machineId: 'machine-1',
            sandboxConfig: { enabled: true },
        });
        const harness = await startRemoteRunClaudeHarness({
            runOptions: {
                permissionMode: 'plan',
                model: 'claude-opus-test',
                effort: 'high',
            },
        });

        expect(harness.loopOptions).toMatchObject({
            permissionMode: 'plan',
            model: 'claude-opus-test',
            claudeArgs: [
                '--permission-mode', 'plan',
                '--model', 'claude-opus-test',
                '--effort', 'high',
            ],
        });
        expect(harness.api.getOrCreateSession).toHaveBeenCalledWith(expect.objectContaining({
            metadata: expect.objectContaining({
                sandbox: { enabled: true },
                permissionMode: 'plan',
                dangerouslySkipPermissions: false,
            }),
        }));
        await harness.finish();
    });

    it('preserves every ambient null in a target-daemon launch receipt', async () => {
        process.env.HAPPYHERD_MACHINE_SESSION_SETTINGS_JSON = JSON.stringify({
            provider: 'claude',
            model: null,
            effort: null,
            permission: null,
        });
        mockReadSettings.mockResolvedValue({
            machineId: 'machine-1',
            sandboxConfig: { enabled: true },
        });
        const harness = await startRemoteRunClaudeHarness({
            runOptions: {
                permissionMode: 'plan',
                model: 'claude-opus-test',
                effort: 'high',
                claudeArgs: ['--dangerously-skip-permissions'],
            },
        });

        expect(harness.loopOptions).toMatchObject({
            model: undefined,
            permissionMode: undefined,
            claudeArgs: [],
        });
        expect(harness.api.getOrCreateSession).toHaveBeenCalledWith(expect.objectContaining({
            metadata: expect.objectContaining({
                permissionMode: null,
                modelMode: null,
                effortLevel: null,
                dangerouslySkipPermissions: false,
                spawnSettings: {
                    provider: 'claude',
                    model: null,
                    effort: null,
                    permission: null,
                },
            }),
        }));

        const userMessageHandler = harness.sessionClient.onUserMessage.mock.calls[0][0];
        await userMessageHandler({ content: { text: 'use provider ambient settings' }, meta: {} });
        expect(harness.loopOptions.messageQueue.queue[0].mode).toMatchObject({
            permissionMode: undefined,
            model: undefined,
            effort: undefined,
        });
        await harness.finish();
    });

    it('runs one automation instruction and persists its exact terminal outcome before exit', async () => {
        const bootstrap = await installAutomationBootstrap('Complete this one-shot task.');
        const harness = await startRemoteRunClaudeHarness();

        expect(harness.loopOptions.messageQueue.queue).toEqual([
            expect.objectContaining({ message: bootstrap.instruction }),
        ]);
        expect(String(harness.loopOptions.messageQueue.queue[0].mode.appendSystemPrompt ?? ''))
            .not.toContain('HappyHerd User Safeguard');
        expect(String(harness.loopOptions.messageQueue.queue[0].mode.appendSystemPrompt ?? ''))
            .not.toContain('HappyHerd automation boundary');
        expect(harness.loopOptions.messageQueue.isClosed()).toBe(true);
        expect(harness.loopOptions).toMatchObject({
            permissionMode: 'bypassPermissions',
            unattended: true,
        });

        harness.loopOptions.onProviderResult({ status: 'completed', message: null });
        await harness.finish();

        expect(harness.sessionClient.getMetadata().automationProviderOutcome).toMatchObject({
            automationId: bootstrap.automationId,
            runId: bootstrap.runId,
            status: 'completed',
        });
        expect(harness.sessionClient.flush).toHaveBeenCalled();
    });

    it.each(['completed', 'failed'] as const)('resumes one automation continuation and persists its exact %s outcome', async (status) => {
        const bootstrap = await installAutomationBootstrap(null);
        vi.stubEnv('HAPPYHERD_RECONNECT_SESSION_ID', 'happyherd-session-1');
        vi.stubEnv('HAPPYHERD_RECONNECT_ENCRYPTION_KEY', Buffer.alloc(32).toString('base64'));
        vi.stubEnv('HAPPYHERD_RECONNECT_ENCRYPTION_VARIANT', 'legacy');
        vi.stubEnv('HAPPYHERD_ROTATION_RESUME_ID', 'claude-session-1');
        const harness = await startRemoteRunClaudeHarness();
        const queue = harness.loopOptions.messageQueue;

        expect(queue.queue).toEqual([]);
        expect(queue.isClosed()).toBe(false);
        expect(harness.loopOptions).toMatchObject({
            nativeResume: { sessionId: 'claude-session-1' },
            permissionMode: 'bypassPermissions',
            unattended: true,
        });
        await harness.loopOptions.nativeResume.onRestored();
        expect(mockNotifyDaemonSessionStarted.mock.calls.at(-1)?.[3]).toBe('claude-session-1');

        const receive = harness.sessionClient.onUserMessage.mock.calls[0][0];
        await Promise.all([
            receive({ content: { text: 'continue' }, localKey: 'resume-turn', meta: { deliveryMode: 'queue' } }),
            receive({ content: { text: 'second message' }, localKey: 'later-turn', meta: { deliveryMode: 'queue' } }),
        ]);
        expect(queue.queue).toEqual([
            expect.objectContaining({ message: 'continue', queueMessageId: 'resume-turn' }),
        ]);
        expect(queue.isClosed()).toBe(true);
        const message = status === 'failed' ? 'Provider failed after resuming.' : null;
        harness.loopOptions.onProviderResult({ status, message });
        await harness.finish(status === 'failed' ? 1 : 0);

        expect(harness.sessionClient.getMetadata().automationProviderOutcome).toMatchObject({
            automationId: bootstrap.automationId,
            runId: bootstrap.runId,
            status,
            message,
        });
        expect(harness.sessionClient.sendSessionDeath).toHaveBeenCalledOnce();
        expect(harness.sessionClient.close).toHaveBeenCalledOnce();
    });

    it.each(['completed', 'failed'] as const)('runs a queued account-switch continuation through the Claude launcher and records %s', async (status) => {
        const bootstrap = await installAutomationBootstrap(null);
        vi.stubEnv('HAPPYHERD_RECONNECT_SESSION_ID', 'happyherd-session-1');
        vi.stubEnv('HAPPYHERD_RECONNECT_ENCRYPTION_KEY', Buffer.alloc(32).toString('base64'));
        vi.stubEnv('HAPPYHERD_RECONNECT_ENCRYPTION_VARIANT', 'legacy');
        vi.stubEnv('HAPPYHERD_ROTATION_RESUME_ID', 'claude-session-1');
        vi.stubEnv('HAPPYHERD_MACHINE_SESSION_SETTINGS_JSON', JSON.stringify({
            provider: 'claude', model: null, effort: null, permission: 'bypassPermissions',
        }));
        const harness = await startRemoteRunClaudeHarness();
        const queue = harness.loopOptions.messageQueue;
        const restored = createDeferred<void>();
        const submitted: string[] = [];
        const failure = 'Provider failed after continuing.';
        mockClaudeRemote.mockImplementation(async (options) => {
            if (options.nativeResume) {
                await options.nativeResume.onRestored();
                restored.resolve();
            }
            const message = await options.nextMessage();
            if (!message) return;
            expect(message.queueMessageIds).toEqual(['rotation-incident-continue']);
            expect(queue.getQueueState()).toEqual({
                pendingMessageIds: ['rotation-incident-continue'], currentMessageIds: [],
            });
            submitted.push(message.message);
            await options.onMessageHandoff(message);
            expect(queue.getQueueState()).toEqual({
                pendingMessageIds: [], currentMessageIds: ['rotation-incident-continue'],
            });
            options.onMessage({
                type: 'result', uuid: 'continued-provider-result', session_id: 'claude-session-1',
                subtype: status === 'completed' ? 'success' : 'error_during_execution',
                is_error: status === 'failed', errors: status === 'failed' ? [failure] : [],
            });
            await options.onReady(status);
            expect(await options.nextMessage()).toBeNull();
        });
        const launch = claudeRemoteLauncher({
            sessionId: 'claude-session-1', requiredSessionId: 'claude-session-1',
            nativeResume: harness.loopOptions.nativeResume,
            path: '/srv/app', logPath: '/tmp/claude.log', allowedTools: [], mcpServers: {},
            hookSettingsPath: '/tmp/settings', hookSettingsPort: 43219, jsRuntime: 'node', queue,
            client: { ...harness.sessionClient, closeClaudeSessionTurn: vi.fn() },
            api: { push: () => ({ sendSessionNotification: vi.fn() }) },
            onAbort: vi.fn(), onSessionFound: vi.fn(), onThinkingChange: vi.fn(),
            clearSessionId: vi.fn(), consumeOneTimeFlags: vi.fn(),
        } as any, { onProviderResult: harness.loopOptions.onProviderResult, unattended: true });
        await restored.promise;
        const receive = harness.sessionClient.onUserMessage.mock.calls[0][0];
        // postSessionTask attaches the current saved settings to the daemon's
        // queued continuation. Ambient effort resets to the provider default.
        const launchMetadata = mockNotifyDaemonSessionStarted.mock.calls.at(-1)![1];
        await receive({
            content: { text: 'continue' }, localKey: 'rotation-incident-continue',
            meta: {
                deliveryMode: 'queue', queueMessageId: 'rotation-incident-continue',
                ...sessionTaskSettings(launchMetadata),
            },
        });
        await expect(launch).resolves.toBe('exit');
        // Always finish the outer run, including on the unfixed regression path.
        const actualOutcome = submitted.length ? status : 'failed';
        await harness.finish(actualOutcome === 'failed' ? 1 : 0);

        expect(submitted).toEqual(['continue']);
        expect(mockClaudeRemote).toHaveBeenCalledTimes(2);
        expect(harness.sessionClient.getMetadata().automationProviderOutcome).toMatchObject({
            automationId: bootstrap.automationId, runId: bootstrap.runId,
            status, message: status === 'failed' ? failure : null,
        });
        expect(queue.getQueueState()).toEqual({ pendingMessageIds: [], currentMessageIds: [] });
        expect(harness.sessionClient.sendSessionDeath).toHaveBeenCalledOnce();
        expect(harness.sessionClient.close).toHaveBeenCalledOnce();
    });

    it('rejects Claude goal-action while Claude is still thinking', async () => {
        const harness = await startRemoteRunClaudeHarness();
        await vi.waitFor(() => {
            expect(harness.registerHandler).toHaveBeenCalledWith('goal-action', expect.any(Function));
        });
        const handler = harness.goalActionHandler;
        if (!handler) throw new Error('goal-action handler not registered');

        emitClaudeGoalStatus(harness.scannerOptions, {
            uuid: 'goal-att-active-thinking',
            met: false,
            condition: 'thinking goal',
        });
        harness.runtimeSession.thinking = true;

        await expectPromptRejectsFast(handler({ action: 'clear' }), /not ready|thinking/i);
        expect(harness.loopOptions.messageQueue.queue).toEqual([]);
        await harness.finish();
    });
});
