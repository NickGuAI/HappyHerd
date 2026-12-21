import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, rmSync, utimesSync, writeFileSync } from 'node:fs';

const mocks = vi.hoisted(() => ({ read: vi.fn(), identity: vi.fn() }));
vi.mock('@/persistence', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/persistence')>(), readDaemonState: mocks.read,
}));
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn() } }));
vi.mock('./processStatus', () => ({ readProcessIdentity: mocks.identity }));
import { configuration } from '@/configuration';
import { checkIfDaemonRunningAndCleanupStaleState } from './controlClient';
import type { DaemonReadinessObservation } from './startupReadiness';

const writtenAt = Date.UTC(2026, 10, 21, 23, 3, 0);
const commandLine = 'node /opt/happyherd/dist/index.mjs daemon start-sync';
const live = { pid: 4321, httpPort: 39001, instanceId: 'recorded-daemon', startTime: 'fixture', controlToken: '1'.repeat(64) };
const failedProbes = ['timeout', '401', '404', 'invalid-body', 'malformed-json', 'refused', 'direct-refused', '500', 'network'] as const;
const cases: Array<{
  name: string; outcome: string; identity?: 'daemon' | 'other' | 'later' | 'absent' | 'unavailable';
  ready: boolean; reason: DaemonReadinessObservation['reason']; cleanup: boolean;
}> = [
  { name: 'unavailable state', outcome: 'no-state', ready: false, reason: 'state-unavailable', cleanup: false },
  { name: 'exited process', outcome: 'exited', ready: false, reason: 'process-check-failed', cleanup: true },
  { name: 'authenticated response', outcome: 'ok', ready: true, reason: 'http-ok', cleanup: false },
  ...failedProbes.flatMap(outcome => [
    { name: `${outcome} with matching live owner`, outcome, identity: 'daemon' as const, ready: true, reason: 'accepted-after-http-request-failed' as const, cleanup: false },
    { name: `${outcome} with unverified owner`, outcome, identity: 'unavailable' as const, ready: true, reason: 'accepted-without-process-identity' as const, cleanup: false },
    ...(['other', 'later', 'absent'] as const).map(identity => ({ name: `${outcome} with ${identity} owner`, outcome, identity, ready: false, reason: 'http-request-failed' as const, cleanup: true })),
  ]),
];

beforeEach(() => {
  mocks.read.mockReset().mockResolvedValue(live);
  mocks.identity.mockReset();
  writeFileSync(configuration.daemonStateFile, JSON.stringify(live));
  writeFileSync(configuration.daemonLockFile, String(live.pid));
  utimesSync(configuration.daemonStateFile, new Date(writtenAt), new Date(writtenAt));
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals();
  rmSync(configuration.daemonStateFile, { force: true });
  rmSync(configuration.daemonLockFile, { force: true });
});

it.each(cases)('$name reports the result without exposing state or changing it through observers', async row => {
  if (row.outcome === 'no-state') mocks.read.mockResolvedValue(null);
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
    if (row.outcome === 'exited') throw Object.assign(new Error('exited'), { code: 'ESRCH' });
    return true;
  });
  if (row.identity) mocks.identity.mockResolvedValue(
    row.identity === 'absent' || row.identity === 'unavailable' ? { status: row.identity } : {
      status: 'process', commandLine: row.identity === 'other' ? '/usr/sbin/sshd -D' : commandLine,
      earliestStartMs: writtenAt + (row.identity === 'later' ? 60_000 : -60_000),
    },
  );
  const fetch = vi.fn(async () => {
    if (row.outcome === 'timeout') throw new DOMException('private timeout detail', 'TimeoutError');
    if (row.outcome === 'refused') throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    if (row.outcome === 'direct-refused') throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    if (row.outcome === 'network') throw new Error('private network detail');
    if (row.outcome === 'malformed-json') return new Response('{');
    return Response.json(row.outcome === 'invalid-body' ? {} : { children: [] }, {
      status: /^\d+$/.test(row.outcome) ? Number(row.outcome) : 200,
    });
  });
  vi.stubGlobal('fetch', fetch);
  const observed: DaemonReadinessObservation[] = [];
  expect(await checkIfDaemonRunningAndCleanupStaleState(value => {
    observed.push(value); throw new Error('observer is not authoritative');
  })).toBe(row.ready);
  expect(observed).toEqual([{ reason: row.reason, ready: row.ready }]);
  expect(JSON.stringify(observed)).not.toContain(live.controlToken);
  expect(kill.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
  expect(mocks.identity).toHaveBeenCalledTimes(row.identity ? 1 : 0);
  expect(existsSync(configuration.daemonStateFile)).toBe(!row.cleanup);
  expect(existsSync(configuration.daemonLockFile)).toBe(!row.cleanup);
  if (fetch.mock.calls.length) expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:39001/list', expect.objectContaining({
    redirect: 'error', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${live.controlToken}` },
  }));
});

it.each([
  { pid: 9876 }, { httpPort: 39002 }, { startTime: 'replacement' },
  { controlToken: '2'.repeat(64) }, { instanceId: 'replacement' },
])('does not clear a replacement owner after positive stale evidence: %j', async replacement => {
  const next = { ...live, ...replacement };
  mocks.read.mockResolvedValueOnce(live).mockResolvedValue(next);
  mocks.identity.mockResolvedValue({ status: 'absent' });
  vi.spyOn(process, 'kill').mockReturnValue(true);
  vi.stubGlobal('fetch', vi.fn(async () => {
    writeFileSync(configuration.daemonStateFile, JSON.stringify(next));
    writeFileSync(configuration.daemonLockFile, String(next.pid));
    return Response.json({}, { status: 401 });
  }));
  expect(await checkIfDaemonRunningAndCleanupStaleState()).toBe(false);
  expect(existsSync(configuration.daemonStateFile)).toBe(true);
  expect(existsSync(configuration.daemonLockFile)).toBe(true);
});

it('preserves the original rejected state read and does not probe or notify', async () => {
  const original = new Error('original read failure');
  mocks.read.mockRejectedValue(original);
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
  const observer = vi.fn();
  await expect(checkIfDaemonRunningAndCleanupStaleState(observer)).rejects.toBe(original);
  expect(kill).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled(); expect(observer).not.toHaveBeenCalled();
});
