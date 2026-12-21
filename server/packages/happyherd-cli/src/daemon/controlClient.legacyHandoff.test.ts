import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), acquireLock: vi.fn() }));
vi.mock('@/utils/spawnHappyHerdCLI', () => ({ spawnHappyHerdCLI: mocks.spawn }));
vi.mock('@/ui/logger', () => ({ logger: {
  debug: vi.fn(), debugLargeJson: vi.fn(), info: vi.fn(), warn: vi.fn(), logFilePath: '/tmp/legacy-handoff-test.log',
} }));
vi.mock('@/persistence', async importOriginal => ({
  ...await importOriginal<typeof import('@/persistence')>(), acquireDaemonLock: mocks.acquireLock,
}));

import { configuration } from '@/configuration';
import * as processStatus from './processStatus';
import { checkIfDaemonRunningAndCleanupStaleState, isDaemonRunningCurrentlyInstalledHappyHerdVersion } from './controlClient';
import { ensureDaemonRunning } from './ensureDaemonRunning';
import { startDaemon } from './run';

// Verbatim HappyHerd 1.2.5 /stop route at baseline 6d688a2b2d95bbe236fec2fef801611a0c87ebc0,
// server/packages/happyherd-cli/src/daemon/controlServer.ts. That server has no /status route;
// configuration.ts uses daemon.state.json, and its persisted state has no controlToken.
const stopRoute = readFileSync(new URL('./fixtures/legacy-stop-route-happyherd-1.2.5.txt', import.meta.url), 'utf8');
type Outcome = 'confirmed' | 'refused' | '401' | 'timeout' | 'unconfirmed-exit' | 'successor';
type Fixture = { child: ChildProcess; pid: number; port: number; shutdown: Promise<void> };
const children: ChildProcess[] = [];
const atSuccessor = new Error('fixture reached successor startup');

async function fixture(outcome: Outcome): Promise<Fixture> {
  // A real disposable process owns the old listener. Its shutdown callback is
  // deliberately held so the test can distinguish an HTTP ack from actual exit.
  const source = `
    let stop;
    require('node:vm').runInNewContext(${JSON.stringify(stopRoute)}, {
      typed: { post: (_path, _schema, handler) => { stop = handler; } },
      z: { object() {}, string() {} }, logger: { debug() {} }, setTimeout,
      requestShutdown: () => process.send({ type: 'shutdown' }),
    });
    const outcome = ${JSON.stringify(outcome)};
    require('node:http').createServer(async (req, res) => {
      if (outcome === 'successor' && req.url === '/list') {
        res.end(JSON.stringify({ children: [] })); return;
      }
      if (req.url !== '/stop') { res.statusCode = 404; res.end('{}'); return; }
      if (outcome === 'refused') { req.socket.destroy(); return; }
      if (outcome === 'timeout') return;
      if (outcome === '401') { res.statusCode = 401; res.end('{}'); return; }
      res.end(JSON.stringify(await stop()));
    }).listen(0, '127.0.0.1', function () { process.send({ type: 'ready', port: this.address().port }); });
    process.on('message', msg => { if (msg === 'exit') process.exit(0); });
  `;
  const child = spawn(process.execPath, ['-e', source, 'daemon', 'start-sync'], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  children.push(child);
  let shutdown!: () => void;
  const stopped = new Promise<void>(resolve => { shutdown = resolve; });
  const port = await new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.on('message', (message: { type: string; port?: number }) => {
      if (message.type === 'ready') resolve(message.port!);
      if (message.type === 'shutdown') shutdown();
    });
  });
  return { child, pid: child.pid!, port, shutdown: stopped };
}

async function exitFixture(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.send('exit');
  await exited;
}

beforeEach(() => {
  vi.resetAllMocks();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(200));
  vi.spyOn(process, 'on').mockImplementation((() => process) as typeof process.on);
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`process.exit(${code})`); }) as never);
});

afterEach(async () => {
  // Test-owned processes exit cooperatively over IPC; no signal fallback.
  await Promise.all(children.splice(0).map(exitFixture));
  vi.restoreAllMocks();
  for (const path of [configuration.daemonStateFile, configuration.legacyDaemonStateFile, configuration.daemonLockFile]) {
    rmSync(path, { force: true });
  }
});

describe.each(['start', 'ensure'] as const)('same-version tokenless 1.2.5 owner at %s boundary', boundary => {
  it.each([false, true].flatMap(unverified =>
    (['confirmed', 'refused', '401', 'timeout', 'unconfirmed-exit'] as const).map(outcome => ({ unverified, outcome })),
  ))('$outcome handoff (unverified=$unverified)', { timeout: 15_000 }, async ({ unverified, outcome }) => {
    expect(configuration.currentCliVersion).toBe('1.2.5');
    const old = await fixture(outcome);
    const oldState = JSON.stringify({ pid: old.pid, httpPort: old.port, startTime: new Date().toISOString(),
      startedWithCliVersion: '1.2.5', instanceId: 'baseline-owner' });
    writeFileSync(configuration.legacyDaemonStateFile, oldState);
    writeFileSync(configuration.daemonLockFile, String(old.pid));
    if (unverified) vi.spyOn(processStatus, 'readProcessIdentity').mockResolvedValue({ status: 'unavailable' });
    const kill = vi.spyOn(process, 'kill');
    const retained = () => {
      expect(readFileSync(configuration.legacyDaemonStateFile, 'utf8')).toBe(oldState);
      expect(readFileSync(configuration.daemonLockFile, 'utf8')).toBe(String(old.pid));
      expect(existsSync(configuration.daemonStateFile)).toBe(false);
    };

    const observed = vi.fn();
    expect(await checkIfDaemonRunningAndCleanupStaleState(observed)).toBe(false);
    expect(observed).toHaveBeenCalledWith({ ready: false, reason: 'http-request-failed' });
    expect(await isDaemonRunningCurrentlyInstalledHappyHerdVersion()).toBe(false);
    retained(); // A /status 404 must not clear either ownership file.

    let successor: Fixture | undefined;
    mocks.acquireLock.mockImplementation(async () => {
      // Intercept before real daemon initialization, credentials or service access.
      expect(outcome).toBe('confirmed');
      expect(old.child.exitCode).toBe(0);
      expect(() => process.kill(old.pid, 0)).toThrow();
      successor = await fixture('successor');
      writeFileSync(configuration.daemonStateFile, JSON.stringify({ pid: successor.pid, httpPort: successor.port,
        startTime: new Date().toISOString(), startedWithCliVersion: '1.2.5', controlToken: '1'.repeat(64) }));
      writeFileSync(configuration.daemonLockFile, String(successor.pid));
      throw atSuccessor;
    });
    let handoff!: Promise<unknown>;
    mocks.spawn.mockImplementation(() => {
      handoff = startDaemon().catch(error => error);
      return { unref: vi.fn() };
    });
    const operation = boundary === 'start'
      ? (handoff = startDaemon().catch(error => error))
      : ensureDaemonRunning();

    if (outcome === 'confirmed') {
      await old.shutdown; // Baseline route acknowledged /stop; process still owns state.
      retained();
      expect(mocks.acquireLock).not.toHaveBeenCalled();
      expect(successor).toBeUndefined();
      expect(old.child.exitCode).toBeNull();
      await exitFixture(old.child);
    }
    await operation;
    const result = await handoff;
    expect(kill.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
    expect(mocks.spawn).toHaveBeenCalledTimes(boundary === 'ensure' ? 1 : 0);
    if (outcome === 'confirmed') {
      expect(result).toBe(atSuccessor);
      expect(mocks.acquireLock).toHaveBeenCalledOnce();
      expect(successor).toBeDefined();
      expect(old.child.signalCode).toBeNull();
      await ensureDaemonRunning();
      expect(mocks.spawn).toHaveBeenCalledTimes(boundary === 'ensure' ? 1 : 0);
      expect(mocks.acquireLock).toHaveBeenCalledOnce();
    } else {
      expect(result).toBeInstanceOf(Error);
      expect((result as Error).message).toMatch(/confirm/);
      expect(mocks.acquireLock).not.toHaveBeenCalled();
      expect(successor).toBeUndefined();
      expect(old.child.exitCode).toBeNull();
      expect(old.child.signalCode).toBeNull();
      retained();
    }
  });
});
