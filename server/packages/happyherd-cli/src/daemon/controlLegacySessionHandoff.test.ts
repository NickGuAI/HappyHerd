import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createDaemonControlServer } from './controlServer';
import { createLegacySessionRegistrationAdmission } from './legacySessionRegistration';
import { machineBootTimeMs } from './sessionLiveness';
import { clearDaemonState, clearLegacyDaemonState, readDaemonState, writeDaemonState, writeLegacyDaemonState } from '@/persistence';
import type { PersistedSession } from '@/persistence';

const config = vi.hoisted(() => ({ daemonStateFile: '', legacyDaemonStateFile: '', daemonLockFile: '' }));
vi.mock('@/configuration', () => ({ configuration: config }));
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn() } }));

// Verbatim from the CLI built at 6d688a2b2 (HappyHerd 1.2.5, the last release
// without daemon control tokens): dist/types-CxX5ZFnk.mjs:4807-4818 and
// dist/index-BfA3dKpQ.mjs:3679-3793, 3887-3889, 3946-3958 and 3983-4024
// (`pnpm --filter @happyherd/cli build`).
const fixture = fileURLToPath(new URL('./fixtures/legacy-session-registration-happyherd-1.2.5.txt', import.meta.url));

// A session host process running that registration code.
const sessionHost = `
const { existsSync, readFileSync } = require('node:fs');
const { readFile } = require('node:fs/promises');
const { runInNewContext } = require('node:vm');
const [fixture, stateFile, sessionId, encryptionKey] = process.argv.slice(1);
const legacy = runInNewContext(readFileSync(fixture, 'utf8') + ';({ notifyDaemonSessionStarted })', {
  configuration: { daemonStateFile: stateFile }, existsSync, readFile$1: readFile, console,
  logger: { debug() {} }, process, fetch, AbortSignal, setTimeout, Date,
  // 1.2.5 checks for a new daemon every 5 s; check faster to keep the test short.
  setInterval: (fn) => setInterval(fn, 100),
});
const metadata = { path: '/srv', host: 'fixture', hostPid: process.pid, homeDir: '/home', happyHomeDir: '/home/.happyherd',
  happyLibDir: '/lib', happyToolsDir: '/tools', flavor: 'codex' };
legacy.notifyDaemonSessionStarted(sessionId, metadata, {
  encryptionKey, encryptionVariant: 'dataKey', seq: 1, metadataVersion: 1, agentStateVersion: 1,
});
setInterval(() => {}, 1000); // The provider keeps running.
`;

const sessionId = 'session-started-by-1.2.5';
const encryptionKey = Buffer.alloc(32, 9).toString('base64');
let dir: string;
let host: ChildProcess | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'happyherd-legacy-handoff-'));
  config.daemonStateFile = join(dir, 'daemon.control.json');
  config.legacyDaemonStateFile = join(dir, 'daemon.state.json');
  config.daemonLockFile = join(dir, 'daemon.state.json.lock');
});
afterEach(() => {
  host?.kill('SIGKILL');
  host = undefined;
  rmSync(dir, { recursive: true, force: true });
});

it('keeps a session started by the 1.2.5 CLI tracked after the daemon restarts with control tokens', { timeout: 30_000 }, async () => {
  // The 1.2.5 daemon: tokenless, found through daemon.state.json.
  const oldRegistrations: unknown[] = [];
  const oldDaemon = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      if (request.url === '/session-started') oldRegistrations.push(JSON.parse(body));
      response.setHeader('content-type', 'application/json');
      response.end('{"status":"ok"}');
    });
  });
  oldDaemon.listen(0, '127.0.0.1');
  await once(oldDaemon, 'listening');
  writeFileSync(config.legacyDaemonStateFile, JSON.stringify({
    pid: process.pid, httpPort: (oldDaemon.address() as AddressInfo).port,
    startTime: 'old', startedWithCliVersion: '1.2.5', instanceId: 'old-daemon',
  }));

  host = spawn(process.execPath, ['-e', sessionHost, fixture, config.legacyDaemonStateFile, sessionId, encryptionKey], { stdio: 'ignore' });
  await vi.waitFor(() => expect(oldRegistrations).toHaveLength(1), { timeout: 10_000 });
  const hostPid = host.pid!;
  // What the old daemon stored for this session during this boot.
  const stored: PersistedSession = {
    encryptionKey, encryptionVariant: 'dataKey', seq: 1, metadataVersion: 1, agentStateVersion: 1, savedAt: Date.now(),
    metadata: { path: '/srv', host: 'fixture', hostPid, homeDir: '/home', happyHomeDir: '/home/.happyherd', happyLibDir: '/lib', happyToolsDir: '/tools' },
  };

  // Stop the old daemon: it removes its state file; the session keeps running.
  await new Promise((resolve) => oldDaemon.close(resolve));
  rmSync(config.legacyDaemonStateFile);
  // `ps` dates a process to the second; let the host predate the new daemon.
  await new Promise((resolve) => setTimeout(resolve, 2000));

  // Start the new daemon over the stored sessions.
  const webhook = vi.fn();
  let open = true;
  const admit = createLegacySessionRegistrationAdmission({
    storedSessions: { [sessionId]: stored }, bootTimeMs: machineBootTimeMs(os.uptime(), Date.now()), daemonStartedAtMs: Date.now(),
    isOpen: () => open,
  });
  const admitSpy = vi.fn(admit!);
  const server = createDaemonControlServer({
    getChildren: () => [], stopSession: vi.fn(), spawnSession: vi.fn(), sideChat: vi.fn(), onProviderLimited: vi.fn(),
    automations: {} as any, requestShutdown: vi.fn(), onHappyHerdSessionWebhook: webhook, admitLegacySessionRegistration: admitSpy,
  });
  try {
    const address = await server.app.listen({ port: 0, host: '127.0.0.1' });
    const state = {
      pid: process.pid, httpPort: Number(new URL(address).port), startTime: 'new',
      startedWithCliVersion: '1.2.5', instanceId: 'new-daemon', controlToken: server.controlToken,
    };
    writeDaemonState(state);
    writeLegacyDaemonState(state);

    // The 1.2.5 session finds the new daemon and re-registers without a token.
    await vi.waitFor(() => expect(webhook).toHaveBeenCalledWith(
      sessionId, expect.objectContaining({ hostPid }), expect.objectContaining({ encryptionVariant: 'dataKey' }), undefined, undefined,
    ), { timeout: 10_000 });
    expect(admitSpy).toHaveResolvedWith(true);

    // The legacy file never carries the token; new CLIs keep the authenticated file.
    expect(JSON.parse(readFileSync(config.legacyDaemonStateFile, 'utf8'))).not.toHaveProperty('controlToken');
    expect((await stat(config.legacyDaemonStateFile)).mtimeMs).toBe(0);
    await expect(readDaemonState()).resolves.toMatchObject({ controlToken: server.controlToken });

    // Without a token, nothing else gets through.
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${address}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    const registration = { sessionId, metadata: { ...stored.metadata }, encryption: {
      encryptionKey, encryptionVariant: 'dataKey', seq: 1, metadataVersion: 1, agentStateVersion: 1,
    } };
    webhook.mockClear();
    for (const [path, body] of [['/list', {}], ['/stop', {}], ['/stop-session', { sessionId }],
      ['/session-send', { sessionId, messageId: 'm', text: 't' }]] as const) {
      expect((await post(path, body)).status).toBe(401);
    }
    expect((await post('/session-started', { ...registration, sessionId: 'not-stored' })).status).toBe(401);
    expect((await post('/session-started', { ...registration, encryption: {
      ...registration.encryption, encryptionKey: Buffer.alloc(32, 1).toString('base64'),
    } })).status).toBe(401);
    expect((await post('/session-started', { ...registration, encryption: undefined })).status).toBe(401);
    admitSpy.mockClear();
    expect((await post('/session-started', registration, { Authorization: 'Bearer wrong' })).status).toBe(401);
    expect(admitSpy).not.toHaveBeenCalled();
    expect(webhook).not.toHaveBeenCalled();

    // A 1.2.5 CLI that cannot stop this daemon does not force-kill it either.
    const signals: unknown[] = [];
    const oldCli = runInNewContext(readFileSync(fixture, 'utf8') + ';({ stopDaemon })', {
      configuration: { daemonStateFile: config.legacyDaemonStateFile }, existsSync, readFile$1: readFile, stat, console,
      logger: { debug() {} }, fetch, AbortSignal, setTimeout, Date, setInterval,
      process: { env: {}, kill: (_pid: number, signal: unknown) => { if (signal !== 0) signals.push(signal); return true; } },
      readProcessIdentity: async () => ({
        status: 'process', commandLine: 'node happyherd daemon start-sync', earliestStartMs: Date.now() - 60_000,
      }),
    });
    await oldCli.stopDaemon();
    expect(signals).toEqual([]);
    // Counterfactual: dated like an ordinary write, the same file lets it SIGKILL.
    const legacyFileTime = (await stat(config.legacyDaemonStateFile)).mtime;
    utimesSync(config.legacyDaemonStateFile, new Date(), new Date());
    await oldCli.stopDaemon();
    expect(signals).toEqual(['SIGKILL']);
    utimesSync(config.legacyDaemonStateFile, legacyFileTime, legacyFileTime);

    // The window closes: a valid registration is refused and the file goes away.
    open = false;
    expect((await post('/session-started', registration)).status).toBe(401);
    clearLegacyDaemonState({ pid: process.pid, instanceId: 'another-daemon' });
    expect(existsSync(config.legacyDaemonStateFile)).toBe(true);
    clearLegacyDaemonState({ pid: process.pid, instanceId: 'new-daemon' });
    expect(existsSync(config.legacyDaemonStateFile)).toBe(false);
    writeLegacyDaemonState(state);

    // Stopping removes both files.
    await clearDaemonState({ pid: process.pid, instanceId: 'new-daemon' });
    expect(existsSync(config.legacyDaemonStateFile)).toBe(false);
    expect(existsSync(config.daemonStateFile)).toBe(false);
  } finally {
    await server.app.close();
  }
});
