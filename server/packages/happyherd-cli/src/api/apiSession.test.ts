import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiSessionClient } from './apiSession';
import { decodeBase64, decrypt, decryptBlob, encodeBase64, encrypt } from './encryption';
import type { Update } from './types';
import { logger } from '@/ui/logger';
import { DurableUsageOutbox } from '@/usage/usageOutbox';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configuration } from '@/configuration';
import { exchangeSessionTransport } from './sessionTransport';
import { configureHappyHerdSessionReconnect } from '@/utils/sessionReconnect';

const {
    mockIo,
    mockAxiosGet,
    mockAxiosPost,
    mockAxiosPut,
    mockBackoff,
    mockDelay,
    mockShouldReconnect,
    mockSendLocalSessionMessage
} = vi.hoisted(() => ({
    mockIo: vi.fn(),
    mockAxiosGet: vi.fn(),
    mockAxiosPost: vi.fn(),
    mockAxiosPut: vi.fn(),
    mockBackoff: vi.fn(async <T>(callback: () => Promise<T>) => {
        let lastError: unknown;
        for (let i = 0; i < 20; i += 1) {
            try {
                return await callback();
            } catch (error) {
                lastError = error;
            }
        }
        throw lastError;
    }),
    mockDelay: vi.fn(async () => undefined),
    mockShouldReconnect: vi.fn(() => true),
    mockSendLocalSessionMessage: vi.fn(async (request: { sessionId: string; messageId: string }) => ({
        schemaVersion: 1 as const, type: 'session-message' as const, success: true,
        status: 'queued' as const, sessionId: request.sessionId, messageId: request.messageId, seq: 1,
    })),
}));

vi.mock('@/daemon/localSessionClient', () => ({
    sendLocalSessionMessage: mockSendLocalSessionMessage
}));

vi.mock('socket.io-client', () => ({
    io: mockIo
}));

vi.mock('axios', () => ({
    default: {
        get: mockAxiosGet,
        post: mockAxiosPost,
        put: mockAxiosPut
    }
}));

vi.mock('@/configuration', () => ({
    configuration: {
        serverUrl: 'https://server.test',
        happyHomeDir: '/tmp/happyherd-api-session-tests-placeholder'
    }
}));

vi.mock('@/ui/logger', () => ({
    logger: {
        debug: vi.fn(),
        debugLargeJson: vi.fn()
    }
}));

vi.mock('@/api/rpc/RpcHandlerManager', () => ({
    RpcHandlerManager: class {
        onSocketConnect = vi.fn();
        onSocketDisconnect = vi.fn();
        handleRequest = vi.fn(async () => '');
    }
}));

vi.mock('@/modules/common/registerCommonHandlers', () => ({
    registerCommonHandlers: vi.fn()
}));

vi.mock('@/utils/time', () => ({
    backoff: mockBackoff,
    delay: mockDelay
}));

vi.mock('@/utils/lidState', () => ({
    shouldReconnect: mockShouldReconnect,
    retainReconnectCapabilityMonitor: vi.fn(),
    releaseReconnectCapabilityMonitor: vi.fn()
}));


vi.mock('./sessionTransport', async (importOriginal) => ({
    ...await importOriginal<typeof import('./sessionTransport')>(),
    exchangeSessionTransport: vi.fn(async () => ({})),
}));

type SocketHandler = (...args: any[]) => void;

vi.mock('./sessionTransport', async (importOriginal) => ({
    ...await importOriginal<typeof import('./sessionTransport')>(),
    exchangeSessionTransport: vi.fn(async () => ({})),
}));

type SocketHandlers = Record<string, SocketHandler[]>;

function makeSession() {
    return {
        id: 'test-session-id',
        seq: 0,
        metadata: {
            path: '/tmp',
            host: 'localhost',
            homeDir: '/home/user',
            happyHomeDir: '/home/user/.happyherd',
            happyLibDir: '/home/user/.happyherd/lib',
            happyToolsDir: '/home/user/.happyherd/tools'
        },
        metadataVersion: 0,
        agentState: null,
        agentStateVersion: 0,
        encryptionKey: new Uint8Array(32),
        encryptionVariant: 'legacy' as const
    };
}

function encryptContent(session: ReturnType<typeof makeSession>, content: unknown): string {
    return encodeBase64(encrypt(session.encryptionKey, session.encryptionVariant, content));
}

function createNewMessageUpdate(seq: number, encryptedContent: string, localId: string | null = null): Update {
    return {
        id: `upd-${seq}`,
        seq,
        createdAt: Date.now(),
        body: {
            t: 'new-message',
            sid: 'test-session-id',
            message: {
                id: `msg-${seq}`,
                seq,
                localId,
                content: {
                    t: 'encrypted',
                    c: encryptedContent
                },
                createdAt: Date.now(),
                updatedAt: Date.now(),
            }
        }
    };
}

async function waitForCheck(check: () => void, timeoutMs = 2000) {
    const startedAt = Date.now();
    let lastError: unknown;
    while (Date.now() - startedAt < timeoutMs) {
        try {
            check();
            return;
        } catch (error) {
            lastError = error;
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
    }
    throw lastError;
}

describe('ApiSessionClient v3 messages API migration', () => {
    let socketHandlers: SocketHandlers;
    let mockSocket: any;
    let session: ReturnType<typeof makeSession>;
    let testHappyHerdHomeDir: string;

    const emitSocketEvent = (event: string, ...args: any[]) => {
        const handlers = socketHandlers[event] || [];
        handlers.forEach((handler) => handler(...args));
    };

    beforeEach(() => {
        vi.clearAllMocks();
        mockShouldReconnect.mockReturnValue(true);
        mockAxiosGet.mockResolvedValue({ data: { messages: [], hasMore: false } });
        testHappyHerdHomeDir = mkdtempSync(join(tmpdir(), 'happyherd-api-session-'));
        (configuration as { happyHomeDir: string }).happyHomeDir = testHappyHerdHomeDir;
        socketHandlers = {};
        session = makeSession();
        mockSocket = {
            connected: true,
            connect: vi.fn(),
            on: vi.fn((event: string, handler: SocketHandler) => {
                if (!socketHandlers[event]) {
                    socketHandlers[event] = [];
                }
                socketHandlers[event].push(handler);
            }),
            off: vi.fn(),
            emit: vi.fn(),
            emitWithAck: vi.fn(async (event: string, payload: any) => {
                if (event === 'usage-report') return { success: true };
                if (event === 'update-state') {
                    return {
                        result: 'success',
                        agentState: payload.agentState,
                        version: (payload.expectedVersion ?? 0) + 1,
                    };
                }
                return { result: 'error' };
            }),
            timeout: vi.fn(() => ({
                emitWithAck: mockSocket.emitWithAck
            })),
            volatile: {
                emit: vi.fn()
            },
            removeAllListeners: vi.fn(() => { socketHandlers = {}; }),
            close: vi.fn()
        };

        mockIo.mockReturnValue(mockSocket);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        rmSync(testHappyHerdHomeDir, { recursive: true, force: true });
    });

    it('recovers the same client on the daemon endpoint and delivers waiting input once', async () => {
        const client = new ApiSessionClient('same-token', { ...session, metadata: { ...session.metadata, isSuperSession: true, hostPid: process.pid } });
        const incoming = vi.fn();
        client.onUserMessage(incoming);
        (client as any).lastReceivedSeq = 4;
        await Promise.resolve();
        vi.mocked(exchangeSessionTransport).mockResolvedValue({ recovery: { id: 'recover-1', endpoint: 'https://current.test' } });
        await (client as any).reportTransport();
        expect(mockIo).toHaveBeenLastCalledWith('https://current.test', expect.objectContaining({ auth: expect.objectContaining({ token: 'same-token', sessionId: session.id }) }));
        expect((client as any).lastReceivedSeq).toBe(4);
        expect(mockSocket.close).toHaveBeenCalledTimes(1);
        const body = { role: 'user', content: { type: 'text', text: 'waiting input' } };
        mockAxiosGet.mockResolvedValueOnce({ data: { messages: [{ seq: 5, localId: 'waiting', content: { t: 'encrypted', c: encryptContent(session, body) } }], hasMore: false } });
        emitSocketEvent('connect');
        await waitForCheck(() => expect(incoming).toHaveBeenCalledTimes(1));
        expect(mockAxiosGet).toHaveBeenCalledWith('https://current.test/v3/sessions/test-session-id/messages', expect.objectContaining({ params: { after_seq: 4, limit: 100 } }));
        await (client as any).reportTransport();
        await (client as any).reportTransport();
        expect(mockIo).toHaveBeenCalledTimes(2);
        expect((client as any).recoveryResult).toEqual({ id: 'recover-1', state: 'succeeded' });
        emitSocketEvent('update', createNewMessageUpdate(5, encryptContent(session, body), 'waiting'));
        await Promise.resolve();
        expect(incoming).toHaveBeenCalledTimes(1);
        await client.close();
        vi.mocked(exchangeSessionTransport).mockResolvedValue({});
    });

    it('reports failed recovery and permits a distinct retry without respawning', async () => {
        const client = new ApiSessionClient('token', session);
        (client as any).recoverTransport({ id: 'first', endpoint: 'https://current.test' });
        emitSocketEvent('connect_error', { code: 'ENOTFOUND' });
        expect((client as any).recoveryResult).toEqual({ id: 'first', state: 'failed', errorCode: 'dns' });
        expect((client as any).transportState).toMatchObject({ state: 'error', errorCode: 'dns' });
        (client as any).recoverTransport({ id: 'retry', endpoint: 'https://current.test' });
        emitSocketEvent('connect');
        await waitForCheck(() => expect((client as any).recoveryResult).toEqual({ id: 'retry', state: 'succeeded' }));
        expect(mockIo).toHaveBeenCalledTimes(3);
        expect(client.sessionId).toBe(session.id);
        await client.close();
    });

    it('reports a bounded recovery timeout and cancels it on close', async () => {
        vi.useFakeTimers();
        const client = new ApiSessionClient('token', session);
        (client as any).recoverTransport({ id: 'timeout', endpoint: 'https://current.test' });
        await vi.advanceTimersByTimeAsync(20000);
        expect((client as any).recoveryResult).toEqual({ id: 'timeout', state: 'failed', errorCode: 'recovery-timeout' });
        (client as any).recoverTransport({ id: 'closed', endpoint: 'https://current.test' });
        await client.close();
        await vi.advanceTimersByTimeAsync(20000);
        expect((client as any).recoveryResult).toBeUndefined();
    });

    it('retries buffered state acknowledgements on the replacement socket', async () => {
        const client = new ApiSessionClient('token', { ...session, metadata: { ...session.metadata, isSuperSession: true, hostPid: process.pid } });
        mockSocket.emitWithAck.mockImplementationOnce(() => new Promise(() => {}));
        const updating = client.updateAgentState((state) => ({ ...state, controlledByUser: true }));
        await Promise.resolve();
        (client as any).recoverTransport({ id: 'state-retry', endpoint: 'https://current.test' });
        await updating;
        expect(mockSocket.emitWithAck.mock.calls.filter(([event]: [string]) => event === 'update-state')).toHaveLength(2);
        await client.close();
    });

    it('retries a rejected agent state acknowledgement and resolves only after success', async () => {
        const client = new ApiSessionClient('token', session);
        mockSocket.emitWithAck.mockImplementationOnce(async () => ({ result: 'error' }));

        await expect(client.updateAgentState((state) => ({ ...state, controlledByUser: true }))).resolves.toBeUndefined();

        expect(mockSocket.emitWithAck.mock.calls.filter(([event]: [string]) => event === 'update-state')).toHaveLength(2);
        await client.close();
    });

    it('retries every rejected state acknowledgement until the bounded test backoff stops', async () => {
        const client = new ApiSessionClient('token', session);
        mockSocket.emitWithAck.mockImplementation(async (event: string) => (
            event === 'update-state' ? { result: 'error' } : { success: true }
        ));

        await expect(client.updateAgentState((state) => ({ ...state, controlledByUser: true })))
            .rejects.toThrow('Server rejected the agent state update');

        expect(mockSocket.emitWithAck.mock.calls.filter(([event]: [string]) => event === 'update-state')).toHaveLength(20);
        await client.close();
    });

    it('does not poll from a daemon auxiliary client for a Super Session', async () => {
        const client = new ApiSessionClient('token', { ...session, metadata: { ...session.metadata, isSuperSession: true, hostPid: process.pid + 1 } });
        await (client as any).reportTransport();
        expect(exchangeSessionTransport).not.toHaveBeenCalled();
        await client.close();
    });

    it('reports HTTP catchup failure with a safe status and recovers on retry', async () => {
        const client = new ApiSessionClient('token', session);
        const status = vi.spyOn(client as any, 'setTransportState');
        (client as any).recoverTransport({ id: 'http-failure', endpoint: 'https://current.test' });
        mockAxiosGet.mockRejectedValueOnce({ response: { status: 503 }, message: 'private-token' });
        emitSocketEvent('connect');
        await waitForCheck(() => expect((client as any).recoveryResult).toEqual({ id: 'http-failure', state: 'failed', errorCode: 'http' }));
        expect(status).toHaveBeenCalledWith('error', 'http', 503);
        expect(JSON.stringify((client as any).recoveryResult)).not.toContain('private-token');
        // The existing receive retry may already restore a healthy connection;
        // either outcome retains the first failed command receipt.
        await client.close();
    });

    it('does not poll transport for ordinary sessions', async () => {
        const client = new ApiSessionClient('token', session);
        await (client as any).reportTransport();
        expect(exchangeSessionTransport).not.toHaveBeenCalled();
        await client.close();
    });

    it('does not route stale endpoint responses after recovery', async () => {
        const client = new ApiSessionClient('token', session);
        const incoming = vi.fn();
        client.onUserMessage(incoming);
        let resolve!: (value: unknown) => void;
        mockAxiosGet.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
        const pending = (client as any).fetchMessages();
        (client as any).recoverTransport({ id: 'r', endpoint: 'https://current.test' });
        resolve({ data: { messages: [{ seq: 1, content: { t: 'encrypted', c: encryptContent(session, { role: 'user', content: { type: 'text', text: 'old endpoint' } }) } }], hasMore: false } });
        await pending;
        expect(incoming).not.toHaveBeenCalled();
        expect((client as any).lastReceivedSeq).toBe(0);
        await client.close();
    });

    it('deduplicates a live socket message racing the same HTTP catchup response', async () => {
        const client = new ApiSessionClient('token', session);
        const incoming = vi.fn();
        client.onUserMessage(incoming);
        let resolve!: (value: unknown) => void;
        mockAxiosGet.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
        const pending = (client as any).fetchMessages();
        const content = encryptContent(session, { role: 'user', content: { type: 'text', text: 'once' } });
        emitSocketEvent('update', createNewMessageUpdate(1, content));
        resolve({ data: { messages: [{ seq: 1, content: { t: 'encrypted', c: content } }], hasMore: false } });
        await pending;
        expect(incoming).toHaveBeenCalledTimes(1);
        await client.close();
    });

    it('continues paginated catchup when socket delivery consumed the entire first HTTP page', async () => {
        const client = new ApiSessionClient('token', session);
        const incoming = vi.fn();
        client.onUserMessage(incoming);
        let resolve!: (value: unknown) => void;
        const first = encryptContent(session, { role: 'user', content: { type: 'text', text: 'socket first' } });
        const second = encryptContent(session, { role: 'user', content: { type: 'text', text: 'HTTP second page' } });
        mockAxiosGet.mockReturnValueOnce(new Promise((r) => { resolve = r; }))
            .mockResolvedValueOnce({ data: { messages: [{ seq: 2, content: { t: 'encrypted', c: second } }], hasMore: false } });
        const pending = (client as any).fetchMessages();
        emitSocketEvent('update', createNewMessageUpdate(1, first));
        resolve({ data: { messages: [{ seq: 1, content: { t: 'encrypted', c: first } }], hasMore: true } });
        await pending;
        expect(mockAxiosGet).toHaveBeenCalledTimes(2);
        expect(mockAxiosGet.mock.calls[1][1].params.after_seq).toBe(1);
        expect(incoming.mock.calls.map(([message]) => message.content.text)).toEqual(['socket first', 'HTTP second page']);
        expect((client as any).lastReceivedSeq).toBe(2);
        await client.close();
    });

    it('registers core socket handlers and connects', () => {
        new ApiSessionClient('fake-token', session);

        expect(mockSocket.on).toHaveBeenCalledWith('connect', expect.any(Function));
        expect(mockSocket.on).toHaveBeenCalledWith('disconnect', expect.any(Function));
        expect(mockSocket.on).toHaveBeenCalledWith('update', expect.any(Function));
        expect(mockSocket.connect).toHaveBeenCalledTimes(1);
    });

    it('sends the established client identity key to existing servers', async () => {
        const client = new ApiSessionClient('fake-token', session);
        expect(mockIo.mock.calls[0][1].auth).toEqual({
            token: 'fake-token', clientType: 'session-scoped', sessionId: session.id,
            happyClient: `cli-coding-session/${configuration.currentCliVersion}`,
        });
        await client.close();
    });

    // App Encryption.create/initializeSessions uses Happy Blobs with master/session.
    // Fixed vectors use seed bytes 0..31 and secretbox nonce bytes 0..23.
    it.each([
        ['legacy', 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYX1qir+uhVCg1KjTovc2ypO/qLEXKdQKvqbbvqiy4HVGkk9+Vt'],
        ['dataKey', 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXDlncucfSBXTcTLxIvIYAIjEQ0GrfQySBeJJ03Z8/7Re0G2NY'],
    ] as const)('decrypts existing app attachment bytes for %s sessions', async (encryptionVariant, blob) => {
        const client = new ApiSessionClient('fake-token', {
            ...session,
            encryptionVariant,
            encryptionKey: Uint8Array.from({ length: 32 }, (_, index) => index),
        });
        try {
            expect(decryptBlob(decodeBase64(blob), await client.getBlobKey()))
                .toEqual(new TextEncoder().encode('persisted attachment'));
        } finally {
            await client.close();
        }
    });

    it('does not miss a socket connection between checking and subscribing', async () => {
        mockSocket.connected = false;
        let connectRegistrations = 0;
        mockSocket.on.mockImplementation((event: string, handler: SocketHandler) => {
            if (!socketHandlers[event]) socketHandlers[event] = [];
            socketHandlers[event].push(handler);
            if (event === 'connect' && ++connectRegistrations === 2) {
                mockSocket.connected = true;
            }
        });

        const client = new ApiSessionClient('fake-token', session);

        await expect(client.waitForConnected(10)).resolves.toBeUndefined();
        expect(mockSocket.off).toHaveBeenCalledWith('connect', expect.any(Function));
        await client.close();
    });

    it('bounds lifecycle metadata acknowledgement failure without entering general backoff', async () => {
        const acknowledgement = vi.fn(async () => {
            throw new Error('ack timeout');
        });
        mockSocket.timeout.mockReturnValue({ emitWithAck: acknowledgement });
        const client = new ApiSessionClient('fake-token', session);

        await expect(client.updateMetadata((metadata) => metadata, 10))
            .rejects.toThrow('ack timeout');
        expect(acknowledgement).toHaveBeenCalledOnce();
        expect(mockBackoff).not.toHaveBeenCalled();
        await client.close();
    });

    it('requires a successful credential metadata receipt before updating the local version', async () => {
        let attempts = 0;
        mockSocket.emitWithAck.mockImplementation(async (_event: string, payload: any) => {
            attempts += 1;
            if (attempts === 1) return { result: 'error' };
            return { result: 'success', version: payload.expectedVersion + 1, metadata: payload.metadata };
        });
        const client = new ApiSessionClient('fake-token', session);
        try {
            await client.updateMetadata((metadata) => ({ ...metadata, providerAccountCredentialVersion: 2 }), undefined, true);
            expect(attempts).toBe(2);
            expect(client.getMetadata()?.providerAccountCredentialVersion).toBe(2);
            expect(client.getMetadataVersion()).toBe(session.metadataVersion + 1);
        } finally {
            await client.close();
        }
    });

    it.each(['replace', 'clear', 'reassign', 'detach'] as const)('persists the resumed Commander receipt through a metadata conflict: %s', async (operation) => {
        const historicalFiles = [{ kind: 'commander' as const, path: '/old/COMMANDER.md' }];
        const currentFiles = operation === 'clear'
            ? undefined
            : [{ kind: 'commander' as const, path: '/current/COMMANDER.md' }];
        const changedBinding = operation === 'reassign' || operation === 'detach';
        const concurrentCommanderId = operation === 'reassign' ? 'hermes' : operation === 'detach' ? undefined : 'athena';
        const response = {
            ...session,
            metadata: { ...session.metadata, commanderId: 'athena', contextHash: 'current-context', commanderContextFiles: currentFiles },
        };
        let attempts = 0;
        mockSocket.emitWithAck.mockImplementation(async (event: string, payload: any) => {
            if (event !== 'update-metadata') return { result: 'error' };
            attempts += 1;
            if (attempts === 1) {
                return {
                    result: 'version-mismatch', version: payload.expectedVersion + 1,
                    metadata: encodeBase64(encrypt(session.encryptionKey, session.encryptionVariant, {
                        ...session.metadata, hostPid: 987, commanderId: concurrentCommanderId,
                        commanderContextFiles: changedBinding ? undefined : historicalFiles,
                    })),
                };
            }
            return { result: 'success', version: payload.expectedVersion + 1, metadata: payload.metadata };
        });
        const client = new ApiSessionClient('fake-token', response);
        try {
            configureHappyHerdSessionReconnect(client, {
                response, reconnecting: true, queueMessageIds: [], priorityQueueMessageId: null,
            });
            await waitForCheck(() => {
                expect(attempts).toBe(2);
                expect(client.getMetadata()?.commanderContextFiles).toEqual(changedBinding ? undefined : currentFiles);
                expect(client.getMetadata()?.commanderId).toBe(concurrentCommanderId);
            });
            expect(client.getMetadata()?.hostPid).toBe(987);
        } finally {
            await client.close();
        }
    });

    it('retries after initial socket connection error', async () => {
        vi.useFakeTimers();
        mockSocket.connected = false;

        const client = new ApiSessionClient('fake-token', session);

        expect(mockSocket.connect).toHaveBeenCalledTimes(1);

        emitSocketEvent('connect_error', new Error('ECONNREFUSED'));

        await vi.advanceTimersByTimeAsync(1000);
        expect(mockSocket.connect).toHaveBeenCalledTimes(2);

        await vi.advanceTimersByTimeAsync(3000);
        expect(mockSocket.connect).toHaveBeenCalledTimes(3);

        await client.close();
    });

    it('rechecks reconnect eligibility before the delayed retry fires', async () => {
        vi.useFakeTimers();
        mockSocket.connected = false;

        const client = new ApiSessionClient('fake-token', session);
        mockShouldReconnect.mockReset();
        mockShouldReconnect.mockReturnValueOnce(true).mockReturnValue(false);
        emitSocketEvent('connect_error', new Error('ECONNREFUSED'));

        await vi.advanceTimersByTimeAsync(1000);
        expect(mockSocket.connect).toHaveBeenCalledTimes(1);

        await client.close();
    });

    it('never reconnects after close, including from an already scheduled retry', async () => {
        vi.useFakeTimers();
        mockSocket.connected = false;

        const client = new ApiSessionClient('fake-token', session);
        emitSocketEvent('connect_error', new Error('ECONNREFUSED'));
        emitSocketEvent('connect_error', new Error('ECONNREFUSED'));
        expect(vi.getTimerCount()).toBe(2);

        await client.close();
        await client.close();
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(10_000);
        emitSocketEvent('disconnect', 'transport close');
        emitSocketEvent('connect_error', new Error('ECONNREFUSED'));
        await vi.advanceTimersByTimeAsync(10_000);

        expect(vi.getTimerCount()).toBe(0);
        expect(mockSocket.connect).toHaveBeenCalledTimes(1);
        expect(mockSocket.close).toHaveBeenCalledOnce();
    });

    it('closes a late connection without registering RPC handlers or fetching messages', async () => {
        vi.useFakeTimers();
        mockSocket.connected = false;
        const client = new ApiSessionClient('fake-token', session);
        await client.close();

        mockSocket.close.mockImplementation(() => {
            mockSocket.connected = false;
            emitSocketEvent('disconnect', 'io client disconnect');
        });
        mockSocket.connected = true;
        emitSocketEvent('connect');
        await vi.advanceTimersByTimeAsync(10_000);

        expect(mockSocket.close).toHaveBeenCalledTimes(2);
        expect(mockSocket.connected).toBe(false);
        expect(mockSocket.connect).toHaveBeenCalledOnce();
        expect(client.rpcHandlerManager.onSocketConnect).not.toHaveBeenCalled();
        expect(mockAxiosGet).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('clears both retries on connect and can reconnect after a later disconnect', async () => {
        vi.useFakeTimers();
        mockSocket.connected = false;
        mockAxiosGet.mockResolvedValueOnce({ data: { messages: [], hasMore: false } });
        const client = new ApiSessionClient('fake-token', session);
        emitSocketEvent('connect_error', new Error('ECONNREFUSED'));
        expect(vi.getTimerCount()).toBe(2);

        mockSocket.connected = true;
        emitSocketEvent('connect');
        expect(vi.getTimerCount()).toBe(0);
        expect(client.rpcHandlerManager.onSocketConnect).toHaveBeenCalledWith(mockSocket);
        expect(mockAxiosGet).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(mockSocket.connect).toHaveBeenCalledOnce();

        mockSocket.connected = false;
        emitSocketEvent('disconnect', 'transport close');
        expect(vi.getTimerCount()).toBe(2);
        await vi.advanceTimersByTimeAsync(1000);
        expect(mockSocket.connect).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(2000);
        expect(mockSocket.connect).toHaveBeenCalledTimes(3);

        await client.close();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('queues codex message to v3 outbox, sends once, and drains outbox', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [
                    {
                        id: 'msg-1',
                        seq: 1,
                        localId: 'local-1',
                        createdAt: 1,
                        updatedAt: 1
                    }
                ]
            }
        });

        client.sendCodexMessage({ type: 'delta', text: 'hello' });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        expect(payload.messages).toHaveLength(1);
        expect(typeof payload.messages[0].localId).toBe('string');
        expect((client as any).pendingOutbox).toHaveLength(0);
        // Sending must not move the receive cursor: that seq is ours.
        expect((client as any).lastReceivedSeq).toBe(0);

        const decrypted = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );
        expect(decrypted).toEqual({
            role: 'agent',
            content: {
                type: 'codex',
                data: { type: 'delta', text: 'hello' }
            },
            meta: {
                sentFrom: 'cli'
            }
        });
    });

    it('accumulates multiple pending outbox messages into one follow-up batch', async () => {
        const client = new ApiSessionClient('fake-token', session);

        type PostResponse = {
            data: {
                messages: Array<{ id: string; seq: number; localId: string; createdAt: number; updatedAt: number }>;
            };
        };
        let resolveFirstPost!: (value: PostResponse) => void;
        mockAxiosPost
            .mockImplementationOnce(() => new Promise<PostResponse>((resolve) => {
                resolveFirstPost = resolve;
            }))
            .mockResolvedValueOnce({
                data: {
                    messages: [
                        { id: 'msg-2', seq: 2, localId: 'local-2', createdAt: 2, updatedAt: 2 },
                        { id: 'msg-3', seq: 3, localId: 'local-3', createdAt: 3, updatedAt: 3 }
                    ]
                }
            });

        client.sendCodexMessage({ type: 'first' });
        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        client.sendCodexMessage({ type: 'second' });
        client.sendCodexMessage({ type: 'third' });

        resolveFirstPost({
            data: {
                messages: [
                    { id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }
                ]
            }
        });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(2);
        });

        const secondPayload = mockAxiosPost.mock.calls[1][1];
        expect(secondPayload.messages).toHaveLength(2);
        expect((client as any).pendingOutbox).toHaveLength(0);
        expect((client as any).lastReceivedSeq).toBe(0);
    });

    it('retries failed POST and succeeds without dropping queued messages', async () => {
        const client = new ApiSessionClient('fake-token', session);

        mockAxiosPost
            .mockRejectedValueOnce(new Error('network down'))
            .mockResolvedValueOnce({
                data: {
                    messages: [
                        { id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }
                    ]
                }
            });

        client.sendCodexMessage({ type: 'retry-me' });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(2);
        });

        const firstPayload = mockAxiosPost.mock.calls[0][1];
        const secondPayload = mockAxiosPost.mock.calls[1][1];
        expect(secondPayload).toEqual(firstPayload);
        expect((client as any).pendingOutbox).toHaveLength(0);
        expect((client as any).lastReceivedSeq).toBe(0);
    });

    it('tells the --notify-parent parent after a ready event, once the turn is saved', async () => {
        const client = new ApiSessionClient('fake-token', {
            ...session,
            metadata: { ...session.metadata, orchestratorSessionId: 'parent-session', summary: { text: 'Fix the tracker', updatedAt: 1 } },
        });
        mockAxiosPost.mockResolvedValue({ data: { messages: [] } });

        client.sendSessionEvent({ type: 'ready' }, 'ready-1');

        await waitForCheck(() => {
            expect(mockSendLocalSessionMessage).toHaveBeenCalledOnce();
        });
        expect(mockSendLocalSessionMessage).toHaveBeenCalledWith({
            sessionId: 'parent-session',
            messageId: 'turn-end-test-session-id-ready-1',
            text: 'Worker session test-session-id (Fix the tracker) finished a turn.\n'
                + 'Read it with: happyherd session inspect test-session-id --json',
            unlessArchived: true,
        });
        expect(mockAxiosPost.mock.invocationCallOrder[0]).toBeLessThan(mockSendLocalSessionMessage.mock.invocationCallOrder[0]);
        expect((client as any).pendingOutbox).toHaveLength(0);
    });

    it('tells the parent when a Claude turn closes, and only for a turn that was open', async () => {
        const client = new ApiSessionClient('fake-token', {
            ...session,
            metadata: { ...session.metadata, orchestratorSessionId: 'parent-session' },
        });
        mockAxiosPost.mockResolvedValue({ data: { messages: [] } });

        client.closeClaudeSessionTurn('completed');
        client.sendClaudeSessionMessage({
            type: 'assistant',
            uuid: 'assistant-1',
            message: { id: 'provider-message-1', model: 'claude-test', content: [{ type: 'text', text: 'done' }] },
        } as any);
        const turnId = (client as any).claudeSessionProtocolState.currentTurnId;
        client.closeClaudeSessionTurn('completed');

        await waitForCheck(() => {
            expect(mockSendLocalSessionMessage).toHaveBeenCalledOnce();
        });
        expect(mockSendLocalSessionMessage).toHaveBeenCalledWith(expect.objectContaining({
            sessionId: 'parent-session',
            messageId: `turn-end-test-session-id-${turnId}`,
        }));
    });

    it('sends no parent notice for a session created without --notify-parent', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValue({ data: { messages: [] } });

        client.sendSessionEvent({ type: 'ready' });

        await waitForCheck(() => {
            expect((client as any).pendingOutbox).toHaveLength(0);
        });
        expect(mockSendLocalSessionMessage).not.toHaveBeenCalled();
    });

    it('sends claude user text as modern session envelope', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }]
            }
        });

        client.sendClaudeSessionMessage({
            type: 'user',
            message: { content: 'hi there' },
            isSidechain: false,
            isMeta: false
        } as any);

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        expect(payload.messages).toHaveLength(1);

        const sessionUser = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );
        expect(sessionUser).toMatchObject({
            role: 'session',
            content: {
                role: 'user',
                ev: {
                    t: 'text',
                    text: 'hi there'
                }
            },
            meta: {
                sentFrom: 'cli'
            }
        });
        expect(typeof (sessionUser as any).content.time).toBe('number');
    });

    it('reports Claude transcript usage with a provider-stable key and can suppress backfill accounting', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const assistant = {
            type: 'assistant',
            uuid: 'jsonl-uuid-1',
            message: {
                id: 'provider-message-1',
                model: 'claude-test',
                content: [{ type: 'text', text: 'done' }],
                usage: {
                    input_tokens: 10,
                    output_tokens: 5,
                    cache_creation_input_tokens: 2,
                    cache_read_input_tokens: 3,
                },
            },
        } as any;

        client.sendClaudeSessionMessage(assistant);
        client.sendClaudeSessionMessage({ ...assistant, uuid: 'jsonl-uuid-2' });
        await client.sendClaudeSessionMessageFromLocalTranscript(
            { ...assistant, uuid: 'historical-backfill' },
            { reportUsage: false },
        );

        await waitForCheck(() => {
            expect(mockSocket.emitWithAck.mock.calls.some(([event]: [string]) => event === 'usage-report')).toBe(true);
        });

        const reports = mockSocket.emitWithAck.mock.calls
            .filter(([event]: [string]) => event === 'usage-report')
            .map(([, report]: [string, Record<string, unknown>]) => report);
        expect(reports.length).toBeGreaterThanOrEqual(1);
        expect(reports[0]).toMatchObject({
            key: 'usage-v2:claude:transcript:provider-message-1',
            provider: 'claude',
            tokens: { total: 20, input: 10, output: 5, cache_creation: 2, cache_read: 3 },
            cost: { total: 0 },
            costAvailable: false,
        });
        expect(new Set(reports.map((report: Record<string, unknown>) => report.key)))
            .toEqual(new Set([reports[0].key]));
        await waitForCheck(() => expect(client.getAgentState()?.pendingUsageReports).toBeUndefined());
        await client.close();
    });

    it('persists the usage event and cumulative cursor before reporting, then retains only the cursor', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const report = {
            key: 'usage-v2:grok:turn-1',
            provider: 'grok' as const,
            model: 'grok-code',
            source: 'acp-prompt-response',
            occurredAt: 1_788_436_800_000,
            tokens: { total: 20, input: 15, output: 5, cache_creation: 0, cache_read: 0 },
            cost: { total: 0.05 },
            costBasis: 'provider-reported' as const,
            tokensAvailable: true,
            costAvailable: true,
            limitations: [],
        };

        await client.sendProviderUsageReport(report, {
            mutateAgentState: (state) => ({
                ...state,
                usageCursors: {
                    acpCostUsd: { 'provider-session-1': 0.30 },
                    codexTokens: { 'codex-session-1': { total: 3, input: 2, output: 1, cacheCreation: 0, cacheRead: 0, reasoning: 0 } },
                    claudeTokens: {
                        'claude-session-1': {
                            'claude-test': {
                                tokens: { total: 20, input: 15, output: 5, cacheCreation: 0, cacheRead: 0, reasoning: 0 },
                                costUsd: 0.30,
                            },
                        },
                        'claude-session-2': {
                            'claude-other': {
                                tokens: { total: 7, input: 7, output: 0, cacheCreation: 0, cacheRead: 0, reasoning: 0 },
                            },
                        },
                    },
                },
            }),
        });

        const eventOrder = mockSocket.emitWithAck.mock.calls.map(([event]: [string]) => event);
        expect(eventOrder.indexOf('update-state')).toBeLessThan(eventOrder.indexOf('usage-report'));
        expect(client.getAgentState()).toEqual(expect.objectContaining({
            usageCursors: expect.objectContaining({
                acpCostUsd: { 'provider-session-1': 0.30 },
                codexTokens: { 'codex-session-1': { total: 3, input: 2, output: 1, cacheCreation: 0, cacheRead: 0, reasoning: 0 } },
                claudeTokens: {
                    'claude-session-1': {
                        'claude-test': {
                            tokens: { total: 20, input: 15, output: 5, cacheCreation: 0, cacheRead: 0, reasoning: 0 },
                            costUsd: 0.30,
                        },
                    },
                        'claude-session-2': {
                            'claude-other': {
                                tokens: { total: 7, input: 7, output: 0, cacheCreation: 0, cacheRead: 0, reasoning: 0 },
                            },
                        },
                },
            }),
        }));
        expect(client.getAgentState()?.pendingUsageReports).toBeUndefined();
    });

    it('replaces one Claude session cursor map while preserving other provider and session cursors', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const report = {
            key: 'usage-v2:claude:reset-map',
            provider: 'claude' as const,
            model: 'claude-new',
            source: 'claude-sdk-result-model-usage',
            occurredAt: 1_788_436_800_000,
            tokens: { total: 1, input: 1, output: 0, cache_creation: 0, cache_read: 0 },
            cost: { total: 0 },
            costBasis: 'provider-estimate' as const,
            tokensAvailable: true,
            costAvailable: true,
            limitations: [],
        };
        const existing = {
            acpCostUsd: { 'acp-session': 0.4 },
            codexTokens: { 'codex-session': { total: 8, input: 6, output: 2, cacheCreation: 0, cacheRead: 0, reasoning: 0 } },
            claudeTokens: {
                'claude-session': {
                    'removed-model': {
                        tokens: { total: 100, input: 100, output: 0, cacheCreation: 0, cacheRead: 0, reasoning: 0 },
                        costUsd: 0.1,
                    },
                },
                'other-claude-session': {
                    'retained-model': {
                        tokens: { total: 20, input: 20, output: 0, cacheCreation: 0, cacheRead: 0, reasoning: 0 },
                        costUsd: 0.02,
                    },
                },
            },
        };

        await client.sendProviderUsageReport(report, {
            mutateAgentState: (state) => ({ ...state, usageCursors: existing }),
        });
        await client.sendProviderUsageReport({ ...report, key: 'usage-v2:claude:after-reset' }, {
            mutateAgentState: (state) => ({
                ...state,
                usageCursors: {
                    claudeTokens: { 'claude-session': {} },
                },
            }),
        });

        expect(client.getAgentState()?.usageCursors).toEqual({
            acpCostUsd: { 'acp-session': 0.4 },
            codexTokens: { 'codex-session': { total: 8, input: 6, output: 2, cacheCreation: 0, cacheRead: 0, reasoning: 0 } },
            claudeTokens: {
                'claude-session': {},
                'other-claude-session': existing.claudeTokens['other-claude-session'],
            },
        });
        await client.close();
    });

    it('restores a crash-pending local usage event and cursor before replaying it', async () => {
        const report = {
            key: 'usage-v2:grok:restart-turn',
            provider: 'grok' as const,
            model: 'grok-code',
            source: 'acp-prompt-response',
            occurredAt: 1_788_436_801_000,
            tokens: { total: 30, input: 20, output: 10, cache_creation: 0, cache_read: 0 },
            cost: { total: 0.03 },
            costBasis: 'provider-reported' as const,
            tokensAvailable: true,
            costAvailable: true,
            limitations: [],
        };
        const outbox = new DurableUsageOutbox(testHappyHerdHomeDir, session.id);
        await outbox.write({
            report,
            usageCursors: {
                acpCostUsd: { 'provider-session-1': 0.33 },
                claudeTokens: {
                    'claude-session-1': {
                        'claude-test': {
                            tokens: { total: 30, input: 20, output: 10, cacheCreation: 0, cacheRead: 0, reasoning: 0 },
                            costUsd: 0.33,
                        },
                    },
                },
            },
        });

        const client = new ApiSessionClient('fake-token', session);
        expect(client.getAgentState()?.usageCursors?.acpCostUsd?.['provider-session-1']).toBe(0.33);
        expect(client.getAgentState()?.usageCursors?.claudeTokens?.['claude-session-1']?.['claude-test'])
            .toMatchObject({ tokens: { total: 30 }, costUsd: 0.33 });
        emitSocketEvent('connect');

        await waitForCheck(() => {
            const usageCalls = mockSocket.emitWithAck.mock.calls
                .filter(([event]: [string]) => event === 'usage-report');
            expect(usageCalls).toHaveLength(1);
            expect(usageCalls[0][1]).toMatchObject(report);
        });
        await waitForCheck(() => expect(outbox.load()).toEqual([]));
    });

    it('uploads local Claude transcript image blocks and sends file before user text', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x01, 0x02, 0x03]);

        mockAxiosPost.mockImplementation(async (url: string, payload: any) => {
            if (url.endsWith('/attachments/request-upload')) {
                expect(payload).toMatchObject({
                    filename: 'claude-image-1.png',
                });
                expect(payload.size).toBeGreaterThan(pngBytes.length);
                return {
                    data: {
                        ref: 'sessions/test-session-id/attachments/image.enc',
                        uploadUrl: 'https://server.test/v1/sessions/test-session-id/attachments/image.enc',
                        method: 'PUT',
                    },
                };
            }

            return {
                data: {
                    messages: payload.messages.map((_message: unknown, index: number) => ({
                        id: `msg-${index + 1}`,
                        seq: index + 1,
                        localId: `local-${index + 1}`,
                        createdAt: 1,
                        updatedAt: 1,
                    })),
                },
            };
        });
        mockAxiosPut.mockResolvedValueOnce({ data: { ok: true } });

        await client.sendClaudeSessionMessageFromLocalTranscript({
            type: 'user',
            uuid: 'u-image-1',
            isSidechain: false,
            isMeta: false,
            message: {
                role: 'user',
                content: [
                    { type: 'text', text: 'please inspect this' },
                    {
                        type: 'image',
                        source: {
                            type: 'base64',
                            media_type: 'image/png',
                            data: Buffer.from(pngBytes).toString('base64'),
                        },
                    },
                ],
            },
        } as any);

        await waitForCheck(() => {
            expect(mockAxiosPut).toHaveBeenCalledTimes(1);
            expect(mockAxiosPost.mock.calls.some(([url]) => url === 'https://server.test/v3/sessions/test-session-id/messages')).toBe(true);
        });

        const uploadBody = mockAxiosPut.mock.calls[0][1];
        const blobKey = await client.getBlobKey();
        expect(decryptBlob(new Uint8Array(uploadBody), blobKey)).toEqual(pngBytes);

        const messagesPost = mockAxiosPost.mock.calls.find(([url]) => {
            return url === 'https://server.test/v3/sessions/test-session-id/messages';
        });
        expect(messagesPost).toBeDefined();
        const sentMessages = messagesPost![1].messages;
        expect(sentMessages).toHaveLength(2);

        const decrypted = sentMessages.map((message: { content: string }) => {
            return decrypt(
                session.encryptionKey,
                session.encryptionVariant,
                decodeBase64(message.content),
            );
        });

        expect(decrypted[0]).toMatchObject({
            role: 'session',
            content: {
                role: 'user',
                claudeUuid: 'u-image-1',
                ev: {
                    t: 'file',
                    ref: 'sessions/test-session-id/attachments/image.enc',
                    name: 'claude-image-1.png',
                    size: pngBytes.length,
                    mimeType: 'image/png',
                },
            },
            meta: {
                sentFrom: 'cli',
            },
        });
        expect(decrypted[1]).toMatchObject({
            role: 'session',
            content: {
                role: 'user',
                claudeUuid: 'u-image-1',
                ev: {
                    t: 'text',
                    text: 'please inspect this',
                },
            },
            meta: {
                sentFrom: 'cli',
            },
        });
    });

    it('preserves Claude tool-result images during local transcript backfill', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);

        mockAxiosPost.mockImplementation(async (url: string, payload: any) => {
            if (url.endsWith('/attachments/request-upload')) {
                return {
                    data: {
                        ref: 'sessions/test-session-id/attachments/agent-image.enc',
                        uploadUrl: 'https://server.test/v1/sessions/test-session-id/attachments/agent-image.enc',
                        method: 'PUT',
                    },
                };
            }

            return {
                data: {
                    messages: payload.messages.map((_message: unknown, index: number) => ({
                        id: `msg-${index + 1}`,
                        seq: index + 1,
                        localId: `local-${index + 1}`,
                        createdAt: 1,
                        updatedAt: 1,
                    })),
                },
            };
        });
        mockAxiosPut.mockResolvedValueOnce({ data: { ok: true } });

        await client.sendClaudeSessionMessageFromLocalTranscript({
            type: 'user',
            uuid: 'tool-result-image',
            message: {
                role: 'user',
                content: [{
                    type: 'tool_result',
                    tool_use_id: 'image-tool',
                    content: [{
                        type: 'image',
                        source: {
                            type: 'base64',
                            media_type: 'image/png',
                            data: Buffer.from(pngBytes).toString('base64'),
                        },
                    }],
                }],
            },
        } as any);

        await waitForCheck(() => {
            expect(mockAxiosPut).toHaveBeenCalledTimes(1);
            expect(mockAxiosPost.mock.calls.some(([url]) => url === 'https://server.test/v3/sessions/test-session-id/messages')).toBe(true);
        });

        const messagesPost = mockAxiosPost.mock.calls.find(([url]) => {
            return url === 'https://server.test/v3/sessions/test-session-id/messages';
        });
        const decrypted = messagesPost![1].messages.map((message: { content: string }) => {
            return decrypt(
                session.encryptionKey,
                session.encryptionVariant,
                decodeBase64(message.content),
            );
        });

        expect(decrypted.map((message: any) => message.content.ev.t)).toEqual([
            'turn-start',
            'tool-call-end',
            'file',
        ]);
        expect(decrypted[2]).toMatchObject({
            role: 'session',
            content: {
                role: 'agent',
                claudeUuid: 'tool-result-image',
                ev: {
                    t: 'file',
                    ref: 'sessions/test-session-id/attachments/agent-image.enc',
                    mimeType: 'image/png',
                },
            },
        });
    });

    it('uploads local Codex image files with codex item ids', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

        mockAxiosPost.mockImplementation(async (url: string, payload: any) => {
            if (url.endsWith('/attachments/request-upload')) {
                expect(payload).toMatchObject({
                    filename: 'codex-image-1.png',
                });
                return {
                    data: {
                        ref: 'sessions/test-session-id/attachments/codex-image.enc',
                        uploadUrl: 'https://server.test/v1/sessions/test-session-id/attachments/codex-image.enc',
                        method: 'PUT',
                    },
                };
            }

            return {
                data: {
                    messages: payload.messages.map((_message: unknown, index: number) => ({
                        id: `msg-${index + 1}`,
                        seq: index + 1,
                        localId: `local-${index + 1}`,
                        createdAt: 1,
                        updatedAt: 1,
                    })),
                },
            };
        });
        mockAxiosPut.mockResolvedValueOnce({ data: { ok: true } });

        const envelope = await client.uploadLocalImageAttachmentEnvelope({
            data: pngBytes,
            mimeType: 'image/png',
            name: 'codex-image-1.png',
        }, {
            codexItemId: 'codex-user-item-1',
        });

        expect(envelope).toMatchObject({
            role: 'user',
            codexItemId: 'codex-user-item-1',
            ev: {
                t: 'file',
                ref: 'sessions/test-session-id/attachments/codex-image.enc',
                name: 'codex-image-1.png',
                size: pngBytes.length,
                mimeType: 'image/png',
            },
        });

        const uploadBody = mockAxiosPut.mock.calls[0][1];
        const blobKey = await client.getBlobKey();
        expect(decryptBlob(new Uint8Array(uploadBody), blobKey)).toEqual(pngBytes);
    });

    it('sends session protocol messages through enqueueMessage with session envelope', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }]
            }
        });

        const envelope = {
            id: 'env-1',
            time: 1000,
            role: 'agent' as const,
            turn: 'turn-1',
            ev: { t: 'text' as const, text: 'hello from session protocol' }
        };
        client.sendSessionProtocolMessage(envelope);

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        const decrypted = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );

        expect(decrypted).toEqual({
            role: 'session',
            content: envelope,
            meta: {
                sentFrom: 'cli'
            }
        });
    });

    it('sends only modern payload for user session envelopes', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }]
            }
        });

        client.sendSessionProtocolMessage({
            id: 'env-user-1',
            time: 1001,
            role: 'user',
            ev: { t: 'text', text: 'shadow this' }
        });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        expect(payload.messages).toHaveLength(1);

        const sessionUser = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );
        expect(sessionUser).toMatchObject({
            role: 'session',
            content: {
                id: 'env-user-1',
                time: 1001,
                role: 'user',
                ev: { t: 'text', text: 'shadow this' }
            }
        });
    });

    it('sends modern session envelope for user text', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }]
            }
        });

        client.sendSessionProtocolMessage({
            id: 'env-user-flag-on-1',
            time: 1002,
            role: 'user',
            ev: { t: 'text', text: 'session only' }
        });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        expect(payload.messages).toHaveLength(1);

        const sessionOnly = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );

        expect(sessionOnly).toMatchObject({
            role: 'session',
            content: {
                role: 'user',
                ev: { t: 'text', text: 'session only' }
            },
            meta: {
                sentFrom: 'cli'
            }
        });
        expect(typeof (sessionOnly as any).content.time).toBe('number');
    });

    it('sends ACP agent messages through enqueueMessage', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }]
            }
        });

        client.sendAgentMessage('codex', {
            type: 'message',
            message: 'hi'
        });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        const decrypted = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );

        expect(decrypted).toEqual({
            role: 'agent',
            content: {
                type: 'acp',
                provider: 'codex',
                data: {
                    type: 'message',
                    message: 'hi'
                }
            },
            meta: {
                sentFrom: 'cli'
            }
        });
    });

    it('sends session events through enqueueMessage', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }]
            }
        });

        client.sendSessionEvent({ type: 'ready' }, 'event-1');

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        const decrypted = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );

        expect(decrypted).toEqual({
            role: 'agent',
            content: {
                id: 'event-1',
                type: 'event',
                data: {
                    type: 'ready'
                }
            }
        });
    });

    it('keeps provider account switch incident identity stable through encrypted persistence', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-switch', seq: 1, localId: 'incident-1', createdAt: 1, updatedAt: 1 }]
            }
        });

        client.sendSessionEvent({
            type: 'provider-account-switched',
            provider: 'claude',
            fromAccount: 'personal',
            toAccount: 'work-primary',
            incidentId: 'incident-1',
        }, 'incident-1');

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        expect(payload.messages[0].localId).toBe('incident-1');
        const decrypted = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );

        expect(decrypted).toEqual({
            role: 'agent',
            content: {
                id: 'incident-1',
                type: 'event',
                data: {
                    type: 'provider-account-switched',
                    provider: 'claude',
                    fromAccount: 'personal',
                    toAccount: 'work-primary',
                    incidentId: 'incident-1',
                }
            }
        });
    });

    it('keeps provider quota incident identity stable through encrypted persistence', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-quota', seq: 1, localId: 'quota-incident-1', createdAt: 1, updatedAt: 1 }]
            }
        });

        client.sendSessionEvent({
            type: 'provider-quota-exhausted',
            provider: 'dsh',
            incidentId: 'quota-incident-1',
        }, 'quota-incident-1');

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        expect(payload.messages[0].localId).toBe('quota-incident-1');
        const decrypted = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );
        expect(decrypted).toEqual({
            role: 'agent',
            content: {
                id: 'quota-incident-1',
                type: 'event',
                data: {
                    type: 'provider-quota-exhausted',
                    provider: 'dsh',
                    incidentId: 'quota-incident-1',
                }
            }
        });
    });

    it('fetchMessages uses after_seq=0 initially and routes user messages to callback', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);

        const userMessage = {
            role: 'user',
            content: {
                type: 'text',
                text: 'from fetch'
            }
        };

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [
                    {
                        id: 'msg-1',
                        seq: 1,
                        content: {
                            t: 'encrypted',
                            c: encryptContent(session, userMessage)
                        },
                        localId: null,
                        createdAt: 1000,
                        updatedAt: 1000
                    }
                ],
                hasMore: false
            }
        });

        await (client as any).fetchMessages();

        expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        expect(mockAxiosGet.mock.calls[0][0]).toBe('https://server.test/v3/sessions/test-session-id/messages');
        expect(mockAxiosGet.mock.calls[0][1].params).toEqual({
            after_seq: 0,
            limit: 100
        });
        expect(onUserMessage).toHaveBeenCalledWith(userMessage);
        expect((client as any).lastReceivedSeq).toBe(1);
    });

    it('preserves the persisted user local ID through catch-up fetch', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);
        const userMessage = {
            role: 'user',
            content: { type: 'text', text: 'queued during reconnect' },
            localKey: 'stale-embedded-id',
            meta: { deliveryMode: 'queue' },
        };

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [{
                    id: 'msg-queue-fetch',
                    seq: 1,
                    content: {
                        t: 'encrypted',
                        c: encryptContent(session, userMessage),
                    },
                    localId: 'queue-local-fetch',
                    createdAt: 1000,
                    updatedAt: 1000,
                }],
                hasMore: false,
            },
        });

        await (client as any).fetchMessages();

        expect(onUserMessage).toHaveBeenCalledWith({
            ...userMessage,
            localKey: 'queue-local-fetch',
        });
    });

    it('installs reconnect filtering before connecting and replays only queued or post-snapshot input', async () => {
        const reconnectSession = { ...session, seq: 3 };
        const records: Array<{
            role: string;
            content: { type: string; text: string };
            meta?: { deliveryMode?: string; queueMessageId?: string };
        }> = [
            { role: 'user', content: { type: 'text', text: 'historical instruction' } },
            { role: 'user', content: { type: 'text', text: 'still queued' }, meta: { deliveryMode: 'queue', queueMessageId: 'queue-pending' } },
            { role: 'user', content: { type: 'text', text: 'other queued input' }, meta: { deliveryMode: 'queue', queueMessageId: 'queue-other' } },
            { role: 'user', content: { type: 'text', text: 'continue' }, meta: { deliveryMode: 'queue', queueMessageId: 'switch-continue' } },
        ];
        let resolveMessagePage!: (page: { data: { messages: unknown[]; hasMore: boolean } }) => void;
        mockAxiosGet.mockImplementationOnce(() => new Promise((resolve) => {
            resolveMessagePage = resolve;
        }));
        mockSocket.connect.mockImplementationOnce(() => emitSocketEvent('connect'));
        const client = new ApiSessionClient('fake-token', reconnectSession, {
            skipExistingMessages: {
                queueMessageIds: ['queue-pending'],
                throughSeq: reconnectSession.seq,
            },
        });
        expect(mockSocket.connect).toHaveBeenCalledTimes(1);
        expect((client as any).skipInitialMessages).toBe(true);
        expect((client as any).skipExistingMessagesThroughSeq).toBe(3);

        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);
        resolveMessagePage({
            data: {
                messages: records.map((record, index) => ({
                    id: `msg-${index + 1}`,
                    seq: index + 1,
                    content: { t: 'encrypted', c: encryptContent(reconnectSession, record) },
                    localId: record.meta?.queueMessageId ?? `local-${index + 1}`,
                    createdAt: 1000 + index,
                    updatedAt: 1000 + index,
                })),
                hasMore: false,
            },
        });
        await waitForCheck(() => expect(onUserMessage).toHaveBeenCalledTimes(2));

        expect(onUserMessage.mock.calls.map(([message]) => message.content.text)).toEqual([
            'still queued',
            'continue',
        ]);
        expect(onUserMessage).toHaveBeenCalledTimes(2);
        expect((client as any).lastReceivedSeq).toBe(4);
        await client.close();
    });

    it('replays an archived next turn without replaying or replacing the retained transcript', async () => {
        const archivedSession = {
            ...session,
            metadata: {
                ...session.metadata,
                flavor: 'codex',
                codexThreadId: 'thread-retained',
                lifecycleState: 'archived',
                lifecycleStateSince: 900,
            },
        };
        const client = new ApiSessionClient('fake-token', archivedSession);
        const onUserMessage = vi.fn();
        const onFileEvent = vi.fn();
        client.onUserMessage(onUserMessage);
        client.onFileEvent(onFileEvent);
        client.skipExistingMessages(['queue-pending']);

        const historicalUser = {
            role: 'user',
            content: { type: 'text', text: 'already completed' },
        };
        const queuedFile = {
            role: 'session',
            content: {
                type: 'session',
                data: {
                    id: 'file-event-pending',
                    time: 1000,
                    role: 'user',
                    ev: {
                        t: 'file',
                        ref: 'sessions/test-session-id/attachments/pending.enc',
                        name: 'pending.png',
                        size: 42,
                        mimeType: 'image/png',
                    },
                },
            },
            meta: { deliveryMode: 'queue', queueMessageId: 'queue-pending' },
        };
        const queuedUser = {
            role: 'user',
            content: { type: 'text', text: 'finish me' },
            meta: { deliveryMode: 'queue', queueMessageId: 'queue-pending' },
        };
        const historicalAgent = {
            role: 'agent',
            content: { type: 'output', data: { text: 'old answer' } },
        };
        const records = [historicalUser, queuedFile, queuedUser, historicalAgent];
        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: records.map((record, index) => ({
                    id: `msg-${index + 1}`,
                    seq: index + 1,
                    content: { t: 'encrypted', c: encryptContent(archivedSession, record) },
                    localId: index === 2 ? 'queue-pending' : `local-${index + 1}`,
                    createdAt: 1000 + index,
                    updatedAt: 1000 + index,
                })),
                hasMore: false,
            },
        });

        await (client as any).fetchMessages();

        expect(onFileEvent).toHaveBeenCalledTimes(1);
        expect(onFileEvent).toHaveBeenCalledWith(queuedFile);
        expect(onUserMessage).toHaveBeenCalledTimes(1);
        expect(onUserMessage).toHaveBeenCalledWith({ ...queuedUser, localKey: 'queue-pending' });
        expect(client.sessionId).toBe(archivedSession.id);
        expect((client as any).encryptionKey).toBe(archivedSession.encryptionKey);
        expect((client as any).encryptionVariant).toBe(archivedSession.encryptionVariant);
        expect((client as any).lastReceivedSeq).toBe(4);
        expect((client as any).skipInitialMessages).toBe(false);
    });

    it('hydrates a required fresh-provider handoff before older restored work across pages', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);
        client.skipExistingMessages(['interrupted', 'pending', 'resume-seed'], 3, 'resume-seed');

        const queued = (text: string, queueMessageId: string) => ({
            role: 'user' as const,
            content: { type: 'text' as const, text },
            meta: { deliveryMode: 'queue' as const, queueMessageId },
        });
        const records = [
            queued('interrupted work', 'interrupted'),
            queued('pending work', 'pending'),
            queued('bounded continuity seed', 'resume-seed'),
        ];
        mockAxiosGet
            .mockResolvedValueOnce({
                data: {
                    messages: records.slice(0, 2).map((record, index) => ({
                        id: `msg-${index + 1}`,
                        seq: index + 1,
                        content: { t: 'encrypted', c: encryptContent(session, record) },
                        localId: record.meta.queueMessageId,
                        createdAt: 1000 + index,
                        updatedAt: 1000 + index,
                    })),
                    hasMore: true,
                },
            })
            .mockResolvedValueOnce({
                data: {
                    messages: [{
                        id: 'msg-3',
                        seq: 3,
                        content: { t: 'encrypted', c: encryptContent(session, records[2]) },
                        localId: 'resume-seed',
                        createdAt: 1002,
                        updatedAt: 1002,
                    }],
                    hasMore: false,
                },
            });

        await (client as any).fetchMessages();

        expect(onUserMessage.mock.calls.map(([message]) => message.content.text)).toEqual([
            'bounded continuity seed',
            'interrupted work',
            'pending work',
        ]);
        expect((client as any).lastReceivedSeq).toBe(3);
    });

    it('keeps reconnect filtering active when the initial catch-up request fails', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);
        client.skipExistingMessages(['queue-pending']);
        mockAxiosGet
            .mockRejectedValueOnce(new Error('temporary network failure'))
            .mockResolvedValueOnce({
                data: {
                    messages: [{
                        id: 'msg-history',
                        seq: 1,
                        content: {
                            t: 'encrypted',
                            c: encryptContent(session, {
                                role: 'user',
                                content: { type: 'text', text: 'already completed' },
                            }),
                        },
                        localId: 'old-local-id',
                        createdAt: 1000,
                        updatedAt: 1000,
                    }],
                    hasMore: false,
                },
            });

        await expect((client as any).fetchMessages()).rejects.toThrow('temporary network failure');
        await (client as any).fetchMessages();

        expect(onUserMessage).not.toHaveBeenCalled();
        expect((client as any).skipInitialMessages).toBe(false);
    });

    it('routes messages created after the reconnect snapshot while filtering older history', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);
        client.skipExistingMessages([], 1);
        const oldMessage = { role: 'user', content: { type: 'text', text: 'old' } };
        const newMessage = { role: 'user', content: { type: 'text', text: 'new during reconnect' } };
        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [oldMessage, newMessage].map((record, index) => ({
                    id: `msg-${index + 1}`,
                    seq: index + 1,
                    content: { t: 'encrypted', c: encryptContent(session, record) },
                    localId: `local-${index + 1}`,
                    createdAt: 1000 + index,
                    updatedAt: 1000 + index,
                })),
                hasMore: false,
            },
        });

        await (client as any).fetchMessages();

        expect(onUserMessage).toHaveBeenCalledTimes(1);
        expect(onUserMessage).toHaveBeenCalledWith({ ...newMessage, localKey: 'local-2' });
    });

    it('keeps queued attachment downloads bound to their parent message ID', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const first = { data: new Uint8Array([1]), mimeType: 'image/png', name: 'first.png' };
        const second = { data: new Uint8Array([2]), mimeType: 'image/png', name: 'second.png' };
        const ordinary = { data: new Uint8Array([3]), mimeType: 'image/png', name: 'ordinary.png' };
        client.trackAttachmentDownload(Promise.resolve(first), 'queue-first');
        client.trackAttachmentDownload(Promise.resolve(second), 'queue-second');
        client.trackAttachmentDownload(Promise.resolve(ordinary));

        await expect(client.drainAttachmentsForUserMessage('queue-second')).resolves.toEqual([second]);
        await expect(client.drainAttachmentsForUserMessage('queue-first')).resolves.toEqual([first]);
        await expect(client.drainAttachmentsForUserMessage()).resolves.toEqual([ordinary]);
    });

    it('fetchMessages uses incremental cursor and paginates while hasMore is true', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);

        (client as any).lastReceivedSeq = 2;

        const message3 = {
            role: 'user',
            content: { type: 'text', text: 'm3' }
        };
        const message4 = {
            role: 'user',
            content: { type: 'text', text: 'm4' }
        };

        mockAxiosGet
            .mockResolvedValueOnce({
                data: {
                    messages: [
                        {
                            id: 'msg-3',
                            seq: 3,
                            content: { t: 'encrypted', c: encryptContent(session, message3) },
                            localId: null,
                            createdAt: 3000,
                            updatedAt: 3000
                        }
                    ],
                    hasMore: true
                }
            })
            .mockResolvedValueOnce({
                data: {
                    messages: [
                        {
                            id: 'msg-4',
                            seq: 4,
                            content: { t: 'encrypted', c: encryptContent(session, message4) },
                            localId: null,
                            createdAt: 4000,
                            updatedAt: 4000
                        }
                    ],
                    hasMore: false
                }
            });

        await (client as any).fetchMessages();

        expect(mockAxiosGet).toHaveBeenCalledTimes(2);
        expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(2);
        expect(mockAxiosGet.mock.calls[1][1].params.after_seq).toBe(3);
        expect(onUserMessage).toHaveBeenCalledTimes(2);
        expect((client as any).lastReceivedSeq).toBe(4);
    });

    it('fetchMessages stops pagination when hasMore is true but seq cursor does not advance', async () => {
        const client = new ApiSessionClient('fake-token', session);
        (client as any).lastReceivedSeq = 2;

        mockAxiosGet
            .mockResolvedValueOnce({
                data: {
                    messages: [],
                    hasMore: true
                }
            })
            .mockRejectedValueOnce(new Error('should not request another page when cursor is stalled'));

        await expect((client as any).fetchMessages()).resolves.toBeUndefined();

        expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(2);
        expect((client as any).lastReceivedSeq).toBe(2);
    });

    it('routes non-user fetched messages through EventEmitter message event', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        const onMessage = vi.fn();
        client.onUserMessage(onUserMessage);
        client.on('message', onMessage);

        const userMessage = {
            role: 'user',
            content: { type: 'text', text: 'user text' }
        };
        const agentMessage = {
            role: 'agent',
            content: {
                type: 'output',
                data: { answer: 'agent response' }
            }
        };

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [
                    {
                        id: 'msg-1',
                        seq: 1,
                        content: { t: 'encrypted', c: encryptContent(session, userMessage) },
                        localId: null,
                        createdAt: 1000,
                        updatedAt: 1000
                    },
                    {
                        id: 'msg-2',
                        seq: 2,
                        content: { t: 'encrypted', c: encryptContent(session, agentMessage) },
                        localId: null,
                        createdAt: 2000,
                        updatedAt: 2000
                    }
                ],
                hasMore: false
            }
        });

        await (client as any).fetchMessages();

        expect(onUserMessage).toHaveBeenCalledTimes(1);
        expect(onUserMessage).toHaveBeenCalledWith(userMessage);
        expect(onMessage).toHaveBeenCalledTimes(1);
        expect(onMessage).toHaveBeenCalledWith(agentMessage);
    });

    it('routes file events without logging sensitive names or refs', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onFileEvent = vi.fn();
        const sensitiveName = 'https://upload.example.test/image.png?token=secret';
        const sensitiveRef = 'sessions/test-session-id/attachments/secret-ref.enc?signature=secret';
        client.onFileEvent(onFileEvent);

        const fileMessage = {
            role: 'session',
            content: {
                type: 'session',
                data: {
                    id: 'file-event-1',
                    time: 1000,
                    role: 'user',
                    ev: {
                        t: 'file',
                        ref: sensitiveRef,
                        name: sensitiveName,
                        size: 42,
                        mimeType: 'image/png',
                    }
                }
            }
        };

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [
                    {
                        id: 'msg-1',
                        seq: 1,
                        content: { t: 'encrypted', c: encryptContent(session, fileMessage) },
                        localId: null,
                        createdAt: 1000,
                        updatedAt: 1000
                    }
                ],
                hasMore: false
            }
        });

        await (client as any).fetchMessages();

        expect(onFileEvent).toHaveBeenCalledWith(fileMessage);
        const debugOutput = JSON.stringify(vi.mocked(logger.debug).mock.calls);
        expect(debugOutput).not.toContain(sensitiveName);
        expect(debugOutput).not.toContain(sensitiveRef);
        expect(debugOutput).not.toContain('signature=secret');
    });

    it('applies file event socket updates directly without logging sensitive names or refs', () => {
        const client = new ApiSessionClient('fake-token', session);
        const onFileEvent = vi.fn();
        const sensitiveName = 'https://upload.example.test/image.png?token=socket-secret';
        const sensitiveRef = 'sessions/test-session-id/attachments/socket-secret-ref.enc?signature=socket-secret';
        client.onFileEvent(onFileEvent);

        (client as any).lastReceivedSeq = 1;
        const fileMessage = {
            role: 'session',
            content: {
                type: 'session',
                data: {
                    id: 'file-event-2',
                    time: 1000,
                    role: 'user',
                    ev: {
                        t: 'file',
                        ref: sensitiveRef,
                        name: sensitiveName,
                        size: 64,
                        mimeType: 'image/png',
                    }
                }
            }
        };

        emitSocketEvent('update', createNewMessageUpdate(2, encryptContent(session, fileMessage)));

        expect(onFileEvent).toHaveBeenCalledWith(fileMessage);
        expect((client as any).lastReceivedSeq).toBe(2);
        const debugOutput = JSON.stringify([
            ...vi.mocked(logger.debug).mock.calls,
            ...vi.mocked(logger.debugLargeJson).mock.calls,
        ]);
        expect(debugOutput).not.toContain(sensitiveName);
        expect(debugOutput).not.toContain(sensitiveRef);
        expect(debugOutput).not.toContain('socket-secret');
    });

    it('applies consecutive new-message updates directly (fast path)', () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);

        (client as any).lastReceivedSeq = 1;
        const userMessage = {
            role: 'user',
            content: { type: 'text', text: 'fast-path' }
        };

        emitSocketEvent('update', createNewMessageUpdate(2, encryptContent(session, userMessage)));

        expect(onUserMessage).toHaveBeenCalledTimes(1);
        expect(onUserMessage).toHaveBeenCalledWith(userMessage);
        expect((client as any).lastReceivedSeq).toBe(2);
        expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    it('preserves the persisted user local ID through the websocket fast path', () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);
        (client as any).lastReceivedSeq = 1;
        const userMessage = {
            role: 'user',
            content: { type: 'text', text: 'queued live' },
            meta: { deliveryMode: 'queue' },
        };

        emitSocketEvent(
            'update',
            createNewMessageUpdate(2, encryptContent(session, userMessage), 'queue-local-live'),
        );

        expect(onUserMessage).toHaveBeenCalledWith({
            ...userMessage,
            localKey: 'queue-local-live',
        });
        expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    it('invalidates receive sync and fetches on seq gap', async () => {
        const client = new ApiSessionClient('fake-token', session);
        (client as any).lastReceivedSeq = 1;

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [],
                hasMore: false
            }
        });

        emitSocketEvent('update', createNewMessageUpdate(3, encryptContent(session, {
            role: 'user',
            content: { type: 'text', text: 'gap' }
        })));

        await waitForCheck(() => {
            expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        });
        expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(1);
    });

    it('applies first live new-message update directly when lastReceivedSeq is 0', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);
        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [],
                hasMore: false
            }
        });

        const firstMessage = {
            role: 'user',
            content: { type: 'text', text: 'first' }
        };

        try {
            emitSocketEvent('update', createNewMessageUpdate(1, encryptContent(session, firstMessage)));

            expect(onUserMessage).toHaveBeenCalledTimes(1);
            expect(onUserMessage).toHaveBeenCalledWith(firstMessage);
            expect((client as any).lastReceivedSeq).toBe(1);
            expect(mockAxiosGet).not.toHaveBeenCalled();
        } finally {
            await client.close();
        }
    });

    it('invalidates receive sync for duplicate and stale seq values', async () => {
        const client = new ApiSessionClient('fake-token', session);
        (client as any).lastReceivedSeq = 5;

        mockAxiosGet.mockResolvedValue({
            data: {
                messages: [],
                hasMore: false
            }
        });

        emitSocketEvent('update', createNewMessageUpdate(5, encryptContent(session, {
            role: 'user',
            content: { type: 'text', text: 'duplicate' }
        })));
        emitSocketEvent('update', createNewMessageUpdate(4, encryptContent(session, {
            role: 'user',
            content: { type: 'text', text: 'stale' }
        })));

        await waitForCheck(() => {
            expect(mockAxiosGet).toHaveBeenCalledTimes(2);
        });
        expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(5);
        expect(mockAxiosGet.mock.calls[1][1].params.after_seq).toBe(5);
    });

    it('never moves the receive cursor from its own outbox flush', async () => {
        // The session's seq counter is shared, so a seq in our own POST
        // response says nothing about what we have consumed. Advancing the
        // receive cursor onto it steps over anything the app wrote in between.
        const client = new ApiSessionClient('fake-token', session);
        (client as any).lastReceivedSeq = 10;

        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-11', seq: 11, localId: 'l11', createdAt: 11, updatedAt: 11 }]
            }
        });

        client.sendCodexMessage({ type: 'newer' });
        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });
        expect((client as any).lastReceivedSeq).toBe(10);
    });

    it('routes an app message whose seq lost the race to our own send', async () => {
        // The app posts a prompt and takes seq 1; our own startup event takes
        // seq 2 and its POST response comes back first. Seq 1 must still be
        // delivered — this is the new-session first-prompt loss.
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);

        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-2', seq: 2, localId: 'l2', createdAt: 2, updatedAt: 2 }]
            }
        });

        client.sendSessionEvent({ type: 'ready' }, 'event-1');
        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const prompt = { role: 'user', content: { type: 'text', text: 'first prompt' } };
        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [
                    {
                        id: 'msg-1',
                        seq: 1,
                        content: { t: 'encrypted', c: encryptContent(session, prompt) },
                        localId: null,
                        createdAt: 1000,
                        updatedAt: 1000
                    }
                ],
                hasMore: false
            }
        });

        await (client as any).fetchMessages();

        // The catch-up has to start from what we have actually seen, not from
        // the seq our own send happened to be given.
        expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(0);
        expect(onUserMessage).toHaveBeenCalledWith(prompt);
    });

    it('flushOutbox tolerates missing response.data.messages and keeps the cursor unchanged', async () => {
        const client = new ApiSessionClient('fake-token', session);
        (client as any).lastReceivedSeq = 7;

        mockAxiosPost.mockResolvedValueOnce({
            data: {}
        });

        client.sendCodexMessage({ type: 'no-messages-field' });
        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        expect((client as any).lastReceivedSeq).toBe(7);
        expect((client as any).pendingOutbox).toHaveLength(0);
    });

    it('triggers receive catch-up fetch on socket reconnect', async () => {
        new ApiSessionClient('fake-token', session);

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [],
                hasMore: false
            }
        });

        emitSocketEvent('connect');

        await waitForCheck(() => {
            expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        });
        expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(0);
    });

    it('stops send and receive sync loops on close', async () => {
        const client = new ApiSessionClient('fake-token', session);
        await client.close();

        mockAxiosGet.mockResolvedValue({
            data: {
                messages: [],
                hasMore: false
            }
        });
        mockAxiosPost.mockResolvedValue({
            data: {
                messages: []
            }
        });

        emitSocketEvent('update', createNewMessageUpdate(1, encryptContent(session, {
            role: 'user',
            content: { type: 'text', text: 'after-close' }
        })));
        client.sendCodexMessage({ type: 'after-close-send' });

        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(mockSocket.close).toHaveBeenCalledTimes(1);
        expect(mockAxiosGet).not.toHaveBeenCalled();
        expect(mockAxiosPost).not.toHaveBeenCalled();
    });
});
