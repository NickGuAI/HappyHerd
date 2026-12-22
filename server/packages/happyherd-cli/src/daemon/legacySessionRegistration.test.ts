import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PersistedSession } from '@/persistence';
import { createLegacySessionRegistrationAdmission } from './legacySessionRegistration';

const identity = vi.hoisted(() => vi.fn());
vi.mock('./processStatus', () => ({ readProcessIdentity: identity }));

const daemonStartedAtMs = 1_000_000;
const bootTimeMs = 500_000;
const key = Buffer.alloc(32, 7).toString('base64');
const stored = (savedAt: number, encryptionKey = key): PersistedSession => ({
  encryptionKey, encryptionVariant: 'dataKey', seq: 1, metadataVersion: 1, agentStateVersion: 1, savedAt,
  metadata: { path: '/srv', host: 'host', homeDir: '/home', happyHomeDir: '/home/.happyherd', happyLibDir: '/lib', happyToolsDir: '/tools' },
});
let open = true;
const admission = (sessions: Record<string, PersistedSession> = { live: stored(bootTimeMs + 1) }) =>
  createLegacySessionRegistrationAdmission({ storedSessions: sessions, bootTimeMs, daemonStartedAtMs, isOpen: () => open });
// A live process of this user, standing in for a session host.
let host: ChildProcess;
const registration = (overrides: Record<string, unknown> = {}) => ({
  sessionId: 'live', metadata: { hostPid: host.pid }, encryption: { encryptionKey: key }, ...overrides,
});

beforeAll(() => { host = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); });
afterAll(() => { host.kill('SIGKILL'); });
beforeEach(() => {
  open = true;
  identity.mockReset().mockResolvedValue({
    status: 'process', commandLine: 'node happyherd codex', earliestStartMs: daemonStartedAtMs - 1000,
  });
});

describe('tokenless registration from a session started by an older CLI', () => {
  it('admits nothing when no stored session can still be running', () => {
    expect(admission({})).toBeUndefined();
    expect(admission({ earlier: stored(bootTimeMs - 1) })).toBeUndefined();
  });

  it('admits a stored session that proves its key from a live process of this user started before the daemon', async () => {
    await expect(admission()!(registration())).resolves.toBe(true);
    expect(identity).toHaveBeenCalledWith(host.pid);
  });

  it('refuses everything once the window closes', async () => {
    const admit = admission()!;
    open = false;
    await expect(admit(registration())).resolves.toBe(false);
  });

  it.each([
    ['a session not stored before the daemon started', { sessionId: 'unknown' }],
    ['a different key of the same length', { encryption: { encryptionKey: Buffer.alloc(32, 8).toString('base64') } }],
    ['a shorter key', { encryption: { encryptionKey: Buffer.alloc(16, 7).toString('base64') } }],
    ['no key', { encryption: undefined }],
    ['no host process', { metadata: {} }],
    ['a non-numeric host process', { metadata: { hostPid: String(process.pid) } }],
    ['an exited process', { metadata: { hostPid: spawnSync(process.execPath, ['-e', '']).pid } }],
    ['the daemon itself', { metadata: { hostPid: process.pid } }],
  ])('refuses %s', async (_label, overrides) => {
    await expect(admission()!(registration(overrides))).resolves.toBe(false);
  });

  it('refuses a process another user owns', async () => {
    if (process.getuid?.() === 0) return; // root may signal every process.
    await expect(admission()!(registration({ metadata: { hostPid: 1 } }))).resolves.toBe(false);
    expect(identity).not.toHaveBeenCalled();
  });

  it.each([
    ['started after the daemon', { status: 'process', commandLine: 'x', earliestStartMs: daemonStartedAtMs - 999 }],
    ['that ps cannot read', { status: 'unavailable' }],
    ['that ps cannot find', { status: 'absent' }],
  ])('refuses a process %s', async (_label, observed) => {
    identity.mockResolvedValue(observed);
    await expect(admission()!(registration())).resolves.toBe(false);
  });
});
