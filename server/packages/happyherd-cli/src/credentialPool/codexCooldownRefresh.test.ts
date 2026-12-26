import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configuration } from '@/configuration';
import { ProviderAccountWaits } from '@/daemon/providerAccountWaits';
import { logger } from '@/ui/logger';
import {
  CodexCooldownRefresher,
  COOLDOWN_CHECK_INTERVAL_MS,
  COOLDOWN_READ_INTERVAL_MS,
  COOLDOWN_READ_MAX_INTERVAL_MS,
  readManagedCodexCooldown,
} from './codexCooldownRefresh';
import {
  credentialAccountEnvironment,
  listCredentialAccounts,
  markCredentialAccountLimited,
  removeCredentialAccount,
  selectCredentialAccount,
  upsertCredentialAccount,
  type CredentialPoolPaths,
} from './store';
import type { CredentialAccount } from './types';

vi.mock('@/ui/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), debugLargeJson: vi.fn() },
}));

const START = 1_800_000_000_000;
const HOUR = 60 * 60_000;

async function addCodexAccount(paths: CredentialPoolPaths, name: string, limitedUntil: number | null, auth: unknown = {
  tokens: { access_token: 'access-secret', refresh_token: 'refresh-secret', account_id: 'chatgpt-fixture' },
}, now = START): Promise<CredentialAccount> {
  const home = join(paths.accountsDir, 'codex', name);
  await mkdir(home, { recursive: true });
  await writeFile(join(home, 'auth.json'), JSON.stringify(auth), { mode: 0o600 });
  return upsertCredentialAccount({
    provider: 'codex', name, credential: { type: 'auth-file', path: join(home, 'auth.json') }, limitedUntil,
  }, { paths, now });
}

describe('CodexCooldownRefresher', () => {
  let root: string;
  let paths: CredentialPoolPaths;
  let read: ReturnType<typeof vi.fn<typeof readManagedCodexCooldown>>;
  let onChanged: ReturnType<typeof vi.fn<() => void>>;
  let refresher: CodexCooldownRefresher;

  const account = async (name = 'one') => (
    (await listCredentialAccounts('codex', paths)).accounts.find((candidate) => candidate.name === name)
  );
  /** Move to the next time the account may be read, then run one pass. */
  const checkAfter = async (elapsedMs: number) => {
    vi.setSystemTime(Date.now() + elapsedMs);
    await refresher.check();
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    root = await mkdtemp(join(tmpdir(), 'codex-cooldown-'));
    paths = { stateFile: join(root, 'pool.json'), accountsDir: join(root, 'accounts') };
    vi.useFakeTimers({ toFake: ['Date'], now: START });
    read = vi.fn<typeof readManagedCodexCooldown>(async () => ({ type: 'usable' }));
    onChanged = vi.fn<() => void>();
    refresher = new CodexCooldownRefresher({ environment: { CODEX_HOME: '/fixture' }, onChanged, paths, read });
  });

  afterEach(async () => {
    await refresher.dispose();
    vi.useRealTimers();
    await rm(root, { recursive: true, force: true });
  });

  it('clears a stale cooldown and continues the waiting session', async () => {
    await addCodexAccount(paths, 'one', START + 5 * HOUR);
    const recover = vi.fn(async () => 'accepted' as const);
    const waits = new ProviderAccountWaits(join(root, 'waits.json'), {
      isStored: () => true,
      select: (provider) => selectCredentialAccount(provider, { paths }),
      recover,
      onError: (error) => { throw error; },
    });
    onChanged.mockImplementation(() => waits.changed('codex'));
    waits.add({ sessionId: 'session', provider: 'codex', account: 'one', incidentId: 'incident', limitedUntil: START + 5 * HOUR });
    waits.stopped('session');
    await waits.look('session');
    expect(recover).not.toHaveBeenCalled();

    await checkAfter(COOLDOWN_READ_INTERVAL_MS);

    expect((await account())?.limitedUntil).toBeNull();
    await vi.waitFor(() => expect(recover).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(waits.has('session')).toBe(false));
    waits.dispose();
  });

  it.each([
    ['earlier', START + HOUR],
    ['later', START + 9 * HOUR],
  ])('moves a confirmed cooldown to the %s reported reset and re-arms waits', async (_label, reset) => {
    await addCodexAccount(paths, 'one', START + 5 * HOUR);
    read.mockResolvedValue({ type: 'limited', limitedUntil: reset });

    await checkAfter(COOLDOWN_READ_INTERVAL_MS);
    expect((await account())?.limitedUntil).toBe(reset);
    expect(onChanged).toHaveBeenCalledOnce();

    // The same answer again changes nothing and wakes nobody.
    const saved = await readFile(paths.stateFile, 'utf8');
    await checkAfter(COOLDOWN_READ_INTERVAL_MS);
    expect(read).toHaveBeenCalledTimes(2);
    expect(await readFile(paths.stateFile, 'utf8')).toBe(saved);
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it.each([
    ['still limited without a reset time', { type: 'limited', limitedUntil: null }],
    ['no answer about ordinary usage', { type: 'unknown' }],
  ] as const)('keeps the saved cooldown for %s', async (_label, reading) => {
    await addCodexAccount(paths, 'one', START + 5 * HOUR);
    read.mockResolvedValue(reading);
    await checkAfter(COOLDOWN_READ_INTERVAL_MS);
    expect(read).toHaveBeenCalledOnce();
    expect((await account())?.limitedUntil).toBe(START + 5 * HOUR);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('discards a reading when the account signed in again, was limited again, or was removed meanwhile', async () => {
    const mutations: Array<[string, () => Promise<unknown>, number | null | undefined]> = [
      ['signed-in', () => addCodexAccount(paths, 'signed-in', START + 7 * HOUR), START + 7 * HOUR],
      ['relimited', () => markCredentialAccountLimited('codex', 'relimited', START + 5 * HOUR, { paths, now: Date.now() }), START + 5 * HOUR],
      ['removed', () => removeCredentialAccount('codex', 'removed', paths), undefined],
    ];
    for (const [name] of mutations) await addCodexAccount(paths, name, START + 5 * HOUR);
    const pending = [...mutations];
    read.mockImplementation(async () => {
      await pending.shift()![1]();
      return { type: 'usable' };
    });

    await checkAfter(COOLDOWN_READ_INTERVAL_MS);

    expect(read).toHaveBeenCalledTimes(3);
    for (const [name, , limitedUntil] of mutations) expect((await account(name))?.limitedUntil).toBe(limitedUntil);
    expect((await account('signed-in'))?.credentialVersion).toBe(2);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('starts no read without an active Codex cooldown', async () => {
    await refresher.check();
    await addCodexAccount(paths, 'usable', null);
    await addCodexAccount(paths, 'expired', START + 1);
    await upsertCredentialAccount({
      provider: 'claude', name: 'limited', credential: { type: 'oauth-token', token: 'claude-secret' }, limitedUntil: START + 9 * HOUR,
    }, { paths, now: START });
    await checkAfter(COOLDOWN_READ_INTERVAL_MS);
    await checkAfter(HOUR);
    expect(read).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('gives a new cooldown time, backs off after failures, and recovers', async () => {
    await addCodexAccount(paths, 'one', START + 90 * HOUR);
    read.mockRejectedValue(new Error('body={"email":"private@example.com","token":"access-secret"}'));
    await checkAfter(COOLDOWN_READ_INTERVAL_MS - 1);
    expect(read).not.toHaveBeenCalled();
    await checkAfter(1);
    expect(read).toHaveBeenCalledTimes(1);

    let expected = 1;
    for (const wait of [10, 20, 40, 60, 60].map((minutes) => minutes * 60_000)) {
      expect(wait).toBeLessThanOrEqual(COOLDOWN_READ_MAX_INTERVAL_MS);
      await checkAfter(wait - 1);
      expect(read).toHaveBeenCalledTimes(expected);
      await checkAfter(1);
      expect(read).toHaveBeenCalledTimes(++expected);
    }
    expect((await account())?.limitedUntil).toBe(START + 90 * HOUR);
    const logged = JSON.stringify([logger.debug, logger.info, logger.warn].map((log) => vi.mocked(log).mock.calls));
    expect(logged).toContain('limits: Error');
    expect(logged).not.toMatch(/private@example\.com|access-secret|refresh-secret/);

    read.mockResolvedValue({ type: 'limited', limitedUntil: START + 91 * HOUR });
    await checkAfter(COOLDOWN_READ_MAX_INTERVAL_MS);
    await checkAfter(COOLDOWN_READ_INTERVAL_MS);
    expect(read).toHaveBeenCalledTimes(expected + 2);
  });

  it('does not clear a repeated limit again until Codex confirms one', async () => {
    const relimit = () => markCredentialAccountLimited('codex', 'one', START + 90 * HOUR, { paths, now: Date.now() });
    await addCodexAccount(paths, 'one', START + 90 * HOUR);
    await checkAfter(COOLDOWN_READ_INTERVAL_MS);
    expect((await account())?.limitedUntil).toBeNull();

    // Codex calls ordinary usage allowed, but sessions still hit a model's own limit.
    await relimit();
    for (let pass = 0; pass < 20; pass++) await checkAfter(COOLDOWN_READ_MAX_INTERVAL_MS);
    expect((await account())?.limitedUntil).toBe(START + 90 * HOUR);
    expect(onChanged).toHaveBeenCalledOnce();

    read.mockResolvedValueOnce({ type: 'limited', limitedUntil: null });
    await checkAfter(COOLDOWN_READ_MAX_INTERVAL_MS);
    await checkAfter(COOLDOWN_READ_INTERVAL_MS);
    expect((await account())?.limitedUntil).toBeNull();
    expect(onChanged).toHaveBeenCalledTimes(2);
  });

  it('reads an unsupported API-key account once per sign-in', async () => {
    await addCodexAccount(paths, 'one', START + 90 * HOUR);
    read.mockResolvedValue({ type: 'unsupported' });
    await checkAfter(COOLDOWN_READ_INTERVAL_MS);
    await checkAfter(24 * HOUR);
    expect(read).toHaveBeenCalledOnce();
    await addCodexAccount(paths, 'one', START + 90 * HOUR, undefined, Date.now());
    await checkAfter(COOLDOWN_READ_INTERVAL_MS);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('checks old cooldowns on start, repeats, and stops during a read', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: START });
    const settle = async (done: () => boolean) => {
      for (let turn = 0; turn < 500 && !done(); turn++) await new Promise((resolve) => setImmediate(resolve));
      expect(done()).toBe(true);
    };
    await addCodexAccount(paths, 'one', START + 5 * HOUR, undefined, START - HOUR);
    refresher.start();
    await vi.advanceTimersByTimeAsync(0);
    await settle(() => onChanged.mock.calls.length === 1);

    await addCodexAccount(paths, 'two', START + 5 * HOUR, undefined, START - HOUR);
    let signal: AbortSignal | undefined;
    read.mockImplementation((_environment, readSignal) => new Promise((_resolve, reject) => {
      signal = readSignal;
      readSignal.addEventListener('abort', () => reject(readSignal.reason));
    }));
    await settle(() => vi.getTimerCount() === 1);
    await vi.advanceTimersByTimeAsync(COOLDOWN_CHECK_INTERVAL_MS);
    await settle(() => signal !== undefined);

    await refresher.dispose();
    expect(signal!.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(onChanged).toHaveBeenCalledOnce();
    expect((await account('two'))?.limitedUntil).toBe(START + 5 * HOUR);
  });
});

/** Runs the real app-server client against a stand-in `codex` executable. */
describe.skipIf(process.platform === 'win32')('readManagedCodexCooldown', () => {
  const paths = { stateFile: configuration.credentialPoolFile, accountsDir: configuration.credentialPoolDir };
  const jwt = (tag: string, exp: number) => `e30.${Buffer.from(JSON.stringify({ exp, tag })).toString('base64url')}.sig`;
  let root: string;
  let codexHome: string;
  let tokenServer: Server;
  let refreshes: string[];
  let releaseToken: Promise<void>;
  const fresh = jwt('fresh', 4_000_000_000);

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'codex-cooldown-read-'));
    codexHome = join(root, 'codex-home');
    await mkdir(codexHome);
    await mkdir(join(root, 'bin'));
    await writeFile(join(root, 'bin', 'codex'), `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const log = (entry) => appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(entry) + '\\n');
if (process.argv[2] === '--version') { console.log('codex-cli 0.177.3'); process.exit(0); }
log({ pid: process.pid, args: process.argv.slice(2) });
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
let token;
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  log({ method: message.method, params: message.params });
  if (message.method === 'initialize') send({ id: message.id, result: {} });
  if (message.method === 'account/login/start') { token = message.params.accessToken; send({ id: message.id, result: {} }); }
  if (message.method === 'account/rateLimits/read' && process.env.FAKE_CODEX_MODE === 'callback') {
    send({ id: 900, method: 'account/chatgptAuthTokens/refresh', params: { reason: 'unauthorized' } });
  } else if (message.method === 'account/rateLimits/read' && process.env.FAKE_CODEX_MODE !== 'hang') {
    send(token === process.env.FAKE_CODEX_TOKEN
      ? { id: message.id, result: { ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 0 } } } }
      : { id: message.id, error: { code: -32603, message: 'failed to fetch codex rate limits: GET https://backend.example/usage failed: ' + process.env.FAKE_CODEX_STATUS + '; content-type=text/plain; body=401 Unauthorized' } });
  }
});
`, { mode: 0o755 });
    refreshes = [];
    releaseToken = Promise.resolve();
    tokenServer = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        refreshes.push(new URLSearchParams(body).get('refresh_token')!);
        void releaseToken.then(() => {
          response.setHeader('content-type', 'application/json');
          response.end(JSON.stringify({ access_token: fresh, refresh_token: 'refresh-next' }));
        });
      });
    });
    await new Promise<void>((resolve) => tokenServer.listen(0, '127.0.0.1', resolve));
    vi.stubEnv('PATH', `${join(root, 'bin')}${delimiter}${process.env.PATH}`);
    vi.stubEnv('CODEX_REFRESH_TOKEN_URL_OVERRIDE', `http://127.0.0.1:${(tokenServer.address() as AddressInfo).port}/token`);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await new Promise((resolve) => tokenServer.close(resolve));
    await rm(root, { recursive: true, force: true });
    await rm(paths.stateFile, { force: true });
  });

  async function environmentFor(auth: unknown, mode = 'answer', status = '401 Unauthorized'): Promise<NodeJS.ProcessEnv> {
    const account = await addCodexAccount(paths, 'reader', START, auth);
    return {
      PATH: process.env.PATH, CODEX_HOME: codexHome, FAKE_CODEX_LOG: join(root, 'log'), FAKE_CODEX_TOKEN: fresh,
      FAKE_CODEX_MODE: mode, FAKE_CODEX_STATUS: status, ...credentialAccountEnvironment(account),
    };
  }
  const log = async () => (await readFile(join(root, 'log'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const tokens = (access_token: string) => ({ tokens: { access_token, refresh_token: 'refresh-old', account_id: 'chatgpt-fixture' } });
  const storedTokens = async () => (
    JSON.parse(await readFile(join(paths.accountsDir, 'codex', 'reader', 'auth.json'), 'utf8')).tokens
  );
  const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };

  it('renews an expired token, reads limits only, and leaves CODEX_HOME untouched', async () => {
    const environment = await environmentFor(tokens(jwt('expired', 1_000)));
    await expect(readManagedCodexCooldown(environment, new AbortController().signal)).resolves.toEqual({ type: 'usable' });

    const [launch, ...calls] = await log();
    expect(launch.args).toContain('cli_auth_credentials_store="ephemeral"');
    expect(calls.map((call) => call.method)).toEqual(['initialize', 'initialized', 'account/login/start', 'account/rateLimits/read']);
    expect(calls.at(-1).params).toEqual({ excludeResetCreditDetails: true });
    expect(refreshes).toEqual(['refresh-old']);
    expect(await storedTokens()).toMatchObject({ access_token: fresh, refresh_token: 'refresh-next' });
    expect(await readdir(codexHome)).toEqual([]);
    await vi.waitFor(() => expect(gone(launch.pid)).toBe(true), { timeout: 5_000 });
  });

  it('renews a rejected token once and reads again, but not after another failure', async () => {
    const rejected = tokens(jwt('rejected', 4_000_000_000));
    await expect(readManagedCodexCooldown(await environmentFor(rejected), new AbortController().signal))
      .resolves.toEqual({ type: 'usable' });
    expect(refreshes).toEqual(['refresh-old']);
    expect((await storedTokens()).access_token).toBe(fresh);

    // The status decides, not text in the quoted body.
    await expect(readManagedCodexCooldown(await environmentFor(rejected, 'answer', '503 Service Unavailable'), new AbortController().signal))
      .rejects.toThrow('503');
    expect(refreshes).toEqual(['refresh-old']);
  });

  it.each([
    ['an expired token', 'answer', 1_000],
    ['a token Codex asked to renew', 'callback', 4_000_000_000],
  ])('saves the renewal of %s before it finishes stopping', async (_label, mode, expiry) => {
    let release!: () => void;
    releaseToken = new Promise((resolve) => { release = resolve; });
    const environment = await environmentFor(tokens(jwt('old', expiry)), mode);
    await markCredentialAccountLimited('codex', 'reader', Date.now() + HOUR, { now: 1 });
    const refresher = new CodexCooldownRefresher({ environment, onChanged: () => {} });
    refresher.start();
    await vi.waitFor(() => expect(refreshes).toEqual(['refresh-old']), { timeout: 5_000 });

    let stopped = false;
    const stopping = refresher.dispose().then(() => { stopped = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(await storedTokens()).toMatchObject({ access_token: fresh, refresh_token: 'refresh-next' });
    await expect(readFile(`${paths.stateFile}.lock`)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('starts no Codex process for an API key', async () => {
    const environment = await environmentFor({ OPENAI_API_KEY: 'sk-fixture' });
    await expect(readManagedCodexCooldown(environment, new AbortController().signal)).resolves.toEqual({ type: 'unsupported' });
    await expect(log()).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('ends the Codex process when stopped during a read', async () => {
    const environment = await environmentFor(tokens(fresh), 'hang');
    const controller = new AbortController();
    const reading = readManagedCodexCooldown(environment, controller.signal);
    const outcome = expect(reading).rejects.toThrow();
    await vi.waitFor(async () => expect((await log()).at(-1).method).toBe('account/rateLimits/read'), { timeout: 5_000 });
    controller.abort();
    await outcome;
    const [launch] = await log();
    await vi.waitFor(() => expect(gone(launch.pid)).toBe(true), { timeout: 5_000 });
    expect(refreshes).toEqual([]);
  });
});
